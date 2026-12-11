/**
 * YOU PROBABLY DON'T NEED TO EDIT THIS FILE, UNLESS:
 * 1. You want to modify request context (see Part 1).
 * 2. You want to create a new middleware or type of procedure (see Part 3).
 *
 * TL;DR - This is where all the tRPC server stuff is created and plugged in. The pieces you will
 * need to use are documented accordingly near the end.
 */

import { IS_CLOUD } from "@dokploy/server/constants";
// import { getServerAuthSession } from "@/server/auth";
import { db } from "@dokploy/server/db";
import { server as serverTable } from "@dokploy/server/db/schema";
import { hasValidLicense, isInstanceOwner } from "@dokploy/server/index";
import type { statements } from "@dokploy/server/lib/access-control";
import {
	emitAuditEvent,
	isAuditStreamEnabled,
	redactAuditValue,
	requestAuditFields,
} from "@dokploy/server/lib/audit-stream";
import { validateRequestDetailed } from "@dokploy/server/lib/auth";
import {
	checkPermission,
	resolvePermissions,
} from "@dokploy/server/services/permission";
import {
	isSensitiveActionAllowed,
	SENSITIVE_VERIFICATION_REQUIRED,
} from "@dokploy/server/services/sensitive-action";
import type { OpenApiMeta } from "@dokploy/trpc-openapi";
import { initTRPC, TRPCError } from "@trpc/server";
import type { CreateNextContextOptions } from "@trpc/server/adapters/next";
import type { Session, User } from "better-auth";
import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import superjson from "superjson";
import { ZodError } from "zod";
import { hasPlanAccess } from "@/server/utils/billing";
import {
	apiKeyRateLimitedMessage,
	logApiKeyRateLimited,
	setRetryAfter,
} from "./api-key-rate-limit";
import {
	classifyRemoteUnreachable,
	findTcpConnectFailure,
	mapAsyncIterableErrors,
	type RemoteEndpoint,
} from "./remote-unreachable";
import { shouldAuditProcedure } from "./utils/audit-filter";

type Resource = keyof typeof statements;
type ActionOf<R extends Resource> = (typeof statements)[R][number];

/**
 * 1. CONTEXT
 *
 * This section defines the "contexts" that are available in the backend API.
 *
 * These allow you to access things when processing a request, like the database, the session, etc.
 */

interface CreateContextOptions {
	user:
		| (User & {
				role: "member" | "admin" | "owner";
				ownerId: string;
				enableEnterpriseFeatures: boolean;
				isValidEnterpriseLicense: boolean;
		  })
		| null;
	session:
		| (Session & {
				activeOrganizationId: string;
				impersonatedBy?: string;
				apiKeyId?: string;
				oauthClientId?: string;
		  })
		| null;
	req: CreateNextContextOptions["req"];
	res: CreateNextContextOptions["res"];
}

/**
 * This helper generates the "internals" for a tRPC context. If you need to use it, you can export
 * it from here.
 *
 * Examples of things you may need it for:
 * - testing, so we don't have to mock Next.js' req/res
 * - tRPC's `createSSGHelpers`, where we don't have req/res
 *
 * @see https://create.t3.gg/en/usage/trpc#-serverapitrpcts
 */
const createInnerTRPCContext = (opts: CreateContextOptions) => {
	return {
		session: opts.session,
		db,
		req: opts.req,
		res: opts.res,
		user: opts.user,
	};
};

type RequestValidation = Awaited<ReturnType<typeof validateRequestDetailed>>;
type AuthenticatedRequest = Exclude<RequestValidation, { rateLimited: true }>;

/**
 * Builds the context from an already-authenticated request. REST entry points
 * authenticate once and hand the result here, so an `x-api-key` request spends
 * one rate-limit unit, not one per layer.
 */
export const createTRPCContextFromAuth = (
	opts: CreateNextContextOptions,
	{ session, user }: AuthenticatedRequest,
) => {
	const { req, res } = opts;
	return createInnerTRPCContext({
		req,
		res,
		// @ts-expect-error
		session: session
			? {
					...session,
					activeOrganizationId: session.activeOrganizationId || "",
				}
			: null,
		// @ts-expect-error
		user: user
			? {
					...user,
					email: user.email,
					role: user.role as "owner" | "member" | "admin",
					id: user.id,
					ownerId: user.ownerId,
				}
			: null,
	});
};

/**
 * This is the actual context you will use in your router. It will be used to process every request
 * that goes through your tRPC endpoint. A throttled API key becomes a
 * TOO_MANY_REQUESTS error (HTTP 429) with `Retry-After`, never a 401.
 *
 * @see https://trpc.io/docs/context
 */
