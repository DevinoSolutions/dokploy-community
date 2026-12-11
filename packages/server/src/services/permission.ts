import { db } from "@dokploy/server/db";
import {
	environments,
	member,
	organizationRole,
	projects,
} from "@dokploy/server/db/schema";
import { hasValidLicense } from "@dokploy/server/services/proprietary/license-key";
import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";
import {
	ac,
	adminRole,
	enterpriseOnlyResources,
	memberRole,
	ownerRole,
	statements,
} from "../lib/access-control";

type Statements = typeof statements;
type Resource = keyof Statements;
type Action<R extends Resource> = Statements[R][number];
type Permissions = {
	[R in Resource]?: Action<R>[];
};

export type PermissionCtx = {
	user: { id: string };
	session: { activeOrganizationId: string };
};

export type ResolvedPermissions = {
	[R in Resource]: {
		[A in Statements[R][number]]: boolean;
	};
};

const staticRoles: Record<string, ReturnType<typeof ac.newRole>> = {
	owner: ownerRole,
	admin: adminRole,
	member: memberRole,
};

const resolveRole = async (
	roleName: string,
	organizationId: string,
): Promise<ReturnType<typeof ac.newRole> | null> => {
	if (staticRoles[roleName]) {
		return staticRoles[roleName];
	}

	const licensed = await hasValidLicense(organizationId);
	if (!licensed) {
		return null;
	}

	const customRoles = await db.query.organizationRole.findMany({
		where: and(
			eq(organizationRole.organizationId, organizationId),
			eq(organizationRole.role, roleName),
		),
	});

	if (customRoles.length === 0) {
		return null;
	}

	const merged: Record<string, string[]> = {};
	for (const entry of customRoles) {
		const parsed = JSON.parse(entry.permission) as Record<string, string[]>;
		for (const [resource, actions] of Object.entries(parsed)) {
			merged[resource] = [
				...new Set([...(merged[resource] ?? []), ...actions]),
			];
		}
	}

	return ac.newRole(merged as any);
};

export const checkPermission = async (
	ctx: PermissionCtx,
	permissions: Permissions,
) => {
	const { id: userId } = ctx.user;
	const { activeOrganizationId: organizationId } = ctx.session;
	const memberRecord = await findMemberByUserId(userId, organizationId);

	const isPrivilegedStaticRole =
		memberRecord.role === "owner" || memberRecord.role === "admin";
	if (isPrivilegedStaticRole) {
		const allEnterprise = Object.keys(permissions).every((r) =>
			enterpriseOnlyResources.has(r),
		);
		if (allEnterprise) return;
	}

	const role = await resolveRole(memberRecord.role, organizationId);

	if (!role) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "Invalid role",
		});
	}

	const result = role.authorize(permissions);
	if (result.success) {
		return;
	}

	if (memberRecord.role === "member") {
		const overrides = getLegacyOverrides(memberRecord);
		const allGranted = Object.entries(permissions).every(
			([resource, actions]) =>
				(actions as string[]).every(
					(action) =>
						!!(overrides[resource] as Record<string, boolean> | undefined)?.[
							action
						],
				),
		);
		if (allGranted) {
			return;
		}
	}

	throw new TRPCError({
		code: "UNAUTHORIZED",
		message: result.error || "Permission denied",
	});
};

export const hasPermission = async (
	ctx: PermissionCtx,
	permissions: Permissions,
): Promise<boolean> => {
	try {
		await checkPermission(ctx, permissions);
		return true;
	} catch {
		return false;
	}
};

const getLegacyOverrides = (
	memberRecord: Awaited<ReturnType<typeof findMemberByUserId>>,
): Partial<Record<string, Record<string, boolean>>> => {
	return {
		project: {
			create: !!memberRecord.canCreateProjects,
			delete: !!memberRecord.canDeleteProjects,
		},
		service: {
			create: !!memberRecord.canCreateServices,
			delete: !!memberRecord.canDeleteServices,
		},
		environment: {
			create: !!memberRecord.canCreateEnvironments,
			delete: !!memberRecord.canDeleteEnvironments,
		},
		traefikFiles: {
			read: !!memberRecord.canAccessToTraefikFiles,
		},
		docker: {
			read: !!memberRecord.canAccessToDocker,
		},
		api: {
			read: !!memberRecord.canAccessToAPI,
		},
		sshKeys: {
			read: !!memberRecord.canAccessToSSHKeys,
			create: !!memberRecord.canAccessToSSHKeys,
			delete: !!memberRecord.canAccessToSSHKeys,
		},
		gitProviders: {
			read: !!memberRecord.canAccessToGitProviders,
			create: !!memberRecord.canAccessToGitProviders,
			delete: !!memberRecord.canAccessToGitProviders,
		},
	};
};

