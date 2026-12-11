import { db } from "@dokploy/server/db";
import {
	assertOrganizationDeletable,
	findCloudServersByOrg,
	hasValidLicense,
	IS_CLOUD,
	removeOrganizationNotifications,
	removeVectorAgents,
	sendInvitationEmail,
	withInstanceOwnerLock,
} from "@dokploy/server/index";
import { normalizeWildcardBaseDomain } from "@dokploy/server/utils/wildcard-domain-base";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, exists } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import { audit } from "@/server/api/utils/audit";
import {
	assertMemberLimit,
	assertOrganizationLimit,
} from "@/server/api/utils/plan-limits";
import {
	invitation,
	member,
	organization,
	organizationRole,
	user,
} from "@/server/db/schema";
import {
	adminProcedure,
	createTRPCRouter,
	protectedProcedure,
	requireSensitiveVerification,
	withPermission,
} from "../trpc";

const parseOrganizationMetadata = (metadata: string | null) => {
	if (!metadata) {
		return {} as Record<string, unknown>;
	}

	try {
		const parsed = JSON.parse(metadata);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: ({} as Record<string, unknown>);
	} catch {
		return {} as Record<string, unknown>;
	}
};

const stringifyOrganizationMetadata = (
	metadata: Record<string, unknown>,
	description?: string,
) => {
	const nextMetadata = { ...metadata };
	const normalizedDescription = description?.trim();

	if (normalizedDescription) {
		nextMetadata.description = normalizedDescription;
	} else {
		delete nextMetadata.description;
	}

	return Object.keys(nextMetadata).length > 0
		? JSON.stringify(nextMetadata)
		: null;
};

