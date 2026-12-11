import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { apiKey } from "@better-auth/api-key";
import { oauthProvider } from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import { scim } from "@better-auth/scim";
import { sso } from "@better-auth/sso";
import { TRPCError } from "@trpc/server";
import * as bcrypt from "bcrypt";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import {
	APIError,
	createAuthMiddleware,
	getSessionFromCtx,
	isAPIError,
} from "better-auth/api";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { admin, organization, twoFactor } from "better-auth/plugins";
import { and, desc, eq } from "drizzle-orm";
import {
	ACCOUNT_DEACTIVATED_MESSAGE,
	getRootAdminIds,
	IS_CLOUD,
} from "../constants";
import { db } from "../db";
import * as schema from "../db/schema";
import {
	assertOrganizationDeletable,
	getTrustedOrigins,
	getTrustedProviders,
	getUserByToken,
} from "../services/admin";
import {
	canonicalizeMcpResourceParam,
	DOKPLOY_MCP_SCOPE_IDS,
	ensureMcpResource,
	evaluateMcpAuthorizeGate,
	evaluateMcpRegisterBody,
	getMcpAccessTokenSeconds,
	getMcpRefreshGraceSeconds,
	getMcpRefreshTokenSeconds,
	isMcpAuthorizeMethodAllowed,
	isStaleRotatedRefreshToken,
	MCP_AUTHORIZE_PAGE_PATH,
	mcpResourceAliasHosts,
	normalizeMcpRegisterBody,
	resolveMcpOrigin,
} from "../services/mcp-oauth";
import { cleanupAfterMcpTokenGrant } from "../services/mcp-refresh-cleanup";
import { removeOrganizationNotifications } from "../services/notification-channels";
import { createAuditLog } from "../services/proprietary/audit-log";
import { resolveOrganizationDefaultRole } from "../services/proprietary/license-key";
import { scimOptions } from "../services/proprietary/scim";
import {
	isSensitiveActionAllowed,
	SENSITIVE_VERIFICATION_REQUIRED,
} from "../services/sensitive-action";
import {
	getWebServerSettings,
	updateWebServerSettings,
} from "../services/web-server-settings";
import {
	DISPOSABLE_EMAIL_MESSAGE,
	isDisposableEmail,
} from "../utils/disposable-email";
import {
	isWeakNewPassword,
	STRONG_PASSWORD_MESSAGE,
} from "../utils/password-validation";
import { getHubSpotUTK, submitToHubSpot } from "../utils/tracking/hubspot";
import { captureEvent, getPostHogSessionId } from "../utils/tracking/posthog";
import {
	sendEmail,
	sendVerificationEmail,
} from "../verification/send-verification-email";
import { getPublicIpWithFallback } from "../wss/utils";
import { ac, adminRole, memberRole, ownerRole } from "./access-control";
import {
	emitAuditEvent,
	isAuditStreamEnabled,
	redactAuditValue,
	requestNetworkFields,
} from "./audit-stream";
import { betterAuthSecret } from "./auth-secret";

// Number of days a login session stays valid (sliding window). Reads
// DOKPLOY_SESSION_DAYS, falling back to 30. Invalid or non-positive values
// fall back to the default so a bad env var can never lock everyone out.
const DEFAULT_SESSION_DAYS = 30;
const getSessionDays = () => {
	const raw = process.env.DOKPLOY_SESSION_DAYS;
	if (!raw) return DEFAULT_SESSION_DAYS;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SESSION_DAYS;
};

const resolveTrustedOrigins = async () => {
	try {
		if (IS_CLOUD) {
			return await getTrustedOrigins();
		}
		const [trustedOrigins, settings] = await Promise.all([
			getTrustedOrigins(),
			getWebServerSettings(),
		]);

		if (!settings) return [];

		const devOrigins =
			process.env.NODE_ENV === "development"
				? ["http://localhost:3000", "https://dev.dokploy.cloud"]
				: [];
		return [
			...(settings?.serverIp ? [`http://${settings?.serverIp}:3000`] : []),
			...(settings?.host ? [`https://${settings?.host}`] : []),
			...devOrigins,
			...trustedOrigins,
		];
	} catch (error) {
		console.error("Failed to resolve trusted origins:", error);
		return [];
	}
};

/** Token requests are form-encoded; normalize either body shape to a record. */
const readFormOrJsonBody = (rawBody: unknown): Record<string, unknown> => {
	if (rawBody instanceof FormData) {
		return Object.fromEntries(rawBody.entries()) as Record<string, unknown>;
	}
	if (rawBody instanceof URLSearchParams) {
		return Object.fromEntries(rawBody.entries());
	}
	return rawBody && typeof rawBody === "object"
		? (rawBody as Record<string, unknown>)
		: {};
};

/**
 * Prepares a `resource` parameter before the provider validates it: makes
 * sure the MCP endpoint of this instance is a known RFC 8707 resource, and
 * maps the variants clients send for it (trailing slash, another host name of
 * this instance, http) to the advertised identifier. Returns the value to use.
 * A failure is logged and the value is left to the provider, which then
 * answers `invalid_target`.
 */
const prepareMcpResourceParam = async (
	headers: Headers | undefined,
	value: unknown,
): Promise<unknown> => {
	try {
		const incoming = Object.fromEntries(headers?.entries() ?? []);
		const origin = await resolveMcpOrigin(incoming);
		if (!origin) return value;
		await ensureMcpResource(origin);
		return canonicalizeMcpResourceParam(
			value,
			origin,
			await mcpResourceAliasHosts(),
		);
	} catch (error) {
		console.error("[mcp] failed to register the MCP resource", error);
		return value;
	}
};

const sameParam = (left: unknown, right: unknown) =>
	JSON.stringify(left) === JSON.stringify(right);

/**
 * Client secrets of confidential OAuth clients. Opaque access tokens (see
 * `disableJwtPlugin` below) make the provider sign confidential clients' ID
 * tokens with their secret, so secrets are stored encrypted, not hashed.
 * Clients migrated from better-auth 1.6, which stored secrets in plaintext,
 * carry the legacy prefix (migration 0211) and keep verifying.
 */
