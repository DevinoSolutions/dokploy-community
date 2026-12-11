import {
	ACCOUNT_DELETION_CODE_TTL_MINUTES,
	consumeAccountDeletionCode,
	createAccountDeletionCode,
	createApiKey,
	createOrganizationUserWithCredentials,
	DISPOSABLE_EMAIL_MESSAGE,
	findCredentialAccount,
	findNotificationById,
	findOrganizationById,
	findPasskeysByUserId,
	findUserById,
	getDokployUrl,
	getRootAdminIds,
	getUserByToken,
	getWebServerSettings,
	IS_CLOUD,
	isDisposableEmail,
	isInstanceOwner,
	removeUserById,
	renderInvitationEmail,
	sendAccountDeletionCodeEmail,
	sendEmailNotification,
	sendResendNotification,
	sendSendlyNotification,
	updateUser,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import {
	account,
	apiAssignPermissions,
	apiCreateUserWithCredentials,
	apiFindOneToken,
	apikey,
	apiUpdateUser,
	invitation,
	member,
	organization,
	session,
	user,
} from "@dokploy/server/db/schema";
import { DESTINATION_READ_COLUMNS } from "@dokploy/server/services/backup-read-view";
import { providerFetch } from "@dokploy/server/services/logs-and-metrics/provider-fetch";
import {
	checkPermission,
	hasPermission,
	resolvePermissions,
} from "@dokploy/server/services/permission";
import { hasValidLicense } from "@dokploy/server/services/proprietary/license-key";
import { logSenderError } from "@dokploy/server/utils/notifications/log-error";
import {
	isSensitiveActionAllowed,
	SENSITIVE_VERIFICATION_REQUIRED,
} from "@dokploy/server/services/sensitive-action";
import { TRPCError } from "@trpc/server";
import * as bcrypt from "bcrypt";
import { and, asc, desc, eq, gt, ne } from "drizzle-orm";
import { z } from "zod";
import { apiKeyNameSchema } from "@/lib/api-keys";
import { audit } from "@/server/api/utils/audit";
import { resolveMetricsTarget } from "@/server/api/utils/container-service-access";
import { canAccessLocalHost } from "@/server/api/utils/local-host-access";
import { resolveMetricsEndpoint } from "@/server/api/utils/metrics-endpoint";
import {
	canSeeMetricsToken,
	redactMetricsConfig,
} from "@/server/api/utils/web-server-settings-view";
import { deleteAccount } from "@/server/utils/account-deletion";
import {
	adminProcedure,
	createTRPCRouter,
	protectedProcedure,
	publicProcedure,
	requireSensitiveVerification,
	withPermission,
} from "../trpc";

const apiKeyPrefixRegex = /^[A-Za-z0-9_-]+$/;
const apiKeyPrefixErrorMessage =
	"Prefix can only contain ASCII letters, numbers, underscores, and hyphens";

const apiKeyPrefixSchema = z
	.string()
	.trim()
	.transform((value) => (value === "" ? undefined : value))
	.refine((value) => value === undefined || apiKeyPrefixRegex.test(value), {
		message: apiKeyPrefixErrorMessage,
	})
	.optional();

const apiCreateApiKey = z.object({
	name: apiKeyNameSchema,
	prefix: apiKeyPrefixSchema,
	expiresIn: z.number().optional(),
	metadata: z.object({
		organizationId: z.string(),
	}),
	// Rate limiting
	rateLimitEnabled: z.boolean().optional(),
	rateLimitTimeWindow: z.number().optional(),
	rateLimitMax: z.number().optional(),
	// Request limiting
	remaining: z.number().optional(),
	refillAmount: z.number().optional(),
	refillInterval: z.number().optional(),
});

const hasRootAccess = (ctx: {
	user: { id: string };
	session: { impersonatedBy?: string } | null;
}) => {
	if (!IS_CLOUD) {
		return false;
	}
	const rootIds = getRootAdminIds();
	return (
		rootIds.includes(ctx.user.id) ||
		(!!ctx.session?.impersonatedBy &&
			rootIds.includes(ctx.session.impersonatedBy))
	);
};

const assertCanDeleteOwnAccount = async (ctx: {
	user: { id: string };
	session: { impersonatedBy?: string };
}) => {
	if (!IS_CLOUD) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "This feature is only available in Dokploy Cloud",
		});
	}

	if (ctx.session.impersonatedBy) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "Accounts cannot be deleted while impersonating",
		});
	}

	const ownedOrganization = await db.query.organization.findFirst({
		where: eq(organization.ownerId, ctx.user.id),
		columns: { id: true },
	});
	if (!ownedOrganization) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "Only organization owners can delete their account",
		});
	}
};