export const resolvePermissions = async (
	ctx: PermissionCtx,
): Promise<ResolvedPermissions> => {
	const userId = ctx.user.id;
	const organizationId = ctx.session.activeOrganizationId;
	const memberRecord = await findMemberByUserId(userId, organizationId);
	const role = await resolveRole(memberRecord.role, organizationId);

	const legacyOverrides =
		memberRecord.role === "member" ? getLegacyOverrides(memberRecord) : {};

	const isPrivilegedRole =
		memberRecord.role === "owner" || memberRecord.role === "admin";
	const result = {} as ResolvedPermissions;

	for (const [resource, actions] of Object.entries(statements)) {
		const resourcePerms = {} as Record<string, boolean>;
		for (const action of actions) {
			if (isPrivilegedRole && enterpriseOnlyResources.has(resource)) {
				resourcePerms[action] = true;
				continue;
			}
			if (!role) {
				resourcePerms[action] = false;
				continue;
			}
			const check = role.authorize({ [resource]: [action] });
			resourcePerms[action] =
				check.success ||
				!!(legacyOverrides[resource] as Record<string, boolean> | undefined)?.[
					action
				];
		}
		(result as any)[resource] = resourcePerms;
	}

	return result;
};

/**
 * `project` carries `organizationId` directly, so a single row lookup resolves
 * the owning organization of an opaque project id.
 *
 * Returns `null` when no project matches, which callers must treat exactly like
 * "belongs to another organization" so the check cannot be used as an existence
 * oracle.
 */
export const findProjectOrganizationId = async (
	projectId: string,
): Promise<string | null> => {
	if (!projectId) {
		return null;
	}
	const row = await db.query.projects.findFirst({
		where: eq(projects.projectId, projectId),
		columns: { organizationId: true },
	});
	return row?.organizationId ?? null;
};

/**
 * Fail-closed row-level organization scope for an arbitrary project id.
 *
 * Mirrors `assertServiceInOrganization`: a missing project and a
 * cross-organization project produce the identical UNAUTHORIZED error.
 */
export const assertProjectInOrganization = async (
	projectId: string,
	organizationId: string,
) => {
	const projectOrganizationId = await findProjectOrganizationId(projectId);
	if (
		projectOrganizationId === null ||
		projectOrganizationId !== organizationId
	) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message:
				"You are not authorized to access this project or it does not exist",
		});
	}
};

/**
 * Environments hang off `project`, which owns `organizationId`, so the relation
 * resolves the owning organization of an opaque environment id.
 *
 * Returns `null` when no environment matches, which callers must treat exactly
 * like "belongs to another organization" so the check cannot be used as an
 * existence oracle.
 */
export const findEnvironmentOrganizationId = async (
	environmentId: string,
): Promise<string | null> => {
	if (!environmentId) {
		return null;
	}
	const row = await db.query.environments.findFirst({
		where: eq(environments.environmentId, environmentId),
		columns: { environmentId: true },
		with: {
			project: {
				columns: { organizationId: true },
			},
		},
	});
	return row?.project?.organizationId ?? null;
};

/**
 * Fail-closed row-level organization scope for an arbitrary environment id.
 *
 * Mirrors `assertServiceInOrganization`: a missing environment and a
 * cross-organization environment produce the identical UNAUTHORIZED error.
 */
export const assertEnvironmentInOrganization = async (
	environmentId: string,
	organizationId: string,
) => {
	const environmentOrganizationId =
		await findEnvironmentOrganizationId(environmentId);
	if (
		environmentOrganizationId === null ||
		environmentOrganizationId !== organizationId
	) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message:
				"You are not authorized to access this environment or it does not exist",
		});
	}
};