export const LEGACY_PLAINTEXT_CLIENT_SECRET_PREFIX = "dokploy-legacy-plain:";
const oauthClientSecretStorage = {
	encrypt: (clientSecret: string) =>
		symmetricEncrypt({ key: betterAuthSecret, data: clientSecret }),
	decrypt: async (storedSecret: string) =>
		storedSecret.startsWith(LEGACY_PLAINTEXT_CLIENT_SECRET_PREFIX)
			? storedSecret.slice(LEGACY_PLAINTEXT_CLIENT_SECRET_PREFIX.length)
			: symmetricDecrypt({ key: betterAuthSecret, data: storedSecret }),
};

const rewriteToCanonicalOrigin = async (url: string): Promise<string> => {
	try {
		const configured = process.env.BETTER_AUTH_URL;
		let origin: string | null = configured ?? null;
		if (!origin) {
			const settings = await getWebServerSettings();
			origin = settings?.host
				? `${settings.https ? "https" : "http"}://${settings.host}`
				: settings?.serverIp
					? `http://${settings.serverIp}:3000`
					: null;
		}
		if (!origin) return url;
		const target = new URL(url);
		const canonical = new URL(origin);
		target.protocol = canonical.protocol;
		target.host = canonical.host;
		return target.toString();
	} catch {
		return url;
	}
};

const recordSessionActivity = async (session: {
	userId: string;
	impersonatedBy?: string | null;
}) => {
	if (session.impersonatedBy) return;
	try {
		await db
			.update(schema.user)
			.set({ lastSessionAt: new Date() })
			.where(eq(schema.user.id, session.userId));
	} catch (error) {
		console.error("Failed to record session activity:", error);
	}
};

const SENSITIVE_AUTH_PATHS = [
	"/organization/remove-member",
	"/organization/cancel-invitation",
	"/organization/leave",
	"/organization/create-role",
	"/organization/update-role",
	"/organization/delete-role",
	"/api-key/delete",
	"/sso/update-provider",
	"/sso/delete-provider",
	"/passkey/generate-register-options",
	"/passkey/verify-registration",
	"/passkey/delete-passkey",
	"/link-social",
	"/unlink-account",
	"/two-factor/enable",
	"/two-factor/disable",
	"/two-factor/get-totp-uri",
	"/two-factor/generate-backup-codes",
	"/change-password",
];

// Read-only, or only lowers privilege (an impersonated session can never pass the check).
const UNGUARDED_ADMIN_PATHS = [
	"/admin/list-users",
	"/admin/stop-impersonating",
];

const SENSITIVE_AUTH_GET_PATHS = [
	"/callback/",
	"/oauth2/callback",
	"/sso/callback",
	"/verify-email",
	"/admin/",
	"/api-key/",
	"/list-sessions",
	"/two-factor/",
];

type AuthHookContext = Parameters<typeof getSessionFromCtx>[0];

// Only HTTP calls: server-side auth.api calls (getSession, verifyApiKey) have no request.
const auditAuthRequest = async (ctx: AuthHookContext, outcome: unknown) => {
	const method = ctx.request?.method;
	if (!isAuditStreamEnabled() || !method) return;
	if (
		method === "GET" &&
		!SENSITIVE_AUTH_GET_PATHS.some((path) => ctx.path.startsWith(path))
	) {
		return;
	}
	const error = isAPIError(outcome) ? outcome : undefined;
	// OAuth/SSO callbacks redirect on both outcomes; a failure carries ?error= in the Location.
	const location = error?.headers
		? new Headers(error.headers).get("location")
		: null;
	const redirectError = location
		? new URL(location, "http://localhost").searchParams.get("error")
		: null;
	const ok = (!error || error.statusCode < 400) && !redirectError;
	// Before hooks run ahead of sessionMiddleware, so a rejection there has no session yet.
	const actor =
		ctx.context.newSession ??
		ctx.context.session ??
		(error ? await getSessionFromCtx(ctx).catch(() => null) : null);
	emitAuditEvent({
		source: "auth",
		path: ctx.path,
		type: method,
		ok,
		errorCode: ok
			? undefined
			: (redirectError ?? String(error?.statusCode ?? "")),
		userId: actor?.user.id ?? null,
		userEmail: actor?.user.email ?? null,
		userRole: actor?.user.role ?? null,
		organizationId: actor?.session.activeOrganizationId ?? null,
		sessionId: actor?.session.id ?? null,
		impersonatedBy: actor?.session.impersonatedBy ?? null,
		authMethod: actor ? "session" : "anonymous",
		input: redactAuditValue({ body: ctx.body, query: ctx.query }),
		...requestNetworkFields(ctx.request?.headers),
	});
};

// A before-hook rejection skips the after hook, so it is audited on the way out.
// The hook's return value is passed through: the fork's MCP OAuth gates rewrite
// the request with `{ context: { body | query } }`.
const auditRejections =
	<T>(hook: (ctx: AuthHookContext) => Promise<T>) =>
	async (ctx: AuthHookContext): Promise<T> => {
		try {
			return await hook(ctx);
		} catch (error) {
			if (isAPIError(error)) await auditAuthRequest(ctx, error);
			throw error;
		}
	};

