import {
	CONNECT_TOKEN_TTL_SECONDS,
	createConnectToken,
	createSshKey,
	defaultCommand,
	deleteServer,
	findCloudServerByServerId,
	findCloudServerIds,
	findPlanServersByUserId,
	findServerById,
	findSSHKeyById,
	findUserById,
	generateSSHKey,
	getAccessibleServerIds,
	getAllContainerStats,
	getContainerProcesses,
	getPostHogSessionId,
	getPublicIpWithFallback,
	getServicesByServerId,
	haveActiveServices,
	IS_CLOUD,
	redactServerSshKey,
	removeDeploymentsByServerId,
	removeServerVectorAgent,
	ServerSetupError,
	serverAudit,
	serverSetup,
	serverValidate,
	setupMonitoring,
	updateServerById,
	updateUser,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { providerFetch } from "@dokploy/server/services/logs-and-metrics/provider-fetch";
import {
	findMemberByUserId,
	hasPermission,
} from "@dokploy/server/services/permission";
import { hasValidLicense } from "@dokploy/server/services/proprietary/license-key";
import { scrubCommandFields } from "@dokploy/server/services/service-secrets";
import { TRPCError } from "@trpc/server";
import { observable } from "@trpc/server/observable";
import { and, desc, eq, getTableColumns, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { updateServersBasedOnQuantity } from "@/pages/api/stripe/webhook";
import {
	createTRPCRouter,
	protectedProcedure,
	requireSensitiveVerification,
	withPermission,
} from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import {
	assertContainerServiceReadable,
	assertServerReachable,
	filterReadableStats,
} from "@/server/api/utils/container-service-access";
import {
	assertLocalHostAccess,
	canUseLocalHostForServices,
} from "@/server/api/utils/local-host-access";
import { resolveMetricsEndpoint } from "@/server/api/utils/metrics-endpoint";
import { assertServerInOrganization } from "@/server/api/utils/server-org-scope";
import {
	apiCreateServer,
	apiFindOneServer,
	apiGenerateConnectCommand,
	apiRemoveServer,
	apiUpdateServer,
	apiUpdateServerBuildsConcurrency,
	apiUpdateServerMonitoring,
	applications,
	compose,
	mariadb,
	mongo,
	mysql,
	postgres,
	redis,
	server,
} from "@/server/db/schema";
import {
	canOwnerCreateMoreServers,
	createServerWithSideEffects,
	readServerSetupLog,
} from "@/server/utils/connect-server";
import { applyDockerCleanupSchedule } from "@/server/utils/docker-cleanup";

/**
 * A setup that failed on the server (a step exited non-zero, SSH failed) is
 * the server's state, not a Dokploy bug, so it is PRECONDITION_FAILED: the
 * tRPC handler only sends INTERNAL_SERVER_ERROR to Sentry. Anything else is
 * rethrown as it is.
 */
const toSetupError = (error: unknown) =>
	error instanceof ServerSetupError
		? new TRPCError({
				code: "PRECONDITION_FAILED",
				message: error.message,
				cause: error,
			})
		: error;

/** Every setup attempt is audited: it runs commands on the server even when it fails. */
const auditSetup = (
	ctx: Parameters<typeof audit>[0],
	target: { serverId: string; name: string },
	failure?: { error: unknown },
) =>
	audit(ctx, {
		action: "update",
		resourceType: "server",
		resourceId: target.serverId,
		resourceName: target.name,
		metadata: failure
			? {
					outcome: "failure",
					reason:
						failure.error instanceof Error
							? failure.error.message
							: String(failure.error),
				}
			: { outcome: "success" },
	});

// Users without server.read only get what the server pickers render
const toServerOptions = async (
	ctx: Parameters<typeof hasPermission>[0],
	servers: (typeof server.$inferSelect)[],
) => {
	await findMemberByUserId(ctx.user.id, ctx.session.activeOrganizationId);
	if (await hasPermission(ctx, { server: ["read"] })) {
		return servers;
	}
	return servers.map(({ serverId, name, ipAddress }) => ({
		serverId,
		name,
		ipAddress,
	}));
};

const assertSshKeyInOrganization = async (
	sshKeyId: string | null | undefined,
	organizationId: string,
) => {
	if (!sshKeyId) return;
	const sshKey = await findSSHKeyById(sshKeyId);
	if (sshKey.organizationId !== organizationId) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "You are not authorized to use this SSH key",
		});
	}
};