export const checkProjectAccess = async (
	ctx: PermissionCtx,
	action: "create" | "delete",
	projectId?: string,
) => {
	const userId = ctx.user.id;
	const organizationId = ctx.session.activeOrganizationId;
	const memberRecord = await findMemberByUserId(userId, organizationId);

	await checkPermission(ctx, { project: [action] });

	if (
		action !== "create" &&
		projectId &&
		memberRecord.role !== "owner" &&
		memberRecord.role !== "admin"
	) {
		if (!memberRecord.accessedProjects.includes(projectId)) {
			throw new TRPCError({
				code: "UNAUTHORIZED",
				message: "You don't have access to this project",
			});
		}
	}

	// Runs for every role, including owner/admin, and after the member
	// allow-list check so the member-path error message is unchanged. Callers
	// that pass no project id (the `create` path) have nothing to scope.
	if (projectId) {
		await assertProjectInOrganization(projectId, organizationId);
	}
};

/**
 * Every deployable service (application, compose and the seven database
 * flavours) hangs off `environment -> project -> organization`, and the id
 * columns are globally unique, so a single query resolves the owning
 * organization of an opaque service id without the caller having to know its
 * type.
 *
 * Returns `null` when the id matches no service at all, which callers must
 * treat exactly like "belongs to another organization" so the check cannot be
 * used as an existence oracle.
 */
export const findServiceOrganizationId = async (
	serviceId: string,
): Promise<string | null> => {
	if (!serviceId) {
		return null;
	}
	const rows = await db.execute(sql`
		SELECT p."organizationId" AS "organizationId"
		FROM "environment" e
		INNER JOIN "project" p ON p."projectId" = e."projectId"
		WHERE e."environmentId" IN (
			SELECT "environmentId" FROM "application" WHERE "applicationId" = ${serviceId}
			UNION ALL
			SELECT "environmentId" FROM "compose" WHERE "composeId" = ${serviceId}
			UNION ALL
			SELECT "environmentId" FROM "postgres" WHERE "postgresId" = ${serviceId}
			UNION ALL
			SELECT "environmentId" FROM "mysql" WHERE "mysqlId" = ${serviceId}
			UNION ALL
			SELECT "environmentId" FROM "mariadb" WHERE "mariadbId" = ${serviceId}
			UNION ALL
			SELECT "environmentId" FROM "mongo" WHERE "mongoId" = ${serviceId}
			UNION ALL
			SELECT "environmentId" FROM "redis" WHERE "redisId" = ${serviceId}
			UNION ALL
			SELECT "environmentId" FROM "libsql" WHERE "libsqlId" = ${serviceId}
		)
		LIMIT 1
	`);
	// postgres-js returns a row array directly; be defensive about the
	// `{ rows: [] }` shape other drivers use so this keeps working if the
	// driver is ever swapped.
	const result = rows as unknown;
	const list = (
		Array.isArray(result)
			? result
			: ((result as { rows?: unknown[] } | null)?.rows ?? [])
	) as { organizationId?: string }[];
	return list[0]?.organizationId ?? null;
};

/**
 * Batched form of `findServiceOrganizationId` over every kind of service, so a
 * list of containers costs one query instead of one per service. Ids that match
 * no service are left out of the map, and callers must treat them like ids of
 * another organization.
 */