const createBetterAuth = () =>
	betterAuth({
		database: drizzleAdapter(db, {
			provider: "pg",
			schema: schema,
			// The 1.7 SCIM plugin refuses to start without native interactive
			// transactions. Core runs database `after` hooks once the
			// transaction commits (see `session.create.after` below).
			transaction: true,
		}),
		disabledPaths: [
			"/sso/register",
			"/organization/create",
			"/organization/update",
			"/organization/delete",
			// The fork serves OAuth discovery from /api/mcp-oauth/* (see
			// services/mcp-oauth.ts), pointing at its own consent page.
			"/.well-known/oauth-authorization-server",
			"/.well-known/openid-configuration",
			"/.well-known/oauth-protected-resource",
			// MCP clients are approved only on the fork's consent page, which
			// records the consent row the provider's authorize endpoint checks.
			// The provider's own consent/continue flow, client CRUD, consent
			// CRUD, resource admin and OIDC session endpoints are not part of
			// that flow and stay closed.
			"/oauth2/consent",
			"/oauth2/continue",
			"/oauth2/create-client",
			"/oauth2/get-client",
			"/oauth2/get-clients",
			"/oauth2/public-client",
			"/oauth2/public-client-prelogin",
			"/oauth2/update-client",
			"/oauth2/delete-client",
			"/oauth2/client/rotate-secret",
			"/oauth2/client/rotate-keys",
			"/oauth2/get-consent",
			"/oauth2/get-consents",
			"/oauth2/update-consent",
			"/oauth2/delete-consent",
			"/oauth2/end-session",
			"/oauth2/end-session/confirm",
			"/oauth2/userinfo",
			// Not advertised in discovery. The provider's revoke answers a
			// rotated refresh token by deleting every token of the (client,
			// user) pair, which would log out all sessions sharing the grant
			// (#214); Settings revokes through `revokeMcpAuthorization`.
			// Introspection is not used: the MCP endpoint looks tokens up itself.
			"/oauth2/revoke",
			"/oauth2/introspect",
			"/admin/oauth2/create-client",
			"/admin/oauth2/update-client",
			"/admin/oauth2/resources",
			"/organization/update-member-role",
			"/organization/invite-member",
			// Only check membership and return invitation ids, which are sign-up tokens.
			"/organization/list-invitations",
			"/organization/get-full-organization",
			"/api-key/create",
			"/api-key/update",
			"/scim/generate-token",
			"/scim/list-provider-connections",
			"/scim/get-provider-connection",
			"/scim/delete-provider-connection",
			// Let Cloud root admins take over an account without the user's consent.
			"/admin/set-user-password",
			"/admin/update-user",
			"/admin/create-user",
			"/admin/list-user-sessions",
			...(!IS_CLOUD
				? [
						"/verify-email",
						"/organization/update-member-role",
						"/organization/invite-member",
					]
				: []),
		],
		secret: betterAuthSecret,
		onAPIError: {
			errorURL: "/",
		},
		...(!IS_CLOUD
			? {
					advanced: {
						useSecureCookies: false,
						defaultCookieAttributes: {
							sameSite: "lax",
							secure: false,
							httpOnly: true,
							path: "/",
						},
					},
				}
			: {
					advanced: {
						ipAddress: {
							// Traefik rewrites X-Forwarded-For to the Swarm ingress IP; Cloudflare's header survives.
							ipAddressHeaders: ["cf-connecting-ip", "x-forwarded-for"],
						},
					},
				}),

		account: {
			accountLinking: {
				enabled: true,
				async trustedProviders() {
					const fromDb = await getTrustedProviders();
					return ["github", "google", ...fromDb];
				},
				allowDifferentEmails: true,
			},
		},
		appName: "Dokploy",
		socialProviders: {
			github: {
				clientId: process.env.GITHUB_CLIENT_ID as string,
				clientSecret: process.env.GITHUB_CLIENT_SECRET as string,
			},
			google: {
				clientId: process.env.GOOGLE_CLIENT_ID as string,
				clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
			},
		},
		logger: {
			disabled: process.env.NODE_ENV === "production",
		},
		trustedOrigins: resolveTrustedOrigins,
		hooks: {
			before: createAuthMiddleware(
				auditRejections(async (ctx) => {
					ctx.context.trustedOrigins = [
						...(ctx.context.baseURL
							? [new URL(ctx.context.baseURL).origin]
							: []),
						...(await resolveTrustedOrigins()),
					].filter(Boolean);

					if (
						SENSITIVE_AUTH_PATHS.includes(ctx.path) ||
						(ctx.path.startsWith("/admin/") &&
							!UNGUARDED_ADMIN_PATHS.includes(ctx.path))
					) {
						const current = await getSessionFromCtx(ctx);
						// Calls without a cookie come from server-side auth.api.* usage, already guarded by tRPC.
						if (
							current &&
							!(await isSensitiveActionAllowed({
								sessionId: current.session.id,
								// better-auth authenticates these routes by cookie only, so an x-api-key header must not exempt them.
								isApiKeyRequest: false,
							}))
						) {
							throw new APIError("FORBIDDEN", {
								message: SENSITIVE_VERIFICATION_REQUIRED,
							});
						}
					}

					if (ctx.path === "/admin/remove-user") {
						throw new APIError("FORBIDDEN", {
							message: "Use the account deletion flow to remove users",
						});
					}

					if (ctx.path === "/admin/impersonate-user") {
						const targetUserId = (ctx.body as { userId?: string } | undefined)
							?.userId;
						const target = targetUserId
							? await db.query.user.findFirst({
									where: eq(schema.user.id, targetUserId),
									columns: { allowImpersonation: true },
								})
							: undefined;
						if (!target?.allowImpersonation) {
							throw new APIError("FORBIDDEN", {
								message: "This user has not allowed impersonation",
							});
						}
					}

					if (ctx.path === "/two-factor/enable") {
						const session = await getSessionFromCtx(ctx);
						if (session && !session.user.twoFactorEnabled) {
							await db
								.update(schema.twoFactor)
								.set({ verified: false })
								.where(
									and(
										eq(schema.twoFactor.userId, session.user.id),
										eq(schema.twoFactor.verified, true),
									),
								);
						}
					}

					const isBlockedAuthPath =
						ctx.path.startsWith("/sign-in/email") ||
						ctx.path.startsWith("/sign-in/social") ||
						// Linking a social account would add a login method that
						// bypasses SSO as soon as enforcement is turned off.
						ctx.path.startsWith("/link-social") ||
						ctx.path.startsWith("/sign-in/passkey") ||
						ctx.path.startsWith("/sign-up/email") ||
						ctx.path.startsWith("/passkey/verify-authentication") ||
						ctx.path.startsWith("/passkey/generate-authenticate-options");

					if (!IS_CLOUD && isBlockedAuthPath) {
						const settings = await getWebServerSettings();
						if (settings?.enforceSSO) {
							throw new APIError("FORBIDDEN", {
								message:
									"SSO is enforced. Direct password, social, and passkey sign-in are disabled.",
							});
						}
					}

					if (isWeakNewPassword(ctx.path, ctx.body)) {
						throw new APIError("BAD_REQUEST", {
							message: STRONG_PASSWORD_MESSAGE,
						});
					}

					// OAuth resource administration is not part of the MCP flow.
					// `disabledPaths` matches exact paths only, so the parameterized
					// admin routes are closed here.
					if (ctx.path.startsWith("/admin/oauth2/")) {
						throw new APIError("NOT_FOUND");
					}

					// Dynamic client registration is anonymous: only loopback-http or
					// https redirect targets may receive authorization codes.
					if (ctx.path === "/oauth2/register") {
						const decision = evaluateMcpRegisterBody(ctx.body);
						if (!decision.ok) {
							throw new APIError("BAD_REQUEST", {
								error: decision.error,
								error_description: decision.error_description,
							});
						}
						const normalized = normalizeMcpRegisterBody(ctx.body);
						if (normalized) {
							return { context: { body: normalized } };
						}
					}

					// The fork's consent page is the only way to approve a client.
					// Require the proof it mints, and never let an anonymous request
					// reach the provider (it would start its own login flow, which
					// bypasses the consent page after sign-in).
					if (ctx.path === "/oauth2/authorize") {
						// A POST would make the provider read its parameters from the
						// body, which the proof (checked on the query) never covered.
						if (
							!isMcpAuthorizeMethodAllowed(
								ctx.request?.method ?? (ctx.body ? "POST" : "GET"),
							)
						) {
							throw new APIError("METHOD_NOT_ALLOWED", {
								error: "invalid_request",
								error_description: "authorization requests must use GET",
							});
						}
						const query = (ctx.query ?? {}) as Record<string, unknown>;
						const session = await getSessionFromCtx(ctx);
						const decision = evaluateMcpAuthorizeGate({
							query,
							userId: session?.user.id ?? null,
						});
						if (decision.action === "redirect") {
							throw ctx.redirect(decision.location);
						}
						if (decision.action === "reject") {
							throw new APIError("BAD_REQUEST", {
								error: decision.error,
								error_description: decision.error_description,
							});
						}
						if (query.resource !== undefined) {
							const resource = await prepareMcpResourceParam(
								ctx.headers,
								query.resource,
							);
							if (!sameParam(resource, query.resource)) {
								return { context: { query: { ...query, resource } } };
							}
						}
					}

					if (ctx.path === "/oauth2/token") {
						const body = readFormOrJsonBody(ctx.body);
						if (
							body.grant_type === "refresh_token" &&
							typeof body.refresh_token === "string" &&
							(await isStaleRotatedRefreshToken(body.refresh_token))
						) {
							throw new APIError("BAD_REQUEST", {
								error: "invalid_grant",
								error_description: "invalid refresh token",
							});
						}
						if (body.resource !== undefined) {
							const resource = await prepareMcpResourceParam(
								ctx.headers,
								body.resource,
							);
							if (!sameParam(resource, body.resource)) {
								return { context: { body: { ...body, resource } } };
							}
						}
					}
				}),
			),
			after: createAuthMiddleware(async (ctx) => {
				// A refresh leaves the access token it replaced valid until it
				// expires; clamp it to the rotation grace window (see
				// mcp-refresh-cleanup).
				if (ctx.path === "/oauth2/token") {
					await cleanupAfterMcpTokenGrant(
						readFormOrJsonBody(ctx.body),
						ctx.context.returned,
					);
				}
				await auditAuthRequest(ctx, ctx.context.returned);
			}),
		},
		emailVerification: {
			sendOnSignUp: true,
			autoSignInAfterVerification: true,
			sendOnSignIn: true,
			sendVerificationEmail: async ({ user, url }) => {
				if (IS_CLOUD) {
					await sendVerificationEmail({
						userName: user.name || "User",
						email: user.email,
						verificationUrl: await rewriteToCanonicalOrigin(url),
					});
				}
			},
		},
		emailAndPassword: {
			enabled: true,
			autoSignIn: !IS_CLOUD,
			requireEmailVerification:
				IS_CLOUD && process.env.NODE_ENV === "production",
			password: {
				async hash(password) {
					return bcrypt.hashSync(password, 10);
				},
				async verify({ hash, password }) {
					return bcrypt.compareSync(password, hash);
				},
			},
			sendResetPassword: async ({ user, url }) => {
				const safeUrl = await rewriteToCanonicalOrigin(url);
				await sendEmail({
					email: user.email,
					subject: "Reset your password",
					text: `
				<p>Click the link to reset your password: <a href="${safeUrl}">Reset Password</a></p>
				`,
				});
			},
		},
		databaseHooks: {
			user: {
				create: {
					before: async (_user, context) => {
						if (context?.path?.includes("/scim")) {
							return { data: { emailVerified: true } };
						}
						if (IS_CLOUD && (await isDisposableEmail(_user.email))) {
							throw new APIError("BAD_REQUEST", {
								message: DISPOSABLE_EMAIL_MESSAGE,
							});
						}
						if (!IS_CLOUD) {
							const xDokployToken =
								context?.request?.headers?.get("x-dokploy-token");
							if (xDokployToken) {
								let invitation: Awaited<ReturnType<typeof getUserByToken>>;
								try {
									invitation = await getUserByToken(xDokployToken);
								} catch {
									throw new APIError("BAD_REQUEST", {
										message: "Invalid invitation token",
									});
								}
								if (invitation.isExpired) {
									throw new APIError("BAD_REQUEST", {
										message: "Invitation has expired",
									});
								}
								if (invitation.status !== "pending") {
									throw new APIError("BAD_REQUEST", {
										message: "Invitation has already been used",
									});
								}
								if (
									_user.email.toLowerCase().trim() !==
									invitation.email.toLowerCase().trim()
								) {
									throw new APIError("BAD_REQUEST", {
										message: "Email does not match invitation",
									});
								}
							} else {
								const isSSORequest = context?.path?.includes("/sso");
								if (isSSORequest) {
									return;
								}
								const isAdminPresent = await db.query.member.findFirst({
									where: eq(schema.member.role, "owner"),
								});
								if (isAdminPresent) {
									throw new APIError("BAD_REQUEST", {
										message: "Admin is already created",
									});
								}
							}
						}
					},
					after: async (user, context) => {
						const isSSORequest = context?.path?.includes("/sso");
						const isSCIMRequest = context?.path?.includes("/scim");
						const isAdminPresent = await db.query.member.findFirst({
							where: eq(schema.member.role, "owner"),
						});

						if (!IS_CLOUD && !isAdminPresent) {
							await updateWebServerSettings({
								serverIp: await getPublicIpWithFallback(),
								instanceOwnerId: user.id,
							});
						}

						if (IS_CLOUD) {
							try {
								const hutk = getHubSpotUTK(
									context?.request?.headers?.get("cookie") || undefined,
								);
								// Cast to include additional fields
								const userWithFields = user as typeof user & {
									lastName?: string;
								};
								const hubspotSuccess = await submitToHubSpot(
									{
										email: user.email,
										firstName: user.name || "", // name is mapped to firstName column
										lastName: userWithFields.lastName || "",
									},
									hutk,
								);
								if (!hubspotSuccess) {
									console.error("Failed to submit to HubSpot");
								}
							} catch (error) {
								console.error("Error submitting to HubSpot", error);
							}
						}

						// SCIM-provisioned users join their organization through the
						// SCIM projection (services/proprietary/scim.ts), never through
						// the first-admin or SSO paths below.
						if (isSCIMRequest) {
							return;
						}

						if (IS_CLOUD || !isAdminPresent) {
							const createdOrganization = await db.transaction(async (tx) => {
								const organization = await tx
									.insert(schema.organization)
									.values({
										name: "My Organization",
										ownerId: user.id,
										createdAt: new Date(),
									})
									.returning()
									.then((res) => res[0]);

								await tx.insert(schema.member).values({
									userId: user.id,
									organizationId: organization?.id || "",
									role: "owner",
									createdAt: new Date(),
									isDefault: true, // Mark first organization as default
								});

								return organization;
							});

							if (IS_CLOUD) {
								void captureEvent({
									distinctId: user.id,
									event: "user_signed_up",
									organizationId: createdOrganization?.id,
									sessionId: getPostHogSessionId(context?.request?.headers),
									properties: {
										method: context?.path,
										$set: { email: user.email, name: user.name },
										$set_once: { signed_up_at: new Date().toISOString() },
									},
								});
							}
						} else if (isSSORequest) {
							const providerId = context?.params?.providerId;
							if (!providerId) {
								throw new APIError("BAD_REQUEST", {
									message: "Provider ID is required",
								});
							}
							const provider = await db.query.ssoProvider.findFirst({
								where: eq(schema.ssoProvider.providerId, providerId),
							});

							if (!provider) {
								throw new APIError("BAD_REQUEST", {
									message: "Provider not found",
								});
							}
							const defaultRole = provider.organizationId
								? await resolveOrganizationDefaultRole(provider.organizationId)
								: "member";
							await db.insert(schema.member).values({
								userId: user.id,
								organizationId: provider?.organizationId || "",
								role: defaultRole,
								createdAt: new Date(),
								isDefault: true,
							});
						}
					},
				},
			},
			session: {
				create: {
					before: async (session) => {
						if (IS_CLOUD) {
							const dbUser = await db.query.user.findFirst({
								where: eq(schema.user.id, session.userId),
								columns: { deactivatedAt: true },
							});
							if (dbUser?.deactivatedAt) {
								throw new APIError("FORBIDDEN", {
									message: ACCOUNT_DEACTIVATED_MESSAGE,
									code: "ACCOUNT_DEACTIVATED",
								});
							}
							await recordSessionActivity(session);
						}
						// Find the default organization for this user
						// Priority: 1) isDefault=true, 2) most recently created
						const member = await db.query.member.findFirst({
							where: eq(schema.member.userId, session.userId),
							orderBy: [
								desc(schema.member.isDefault),
								desc(schema.member.createdAt),
							],
							with: {
								organization: true,
							},
						});

						return {
							data: {
								...session,
								activeOrganizationId: member?.organization?.id,
							},
						};
					},
					after: async (session) => {
						let orgId = (
							session as typeof session & { activeOrganizationId?: string }
						).activeOrganizationId;
						if (!orgId) {
							// With adapter transactions, a sign-up creates the session
							// inside the transaction while `user.create.after` (which
							// creates the first organization and membership) only runs
							// after it commits, so `create.before` found no membership.
							// This hook is queued after that one; finish the job here.
							const defaultMember = await db.query.member.findFirst({
								where: eq(schema.member.userId, session.userId),
								orderBy: [
									desc(schema.member.isDefault),
									desc(schema.member.createdAt),
								],
								columns: { organizationId: true },
							});
							if (!defaultMember) return;
							orgId = defaultMember.organizationId;
							await db
								.update(schema.session)
								.set({ activeOrganizationId: orgId })
								.where(eq(schema.session.id, session.id));
						}
						const memberRecord = await db.query.member.findFirst({
							where: and(
								eq(schema.member.userId, session.userId),
								eq(schema.member.organizationId, orgId),
							),
							with: { user: true },
						});
						if (!memberRecord) return;
						await createAuditLog({
							organizationId: orgId,
							userId: session.userId,
							userEmail: memberRecord.user.email,
							userRole: memberRecord.role,
							action: "login",
							resourceType: "session",
						});
					},
				},
				update: {
					after: async (session) => {
						// Session rows can be deleted without hooks (revoke, password change), so record activity while they are used.
						if (IS_CLOUD && session) await recordSessionActivity(session);
					},
				},
				delete: {
					after: async (session) => {
						const orgId = (
							session as typeof session & { activeOrganizationId?: string }
						).activeOrganizationId;
						if (!orgId) return;
						const memberRecord = await db.query.member.findFirst({
							where: and(
								eq(schema.member.userId, session.userId),
								eq(schema.member.organizationId, orgId),
							),
							with: { user: true },
						});
						if (!memberRecord) return;
						await createAuditLog({
							organizationId: orgId,
							userId: session.userId,
							userEmail: memberRecord.user.email,
							userRole: memberRecord.role,
							action: "logout",
							resourceType: "session",
						});
					},
				},
			},
		},
		session: {
			// Sliding session lifetime, in days. Defaults to 30 (upstream ships 3,
			// which logs infrequent users out too aggressively for a dashboard).
			// Override per-install with DOKPLOY_SESSION_DAYS.
			expiresIn: 60 * 60 * 24 * getSessionDays(),
			// Refresh the sliding expiry at most once a day of use.
			updateAge: 60 * 60 * 24,
		},
		user: {
			modelName: "user",
			fields: {
				name: "firstName", // Map better-auth's default 'name' field to 'firstName' column
			},
			additionalFields: {
				role: {
					type: "string",
					// required: true,
					input: false,
				},
				// `ownerId` is not a user column: validateRequest derives it per
				// request from the active organization. It cannot be declared
				// here, since 1.7 rejects declared fields that have no column in
				// the Drizzle schema.
				allowImpersonation: {
					fieldName: "allowImpersonation",
					type: "boolean",
					defaultValue: false,
				},
				lastName: {
					type: "string",
					required: false,
					input: true,
					defaultValue: "",
				},
				enableEnterpriseFeatures: {
					type: "boolean",
					required: false,
					input: false,
				},
				isValidEnterpriseLicense: {
					type: "boolean",
					required: false,
					input: false,
				},
			},
		},
		plugins: [
			// Rate limit semantics (@better-auth/api-key 1.7, `evaluateRateLimit`):
			// each key carries its own `rateLimitMax` / `rateLimitTimeWindow` (ms),
			// the plugin-level `rateLimit.{timeWindow,maxRequests}` are only the
			// defaults for keys created without them. The window is anchored on the
			// key's `lastRequest`, and every admitted request moves `lastRequest`
			// to now, so the window slides: a key polled more often than once per
			// window never gets its counter reset, and any steady poller
			// eventually reaches `rateLimitMax`. The plugin offers no fixed-window
			// option, so the fork cannot change that here. That is why the CI
			// deploy keys (gha-*) carry a raised `rateLimitMax` (120 -> 1200 per
			// window), and why a throttled key answers 429 + Retry-After
			// (verifyApiKeyDetailed) instead of looking like an invalid key.
			apiKey({
				enableMetadata: true,
				references: "user",
			}),
			// IdP-initiated SAML stays off (the 1.7 default): every SAML login
			// must answer a request this instance issued.
			sso({ trustEmailVerified: true }),
			// Organization-scoped SCIM connections (services/proprietary/scim.ts).
			scim(scimOptions()),
			twoFactor(),
			passkey(),
			// Remote MCP endpoint OAuth server (see docs/superpowers/specs/2026-09-04-remote-mcp-oauth-design.md).
			// `@better-auth/mcp`'s `mcp()` preset is not used: it needs one static
			// HTTPS resource URL at boot, while Dokploy learns its public origin
			// per request and also runs on plain-http installs. The preset is a
			// thin wrapper over this provider; the fork serves discovery itself
			// (apps/dokploy/pages/api/mcp-oauth/*) and registers the MCP resource
			// on demand (`ensureMcpResource`).
			oauthProvider({
				loginPage: MCP_AUTHORIZE_PAGE_PATH,
				consentPage: MCP_AUTHORIZE_PAGE_PATH,
				scopes: ["openid", "offline_access", ...DOKPLOY_MCP_SCOPE_IDS],
				grantTypes: ["authorization_code", "refresh_token"],
				accessTokenExpiresIn: getMcpAccessTokenSeconds(),
				refreshTokenExpiresIn: getMcpRefreshTokenSeconds(),
				refreshTokenReuseInterval: getMcpRefreshGraceSeconds(),
				// Opaque, database-backed access tokens: the MCP endpoint looks
				// them up itself, and revoking a grant in Settings takes effect on
				// the next request instead of when a JWT expires.
				disableJwtPlugin: true,
				storeTokens: "hashed",
				storeClientSecret: oauthClientSecretStorage,
				// Claude Code and other MCP clients register themselves. The
				// register gate in `hooks.before` restricts redirect targets.
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				// The single MCP resource is implicitly available to every client.
				enforcePerClientResources: false,
				// A fleet of MCP sessions on one machine shares an IP and can
				// refresh at the same moment; the provider defaults (20 token
				// requests a minute) would answer some of them 429.
				rateLimit: {
					token: { window: 60, max: 600 },
					authorize: { window: 60, max: 120 },
					register: { window: 60, max: 30 },
				},
			}),
			organization({
				ac,
				roles: {
					owner: ownerRole,
					admin: adminRole,
					member: memberRole,
				},
				dynamicAccessControl: {
					enabled: true,
					maximumRolesPerOrganization: 10,
				},
				organizationHooks: {
					// The plugin's own delete endpoint: once the notification rows
					// cascade away with the organization, nothing points at their
					// provider rows (API keys, webhooks) any more. Currently
					// unreachable ("/organization/delete" is in disabledPaths; the
					// organization router and services/admin.ts do this cleanup), so
					// this is defense-in-depth only. The root organization is
					// refused here too.
					beforeDeleteOrganization: async ({ organization: deleted }) => {
						await assertOrganizationDeletable(deleted.id).catch((error) => {
							if (error instanceof TRPCError && error.code === "FORBIDDEN") {
								throw new APIError("FORBIDDEN", { message: error.message });
							}
							throw error;
						});
						await removeOrganizationNotifications(deleted.id);
					},
				},
				// Dokploy creates organizations itself (the plugin's create
				// endpoint is disabled) and stores their owner. Declaring the
				// column satisfies the 1.7 schema check, which rejects NOT NULL
				// columns the plugin does not know about.
				// `member.isDefault` is declared so SCIM provisioning, which writes
				// through the adapter inside its transaction, can set it (see
				// services/proprietary/scim.ts).
				schema: {
					organization: {
						additionalFields: {
							ownerId: { type: "string", required: false, input: false },
						},
					},
					member: {
						additionalFields: {
							isDefault: {
								type: "boolean",
								required: false,
								input: false,
								defaultValue: false,
							},
						},
					},
				},
			}),
			admin(
				IS_CLOUD
					? {
							adminUserIds: getRootAdminIds(),
							roles: {},
						}
					: { adminRoles: [] },
			),
		],
	});