export const createTRPCContext = async (opts: CreateNextContextOptions) => {
	const validation = await validateRequestDetailed(opts.req);
	if ("rateLimited" in validation) {
		logApiKeyRateLimited(opts.req, validation);
		setRetryAfter(opts.res, validation.retryAfterSeconds);
		throw new TRPCError({
			code: "TOO_MANY_REQUESTS",
			message: apiKeyRateLimitedMessage(
				validation.retryAfterSeconds,
				validation.reason,
			),
		});
	}
	return createTRPCContextFromAuth(opts, validation);
};

/**
 * 2. INITIALIZATION
 *
 * This is where the tRPC API is initialized, connecting the context and transformer. We also parse
 * ZodErrors so that you get type safety on the frontend if your procedure fails due to validation
 * errors on the backend.
 */

const t = initTRPC
	.meta<OpenApiMeta>()
	.context<typeof createTRPCContext>()
	.create({
		transformer: superjson,
		errorFormatter({ shape, error }) {
			return {
				...shape,
				data: {
					...shape.data,
					zodError:
						error.cause instanceof ZodError ? error.cause.flatten() : null,
				},
			};
		},
	});

/**
 * 3. ROUTER & PROCEDURE (THE IMPORTANT BIT)
 *
 * These are the pieces you use to build your tRPC API. You should import these a lot in the
 * "/src/server/api/routers" directory.
 */

/**
 * This is how you create new routers and sub-routers in your tRPC API.
 *
 * @see https://trpc.io/docs/router
 */
export const createTRPCRouter = t.router;

const auditedProcedure = t.procedure.use(
	async ({ ctx, path, type, getRawInput, next }) => {
		if (!isAuditStreamEnabled()) return next();
		const auditRequestId = nanoid();
		const startedAt = Date.now();
		const result = await next({ ctx: { auditRequestId } });
		const errorCode = result.ok ? undefined : result.error.code;
		if (shouldAuditProcedure(path, type, errorCode)) {
			// The procedure already ran; a logging failure must not turn it into a 500.
			try {
				const input = await getRawInput().catch(() => undefined);
				emitAuditEvent({
					source: "trpc",
					path,
					type,
					ok: result.ok,
					errorCode,
					durationMs: Date.now() - startedAt,
					requestId: auditRequestId,
					input: redactAuditValue(input),
					...requestAuditFields(ctx.req, ctx.session, ctx.user),
				});
			} catch (error) {
				console.error("[audit-stream] Failed to audit procedure:", error);
			}
		}
		return result;
	},
);

/**
 * Factory for building a server-side caller for a router. Primarily used in
 * tests to invoke procedures directly with a synthetic context.
 *
 * @see https://trpc.io/docs/server/server-side-calls
 */
export const createCallerFactory = t.createCallerFactory;

/**
 * Looks up whether a failed TCP connect went to a configured remote server's
 * SSH port (a non-default port such as 2222). Never throws: on any lookup
 * failure the original error is left to propagate untouched.
 */
const findConfiguredSshEndpoint = async (
	error: unknown,
): Promise<RemoteEndpoint | null> => {
	const failure = findTcpConnectFailure(error);
	if (!failure) return null;
	try {
		const row = await db.query.server.findFirst({
			columns: { serverId: true },
			where: and(
				eq(serverTable.ipAddress, failure.host),
				eq(serverTable.port, failure.port),
			),
		});
		return row ? { host: failure.host, port: failure.port } : null;
	} catch {
		return null;
	}
};

/**
 * Turns a failure caused by an unreachable remote server (host down, network
 * unreachable, SSH refused or timed out) into SERVICE_UNAVAILABLE with an
 * actionable message, or returns null when `error` is anything else. Only
 * unexpected failures are inspected: deliberate TRPCErrors (NOT_FOUND,
 * UNAUTHORIZED, ...) are never remapped.
 */
const toServiceUnavailable = async (
	path: string,
	error: unknown,
): Promise<TRPCError | null> => {
	if (error instanceof TRPCError && error.code !== "INTERNAL_SERVER_ERROR") {
		return null;
	}

	let unreachable = classifyRemoteUnreachable(error);
	if (!unreachable) {
		const endpoint = await findConfiguredSshEndpoint(error);
		if (endpoint) {
			unreachable = classifyRemoteUnreachable(error, {
				sshEndpoints: [endpoint],
			});
		}
	}
	if (!unreachable) return null;

	// No longer reaches Sentry, so keep one line in the logs for operators.
	console.warn(
		`[trpc] ${path}: remote server unreachable (${unreachable.host ?? "unknown host"}${
			unreachable.port ? `:${unreachable.port}` : ""
		}, ${unreachable.code})`,
	);

	return new TRPCError({
		code: "SERVICE_UNAVAILABLE",
		message: unreachable.message,
		cause: error instanceof TRPCError ? (error.cause ?? error) : error,
	});
};

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
	typeof value === "object" && value !== null && Symbol.asyncIterator in value;