export const userRouter = createTRPCRouter({
	all: withPermission("member", "read").query(async ({ ctx }) => {
		return await db.query.member.findMany({
			where: eq(member.organizationId, ctx.session.activeOrganizationId),
			with: {
				user: true,
			},
			orderBy: [asc(member.createdAt)],
		});
	}),
	one: protectedProcedure
		.input(
			z.object({
				userId: z.string(),
			}),
		)
		.query(async ({ input, ctx }) => {
			const memberResult = await db.query.member.findFirst({
				where: and(
					eq(member.userId, input.userId),
					eq(member.organizationId, ctx.session?.activeOrganizationId || ""),
				),
				with: {
					user: true,
				},
			});

			// If user not found in the organization, deny access
			if (!memberResult) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "User not found in this organization",
				});
			}

			// Allow access if:
			// 1. User is requesting their own information
			// 2. User is owner/admin
			// 3. User has member.update permission (custom roles managing permissions)
			if (
				memberResult.userId !== ctx.user.id &&
				ctx.user.role !== "owner" &&
				ctx.user.role !== "admin"
			) {
				const canUpdate = await hasPermission(ctx, { member: ["update"] });
				if (!canUpdate) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to access this user",
					});
				}
			}

			return memberResult;
		}),
	session: publicProcedure.query(async ({ ctx }) => {
		if (!ctx.user || !ctx.session || !ctx.session.activeOrganizationId) {
			return null;
		}
		return {
			user: {
				id: ctx.user.id,
			},
			session: {
				activeOrganizationId: ctx.session.activeOrganizationId,
			},
		};
	}),
	get: protectedProcedure.query(async ({ ctx }) => {
		const memberResult = await db.query.member.findFirst({
			where: and(
				eq(member.userId, ctx.user.id),
				eq(member.organizationId, ctx.session?.activeOrganizationId || ""),
			),
			with: {
				user: {
					columns: {
						id: true,
						firstName: true,
						lastName: true,
						email: true,
						image: true,
						allowImpersonation: true,
						twoFactorEnabled: true,
						stripeCustomerId: true,
						stripeSubscriptionId: true,
						serversQuantity: true,
						isEnterpriseCloud: true,
						sendInvoiceNotifications: true,
					},
					with: {
						apiKeys: {
							columns: {
								id: true,
								name: true,
								prefix: true,
								enabled: true,
								expiresAt: true,
								createdAt: true,
							},
						},
					},
				},
			},
		});

		if (!memberResult) {
			return memberResult;
		}

		return {
			...memberResult,
			isInstanceOwner: !IS_CLOUD && (await isInstanceOwner(ctx.user.id)),
		};
	}),
	getPermissions: protectedProcedure.query(async ({ ctx }) => {
		return resolvePermissions(ctx);
	}),
	listPasskeys: protectedProcedure.query(async ({ ctx }) => {
		return findPasskeysByUserId(ctx.user.id);
	}),
	haveRootAccess: protectedProcedure.query(async ({ ctx }) => {
		return hasRootAccess(ctx);
	}),
	getBackups: adminProcedure.query(async ({ ctx }) => {
		try {
			const memberResult = await db.query.member.findFirst({
				where: and(
					eq(member.userId, ctx.user.id),
					eq(member.organizationId, ctx.session?.activeOrganizationId || ""),
				),
				with: {
					user: {
						// Only the id: the rest of the user row (license key and the
						// like) is not for the client.
						columns: { id: true },
						with: {
							backups: {
								with: {
									// An allowlist, and no apiKeys: the only consumer
									// (show-backups) reads the backups.
									destination: { columns: DESTINATION_READ_COLUMNS },
									deployments: true,
								},
							},
						},
					},
				},
			});

			return memberResult?.user;
		} catch (error) {
			console.error("Failed to retrieve backups:", error);
			throw new TRPCError({
				code: "INTERNAL_SERVER_ERROR",
				message: "Failed to retrieve backups",
			});
		}
	}),
	getServerMetrics: withPermission("monitoring", "read").query(
		async ({ ctx }) => {
			const memberResult = await db.query.member.findFirst({
				where: and(
					eq(member.userId, ctx.user.id),
					eq(member.organizationId, ctx.session?.activeOrganizationId || ""),
				),
				with: {
					user: true,
				},
			});

			return memberResult?.user;
		},
	),
	update: protectedProcedure
		.input(apiUpdateUser)
		.mutation(async ({ input, ctx }) => {
			const isEmailChange = !!input.email && input.email !== ctx.user.email;
			if (
				isEmailChange &&
				!(await isSensitiveActionAllowed({
					sessionId: ctx.session.id,
					isApiKeyRequest: !!ctx.req?.headers?.["x-api-key"],
					delegatedOrganizationId: ctx.session.oauthClientId
						? ctx.session.activeOrganizationId
						: undefined,
				}))
			) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: SENSITIVE_VERIFICATION_REQUIRED,
				});
			}

			if (
				IS_CLOUD &&
				input.email &&
				input.email !== ctx.user.email &&
				(await isDisposableEmail(input.email))
			) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: DISPOSABLE_EMAIL_MESSAGE,
				});
			}

			if (input.password || input.currentPassword) {
				const currentAuth = await db.query.account.findFirst({
					where: eq(account.userId, ctx.user.id),
				});
				const correctPassword = bcrypt.compareSync(
					input.currentPassword || "",
					currentAuth?.password || "",
				);

				if (!correctPassword) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Current password is incorrect",
					});
				}

				if (!input.password) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "New password is required",
					});
				}
				await db
					.update(account)
					.set({
						password: bcrypt.hashSync(input.password, 10),
					})
					.where(eq(account.userId, ctx.user.id));

				await db
					.delete(session)
					.where(
						and(
							eq(session.userId, ctx.user.id),
							ne(session.id, ctx.session.id),
						),
					);
			}

			// The password lives on the account row and was handled above; the rest is
			// the profile allow-list of apiUpdateUser, picked by name here as well so a
			// widened schema cannot start writing other columns.
			const { email, image, firstName, lastName, allowImpersonation } = input;
			// A password-only payload has no profile column to write: an empty `set()` throws
			// "No values to set" after the password was already changed above.
			if (
				[email, image, firstName, lastName, allowImpersonation].every(
					(value) => value === undefined,
				)
			) {
				await audit(ctx, {
					action: "update",
					resourceType: "user",
					resourceId: ctx.user.id,
					resourceName: ctx.user.email,
				});
				return await findUserById(ctx.user.id);
			}
			try {
				const result = await updateUser(ctx.user.id, {
					email,
					image,
					firstName,
					lastName,
					allowImpersonation,
				});
				await audit(ctx, {
					action: "update",
					resourceType: "user",
					resourceId: ctx.user.id,
					resourceName: ctx.user.email,
				});
				return result;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						error instanceof Error ? error.message : "Failed to update user",
				});
			}
		}),
	listSessions: protectedProcedure.query(async ({ ctx }) => {
		const isOwner = ctx.user.role === "owner";

		const sessions = await db
			.select({
				id: session.id,
				userId: session.userId,
				email: user.email,
				firstName: user.firstName,
				lastName: user.lastName,
				ipAddress: session.ipAddress,
				userAgent: session.userAgent,
				createdAt: session.createdAt,
				expiresAt: session.expiresAt,
			})
			.from(session)
			.innerJoin(user, eq(session.userId, user.id))
			.innerJoin(
				member,
				and(
					eq(member.userId, session.userId),
					eq(member.organizationId, ctx.session.activeOrganizationId),
				),
			)
			.where(isOwner ? undefined : eq(session.userId, ctx.user.id))
			.orderBy(desc(session.createdAt));

		return sessions.map((s) => ({
			...s,
			isCurrent: s.id === ctx.session.id,
		}));
	}),
	revokeSession: protectedProcedure
		.input(
			z.object({
				sessionId: z.string(),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			const isOwner = ctx.user.role === "owner";

			const [targetSession] = await db
				.select({
					id: session.id,
					userId: session.userId,
					userEmail: user.email,
				})
				.from(session)
				.innerJoin(user, eq(session.userId, user.id))
				.innerJoin(
					member,
					and(
						eq(member.userId, session.userId),
						eq(member.organizationId, ctx.session.activeOrganizationId),
					),
				)
				.where(eq(session.id, input.sessionId));

			if (!targetSession) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Session not found",
				});
			}
			if (targetSession.id === ctx.session.id) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Cannot revoke your own session. Use logout instead.",
				});
			}
			if (!isOwner && targetSession.userId !== ctx.user.id) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You can only revoke your own sessions",
				});
			}
			await db.delete(session).where(eq(session.id, input.sessionId));

			await audit(ctx, {
				action: "logout",
				resourceType: "session",
				resourceId: targetSession.id,
				resourceName: targetSession.userEmail,
			});

			return true;
		}),
	getUserByToken: publicProcedure
		.input(apiFindOneToken)
		.query(async ({ input }) => {
			return await getUserByToken(input.token);
		}),
	getMetricsToken: withPermission("monitoring", "read").query(
		async ({ ctx }) => {
			const user = await findUserById(ctx.user.ownerId);
			const settings = await getWebServerSettings();
			// whether the Dokploy host's own metrics are this organization's to
			// read (the Monitoring page lists the host only then)
			const localHostAccess = await canAccessLocalHost(
				undefined,
				ctx.session.activeOrganizationId,
			);
			return {
				// the host's address and metrics settings go only to the
				// organization that owns the instance
				serverIp: localHostAccess ? settings?.serverIp : null,
				enabledFeatures: user.enablePaidFeatures,
				localHostAccess,
				metricsConfig: localHostAccess
					? redactMetricsConfig(
							settings?.metricsConfig,
							await canSeeMetricsToken(ctx),
						)
					: null,
			};
		},
	),
	remove: protectedProcedure
		.use(requireSensitiveVerification)
		.input(
			z.object({
				userId: z.string(),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			if (IS_CLOUD) {
				return true;
			}

			// Ensure the acting user has admin privileges in the active organization
			if (ctx.user.role !== "owner" && ctx.user.role !== "admin") {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Only owners or admins can delete users",
				});
			}

			// Fetch target member within the active organization
			const targetMember = await db.query.member.findFirst({
				where: and(
					eq(member.userId, input.userId),
					eq(member.organizationId, ctx.session?.activeOrganizationId || ""),
				),
			});

			if (!targetMember) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Target user is not a member of this organization",
				});
			}

			// Never allow deleting the organization owner via this endpoint
			if (targetMember.role === "owner") {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You cannot delete the organization owner",
				});
			}

			if (await isInstanceOwner(input.userId)) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You cannot delete the instance owner",
				});
			}

			// Admin self-protection: an admin cannot delete themselves
			if (targetMember.role === "admin" && input.userId === ctx.user.id) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message:
						"Admins cannot delete themselves. Ask the owner or another admin.",
				});
			}

			// Only owners can delete admins
			// Admins can only delete members
			if (ctx.user.role === "admin" && targetMember.role === "admin") {
				throw new TRPCError({
					code: "FORBIDDEN",
					message:
						"Only the organization owner can delete admins. Admins can only delete members.",
				});
			}

			const result = await removeUserById(input.userId);
			await audit(ctx, {
				action: "delete",
				resourceType: "user",
				resourceId: input.userId,
			});
			return result;
		}),
	hasPassword: protectedProcedure.query(async ({ ctx }) => {
		const credential = await findCredentialAccount(ctx.user.id);
		return !!credential?.password;
	}),
	requestAccountDeletionCode: protectedProcedure
		.input(z.object({ password: z.string().optional() }))
		.mutation(async ({ ctx, input }) => {
			await assertCanDeleteOwnAccount(ctx);

			const credential = await findCredentialAccount(ctx.user.id);
			if (
				credential?.password &&
				!bcrypt.compareSync(input.password ?? "", credential.password)
			) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "The password is incorrect",
				});
			}

			const code = await createAccountDeletionCode(ctx.user.id);
			try {
				await sendAccountDeletionCodeEmail({
					email: ctx.user.email,
					userName: ctx.user.name || ctx.user.email,
					code,
					expiresInMinutes: ACCOUNT_DELETION_CODE_TTL_MINUTES,
				});
			} catch (error) {
				console.error(error);
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: "The confirmation email could not be sent",
				});
			}

			return { expiresInMinutes: ACCOUNT_DELETION_CODE_TTL_MINUTES };
		}),
	deleteAccount: protectedProcedure
		.input(z.object({ code: z.string().min(1) }))
		.mutation(async ({ ctx, input }) => {
			await assertCanDeleteOwnAccount(ctx);

			const { requestedAt } = await consumeAccountDeletionCode(
				ctx.user.id,
				input.code,
			);

			await audit(ctx, {
				action: "delete",
				resourceType: "user",
				resourceId: ctx.user.id,
				metadata: { selfService: true },
			});

			return deleteAccount(ctx.user.id, ctx.user.id, { requestedAt });
		}),
	deleteAccountByEmail: protectedProcedure
		.use(requireSensitiveVerification)
		.input(z.object({ email: z.string().email() }))
		.mutation(async ({ ctx, input }) => {
			if (!hasRootAccess(ctx)) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Only the root account can delete accounts by email",
				});
			}

			const target = await db.query.user.findFirst({
				where: eq(user.email, input.email.trim().toLowerCase()),
				columns: { id: true },
			});

			if (!target) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "No account found with that email",
				});
			}

			if (getRootAdminIds().includes(target.id)) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "The root account cannot be deleted",
				});
			}

			return deleteAccount(
				target.id,
				ctx.session.impersonatedBy ?? ctx.user.id,
			);
		}),
	assignPermissions: withPermission("member", "update")
		.use(requireSensitiveVerification)
		.input(apiAssignPermissions)
		.mutation(async ({ input, ctx }) => {
			try {
				const organization = await findOrganizationById(
					ctx.session?.activeOrganizationId || "",
				);

				if (organization?.ownerId !== ctx.user.ownerId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not allowed to assign permissions",
					});
				}

				const { id, accessedGitProviders, accessedServers, ...rest } = input;

				const licensed = await hasValidLicense(
					ctx.session?.activeOrganizationId || "",
				);

				await db
					.update(member)
					.set({
						...rest,
						...(licensed && accessedGitProviders !== undefined
							? { accessedGitProviders }
							: {}),
						...(licensed && accessedServers !== undefined
							? { accessedServers }
							: {}),
					})
					.where(
						and(
							eq(member.userId, input.id),
							eq(
								member.organizationId,
								ctx.session?.activeOrganizationId || "",
							),
						),
					);
				await audit(ctx, {
					action: "update",
					resourceType: "user",
					resourceId: input.id,
					metadata: { permissions: rest },
				});
			} catch (error) {
				throw error;
			}
		}),
	getInvitations: protectedProcedure.query(async ({ ctx }) => {
		return await db.query.invitation.findMany({
			where: and(
				eq(invitation.email, ctx.user.email),
				gt(invitation.expiresAt, new Date()),
				eq(invitation.status, "pending"),
			),
			with: {
				organization: true,
			},
		});
	}),

	getContainerMetrics: withPermission("monitoring", "read")
		.input(
			z.object({
				serverId: z.string().optional(),
				appName: z.string().max(255),
				dataPoints: z.string(),
			}),
		)
		.query(async ({ ctx, input }) => {
			// Endpoint + token are derived from the (organization-scoped) server
			// row instead of being taken from the client; see
			// `resolveMetricsEndpoint`. Resolved outside the try/catch so the
			// authorization error is not reshaped.
			const { baseUrl, token } = await resolveMetricsEndpoint(
				input.serverId,
				ctx.session.activeOrganizationId,
			);
			try {
				if (!input.appName) {
					throw new Error(
						[
							"No Application Selected:",
							"",
							"Make Sure to select an application to monitor.",
						].join("\n"),
					);
				}
				// The agent matches the name against every container on the host,
				// which several organizations can share: the name has to be one the
				// caller can read there, and only the rows of what was checked are
				// returned.
				const belongs = await resolveMetricsTarget(
					ctx,
					input.appName,
					input.serverId,
				);
				const url = new URL(`${baseUrl}/metrics/containers`);
				url.searchParams.append("limit", input.dataPoints);
				url.searchParams.append("appName", input.appName);
				const response = await providerFetch(url.toString(), {
					headers: {
						Authorization: `Bearer ${token}`,
					},
				});
				if (!response.ok) {
					throw new Error(
						`Error ${response.status}: ${response.statusText}. Please verify that the application "${input.appName}" is running and this service is included in the monitoring configuration.`,
					);
				}

				const answer: unknown = await response.json();
				const data = Array.isArray(answer)
					? answer.filter((row: { Name?: unknown } | null) => {
							const name = row?.Name;
							return (
								typeof name === "string" && belongs(name.replace(/^\//, ""))
							);
						})
					: [];
				if (data.length === 0) {
					throw new Error(
						[
							`No monitoring data available for "${input.appName}". This could be because:`,
							"",
							"1. The container was recently started - wait a few minutes for data to be collected",
							"2. The container is not running - verify its status",
							"3. The service is not included in your monitoring configuration",
						].join("\n"),
					);
				}
				return data as {
					containerId: string;
					containerName: string;
					containerImage: string;
					containerLabels: string;
					containerCommand: string;
					containerCreated: string;
				}[];
			} catch (error) {
				throw error;
			}
		}),

	generateToken: protectedProcedure.mutation(async () => {
		return "token";
	}),

	deleteApiKey: protectedProcedure
		.use(requireSensitiveVerification)
		.input(
			z.object({
				apiKeyId: z.string(),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			try {
				const apiKeyToDelete = await db.query.apikey.findFirst({
					where: eq(apikey.id, input.apiKeyId),
				});

				if (!apiKeyToDelete) {
					throw new TRPCError({
						code: "NOT_FOUND",
						message: "API key not found",
					});
				}

				if (apiKeyToDelete.referenceId !== ctx.user.id) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to delete this API key",
					});
				}

				await db.delete(apikey).where(eq(apikey.id, input.apiKeyId));
				await audit(ctx, {
					action: "delete",
					resourceType: "user",
					resourceId: input.apiKeyId,
					resourceName: apiKeyToDelete.name || undefined,
				});
				return true;
			} catch (error) {
				throw error;
			}
		}),

	createApiKey: protectedProcedure
		.use(requireSensitiveVerification)
		.input(apiCreateApiKey)
		.mutation(async ({ input, ctx }) => {
			// Verify user is a member of the organization specified in metadata
			if (input.metadata?.organizationId) {
				const userMember = await db.query.member.findFirst({
					where: and(
						eq(member.organizationId, input.metadata.organizationId),
						eq(member.userId, ctx.user.id),
					),
				});

				if (!userMember) {
					throw new TRPCError({
						code: "FORBIDDEN",
						message: "You are not a member of this organization",
					});
				}
			}

			const activeOrganizationId =
				input.metadata?.organizationId || ctx.session.activeOrganizationId;
			await checkPermission(
				{ user: ctx.user, session: { activeOrganizationId } },
				{ api: ["read"] },
			);

			const apiKey = await createApiKey(ctx.user.id, input);
			await audit(ctx, {
				action: "create",
				resourceType: "user",
				resourceId: apiKey.id,
				resourceName: input.name,
			});
			return apiKey;
		}),

	checkUserOrganizations: protectedProcedure
		.input(
			z.object({
				userId: z.string(),
			}),
		)
		.query(async ({ input, ctx }) => {
			// Users can check their own organizations
			// Admins and owners can check organizations of members in their active organization
			if (input.userId !== ctx.user.id) {
				// Verify the target user is a member of the active organization
				const targetMember = await db.query.member.findFirst({
					where: and(
						eq(member.userId, input.userId),
						eq(member.organizationId, ctx.session?.activeOrganizationId || ""),
					),
				});

				if (!targetMember) {
					throw new TRPCError({
						code: "FORBIDDEN",
						message: "User is not a member of your active organization",
					});
				}

				// Only admins and owners can check other users' organizations
				if (ctx.user.role !== "owner" && ctx.user.role !== "admin") {
					throw new TRPCError({
						code: "FORBIDDEN",
						message:
							"Only admins and owners can check other users' organizations",
					});
				}
			}

			const organizations = await db.query.member.findMany({
				where: eq(member.userId, input.userId),
			});

			return organizations.length;
		}),
	createUserWithCredentials: withPermission("member", "create")
		.use(requireSensitiveVerification)
		.input(apiCreateUserWithCredentials)
		.mutation(async ({ input, ctx }) => {
			if (IS_CLOUD) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message:
						"Creating users with initial credentials is only available in self-hosted mode",
				});
			}

			if (!ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Active organization is required",
				});
			}

			if (input.role === "owner") {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Cannot create a user with the owner role",
				});
			}

			return await createOrganizationUserWithCredentials({
				organizationId: ctx.session.activeOrganizationId,
				email: input.email,
				password: input.password,
				role: input.role,
			});
		}),
	sendInvitation: withPermission("member", "create")
		.use(requireSensitiveVerification)
		.input(
			z.object({
				invitationId: z.string().min(1),
				notificationId: z.string().min(1),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			if (IS_CLOUD) {
				return;
			}

			// Both belong to the active organization: another organization's mail
			// provider is never used, and its invitation link is never mailed.
			const notification = await findNotificationById(input.notificationId);
			if (notification.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to use this notification",
				});
			}

			const email = notification.email;
			const resend = notification.resend;
			const sendly = notification.sendly;

			const currentInvitation = await db.query.invitation.findFirst({
				where: and(
					eq(invitation.id, input.invitationId),
					eq(invitation.organizationId, ctx.session.activeOrganizationId),
				),
			});
			if (!currentInvitation) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Invitation not found",
				});
			}

			if (!email && !resend && !sendly) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Email provider not found",
				});
			}

			const host =
				process.env.NODE_ENV === "development"
					? "http://localhost:3000"
					: await getDokployUrl();
			const inviteLink = `${host}/invitation?token=${input.invitationId}`;

			const organization = await findOrganizationById(
				ctx.session.activeOrganizationId,
			);

			try {
				const toEmail = currentInvitation?.email || "";
				const orgName = organization?.name || "organization";
				const subject = `You've been invited to join ${orgName} on Dokploy`;
				const html = await renderInvitationEmail({
					email: toEmail,
					inviteLink,
					organizationName: orgName,
				});

				if (email) {
					await sendEmailNotification(
						{ ...email, toAddresses: [toEmail] },
						subject,
						html,
					);
				} else if (resend) {
					await sendResendNotification(
						{ ...resend, toAddresses: [toEmail] },
						subject,
						html,
					);
				} else if (sendly) {
					await sendSendlyNotification(
						{ ...sendly, toAddresses: [toEmail] },
						subject,
						html,
					);
				}
			} catch (error) {
				logSenderError("invitation email", error);
				throw error;
			}
			await audit(ctx, {
				action: "create",
				resourceType: "user",
				resourceName: currentInvitation?.email || "",
				metadata: { type: "sendInvitation" },
			});
			return inviteLink;
		}),

	getBookmarkedTemplates: protectedProcedure.query(async ({ ctx }) => {
		const result = await db.query.user.findFirst({
			where: eq(user.id, ctx.user.id),
			columns: { bookmarkedTemplates: true },
		});

		return result?.bookmarkedTemplates ?? [];
	}),

	toggleTemplateBookmark: protectedProcedure
		.input(
			z.object({
				templateId: z.string().min(1),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			const result = await db.query.user.findFirst({
				where: eq(user.id, ctx.user.id),
				columns: { bookmarkedTemplates: true },
			});

			const current = result?.bookmarkedTemplates ?? [];
			const isBookmarked = current.includes(input.templateId);

			const updated = isBookmarked
				? current.filter((id) => id !== input.templateId)
				: [...current, input.templateId];

			await db
				.update(user)
				.set({ bookmarkedTemplates: updated })
				.where(eq(user.id, ctx.user.id));

			return { isBookmarked: !isBookmarked };
		}),
});