// Una sola instancia de better-auth por proceso aunque el módulo esté
// duplicado en varios bundles.
type AuthInstance = ReturnType<typeof createBetterAuth>;

const globalForAuth = globalThis as unknown as {
	betterAuthInstance?: AuthInstance;
};

// Lazily initialize better-auth on first use instead of at module import
// time, so importing this module (or anything that re-exports it) no longer
// requires a reachable database.
function getAuthInstance(): AuthInstance {
	if (globalForAuth.betterAuthInstance) {
		return globalForAuth.betterAuthInstance;
	}

	try {
		globalForAuth.betterAuthInstance = createBetterAuth();
		return globalForAuth.betterAuthInstance;
	} catch (error) {
		console.error("Failed to initialize auth instance:", error);
		throw error;
	}
}

// Export properly typed lazy-loaded auth: each property defers to the
// singleton created on first access.
const _auth = {
	get handler() {
		return getAuthInstance().handler;
	},
	get createApiKey() {
		return getAuthInstance().api.createApiKey;
	},
	get registerSSOProvider() {
		return getAuthInstance().api.registerSSOProvider;
	},
	get updateSSOProvider() {
		return getAuthInstance().api.updateSSOProvider;
	},
	get createSCIMManagedConnection() {
		return getAuthInstance().api.createSCIMManagedConnection;
	},
	get listSCIMManagedConnections() {
		return getAuthInstance().api.listSCIMManagedConnections;
	},
	get getSCIMManagedConnection() {
		return getAuthInstance().api.getSCIMManagedConnection;
	},
	get rotateSCIMManagedCredential() {
		return getAuthInstance().api.rotateSCIMManagedCredential;
	},
	get decommissionSCIMManagedConnection() {
		return getAuthInstance().api.decommissionSCIMManagedConnection;
	},
	get verifyPassword() {
		return getAuthInstance().api.verifyPassword;
	},
	get verifyTOTP() {
		return getAuthInstance().api.verifyTOTP;
	},
};