export const findServiceOrganizations = async (
	serviceIds: string[],
): Promise<Map<string, string>> => {
	const ids = [...new Set(serviceIds.filter(Boolean))];
	const organizations = new Map<string, string>();
	if (ids.length === 0) {
		return organizations;
	}
	// The list is bound once, as one text[] parameter: a placeholder per id and
	// per table would reach the 65,535 bind parameters of a Postgres statement
	// at about 8,000 services.
	const rows = await db.execute(sql`
		WITH ids AS (SELECT unnest(${sql.param(ids)}::text[]) AS id)
		SELECT s."serviceId" AS "serviceId", p."organizationId" AS "organizationId"
		FROM (
			SELECT "applicationId" AS "serviceId", "environmentId" FROM "application"
			WHERE "applicationId" IN (SELECT id FROM ids)
			UNION ALL
			SELECT "composeId" AS "serviceId", "environmentId" FROM "compose"
			WHERE "composeId" IN (SELECT id FROM ids)
			UNION ALL
			SELECT "postgresId" AS "serviceId", "environmentId" FROM "postgres"
			WHERE "postgresId" IN (SELECT id FROM ids)
			UNION ALL
			SELECT "mysqlId" AS "serviceId", "environmentId" FROM "mysql"
			WHERE "mysqlId" IN (SELECT id FROM ids)
			UNION ALL
			SELECT "mariadbId" AS "serviceId", "environmentId" FROM "mariadb"
			WHERE "mariadbId" IN (SELECT id FROM ids)
			UNION ALL
			SELECT "mongoId" AS "serviceId", "environmentId" FROM "mongo"
			WHERE "mongoId" IN (SELECT id FROM ids)
			UNION ALL
			SELECT "redisId" AS "serviceId", "environmentId" FROM "redis"
			WHERE "redisId" IN (SELECT id FROM ids)
			UNION ALL
			SELECT "libsqlId" AS "serviceId", "environmentId" FROM "libsql"
			WHERE "libsqlId" IN (SELECT id FROM ids)
		) s
		INNER JOIN "environment" e ON e."environmentId" = s."environmentId"
		INNER JOIN "project" p ON p."projectId" = e."projectId"
	`);
	const result = rows as unknown;
	const list = (
		Array.isArray(result)
			? result
			: ((result as { rows?: unknown[] } | null)?.rows ?? [])
	) as { serviceId?: string; organizationId?: string }[];
	for (const { serviceId, organizationId } of list) {
		if (serviceId && organizationId) {
			organizations.set(serviceId, organizationId);
		}
	}
	return organizations;
};

/**
 * Batched form of `findServiceOrganizationId` for the two kinds of service
 * a deploy can be queued for, so a list of jobs costs one query instead of one
 * per row. Ids that match no application or compose are left out of the map,
 * and callers must treat them like ids of another organization.
 */
export const findDeployableServiceOrganizations = async (
	serviceIds: string[],
): Promise<Map<string, string>> => {
	const ids = [...new Set(serviceIds.filter(Boolean))];
	const organizations = new Map<string, string>();
	if (ids.length === 0) {
		return organizations;
	}
	const idList = sql.join(
		ids.map((id) => sql`${id}`),
		sql`, `,
	);
	const rows = await db.execute(sql`
		SELECT s."serviceId" AS "serviceId", p."organizationId" AS "organizationId"
		FROM (
			SELECT "applicationId" AS "serviceId", "environmentId" FROM "application"
			WHERE "applicationId" IN (${idList})
			UNION ALL
			SELECT "composeId" AS "serviceId", "environmentId" FROM "compose"
			WHERE "composeId" IN (${idList})
		) s
		INNER JOIN "environment" e ON e."environmentId" = s."environmentId"
		INNER JOIN "project" p ON p."projectId" = e."projectId"
	`);
	const result = rows as unknown;
	const list = (
		Array.isArray(result)
			? result
			: ((result as { rows?: unknown[] } | null)?.rows ?? [])
	) as { serviceId?: string; organizationId?: string }[];
	for (const { serviceId, organizationId } of list) {
		if (serviceId && organizationId) {
			organizations.set(serviceId, organizationId);
		}
	}
	return organizations;
};

/**
 * Fail-closed row-level organization scope for an arbitrary service id.
 *
 * `checkPermission` only proves the caller holds a permission *inside their
 * active organization*; it says nothing about the id they passed in. Owners and
 * admins additionally short-circuit the `accessedServices` allow-list, so
 * without this assertion an owner of organization A could deploy, stop, read
 * logs of, or rewrite env vars on organization B's services simply by passing
 * their id.
 *
 * A missing service and a cross-organization service produce the identical
 * UNAUTHORIZED error (mirroring `mount.listByServiceId`) so no existence oracle
 * is introduced.
 */
export const assertServiceInOrganization = async (
	serviceId: string,
	organizationId: string,
) => {
	const serviceOrganizationId = await findServiceOrganizationId(serviceId);
	if (
		serviceOrganizationId === null ||
		serviceOrganizationId !== organizationId
	) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message:
				"You are not authorized to access this service or it does not exist",
		});
	}
};