/**
 * An unreachable remote server is an environment condition, not a Dokploy bug.
 * Without this the raw socket error (`connect EHOSTUNREACH 1.2.3.4:22`) escapes
 * as an INTERNAL_SERVER_ERROR, which is shown verbatim to the user and reported
 * to Sentry. Convert it to SERVICE_UNAVAILABLE with an actionable message.
 *
 * Applied to the base procedure, so every procedure inherits it.
 *
 * A subscription resolver returns its async iterable straight away, so a
 * failure while it is being iterated never shows up in `next()`'s result.
 * Async iterable (generator) subscriptions are wrapped so the same mapping
 * applies to errors thrown mid-stream. Wrapping is limited to subscriptions,
 * where the data is known to be a stream and not a plain object.
 *
 * Observable subscriptions are not mapped: none calls `emit.error` today (they
 * report failures through `emit.next`). A future route that does must handle
 * unreachable-server errors itself.
 */
export const remoteUnreachableMiddleware = t.middleware(
	async ({ path, type, next }) => {
		const result = await next();

		if (!result.ok) {
			if (result.error.code !== "INTERNAL_SERVER_ERROR") return result;
			const mapped = await toServiceUnavailable(path, result.error);
			if (mapped) throw mapped;
			return result;
		}

		if (type !== "subscription") return result;
		const mapStreamError = async (error: unknown) =>
			(await toServiceUnavailable(path, error)) ?? error;
		if (isAsyncIterable(result.data)) {
			return {
				...result,
				data: mapAsyncIterableErrors(result.data, mapStreamError),
			};
		}
		return result;
	},
);

/**
 * Base procedure. Every procedure below derives from it, so the middleware
 * above runs for all of them. The audit stream (upstream) wraps it, so an
 * audited failure records the mapped SERVICE_UNAVAILABLE code.
 */
const baseProcedure = auditedProcedure.use(remoteUnreachableMiddleware);

const ROUTERS_WITHOUT_PLAN = ["stripe.", "cloudServer.", "sensitiveAction."];

const PATHS_WITHOUT_PLAN = new Set([
	"user.get",
	"user.session",
	"user.getPermissions",
	"user.haveRootAccess",
	"user.hasPassword",
	"user.getInvitations",
	"user.update",
	"user.listSessions",
	"user.revokeSession",
	"user.listPasskeys",
	"user.requestAccountDeletionCode",
	"user.deleteAccount",
	"organization.all",
	"organization.one",
	"organization.active",
	"organization.setDefault",
	"whitelabeling.get",
	"whitelabeling.getPublic",
	"settings.isCloud",
	"settings.getDokployVersion",
	"settings.getPostHogConfig",
	"licenseKey.haveValidLicenseKey",
	"project.onboardingStatus",
	"project.saveOnboardingStep",
	"project.completeOnboarding",
	"server.count",
	"server.withSSHKey",
]);

// Cloud only: a no-op on self-hosted (the first check returns next()). Built
// on baseProcedure so the remote-unreachable mapping still covers every
// procedure.
const planProcedure = baseProcedure.use(async ({ ctx, path, next }) => {
	if (
		!IS_CLOUD ||
		!ctx.user?.ownerId ||
		!ctx.session?.activeOrganizationId ||
		PATHS_WITHOUT_PLAN.has(path) ||
		ROUTERS_WITHOUT_PLAN.some((router) => path.startsWith(router))
	) {
		return next();
	}
	if (
		!(await hasPlanAccess(ctx.user.ownerId, ctx.session.activeOrganizationId))
	) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "Subscribe to a plan in Settings → Billing to use Dokploy",
		});
	}
	return next();
});

/**
 * Public (unauthenticated) procedure
 *
 * This is the base piece you use to build new queries and mutations on your tRPC API. It does not
 * guarantee that a user querying is authorized, but you can still access user session data if they
 * are logged in.
 */
export const publicProcedure = baseProcedure;

/**
 * Protected (authenticated) procedure
 *
 * If you want a query or mutation to ONLY be accessible to logged in users, use this. It verifies
 * the session is valid and guarantees `ctx.session.user` is not null.
 *
 * @see https://trpc.io/docs/procedures
 */