export type AuthType = typeof _auth;
export const auth: AuthType = _auth;

// Access the underlying better-auth api lazily (used by validateRequest).
function getApi() {
	return getAuthInstance().api;
}

/**
 * Diagnostic for the "logged out early" reports: when a request carries a
 * session_token cookie but better-auth resolves no session, classify why by
 * looking the token up directly. Requests without a session cookie are normal
 * anonymous traffic and are not logged. Only a token prefix is logged — the
 * full token would allow session hijacking from log output.
 */
async function logRejectedSessionCookie(cookieHeader: string) {
	if (!cookieHeader) return;
	try {
		const sessionCookie = cookieHeader
			.split(";")
			.map((part) => part.trim())
			.find((part) => {
				const name = part.slice(0, part.indexOf("="));
				return (
					name.endsWith(".session_token") || name.endsWith("-session_token")
				);
			});
		if (!sessionCookie) return;
		const rawValue = decodeURIComponent(
			sessionCookie.slice(sessionCookie.indexOf("=") + 1),
		);
		const token = rawValue.split(".")[0] || "";
		if (!token) return;
		const row = await db.query.session.findFirst({
			where: eq(schema.session.token, token),
			columns: { token: true, expiresAt: true, userId: true },
		});
		const reason = !row
			? "token_not_in_db"
			: row.expiresAt <= new Date()
				? `expired_at=${row.expiresAt.toISOString()}`
				: "row_valid_but_rejected(signature_or_secret)";
		console.warn(
			`[session-diag] session cookie rejected: reason=${reason} tokenPrefix=${token.slice(0, 8)}`,
		);
	} catch (error) {
		console.warn("[session-diag] classification failed", error);
	}
}