export const organizationRouter = createTRPCRouter({
	create: protectedProcedure
		.input(
			z.object({
				name: z.string().min(1),
				logo: z.string().optional(),
				description: z.string().max(280).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const normalizedDescription = input.description?.trim();

			if (IS_CLOUD) {
				await assertOrganizationLimit(ctx.user.id);
			}

			const insertOrganization = async (
				executor: Pick<typeof db, "insert" | "query">,
			) => {
				const created = await executor
					.insert(organization)
					.values({
						name: input.name,
						logo: input.logo,
						metadata: stringifyOrganizationMetadata({}, input.description),
						slug: nanoid(),
						createdAt: new Date(),
						ownerId: ctx.user.id,
					})
					.returning()
					.then((res) => res[0]);

				if (!created) {
					throw new TRPCError({
						code: "INTERNAL_SERVER_ERROR",
						message: "Failed to create organization",
					});
				}

				// Check if this is the user's first organization
				const existingMemberships = await executor.query.member.findMany({
					where: eq(member.userId, ctx.user.id),
				});

				await executor.insert(member).values({
					organizationId: created.id,
					role: "owner",
					createdAt: new Date(),
					userId: ctx.user.id,
				});
				return created;
			};

			// Shares the instance owner lock so a transfer can't miss this organization.
			const result = IS_CLOUD
				? await insertOrganization(db)
				: await withInstanceOwnerLock(
						"share",
						async ({ tx, instanceOwnerId }) => {
							if (instanceOwnerId !== ctx.user.id) {
								throw new TRPCError({
									code: "FORBIDDEN",
									message: "Only the instance owner can create an organization",
								});
							}
							return insertOrganization(tx);
						},
					);

			await audit(ctx, {
				action: "create",
				resourceType: "organization",
				resourceId: result.id,
				resourceName: result.name,
				metadata: normalizedDescription
					? { description: normalizedDescription }
					: undefined,
			});
			return result;
		}),
	all: protectedProcedure.query(async ({ ctx }) => {
		const memberResult = await db.query.organization.findMany({
			where: (organization) =>
				exists(
					db
						.select()
						.from(member)
						.where(
							and(
								eq(member.organizationId, organization.id),
								eq(member.userId, ctx.user.id),
							),
						),
				),
			with: {
				members: {
					where: eq(member.userId, ctx.user.id),
				},
			},
		});
		return memberResult;
	}),
	one: protectedProcedure
		.input(
			z.object({
				organizationId: z.string(),
			}),
		)
		.query(async ({ ctx, input }) => {
			// Verify user is a member of this organization
			const userMember = await db.query.member.findFirst({
				where: and(
					eq(member.organizationId, input.organizationId),
					eq(member.userId, ctx.user.id),
				),
			});

			if (!userMember) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You are not a member of this organization",
				});
			}

			return await db.query.organization.findFirst({
				where: eq(organization.id, input.organizationId),
			});
		}),
	update: protectedProcedure
		.input(
			z.object({
				organizationId: z.string(),
				name: z.string().min(1),
				logo: z.string().optional(),
				description: z.string().max(280).optional(),
				defaultRole: z.string().min(1).nullable().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			// First, verify the organization exists
			const org = await db.query.organization.findFirst({
				where: eq(organization.id, input.organizationId),
			});

			if (!org) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Organization not found",
				});
			}

			// Verify user is a member of this organization
			const userMember = await db.query.member.findFirst({
				where: and(
					eq(member.organizationId, input.organizationId),
					eq(member.userId, ctx.user.id),
				),
			});

			if (!userMember) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You are not a member of this organization",
				});
			}

			// Only owners can update the organization
			// Verify the user is either the organization owner or has the owner role
			const isOwner =
				org.ownerId === ctx.user.id || userMember.role === "owner";

			if (!isOwner) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Only the organization owner can update it",
				});
			}

			if (input.defaultRole !== undefined && input.defaultRole !== null) {
				if (input.defaultRole === "owner") {
					throw new TRPCError({
						code: "FORBIDDEN",
						message: "Cannot set owner as the default role",
					});
				}

				if (!["admin", "member"].includes(input.defaultRole)) {
					const customRole = await db.query.organizationRole.findFirst({
						where: and(
							eq(organizationRole.organizationId, input.organizationId),
							eq(organizationRole.role, input.defaultRole),
						),
					});

					if (!customRole) {
						throw new TRPCError({
							code: "NOT_FOUND",
							message: `Role "${input.defaultRole}" not found`,
						});
					}

					if (!(await hasValidLicense(input.organizationId))) {
						throw new TRPCError({
							code: "FORBIDDEN",
							message:
								"Setting a custom role as default requires a valid enterprise license",
						});
					}
				}
			}

			const result = await db
				.update(organization)
				.set({
					name: input.name,
					logo: input.logo,
					metadata: stringifyOrganizationMetadata(
						parseOrganizationMetadata(org.metadata),
						input.description,
					),
					...(input.defaultRole !== undefined && {
						defaultRole: input.defaultRole,
					}),
				})
				.where(eq(organization.id, input.organizationId))
				.returning();
			await audit(ctx, {
				action: "update",
				resourceType: "organization",
				resourceId: input.organizationId,
				resourceName: input.name,
				metadata: { description: input.description?.trim() || null },
			});
			return result[0];
		}),
	updateSensitiveActionVerification: protectedProcedure
		.use(requireSensitiveVerification)
		.input(z.object({ enabled: z.boolean() }))
		.mutation(async ({ ctx, input }) => {
			const organizationId = ctx.session.activeOrganizationId;
			const userMember = await db.query.member.findFirst({
				where: and(
					eq(member.organizationId, organizationId),
					eq(member.userId, ctx.user.id),
				),
				with: { organization: { columns: { ownerId: true } } },
			});

			if (
				!userMember ||
				(userMember.role !== "owner" &&
					userMember.organization.ownerId !== ctx.user.id)
			) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Only the organization owner can change this setting",
				});
			}

			await db
				.update(organization)
				.set({ requireSensitiveActionVerification: input.enabled })
				.where(eq(organization.id, organizationId));

			await audit(ctx, {
				action: "update",
				resourceType: "organization",
				resourceName: "sensitive-action-verification",
			});
			return true;
		}),
	delete: protectedProcedure
		.use(requireSensitiveVerification)
		.input(
			z.object({
				organizationId: z.string(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			// First, verify the organization exists
			const org = await db.query.organization.findFirst({
				where: eq(organization.id, input.organizationId),
			});

			if (!org) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Organization not found",
				});
			}

			// Verify user is a member of this organization
			const userMember = await db.query.member.findFirst({
				where: and(
					eq(member.organizationId, input.organizationId),
					eq(member.userId, ctx.user.id),
				),
			});

			if (!userMember) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You are not a member of this organization",
				});
			}

			// Only owners can delete the organization
			// Verify the user is either the organization owner or has the owner role
			const isOwner =
				org.ownerId === ctx.user.id || userMember.role === "owner";

			if (!isOwner) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Only the organization owner can delete it",
				});
			}

			await assertOrganizationDeletable(input.organizationId);

			const ownerOrgs = await db.query.organization.findMany({
				where: eq(organization.ownerId, ctx.user.id),
			});

			if (ownerOrgs.length <= 1) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message:
						"You must maintain at least one organization where you are the owner",
				});
			}

			if ((await findCloudServersByOrg(input.organizationId)).length > 0) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Delete the cloud servers of this organization first",
				});
			}

			await removeVectorAgents(input.organizationId);

			// The notification rows would cascade away with the organization, and
			// the provider rows (API keys, webhooks) they point at would stay.
			const result = await db.transaction(async (tx) => {
				await removeOrganizationNotifications(input.organizationId, tx);
				return tx
					.delete(organization)
					.where(eq(organization.id, input.organizationId));
			});

			await audit(ctx, {
				action: "delete",
				resourceType: "organization",
				resourceId: input.organizationId,
				resourceName: org.name,
			});
			return result;
		}),
	inviteMember: withPermission("member", "create")
		.use(requireSensitiveVerification)
		.input(
			z.object({
				email: z.string().email(),
				role: z.string().min(1),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const orgId = ctx.session.activeOrganizationId;
			const email = input.email.toLowerCase();

			if (IS_CLOUD) {
				await assertMemberLimit(orgId);
			}

			// Check if user is already a member
			const existingUser = await db.query.user.findFirst({
				where: eq(user.email, email),
			});

			if (existingUser) {
				const existingMember = await db.query.member.findFirst({
					where: and(
						eq(member.organizationId, orgId),
						eq(member.userId, existingUser.id),
					),
				});

				if (existingMember) {
					throw new TRPCError({
						code: "CONFLICT",
						message: "User is already a member of this organization",
					});
				}
			}

			// Check for pending invitation
			const existingInvitation = await db.query.invitation.findFirst({
				where: and(
					eq(invitation.organizationId, orgId),
					eq(invitation.email, email),
					eq(invitation.status, "pending"),
				),
			});

			if (existingInvitation) {
				throw new TRPCError({
					code: "CONFLICT",
					message: "An invitation has already been sent to this email",
				});
			}

			// Owner role is non-delegable — no one can invite as owner
			if (input.role === "owner") {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Cannot invite a user with the owner role",
				});
			}

			if (
				input.role === "admin" &&
				ctx.user.role !== "owner" &&
				ctx.user.role !== "admin"
			) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Only owners and admins can invite a user as admin",
				});
			}

			// If assigning a custom role, verify it exists
			if (!["owner", "admin", "member"].includes(input.role)) {
				const customRole = await db.query.organizationRole.findFirst({
					where: and(
						eq(organizationRole.organizationId, orgId),
						eq(organizationRole.role, input.role),
					),
				});

				if (!customRole) {
					throw new TRPCError({
						code: "NOT_FOUND",
						message: `Role "${input.role}" not found`,
					});
				}
			}

			const [created] = await db
				.insert(invitation)
				.values({
					id: nanoid(),
					organizationId: orgId,
					email,
					role: input.role as any,
					status: "pending",
					expiresAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
					inviterId: ctx.user.id,
				})
				.returning();

			if (IS_CLOUD && created) {
				const host =
					process.env.NODE_ENV === "development"
						? "http://localhost:3000"
						: "https://app.dokploy.com";
				const inviteLink = `${host}/invitation?token=${created.id}`;

				const org = await db.query.organization.findFirst({
					where: eq(organization.id, orgId),
				});

				await sendInvitationEmail({
					email,
					inviteLink,
					organizationName: org?.name || "organization",
				});
			}

			// No resourceId: the invitation id is the sign-up token.
			await audit(ctx, {
				action: "create",
				resourceType: "organization",
				resourceName: email,
				metadata: { type: "inviteMember", role: input.role },
			});
			return created;
		}),

	allInvitations: withPermission("member", "create").query(async ({ ctx }) => {
		return await db.query.invitation.findMany({
			where: eq(invitation.organizationId, ctx.session.activeOrganizationId),
			orderBy: [desc(invitation.status), desc(invitation.expiresAt)],
		});
	}),
	removeInvitation: withPermission("member", "create")
		.use(requireSensitiveVerification)
		.input(z.object({ invitationId: z.string() }))
		.mutation(async ({ ctx, input }) => {
			const invitationResult = await db.query.invitation.findFirst({
				where: eq(invitation.id, input.invitationId),
			});

			if (!invitationResult) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Invitation not found",
				});
			}

			if (
				invitationResult?.organizationId !== ctx.session.activeOrganizationId
			) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You are not allowed to remove this invitation",
				});
			}

			const result = await db
				.delete(invitation)
				.where(eq(invitation.id, input.invitationId));
			await audit(ctx, {
				action: "delete",
				resourceType: "organization",
				resourceName: invitationResult.email,
				metadata: { type: "removeInvitation" },
			});
			return result;
		}),
	updateMemberRole: withPermission("member", "update")
		.use(requireSensitiveVerification)
		.input(
			z.object({
				memberId: z.string(),
				role: z.string().min(1),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			// Fetch the target member
			const target = await db.query.member.findFirst({
				where: eq(member.id, input.memberId),
				with: { user: true },
			});

			if (!target) {
				throw new TRPCError({ code: "NOT_FOUND", message: "Member not found" });
			}

			if (target.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You are not allowed to update this member's role",
				});
			}

			// Prevent users from changing their own role
			if (target.userId === ctx.user.id) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You cannot change your own role",
				});
			}

			// Owner role is nontransferable - cannot change to or from owner
			if (target.role === "owner" || input.role === "owner") {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "The owner role is nontransferable",
				});
			}

			// Only owners can change admin roles
			// Admins can only change member roles
			if (ctx.user.role === "admin" && target.role === "admin") {
				throw new TRPCError({
					code: "FORBIDDEN",
					message:
						"Only the organization owner can change admin roles. Admins can only modify member roles.",
				});
			}

			const callerIsPrivileged =
				ctx.user.role === "owner" || ctx.user.role === "admin";
			if (
				!callerIsPrivileged &&
				(input.role === "admin" || target.role === "admin")
			) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Only owners and admins can assign or change the admin role",
				});
			}

			// If assigning a custom role (not admin/member), verify it exists
			if (input.role !== "admin" && input.role !== "member") {
				const customRole = await db.query.organizationRole.findFirst({
					where: and(
						eq(
							organizationRole.organizationId,
							ctx.session.activeOrganizationId,
						),
						eq(organizationRole.role, input.role),
					),
				});

				if (!customRole) {
					throw new TRPCError({
						code: "NOT_FOUND",
						message: `Custom role "${input.role}" not found`,
					});
				}
			}

			// Update the target member's role
			await db
				.update(member)
				.set({ role: input.role })
				.where(eq(member.id, input.memberId));

			await audit(ctx, {
				action: "update",
				resourceType: "user",
				resourceId: target.userId,
				resourceName: target.user.email,
				metadata: { before: target.role, after: input.role },
			});
			return true;
		}),
	setDefault: protectedProcedure
		.input(
			z.object({
				organizationId: z.string().min(1),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			// Verify user is a member of this organization
			const userMember = await db.query.member.findFirst({
				where: and(
					eq(member.organizationId, input.organizationId),
					eq(member.userId, ctx.user.id),
				),
			});

			if (!userMember) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You are not a member of this organization",
				});
			}

			// First, unset all defaults for this user
			await db
				.update(member)
				.set({ isDefault: false })
				.where(eq(member.userId, ctx.user.id));

			// Then set this organization as default
			await db
				.update(member)
				.set({ isDefault: true })
				.where(
					and(
						eq(member.organizationId, input.organizationId),
						eq(member.userId, ctx.user.id),
					),
				);

			await audit(ctx, {
				action: "update",
				resourceType: "organization",
				resourceId: input.organizationId,
				metadata: { type: "setDefault" },
			});
			return { success: true };
		}),
	active: protectedProcedure.query(async ({ ctx }) => {
		if (!ctx.session.activeOrganizationId) {
			return null;
		}

		return await db.query.organization.findFirst({
			where: eq(organization.id, ctx.session.activeOrganizationId),
		});
	}),

	bulkInviteMembers: withPermission("member", "create")
		.input(
			z.object({
				invitations: z
					.array(
						z.object({
							email: z.string().email(),
							role: z.string().min(1),
						}),
					)
					.min(1)
					.max(50),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const orgId = ctx.session.activeOrganizationId;
			const results: {
				email: string;
				status: "invited" | "skipped";
				reason?: string;
			}[] = [];

			const callerMember = await db.query.member.findFirst({
				where: and(
					eq(member.organizationId, orgId),
					eq(member.userId, ctx.user.id),
				),
			});

			for (const invite of input.invitations) {
				const email = invite.email.toLowerCase();

				if (invite.role === "owner") {
					results.push({
						email,
						status: "skipped",
						reason: "Cannot invite as owner",
					});
					continue;
				}

				if (
					invite.role === "admin" &&
					callerMember?.role !== "owner" &&
					callerMember?.role !== "admin"
				) {
					results.push({
						email,
						status: "skipped",
						reason: "Only owners and admins can invite admins",
					});
					continue;
				}

				// Check if already a member
				const existingUser = await db.query.user.findFirst({
					where: eq(user.email, email),
				});

				if (existingUser) {
					const existingMember = await db.query.member.findFirst({
						where: and(
							eq(member.organizationId, orgId),
							eq(member.userId, existingUser.id),
						),
					});
					if (existingMember) {
						results.push({
							email,
							status: "skipped",
							reason: "Already a member",
						});
						continue;
					}
				}

				// Check for pending invitation
				const existingInvitation = await db.query.invitation.findFirst({
					where: and(
						eq(invitation.organizationId, orgId),
						eq(invitation.email, email),
						eq(invitation.status, "pending"),
					),
				});

				if (existingInvitation) {
					results.push({
						email,
						status: "skipped",
						reason: "Invitation already pending",
					});
					continue;
				}

				// Validate custom role if needed
				if (!["owner", "admin", "member"].includes(invite.role)) {
					const customRole = await db.query.organizationRole.findFirst({
						where: and(
							eq(organizationRole.organizationId, orgId),
							eq(organizationRole.role, invite.role),
						),
					});
					if (!customRole) {
						results.push({
							email,
							status: "skipped",
							reason: `Role "${invite.role}" not found`,
						});
						continue;
					}
				}

				await db.insert(invitation).values({
					id: nanoid(),
					organizationId: orgId,
					email,
					role: invite.role as any,
					status: "pending",
					expiresAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
					inviterId: ctx.user.id,
				});

				results.push({ email, status: "invited" });
			}

			await audit(ctx, {
				action: "create",
				resourceType: "organization",
				resourceId: orgId,
				metadata: {
					type: "bulkInviteMembers",
					count: results.filter((r) => r.status === "invited").length,
				},
			});

			return results;
		}),

	moveMemberToTeam: withPermission("member", "update")
		.input(
			z.object({
				memberId: z.string(),
				teamId: z.string().nullable(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const target = await db.query.member.findFirst({
				where: eq(member.id, input.memberId),
				with: { user: true },
			});

			if (!target) {
				throw new TRPCError({ code: "NOT_FOUND", message: "Member not found" });
			}

			if (target.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You are not allowed to move this member",
				});
			}

			if (input.teamId) {
				const teamMember = await db.query.member.findFirst({
					where: and(
						eq(member.teamId, input.teamId),
						eq(member.organizationId, ctx.session.activeOrganizationId),
					),
				});

				if (!teamMember) {
					throw new TRPCError({
						code: "NOT_FOUND",
						message: "Team not found",
					});
				}
			}

			await db
				.update(member)
				.set({ teamId: input.teamId })
				.where(eq(member.id, input.memberId));

			await audit(ctx, {
				action: "update",
				resourceType: "user",
				resourceId: target.userId,
				resourceName: target.user.email,
				metadata: { type: "moveMemberToTeam", teamId: input.teamId },
			});

			return { success: true };
		}),

	/**
	 * Organization-wide base domain for generated domains.
	 *
	 * The organization is taken exclusively from `ctx.session.activeOrganizationId`
	 * — never from input — so there is no id a caller could swap to read or write
	 * another organization's configuration.
	 */
	getWildcardDomain: protectedProcedure.query(async ({ ctx }) => {
		const org = await db.query.organization.findFirst({
			where: eq(organization.id, ctx.session.activeOrganizationId),
			columns: { wildcardDomain: true },
		});
		return { wildcardDomain: org?.wildcardDomain ?? null };
	}),

	updateWildcardDomain: adminProcedure
		.input(z.object({ wildcardDomain: z.string().nullable() }))
		.mutation(async ({ ctx, input }) => {
			const normalized = normalizeWildcardBaseDomain(input.wildcardDomain);
			if (normalized.error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: normalized.error,
				});
			}

			await db
				.update(organization)
				.set({ wildcardDomain: normalized.base })
				.where(eq(organization.id, ctx.session.activeOrganizationId));

			await audit(ctx, {
				action: "update",
				resourceType: "organization",
				resourceId: ctx.session.activeOrganizationId,
				resourceName: "wildcard-domain",
				metadata: { wildcardDomain: normalized.base },
			});

			return { wildcardDomain: normalized.base };
		}),
});