export const protectedProcedure = planProcedure.use(({ ctx, next }) => {
	if (!ctx.session || !ctx.user) {
		throw new TRPCError({ code: "UNAUTHORIZED" });
	}
	return next({
		ctx: {
			// infers the `session` as non-nullable
			session: ctx.session,
			user: ctx.user,
			// session: { ...ctx.session, user: ctx.user },
		},
	});
});

export const cliProcedure = planProcedure.use(({ ctx, next }) => {
	if (
		!ctx.session ||
		!ctx.user ||
		(ctx.user.role !== "owner" && ctx.user.role !== "admin")
	) {
		throw new TRPCError({ code: "UNAUTHORIZED" });
	}
	return next({
		ctx: {
			// infers the `session` as non-nullable
			session: ctx.session,
			user: ctx.user,
			// session: { ...ctx.session, user: ctx.user },
		},
	});
});

export const adminProcedure = planProcedure.use(({ ctx, next }) => {
	if (
		!ctx.session ||
		!ctx.user ||
		(ctx.user.role !== "owner" && ctx.user.role !== "admin")
	) {
		throw new TRPCError({ code: "UNAUTHORIZED" });
	}
	return next({
		ctx: {
			// infers the `session` as non-nullable
			session: ctx.session,
			user: ctx.user,
			// session: { ...ctx.session, user: ctx.user },
		},
	});
});

export const ownerProcedure = adminProcedure.use(({ ctx, next }) => {
	if (ctx.user.role !== "owner") {
		throw new TRPCError({ code: "UNAUTHORIZED" });
	}
	return next();
});

/**
 * Requires admin/owner role AND enterprise enabled with a license key in DB.
 * Does NOT call the license server on every request; full validation (haveValidLicenseKey)
 * is used in the UI gate and when activating/validating keys.
 */
export const enterpriseProcedure = planProcedure.use(async ({ ctx, next }) => {
	if (
		!ctx.session ||
		!ctx.user ||
		(ctx.user.role !== "owner" && ctx.user.role !== "admin")
	) {
		throw new TRPCError({ code: "UNAUTHORIZED" });
	}

	const hasValidLicenseResult = await hasValidLicense(
		ctx.session.activeOrganizationId,
	);

	if (!hasValidLicenseResult) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "Valid enterprise license required",
		});
	}

	return next({
		ctx: {
			session: ctx.session,
			user: ctx.user,
		},
	});
});

export const selfHostedProcedure = protectedProcedure.use(({ next }) => {
	if (IS_CLOUD) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "This is not available on Dokploy Cloud",
		});
	}
	return next();
});

export const instanceOwnerProcedure = selfHostedProcedure.use(
	async ({ ctx, next }) => {
		if (!(await isInstanceOwner(ctx.user.id))) {
			throw new TRPCError({
				code: "FORBIDDEN",
				message: "Only the instance owner can do this",
			});
		}
		return next();
	},
);

export const requireSensitiveVerification = t.middleware(
	async ({ ctx, next }) => {
		const allowed = await isSensitiveActionAllowed({
			sessionId: ctx.session?.id,
			isApiKeyRequest: !!ctx.req?.headers?.["x-api-key"],
			delegatedOrganizationId: ctx.session?.oauthClientId
				? ctx.session.activeOrganizationId
				: undefined,
		});
		if (!allowed) {
			throw new TRPCError({
				code: "FORBIDDEN",
				message: SENSITIVE_VERIFICATION_REQUIRED,
			});
		}
		return next();
	},
);

/**
 * Permission-checked procedure factory.
 *
 * Verifies the caller has the required resource+action permission before the
 * handler runs. Works for all role types:
 * - owner / admin  → always granted (static roles, no license needed)
 * - member         → legacy boolean fields (no license needed)
 * - custom role    → enterprise license verified automatically inside resolveRole
 *
 * Usage:
 *   create: withPermission("project", "create")
 *     .input(...)
 *     .mutation(async ({ ctx, input }) => { ... })
 */
export const withPermission = <R extends Resource>(
	resource: R,
	action: ActionOf<R>,
) =>
	protectedProcedure.use(async ({ ctx, next }) => {
		await checkPermission(ctx, { [resource]: [action] } as any);
		return next();
	});

export const withAnyPermission = <R extends Resource>(
	resource: R,
	actions: ActionOf<R>[],
) =>
	protectedProcedure.use(async ({ ctx, next }) => {
		const permissions = await resolvePermissions(ctx);
		const resourcePerms = permissions[resource];

		if (resourcePerms) {
			for (const action of actions) {
				if ((resourcePerms as Record<string, boolean>)[action as string]) {
					return next();
				}
			}
		}

		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "Permission denied",
		});
	});