type UserRow = typeof schema.user.$inferSelect;

type MemberRow = { role: string; organization: { ownerId: string } };

const toMemberSession = (
	userFromDb: UserRow,
	organizationId: string,
	member: MemberRow | undefined,
) => ({
	session: {
		userId: userFromDb.id,
		activeOrganizationId: organizationId,
	},
	user: {
		id: userFromDb.id,
		name: userFromDb.firstName, // Map firstName back to name for better-auth
		email: userFromDb.email,
		emailVerified: userFromDb.emailVerified,
		image: userFromDb.image,
		createdAt: userFromDb.createdAt,
		updatedAt: userFromDb.updatedAt,
		twoFactorEnabled: userFromDb.twoFactorEnabled,
		role: member?.role || "member",
		ownerId: member?.organization.ownerId || userFromDb.id,
		enableEnterpriseFeatures: userFromDb.enableEnterpriseFeatures,
		isValidEnterpriseLicense: userFromDb.isValidEnterpriseLicense,
	},
});

type MemberSession = ReturnType<typeof toMemberSession>;

/**
 * Synthesizes the `{ session, user }` shape tRPC's context expects for a
 * user acting inside one organization without a browser session. Shared by
 * the API-key branch of `validateRequest` and the MCP endpoint.
 *
 * `requireMember` answers null when the user holds no membership of the
 * organization (an API key outlives the membership of the user it belongs
 * to, so it must not turn into a session of that organization).
 */