export const serverRouter = createTRPCRouter({
	create: withPermission("server", "create")
		.input(apiCreateServer)
		.mutation(async ({ ctx, input }) => {
			try {
				if (!(await canOwnerCreateMoreServers(ctx.user.ownerId))) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "You cannot create more servers",
					});
				}
				await assertSshKeyInOrganization(
					input.sshKeyId,
					ctx.session.activeOrganizationId,
				);
				const project = await createServerWithSideEffects({
					input,
					organizationId: ctx.session.activeOrganizationId,
					actor: ctx.user,
					ownerId: ctx.user.ownerId,
					sessionId: getPostHogSessionId(ctx.req.headers),
				});
				return project;
			} catch (error) {
				if (error instanceof TRPCError) {
					throw error;
				}
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error creating the server",
					cause: error,
				});
			}
		}),

	generateConnectCommand: withPermission("server", "create")
		.input(apiGenerateConnectCommand)
		.mutation(async ({ ctx, input }) => {
			const onboarding = IS_CLOUD && input.onboarding;
			if (!(await canOwnerCreateMoreServers(ctx.user.ownerId))) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "You cannot create more servers",
				});
			}
			if (onboarding) {
				await updateUser(ctx.user.id, { serverConnectFailure: null });
			}
			const organizationId = ctx.session.activeOrganizationId;
			const keys = await generateSSHKey("ed25519");
			const sshKey = await createSshKey({
				name: input.name,
				description: input.description,
				privateKey: keys.privateKey,
				publicKey: keys.publicKey,
				organizationId,
			});
			await audit(ctx, {
				action: "create",
				resourceType: "sshKey",
				resourceId: sshKey.sshKeyId,
				resourceName: sshKey.name,
			});
			const expiresAt =
				Math.floor(Date.now() / 1000) + CONNECT_TOKEN_TTL_SECONDS;
			const token = createConnectToken(
				{
					sshKeyId: sshKey.sshKeyId,
					userId: ctx.user.id,
					expiresAt,
					serverType: input.serverType,
					enableDockerCleanup: input.enableDockerCleanup,
					onboarding,
				},
				keys.privateKey,
			);
			return { token, sshKeyId: sshKey.sshKeyId, expiresAt };
		}),
	connectStatus: withPermission("server", "create")
		.input(z.object({ sshKeyId: z.string().min(1) }))
		.query(async ({ ctx, input }) => {
			await assertSshKeyInOrganization(
				input.sshKeyId,
				ctx.session.activeOrganizationId,
			);
			const connected = await db.query.server.findFirst({
				where: eq(server.sshKeyId, input.sshKeyId),
				columns: { serverId: true, name: true, ipAddress: true },
			});
			return connected ?? null;
		}),

	connectFailure: withPermission("server", "create").query(async ({ ctx }) => {
		const currentUser = await findUserById(ctx.user.id);
		return currentUser.serverConnectFailure;
	}),

	setupLog: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ ctx, input }) => {
			const target = await findServerById(input.serverId);
			if (target.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}
			const accessibleIds = await getAccessibleServerIds(ctx.session);
			if (!accessibleIds.has(input.serverId)) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}
			return readServerSetupLog(input.serverId);
		}),

	one: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			const server = await findServerById(input.serverId);
			if (server.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}

			const accessibleIds = await getAccessibleServerIds(ctx.session);
			if (!accessibleIds.has(input.serverId)) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}

			return {
				...redactServerSshKey(server),
				isCloudServer: !!(await findCloudServerByServerId(server.serverId)),
			};
		}),
	getMonitoringConfig: withPermission("monitoring", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			// Collapse both "server doesn't exist" and "server belongs to another
			// org" into the same error so callers cannot enumerate serverIds across
			// organizations.
			const notFound = new TRPCError({
				code: "NOT_FOUND",
				message: "Server not found",
			});
			let targetServer: Awaited<ReturnType<typeof findServerById>>;
			try {
				targetServer = await findServerById(input.serverId);
			} catch {
				throw notFound;
			}
			if (targetServer.organizationId !== ctx.session.activeOrganizationId) {
				throw notFound;
			}
			return {
				ipAddress: targetServer.ipAddress,
				port: targetServer.metricsConfig?.server?.port,
				token: targetServer.metricsConfig?.server?.token,
			};
		}),
	getServersForMonitoring: withPermission("monitoring", "read").query(
		async ({ ctx }) => {
			// Minimal org-scoped server list for the monitoring page dropdown.
			// Gated on `monitoring:read` so users with that permission but without
			// `server:read` still see their org's servers (without sensitive fields
			// like the metrics token).
			const result = await db
				.select({
					serverId: server.serverId,
					name: server.name,
					ipAddress: server.ipAddress,
				})
				.from(server)
				.where(eq(server.organizationId, ctx.session.activeOrganizationId))
				.orderBy(desc(server.createdAt));
			return result;
		},
	),
	getDefaultCommand: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ ctx, input }) => {
			// Reveals whether a serverId exists and whether it is a build server,
			// so it has to be scoped to the caller's organization.
			await assertServerInOrganization(
				input.serverId,
				ctx.session.activeOrganizationId,
			);
			const server = await findServerById(input.serverId);
			const isBuildServer = server.serverType === "build";
			return defaultCommand(isBuildServer);
		}),
	getServices: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			const currentServer = await findServerById(input.serverId);
			if (currentServer.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}

			const accessibleIds = await getAccessibleServerIds(ctx.session);
			if (!accessibleIds.has(input.serverId)) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this server",
				});
			}

			const services = await getServicesByServerId(input.serverId);

			const isPrivileged =
				ctx.user.role === "owner" || ctx.user.role === "admin";
			if (isPrivileged) {
				return services;
			}

			const { accessedServices } = await findMemberByUserId(
				ctx.user.id,
				ctx.session.activeOrganizationId,
			);
			return services.filter((service) =>
				accessedServices.includes(service.id),
			);
		}),
	all: withPermission("server", "read").query(async ({ ctx }) => {
		const accessibleIds = await getAccessibleServerIds(ctx.session);

		const result = await db
			.select({
				...getTableColumns(server),
				totalSum: sql<number>`cast(count(${applications.applicationId}) + count(${compose.composeId}) + count(${redis.redisId}) + count(${mariadb.mariadbId}) + count(${mongo.mongoId}) + count(${mysql.mysqlId}) + count(${postgres.postgresId}) as integer)`,
			})
			.from(server)
			.leftJoin(applications, eq(applications.serverId, server.serverId))
			.leftJoin(compose, eq(compose.serverId, server.serverId))
			.leftJoin(redis, eq(redis.serverId, server.serverId))
			.leftJoin(mariadb, eq(mariadb.serverId, server.serverId))
			.leftJoin(mongo, eq(mongo.serverId, server.serverId))
			.leftJoin(mysql, eq(mysql.serverId, server.serverId))
			.leftJoin(postgres, eq(postgres.serverId, server.serverId))
			.where(eq(server.organizationId, ctx.session.activeOrganizationId))
			.orderBy(desc(server.createdAt))
			.groupBy(server.serverId);

		const cloudServerIds = await findCloudServerIds(
			ctx.session.activeOrganizationId,
		);
		return result
			.filter((s) => accessibleIds.has(s.serverId))
			.map((s) => ({ ...s, isCloudServer: cloudServerIds.has(s.serverId) }));
	}),
	allForPermissions: withPermission("member", "update")
		.use(async ({ ctx, next }) => {
			const licensed = await hasValidLicense(ctx.session.activeOrganizationId);
			if (!licensed) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Valid enterprise license required",
				});
			}
			return next();
		})
		.query(async ({ ctx }) => {
			return await db.query.server.findMany({
				columns: {
					serverId: true,
					name: true,
					ipAddress: true,
					serverType: true,
				},
				orderBy: desc(server.createdAt),
				where: eq(server.organizationId, ctx.session.activeOrganizationId),
			});
		}),
	count: protectedProcedure.query(async ({ ctx }) => {
		const servers = await findPlanServersByUserId(ctx.user.id);
		return servers.length;
	}),
	withSSHKey: protectedProcedure.query(async ({ ctx }) => {
		const accessibleIds = await getAccessibleServerIds(ctx.session);

		const result = await db.query.server.findMany({
			orderBy: desc(server.createdAt),
			where: IS_CLOUD
				? and(
						isNotNull(server.sshKeyId),
						eq(server.organizationId, ctx.session.activeOrganizationId),
						eq(server.serverStatus, "active"),
						eq(server.serverType, "deploy"),
					)
				: and(
						isNotNull(server.sshKeyId),
						eq(server.organizationId, ctx.session.activeOrganizationId),
						eq(server.serverType, "deploy"),
					),
		});
		return toServerOptions(
			ctx,
			result.filter((s) => accessibleIds.has(s.serverId)),
		);
	}),
	buildServers: protectedProcedure.query(async ({ ctx }) => {
		const accessibleIds = await getAccessibleServerIds(ctx.session);

		const result = await db.query.server.findMany({
			orderBy: desc(server.createdAt),
			where: IS_CLOUD
				? and(
						isNotNull(server.sshKeyId),
						eq(server.organizationId, ctx.session.activeOrganizationId),
						eq(server.serverStatus, "active"),
						eq(server.serverType, "build"),
					)
				: and(
						isNotNull(server.sshKeyId),
						eq(server.organizationId, ctx.session.activeOrganizationId),
						eq(server.serverType, "build"),
					),
		});
		return toServerOptions(
			ctx,
			result.filter((s) => accessibleIds.has(s.serverId)),
		);
	}),
	setup: withPermission("server", "create")
		.input(apiFindOneServer)
		.mutation(async ({ input, ctx }) => {
			const server = await findServerById(input.serverId);
			if (server.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to setup this server",
				});
			}
			let failure: { error: unknown } | undefined;
			try {
				return await serverSetup(input.serverId);
			} catch (error) {
				failure = { error };
				throw toSetupError(error);
			} finally {
				await auditSetup(ctx, server, failure);
			}
		}),
	setupWithLogs: withPermission("server", "create")
		.meta({
			openapi: {
				path: "/deploy/server-with-logs",
				method: "POST",
				override: true,
				enabled: false,
			},
		})
		.input(apiFindOneServer)
		.subscription(async ({ input, ctx }) => {
			try {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to setup this server",
					});
				}
				return observable<string>((emit) => {
					// The subscription outlives this call, so a failure (for example the
					// server being offline, or a setup step exiting non-zero) must not
					// be left as an unhandled rejection. serverSetup has already sent
					// it to the stream as "Setup Server: failed ...", so it is only logged.
					// The setup keeps running after the client leaves; emitting then throws.
					let closed = false;
					serverSetup(input.serverId, (log) => {
						if (!closed) emit.next(log);
					}).then(
						() => auditSetup(ctx, server),
						(error: unknown) => {
							console.error(
								"server.setupWithLogs failed",
								{ serverId: input.serverId },
								error instanceof Error ? error.message : String(error),
							);
							return auditSetup(ctx, server, { error });
						},
					);
					return () => {
						closed = true;
					};
				});
			} catch (error) {
				throw error;
			}
		}),
	validate: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			try {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to validate this server",
					});
				}
				const response = await serverValidate(input.serverId);
				return response as unknown as {
					docker: {
						enabled: boolean;
						version: string;
					};
					rclone: {
						enabled: boolean;
						version: string;
					};
					nixpacks: {
						enabled: boolean;
						version: string;
					};
					buildpacks: {
						enabled: boolean;
						version: string;
					};
					railpack: {
						enabled: boolean;
						version: string;
					};
					traefik: {
						enabled: boolean;
						version: string;
					};
					isDokployNetworkInstalled: boolean;
					isSwarmInstalled: boolean;
					isMainDirectoryInstalled: boolean;
					privilegeMode: string;
					dockerGroupMember: boolean;
				};
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: error instanceof Error ? error?.message : `Error: ${error}`,
					cause: error as Error,
				});
			}
		}),

	security: withPermission("server", "read")
		.input(apiFindOneServer)
		.query(async ({ input, ctx }) => {
			try {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to validate this server",
					});
				}
				const response = await serverAudit(input.serverId);
				return response as unknown as {
					ufw: {
						installed: boolean;
						active: boolean;
						defaultIncoming: string;
					};
					ssh: {
						enabled: boolean;
						keyAuth: boolean;
						permitRootLogin: string;
						passwordAuth: string;
						usePam: string;
					};
					nonRootUser: {
						hasValidSudoUser: boolean;
					};
					unattendedUpgrades: {
						installed: boolean;
						active: boolean;
						updateEnabled: number;
						upgradeEnabled: number;
					};
					fail2ban: {
						installed: boolean;
						enabled: boolean;
						active: boolean;
						sshEnabled: string;
						sshMode: string;
					};
				};
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: error instanceof Error ? error?.message : `Error: ${error}`,
					cause: error as Error,
				});
			}
		}),
	setupMonitoring: withPermission("server", "create")
		.input(apiUpdateServerMonitoring)
		.mutation(async ({ input, ctx }) => {
			try {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to setup this server",
					});
				}

				await updateServerById(input.serverId, {
					metricsConfig: {
						server: {
							type: "Remote",
							refreshRate: input.metricsConfig.server.refreshRate,
							retentionDays: input.metricsConfig.server.retentionDays,
							port: input.metricsConfig.server.port,
							token: input.metricsConfig.server.token,
							urlCallback: input.metricsConfig.server.urlCallback,
							cronJob: input.metricsConfig.server.cronJob,
							thresholds: {
								cpu: input.metricsConfig.server.thresholds.cpu,
								memory: input.metricsConfig.server.thresholds.memory,
							},
						},
						containers: {
							refreshRate: input.metricsConfig.containers.refreshRate,
							services: {
								include: input.metricsConfig.containers.services.include || [],
								exclude: input.metricsConfig.containers.services.exclude || [],
							},
						},
					},
				});
				const currentServer = await setupMonitoring(input.serverId);
				await audit(ctx, {
					action: "update",
					resourceType: "server",
					resourceId: input.serverId,
					resourceName: server.name,
				});
				return currentServer;
			} catch (error) {
				throw error;
			}
		}),
	remove: withPermission("server", "delete")
		.use(requireSensitiveVerification)
		.input(apiRemoveServer)
		.mutation(async ({ input, ctx }) => {
			try {
				const currentServer = await findServerById(input.serverId);
				if (currentServer.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to delete this server",
					});
				}

				if (await findCloudServerByServerId(input.serverId)) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message:
							"This server is a Cloud Server. Terminate it from Billing → Cloud Servers.",
					});
				}

				const activeServers = await haveActiveServices(input.serverId);

				if (activeServers) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "Server has active services, please delete them first",
					});
				}
				const vectorAgentRemovalWarning =
					await removeServerVectorAgent(currentServer);
				await audit(ctx, {
					action: "delete",
					resourceType: "server",
					resourceId: currentServer.serverId,
					resourceName: currentServer.name,
					...(vectorAgentRemovalWarning
						? { metadata: { vectorAgentRemovalWarning } }
						: {}),
				});
				await removeDeploymentsByServerId(currentServer);
				await deleteServer(input.serverId);

				if (IS_CLOUD) {
					const admin = await findUserById(ctx.user.ownerId);

					await updateServersBasedOnQuantity(admin.id, admin.serversQuantity);
				}

				return {
					...redactServerSshKey(currentServer),
					vectorAgentRemovalWarning,
				};
			} catch (error) {
				throw error;
			}
		}),
	update: withPermission("server", "create")
		.input(apiUpdateServer)
		.mutation(async ({ input, ctx }) => {
			try {
				const server = await findServerById(input.serverId);
				if (server.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to update this server",
					});
				}

				if (server.serverStatus === "inactive") {
					throw new TRPCError({
						code: "NOT_FOUND",
						message: "Server is inactive",
					});
				}

				// Connection settings belong to the droplet; changing them would orphan the server the customer pays for.
				if (
					(await findCloudServerByServerId(input.serverId)) &&
					(input.ipAddress !== server.ipAddress ||
						input.port !== server.port ||
						input.username !== server.username ||
						input.sshKeyId !== server.sshKeyId)
				) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message:
							"The IP, port, username and SSH key of a Cloud Server can't be changed.",
					});
				}

				await assertSshKeyInOrganization(
					input.sshKeyId,
					ctx.session.activeOrganizationId,
				);
				const currentServer = await updateServerById(input.serverId, {
					...input,
				});

				await applyDockerCleanupSchedule(
					input.serverId,
					ctx.session.activeOrganizationId,
					input.enableDockerCleanup,
					input.dockerCleanupCron,
				);

				await audit(ctx, {
					action: "update",
					resourceType: "server",
					resourceId: input.serverId,
					resourceName: server.name,
				});
				return currentServer;
			} catch (error) {
				throw error;
			}
		}),
	updateBuildsConcurrency: withPermission("server", "create")
		.input(apiUpdateServerBuildsConcurrency)
		.mutation(async ({ input, ctx }) => {
			const currentServer = await findServerById(input.serverId);
			if (currentServer.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to update this server",
				});
			}
			return await updateServerById(input.serverId, {
				buildsConcurrency: input.buildsConcurrency,
			});
		}),
	publicIp: protectedProcedure.query(async ({ ctx }) => {
		if (IS_CLOUD) {
			return "";
		}
		// the host's address goes to an organization that may run services on it
		if (!(await canUseLocalHostForServices(ctx.session.activeOrganizationId))) {
			return null;
		}
		const ip = await getPublicIpWithFallback();
		return ip;
	}),
	getServerTime: protectedProcedure.query(() => {
		if (IS_CLOUD) {
			return null;
		}
		return {
			time: new Date(),
			timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		};
	}),
	getServerMetrics: withPermission("monitoring", "read")
		.input(
			z.object({
				serverId: z.string().optional(),
				dataPoints: z.string(),
			}),
		)
		.query(async ({ ctx, input }) => {
			// The local host's metrics are the Dokploy host's own, shared by every
			// organization of the instance: only the organization that owns the
			// instance reads them. A remote server is checked by
			// `resolveMetricsEndpoint`.
			await assertLocalHostAccess(
				input.serverId,
				ctx.session.activeOrganizationId,
			);
			// Endpoint + token come from the server row (or the web-server
			// settings for the local host), never from the client -- see
			// `resolveMetricsEndpoint` for the SSRF this closes. Resolved outside
			// the try/catch so the authorization error is not reshaped.
			const { baseUrl, token } = await resolveMetricsEndpoint(
				input.serverId,
				ctx.session.activeOrganizationId,
			);
			try {
				const url = new URL(`${baseUrl}/metrics`);
				url.searchParams.append("limit", input.dataPoints);
				const response = await providerFetch(url.toString(), {
					headers: {
						Authorization: `Bearer ${token}`,
					},
				});
				if (!response.ok) {
					throw new Error(
						`Error ${response.status}: ${response.statusText}. Ensure the container is running and this service is included in the monitoring configuration.`,
					);
				}

				const data = await response.json();
				if (!Array.isArray(data) || data.length === 0) {
					throw new Error(
						[
							"No monitoring data available. This could be because:",
							"",
							"1. You don't have setup the monitoring service, you can do in web server section.",
							"2. If you already have setup the monitoring service, wait a few minutes and refresh the page.",
						].join("\n"),
					);
				}
				return data as {
					cpu: string;
					cpuModel: string;
					cpuCores: number;
					cpuPhysicalCores: number;
					cpuSpeed: number;
					os: string;
					distro: string;
					kernel: string;
					arch: string;
					memUsed: string;
					memUsedGB: string;
					memTotal: string;
					uptime: number;
					diskUsed: string;
					totalDisk: string;
					networkIn: string;
					networkOut: string;
					timestamp: string;
				}[];
			} catch (error) {
				throw error;
			}
		}),
	getContainerResourceStats: withPermission("monitoring", "read")
		.input(z.object({ serverId: z.string().optional() }).optional())
		.query(async ({ input, ctx }) => {
			if (IS_CLOUD) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "Functionality not available in cloud version",
				});
			}

			const serverId = input?.serverId;
			await assertServerInOrganization(
				serverId,
				ctx.session.activeOrganizationId,
			);
			// the local host's containers are shared by every organization of the
			// instance: only the organization that owns it gets their breakdown
			await assertLocalHostAccess(serverId, ctx.session.activeOrganizationId);
			// a member also needs the server granted before anything runs on it
			await assertServerReachable(ctx, serverId);
			// `docker stats` lists every container on the host, which several
			// organizations can share. Everybody gets the containers of services
			// they can read on that server; the host's own containers (Dokploy,
			// its database, Traefik, anything unlabelled) only an owner or admin.
			const stats = await getAllContainerStats(serverId);
			return await filterReadableStats(ctx, stats, serverId);
		}),
	getContainerProcesses: withPermission("monitoring", "read")
		.input(
			z.object({
				containerId: z.string().regex(/^[a-zA-Z0-9.\-_]+$/),
				serverId: z.string().optional(),
			}),
		)
		.query(async ({ input, ctx }) => {
			if (IS_CLOUD) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "Functionality not available in cloud version",
				});
			}

			await assertServerInOrganization(
				input.serverId,
				ctx.session.activeOrganizationId,
			);
			await assertLocalHostAccess(
				input.serverId,
				ctx.session.activeOrganizationId,
			);
			// a member also needs the server granted before anything runs on it
			await assertServerReachable(ctx, input.serverId);
			// The argv of a container's processes carries its service's secrets, so
			// the container must belong to a service the caller can read.
			// `docker top` runs on the id that was checked, not on the string sent.
			const containerId = await assertContainerServiceReadable(
				ctx,
				input.containerId,
				input.serverId,
			);

			const processes = await getContainerProcesses(
				containerId,
				input.serverId,
			);
			return scrubCommandFields(processes) as typeof processes;
		}),
});