export const checkServicePermissionAndAccess = async (
	ctx: PermissionCtx,
	serviceId: string,
	permissions: Permissions,
) => {
	const userId = ctx.user.id;
	const organizationId = ctx.session.activeOrganizationId;
	const memberRecord = await findMemberByUserId(userId, organizationId);
	await checkPermission(ctx, permissions);
	if (memberRecord.role !== "owner" && memberRecord.role !== "admin") {
		if (!memberRecord.accessedServices.includes(serviceId)) {
			throw new TRPCError({
				code: "UNAUTHORIZED",
				message: "You don't have access to this service",
			});
		}
	}
	// Runs for every role, including owner/admin, and after the member
	// allow-list check so the member-path error message is unchanged. An
	// `accessedServices` entry is not proof of organization membership either:
	// nothing validates the ids an admin assigns through
	// `user.assignPermissions`.
	await assertServiceInOrganization(serviceId, organizationId);
};

export const checkServiceAccess = async (
	ctx: PermissionCtx,
	serviceId: string,
	action: "create" | "read" | "delete" = "read",
) => {
	const userId = ctx.user.id;
	const organizationId = ctx.session.activeOrganizationId;
	const memberRecord = await findMemberByUserId(userId, organizationId);

	await checkPermission(ctx, { service: [action] });

	if (memberRecord.role !== "owner" && memberRecord.role !== "admin") {
		if (action === "create") {
			if (!memberRecord.accessedProjects.includes(serviceId)) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You don't have access to this project",
				});
			}
		} else {
			if (!memberRecord.accessedServices.includes(serviceId)) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You don't have access to this service",
				});
			}
		}
	}

	// Runs for every role, including owner/admin, and after the member
	// allow-list check so the member-path error messages are unchanged. On the
	// `create` action the second parameter is a *project* id (that is what the
	// member branch above compares against `accessedProjects`, and what every
	// call site passes), so it has to be scoped with the project resolver.
	if (action === "create") {
		await assertProjectInOrganization(serviceId, organizationId);
	} else {
		await assertServiceInOrganization(serviceId, organizationId);
	}
};

export const checkEnvironmentAccess = async (
	ctx: PermissionCtx,
	environmentId: string,
	action: "read" | "create" | "delete" = "read",
) => {
	const userId = ctx.user.id;
	const organizationId = ctx.session.activeOrganizationId;
	const memberRecord = await findMemberByUserId(userId, organizationId);

	await checkPermission(ctx, { environment: [action] });

	if (
		action !== "create" &&
		memberRecord.role !== "owner" &&
		memberRecord.role !== "admin"
	) {
		if (!memberRecord.accessedEnvironments.includes(environmentId)) {
			throw new TRPCError({
				code: "UNAUTHORIZED",
				message: "You don't have access to this environment",
			});
		}
	}

	// Runs for every role, including owner/admin, and after the member
	// allow-list check so the member-path error message is unchanged. The
	// second parameter is an environment id for every action (no call site uses
	// the `create` action, which only skips the member allow-list), so the
	// environment resolver scopes all of them.
	await assertEnvironmentInOrganization(environmentId, organizationId);
};

export const checkEnvironmentCreationPermission = async (
	ctx: PermissionCtx,
	projectId: string,
) => {
	const userId = ctx.user.id;
	const organizationId = ctx.session.activeOrganizationId;
	const memberRecord = await findMemberByUserId(userId, organizationId);

	await checkPermission(ctx, { environment: ["create"] });

	if (memberRecord.role !== "owner" && memberRecord.role !== "admin") {
		if (!memberRecord.accessedProjects.includes(projectId)) {
			throw new TRPCError({
				code: "UNAUTHORIZED",
				message: "You don't have access to this project",
			});
		}
	}

	// Runs for every role, including owner/admin, and after the member
	// allow-list check so the member-path error message is unchanged.
	await assertProjectInOrganization(projectId, organizationId);
};