export async function buildMemberSession(
	userFromDb: UserRow,
	organizationId: string,
	options: { requireMember: true },
): Promise<MemberSession | null>;
export async function buildMemberSession(
	userFromDb: UserRow,
	organizationId: string,
	options?: { requireMember?: boolean },
): Promise<MemberSession>;
export async function buildMemberSession(
	userFromDb: UserRow,
	organizationId: string,
	options?: { requireMember?: boolean },
): Promise<MemberSession | null> {
	const member = await db.query.member.findFirst({
		where: and(
			eq(schema.member.userId, userFromDb.id),
			eq(schema.member.organizationId, organizationId),
		),
		with: {
			organization: true,
		},
	});

	if (!member && options?.requireMember) {
		return null;
	}

	return toMemberSession(userFromDb, organizationId, member);
}

/**
 * Outcome of checking a Dokploy API key. A key that is over its per-key rate
 * limit is still a good key, so it is reported apart from an invalid one:
 * callers that answer 401 for invalid keys should answer 429 for throttled
 * ones, or clients will treat a busy key as a lost login.
 */
export type ApiKeyVerification =
	| {
			status: "valid";
			member: MemberSession & {
				session: { apiKeyId: string };
			};
	  }
	| { status: "invalid" }
	| {
			status: "rate_limited";
			retryAfterSeconds: number;
			/** "usage": the key's usage quota is spent (it refills); default is the rate limit. */
			reason?: "usage";
			/** First 8 characters of the key id, for logs. Never the key itself. */
			keyIdPrefix?: string;
	  };

/**
 * Best-effort row of a throttled key: its id prefix (8 chars) for the warn log
 * and its refill schedule for Retry-After. The plugin's errors do not name the
 * key, so look it up by the same SHA-256/base64url hash it stores. Only runs
 * when a key is already throttled.
 */
const lookupThrottledKey = async (apiKey: string) => {
	try {
		return await db.query.apikey.findFirst({
			where: eq(
				schema.apikey.key,
				createHash("sha256").update(apiKey).digest("base64url"),
			),
			columns: {
				id: true,
				refillInterval: true,
				refillAmount: true,
				lastRefillAt: true,
				createdAt: true,
			},
		});
	} catch {
		return undefined;
	}
};

/**
 * Seconds until a key whose usage quota (`remaining`) is spent gets its
 * refill, or null when it has no refill schedule: the plugin deletes such a
 * key on the call that finds it spent and it never comes back, so it is a
 * lost login (401), not a "retry later".
 */
const usageRetryAfterSeconds = (
	row: Awaited<ReturnType<typeof lookupThrottledKey>>,
	now = Date.now(),
): number | null => {
	if (!row?.refillInterval || !row.refillAmount) return null;
	const last = new Date(row.lastRefillAt ?? row.createdAt).getTime();
	if (!Number.isFinite(last)) return null;
	return Math.max(1, Math.ceil((last + row.refillInterval - now) / 1000));
};

/** Seconds until a throttled key may retry, from better-auth's `tryAgainIn` (ms). */
const retryAfterSecondsFrom = (error: unknown) => {
	const source = error as {
		details?: { tryAgainIn?: unknown };
		tryAgainIn?: unknown;
	};
	const tryAgainIn = Number(source.details?.tryAgainIn ?? source.tryAgainIn);
	if (!Number.isFinite(tryAgainIn) || tryAgainIn <= 0) return 1;
	return Math.max(1, Math.ceil(tryAgainIn / 1000));
};

/**
 * Resolves a Dokploy API key to the member session of its owner inside the
 * organization the key was created for, telling a throttled key apart from
 * an unknown, expired, disabled or organization-less one.
 */
export const verifyApiKeyDetailed = async (
	apiKey: string,
): Promise<ApiKeyVerification> => {
	const api = getApi();
	try {
		const { valid, key, error } = await api.verifyApiKey({
			body: {
				key: apiKey,
			},
		});

		if (error) {
			const code = (error as { code?: unknown }).code;
			if (code === "RATE_LIMITED") {
				return {
					status: "rate_limited",
					retryAfterSeconds: retryAfterSecondsFrom(error),
					keyIdPrefix: (await lookupThrottledKey(apiKey))?.id.slice(0, 8),
				};
			}
			// A spent usage quota is the plugin's own 429 (TOO_MANY_REQUESTS). While
			// the key has a refill schedule it is a genuine key that comes back, so it
			// must not read as a lost login (401) to a client that would then drop its
			// auth, the way a throttled key once did (T-15019). Without a schedule the
			// plugin deletes the key: that stays an invalid key.
			if (code === "USAGE_EXCEEDED") {
				const row = await lookupThrottledKey(apiKey);
				const retryAfterSeconds = usageRetryAfterSeconds(row);
				if (retryAfterSeconds === null) return { status: "invalid" };
				return {
					status: "rate_limited",
					reason: "usage",
					retryAfterSeconds,
					keyIdPrefix: row?.id.slice(0, 8),
				};
			}
			throw new Error(error.message?.toString() || "Error verifying API key");
		}
		if (!valid || !key) {
			return { status: "invalid" };
		}

		const apiKeyRecord = await db.query.apikey.findFirst({
			where: eq(schema.apikey.id, key.id),
			with: {
				user: true,
			},
		});

		// A deactivated account (upstream #6120 inactive accounts) keeps its keys
		// but may not use them.
		if (!apiKeyRecord || apiKeyRecord.user.deactivatedAt) {
			return { status: "invalid" };
		}

		const organizationId = (
			JSON.parse(apiKeyRecord.metadata || "{}") as {
				organizationId?: string;
			}
		).organizationId;

		if (!organizationId) {
			return { status: "invalid" };
		}

		const member = await buildMemberSession(apiKeyRecord.user, organizationId, {
			requireMember: true,
		});
		if (!member) {
			return { status: "invalid" };
		}
		return {
			status: "valid",
			// The key id rides on the session so a cancel can be traced to the key.
			member: { ...member, session: { ...member.session, apiKeyId: key.id } },
		};
	} catch (error) {
		console.error("Error verifying API key", error);
		return { status: "invalid" };
	}
};

/** A request whose API key is valid but over its per-key rate limit. */
export type RateLimitedRequest = {
	rateLimited: true;
	retryAfterSeconds: number;
	reason?: "usage";
	keyIdPrefix?: string;
};

/**
 * Authenticates a request exactly once. An `x-api-key` costs one plugin
 * verification (one rate-limit unit); callers that need the context must
 * reuse this result instead of verifying again. A throttled key is reported
 * as {@link RateLimitedRequest} so the caller can answer 429, not 401.
 */
export const validateRequestDetailed = async (request: IncomingMessage) => {
	const api = getApi();
	const apiKey = request.headers["x-api-key"] as string;
	if (apiKey) {
		const verification = await verifyApiKeyDetailed(apiKey);
		if (verification.status === "rate_limited") {
			const throttled: RateLimitedRequest = {
				rateLimited: true,
				retryAfterSeconds: verification.retryAfterSeconds,
				reason: verification.reason,
				keyIdPrefix: verification.keyIdPrefix,
			};
			return throttled;
		}
		return verification.status === "valid"
			? verification.member
			: { session: null, user: null };
	}

	// If no API key, proceed with normal session validation
	const betterAuthSession = await api.getSession({
		headers: new Headers({
			cookie: request.headers.cookie || "",
		}),
	});
	// `ownerId` is not a user column: it is derived below from the active
	// organization, so it is added to the type here rather than declared as a
	// better-auth additional field.
	const session = betterAuthSession as
		| (NonNullable<typeof betterAuthSession> & {
				user: NonNullable<typeof betterAuthSession>["user"] & {
					ownerId: string;
				};
		  })
		| null;

	if (!session?.session || !session.user) {
		await logRejectedSessionCookie(request.headers.cookie || "");
		return {
			session: null,
			user: null,
		};
	}

	if (session?.user) {
		const member = await db.query.member.findFirst({
			where: and(
				eq(schema.member.userId, session.user.id),
				...(session.session.activeOrganizationId
					? [
							eq(
								schema.member.organizationId,
								session.session.activeOrganizationId || "",
							),
						]
					: []),
			),
			orderBy: [desc(schema.member.isDefault), desc(schema.member.createdAt)],
			with: {
				organization: true,
				user: true,
			},
		});

		if (member?.user.deactivatedAt) {
			return {
				session: null,
				user: null,
			};
		}

		session.user.role = member?.role || "member";
		session.user.enableEnterpriseFeatures =
			member?.user.enableEnterpriseFeatures || false;
		session.user.isValidEnterpriseLicense =
			member?.user.isValidEnterpriseLicense || false;
		session.session.activeOrganizationId = member?.organization.id || "";
		if (member) {
			session.user.ownerId = member.organization.ownerId;
		} else {
			session.user.ownerId = session.user.id;
		}
	}

	return session;
};

/**
 * Session/API-key authentication for callers that only need the identity. A
 * throttled key resolves to no identity here; REST entry points use
 * {@link validateRequestDetailed} to answer 429 instead.
 */
export const validateRequest = async (request: IncomingMessage) => {
	const result = await validateRequestDetailed(request);
	if ("rateLimited" in result) return { session: null, user: null };
	return result;
};