export const checkEnvironmentDeletionPermission = async (
	ctx: PermissionCtx,
	projectId: string,
) => {
	const userId = ctx.user.id;
	const organizationId = ctx.session.activeOrganizationId;
	const memberRecord = await findMemberByUserId(userId, organizationId);

	await checkPermission(ctx, { environment: ["delete"] });

	if (memberRecord.role !== "owner" && memberRecord.role !== "admin") {
		if (!memberRecord.accessedProjects.includes(projectId)) {
			throw new TRPCError({
				code: "UNAUTHORIZED",
				message: "You don't have access to this project",
			});
		}
	}

	// Runs for every role, including owner/admin, and after the member
	// allow-list check so the member-path error message is unchanged.
	await assertProjectInOrganization(projectId, organizationId);
};

/**
 * Write side of the allow-lists the read-side checks above rely on.
 *
 * Every read-side helper treats an `accessedProjects` / `accessedEnvironments` /
 * `accessedServices` entry as "this id is in scope for this member", and the
 * organization assertions exist because an entry was never proof of
 * organization membership. These writers are the other half of that invariant:
 * an id only ever enters a member's allow-list after it has been resolved to
 * the caller's active organization, so a caller-supplied id from another
 * organization (or one that does not exist at all) fails closed instead of
 * being persisted.
 *
 * They are also idempotent: an id already present is left alone rather than
 * appended a second time, so repeated calls cannot grow the array unboundedly.
 */
export const addNewProject = async (ctx: PermissionCtx, projectId: string) => {
	const userId = ctx.user.id;
	const organizationId = ctx.session.activeOrganizationId;
	await assertProjectInOrganization(projectId, organizationId);
	const memberRecord = await findMemberByUserId(userId, organizationId);
	if (memberRecord.accessedProjects.includes(projectId)) {
		return;
	}
	await db
		.update(member)
		.set({
			accessedProjects: [...memberRecord.accessedProjects, projectId],
		})
		.where(
			and(
				eq(member.id, memberRecord.id),
				eq(member.organizationId, organizationId),
			),
		);
};

export const addNewEnvironment = async (
	ctx: PermissionCtx,
	environmentId: string,
) => {
	const userId = ctx.user.id;
	const organizationId = ctx.session.activeOrganizationId;
	await assertEnvironmentInOrganization(environmentId, organizationId);
	const memberRecord = await findMemberByUserId(userId, organizationId);
	if (memberRecord.accessedEnvironments.includes(environmentId)) {
		return;
	}
	await db
		.update(member)
		.set({
			accessedEnvironments: [
				...memberRecord.accessedEnvironments,
				environmentId,
			],
		})
		.where(
			and(
				eq(member.id, memberRecord.id),
				eq(member.organizationId, organizationId),
			),
		);
};

export const addNewService = async (ctx: PermissionCtx, serviceId: string) => {
	const userId = ctx.user.id;
	const organizationId = ctx.session.activeOrganizationId;
	await assertServiceInOrganization(serviceId, organizationId);
	const memberRecord = await findMemberByUserId(userId, organizationId);
	if (memberRecord.accessedServices.includes(serviceId)) {
		return;
	}
	await db
		.update(member)
		.set({
			accessedServices: [...memberRecord.accessedServices, serviceId],
		})
		.where(
			and(
				eq(member.id, memberRecord.id),
				eq(member.organizationId, organizationId),
			),
		);
};

export type DomainRestriction = { patterns: string[]; requireHttps: boolean };

export const DOMAIN_PATTERN_REGEX = /^\*\.([a-z0-9-]+\.)+[a-z0-9-]+$/;

export const getDomainRestriction = async (
	ctx: PermissionCtx,
): Promise<DomainRestriction | null> => {
	const { activeOrganizationId: organizationId } = ctx.session;
	const memberRecord = await findMemberByUserId(ctx.user.id, organizationId);
	if (Object.hasOwn(staticRoles, memberRecord.role)) return null;

	const rows = await db.query.organizationRole.findMany({
		where: and(
			eq(organizationRole.organizationId, organizationId),
			eq(organizationRole.role, memberRecord.role),
		),
		columns: { allowedDomains: true, requireHttps: true },
	});
	const patterns = [...new Set(rows.flatMap((r) => r.allowedDomains ?? []))];
	if (patterns.length === 0) return null;
	return { patterns, requireHttps: rows.some((r) => r.requireHttps) };
};

// Same semantics as a TLS wildcard: exactly one label in front of the suffix.
export const matchesDomainPattern = (host: string, pattern: string) => {
	const h = host.trim().toLowerCase();
	const suffix = pattern.slice(1);
	if (!h.endsWith(suffix)) return false;
	return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(h.slice(0, -suffix.length));
};

type DomainInput = {
	host: string;
	https?: boolean | null;
	path?: string | null;
};

// Paths are interpolated into the Traefik rule unescaped.
const isSafeRulePath = (path?: string | null) =>
	!path || /^(\/[^`\s$]*)?$/.test(path);

const domainViolation = (
	restriction: DomainRestriction,
	domain: DomainInput,
) => {
	if (!restriction.patterns.some((p) => matchesDomainPattern(domain.host, p))) {
		return `Your role can only use domains matching: ${restriction.patterns.join(", ")}`;
	}
	if (restriction.requireHttps && !domain.https) {
		return "Your role requires HTTPS on domains";
	}
	if (!isSafeRulePath(domain.path)) {
		return "Domain path cannot contain spaces, backticks or '$'";
	}
	return null;
};

export const previewViolation = (
	restriction: DomainRestriction,
	preview: {
		active: boolean | null;
		wildcard: string | null;
		https: boolean;
		path: string | null;
	},
) => {
	if (!preview.active) return null;
	const wildcard = (preview.wildcard || "*.sslip.io").toLowerCase();
	if (!restriction.patterns.includes(wildcard)) {
		return `Your role can only use preview wildcards: ${restriction.patterns.join(", ")}`;
	}
	if (restriction.requireHttps && !preview.https) {
		return "Your role requires HTTPS on domains";
	}
	if (!isSafeRulePath(preview.path)) {
		return "Preview path cannot contain spaces, backticks or '$'";
	}
	return null;
};

export const isDomainAllowed = (
	restriction: DomainRestriction | null,
	domain: DomainInput,
) => !restriction || domainViolation(restriction, domain) === null;

// Template domains have no HTTPS setting; roles that require it get Let's Encrypt.
export const templateDomainInput = <T extends { host?: string }>(
	domain: T,
	restriction: DomainRestriction | null,
) => {
	const https = !!restriction?.requireHttps;
	return {
		...domain,
		host: domain.host || "",
		https,
		certificateType: https ? ("letsencrypt" as const) : ("none" as const),
	};
};

export const assertDomainAllowed = (
	restriction: DomainRestriction | null,
	domain: DomainInput,
) => {
	if (!restriction) return;
	const message = domainViolation(restriction, domain);
	if (message) throw new TRPCError({ code: "FORBIDDEN", message });
};

const isTraefikLabel = (key: string) =>
	key.trim().toLowerCase().startsWith("traefik.");

// The swarm provider is enabled and services share dokploy-network, so a
// Host() label would publish any host without going through domains.
// Existing traefik labels (set by an admin) may be kept or removed, not changed.
export const assertNoTraefikLabels = async (
	ctx: PermissionCtx,
	labels: Record<string, string> | null | undefined,
	loadCurrent: () => Promise<{ labelsSwarm: Record<string, string> | null }>,
) => {
	const traefikKeys = Object.keys(labels ?? {}).filter(isTraefikLabel);
	if (traefikKeys.length === 0) return;
	if (!(await getDomainRestriction(ctx))) return;
	const current = (await loadCurrent()).labelsSwarm ?? {};
	if (traefikKeys.some((key) => current[key] !== labels?.[key])) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "Your role cannot set Traefik labels",
		});
	}
};

export const stripTraefikLabels = <T extends Record<string, string> | null>(
	labels: T,
): T =>
	labels &&
	(Object.fromEntries(
		Object.entries(labels).filter(([key]) => !isTraefikLabel(key)),
	) as T);

export const findMemberByUserId = async (
	userId: string,
	organizationId: string,
) => {
	const result = await db.query.member.findFirst({
		where: and(
			eq(member.userId, userId),
			eq(member.organizationId, organizationId),
		),
		with: {
			user: true,
		},
	});

	if (!result) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "Permission denied",
		});
	}
	return result;
};
