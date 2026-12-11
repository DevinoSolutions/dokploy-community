import {
	beginGithubConnect,
	canRemoveGithubConnection,
	canUseGithubConnection,
	countWatchesPausedByUnshare,
	createGithubFetch,
	deleteGithubConnection,
	deleteGithubWatch,
	findApplicationById,
	findComposeById,
	findGithubConnectionInOrganization,
	findGithubWatch,
	findRecentOtherGithubDeployer,
	IS_CLOUD,
	listGithubConnectionRecords,
	listGithubWatchesForConnection,
	listGithubWatchesForOrganization,
	ownsGithubConnection,
	presentGithubWatch,
	progressGithubConnect,
	removeGhcrWatchConfigDirs,
	setGithubConnectionShared,
	setGithubWatchesCreator,
	upsertGithubConnection,
	upsertGithubWatch,
	visibleGithubConnections,
} from "@dokploy/server";
import { githubDeviceScope } from "@dokploy/server/db/schema";
import {
	countGhaConnectionsForGithubConnection,
	findGhaConnection,
	pruneOrphanedGhaConnections,
} from "@dokploy/server/services/gha-connect";
import {
	checkServicePermissionAndAccess,
	findMemberByUserId,
} from "@dokploy/server/services/permission";
import { TRPCError } from "@trpc/server";
import {
	createTRPCRouter,
	requireSensitiveVerification,
	withPermission,
} from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import {
	apiGithubDeploymentCompleteConnect,
	apiGithubDeploymentDisconnect,
	apiGithubDeploymentStartConnect,
	apiGithubDeploymentToggleShare,
	apiGithubDeploymentWatchOne,
	apiGithubDeploymentWatchSet,
} from "@/server/db/schema";

/**
 * Connect GitHub (device flow) and "Deploy from GitHub Deployments".
 * The GitHub token is never returned by any procedure here, and so never by
 * the MCP tools generated from them. See docs/design/github-deployments-pull.md.
 */

const assertSelfHosted = () => {
	if (IS_CLOUD) {
		throw new TRPCError({
			code: "UNAUTHORIZED",
			message: "Functionality not available in cloud version",
		});
	}
};

const deps = () => ({
	// Cut off after 15 s: a hung GitHub must not hold a dashboard call open.
	fetch: createGithubFetch(),
	now: () => Date.now(),
});

/** Who is calling, for the connection ownership rules (the role is the one in the active organization). */
const viewerOf = (ctx: { user: { id: string; role: string } }) => ({
	userId: ctx.user.id,
	role: ctx.user.role,
});

/**
 * A service that follows GitHub Actions releases (ghaConnection) owns its
 * watch: the connection poll keeps the cursor, so editing or removing the watch
 * here would break it. Disconnect through ghaConnection first.
 */
const assertNotGhaConnected = async (
	serviceType: "application" | "compose",
	serviceId: string,
) => {
	if (await findGhaConnection(serviceType, serviceId)) {
		throw new TRPCError({
			code: "CONFLICT",
			message:
				"This service follows GitHub Actions releases (ghaConnection). Disconnect it there first.",
		});
	}
};

/**
 * A connection's token acts as its owner on GitHub: it can carry `repo` (full
 * control of the owner's private repositories, including their code) or
 * `public_repo` (read and write on their public ones), and `read:packages` when
 * the owner opted in. So a connection is used and removed only by its owner, by
 * an organization owner or admin, or (use only) by anyone when its owner shared
 * it. See packages/server/src/services/github-deployments/connection-access.ts.
 */
const requireConnectionToUse = async (
	ctx: Parameters<typeof viewerOf>[0] & {
		session: { activeOrganizationId: string };
	},
	connectionId: string,
) => {
	const connection = await findGithubConnectionInOrganization(
		connectionId,
		ctx.session.activeOrganizationId,
	);
	if (!connection) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "GitHub connection not found",
		});
	}
	if (!canUseGithubConnection(connection, viewerOf(ctx))) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message:
				"This GitHub connection belongs to another member and is not shared with the organization",
		});
	}
	return connection;
};

export const githubDeploymentRouter = createTRPCRouter({
	connections: withPermission("gitProviders", "read")
		.meta({
			openapi: {
				method: "GET",
				path: "/githubDeployment.connections",
				description:
					"List the GitHub accounts connected for GitHub Deployments (the device-flow connection used to deploy from GitHub Actions without Dokploy being reachable) that you may use: your own, the ones their owner shared with the organization, and every one for an organization owner or admin. Returns, per connection: connectionId, githubLogin, the OAuth scopes GitHub granted, sharedWithOrganization, isOwner, status ('active' or 'revoked') and lastError. The access token is never returned.",
			},
		})
		.query(async ({ ctx }) => {
			return visibleGithubConnections(
				await listGithubConnectionRecords(ctx.session.activeOrganizationId),
				viewerOf(ctx),
			);
		}),

	toggleShare: withPermission("gitProviders", "create")
		.use(requireSensitiveVerification)
		.meta({
			openapi: {
				method: "POST",
				path: "/githubDeployment.toggleShare",
				description:
					"Share a GitHub connection with the organization, or take the share back. Only the member who connected it can. Returns the connection and pausedWatches: how many watches stopped being served because the share was taken back (the ones whose creator is unknown or is neither the owner nor an owner or admin; 0 when sharing). The owner can serve them again with githubDeployment-takeOver, or share the connection again. While shared, every member who can deploy a service may bind the connection to it, and its token then acts as the connected account for that service: it can carry the repo scope (full control of the account's private repositories, including their code), public_repo (read and write on its public repositories) and, if the owner opted in, read:packages (pull its private GHCR images). Share only an account the whole organization may use that way. Off by default.",
			},
		})
		.input(apiGithubDeploymentToggleShare)
		.mutation(async ({ ctx, input }) => {
			const connection = await findGithubConnectionInOrganization(
				input.connectionId,
				ctx.session.activeOrganizationId,
			);
			if (!connection) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "GitHub connection not found",
				});
			}
			if (!ownsGithubConnection(connection, viewerOf(ctx))) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Only the member who connected this account can share it",
				});
			}
			await audit(ctx, {
				action: "update",
				resourceType: "gitProvider",
				resourceId: connection.connectionId,
				resourceName: `GitHub Deployments: ${connection.githubLogin}`,
			});
			// Counted against the state after the change: a watch pauses when the
			// connection is no longer shared and its creator does not own it.
			const pausedWatches = input.sharedWithOrganization
				? 0
				: await countWatchesPausedByUnshare(
						input.connectionId,
						ctx.session.activeOrganizationId,
					);
			const updated = await setGithubConnectionShared(
				input.connectionId,
				ctx.session.activeOrganizationId,
				input.sharedWithOrganization,
			);
			return updated ? { ...updated, pausedWatches } : null;
		}),

	takeOver: withPermission("gitProviders", "create")
		.use(requireSensitiveVerification)
		.meta({
			openapi: {
				method: "POST",
				path: "/githubDeployment.takeOver",
				description:
					"Only the member who connected the GitHub account. Make this connection's token serve every watch that uses it on a service you can deploy (create access to the service and its deployments), including GitHub Actions watches, by recording you as the member who answers for them. Use it when a watch shows 'Paused' after the connection was unshared. Returns claimed (watches now served) and skipped (watches on services you have no access to, which stay as they were).",
			},
		})
		.input(apiGithubDeploymentDisconnect)
		.mutation(async ({ ctx, input }) => {
			assertSelfHosted();
			const organizationId = ctx.session.activeOrganizationId;
			const connection = await findGithubConnectionInOrganization(
				input.connectionId,
				organizationId,
			);
			if (!connection) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "GitHub connection not found",
				});
			}
			if (!ownsGithubConnection(connection, viewerOf(ctx))) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message:
						"Only the member who connected this account can take over its watches",
				});
			}
			const watches = await listGithubWatchesForConnection(
				input.connectionId,
				organizationId,
			);
			const claimable: string[] = [];
			let skipped = 0;
			for (const watch of watches) {
				if (watch.createdByUserId === ctx.user.id) continue;
				try {
					await checkServicePermissionAndAccess(ctx, watch.serviceId, {
						service: ["create"],
						deployment: ["create"],
					});
					claimable.push(watch.watchId);
				} catch {
					skipped += 1;
				}
			}
			const claimed = await setGithubWatchesCreator(
				claimable,
				organizationId,
				ctx.user.id,
			);
			await audit(ctx, {
				action: "update",
				resourceType: "gitProvider",
				resourceId: connection.connectionId,
				resourceName: `GitHub Deployments: ${connection.githubLogin}`,
				metadata: { takeOver: { claimed, skipped } },
			});
			return { claimed, skipped };
		}),

	startConnect: withPermission("gitProviders", "create")
		.use(requireSensitiveVerification)
		.meta({
			openapi: {
				method: "POST",
				path: "/githubDeployment.startConnect",
				description:
					"Start connecting a GitHub account with the OAuth device flow (scopes repo_deployment and public_repo, or repo with repositoryAccess private for private repositories; pullPrivatePackages true adds read:packages so services that follow plain GitHub Deployments can pull private GHCR packages). public_repo grants read and write on the account's public repositories and repo full control of its private ones, because classic OAuth cannot narrow them. Returns flowId, userCode, verificationUri, intervalSeconds and expiresInSeconds: the user opens verificationUri, types userCode and approves; then call githubDeployment-completeConnect with the flowId every intervalSeconds until it reports 'connected'. No client secret is involved and the device code never leaves the server.",
			},
		})
		.input(apiGithubDeploymentStartConnect.optional())
		.mutation(async ({ ctx, input }) => {
			assertSelfHosted();
			const started = await beginGithubConnect(
				deps(),
				{
					organizationId: ctx.session.activeOrganizationId,
					userId: ctx.user.id,
				},
				{ scope: githubDeviceScope(input ?? {}) },
			);
			if (!started.ok) {
				throw new TRPCError({ code: "BAD_GATEWAY", message: started.message });
			}
			return {
				flowId: started.flowId,
				userCode: started.userCode,
				verificationUri: started.verificationUri,
				intervalSeconds: started.intervalSeconds,
				expiresInSeconds: started.expiresInSeconds,
			};
		}),

	completeConnect: withPermission("gitProviders", "create")
		.meta({
			openapi: {
				method: "POST",
				path: "/githubDeployment.completeConnect",
				description:
					"Poll a device flow started with githubDeployment-startConnect. Returns status 'pending' (with retryAfterSeconds; calling sooner is harmless and does not reach GitHub), 'connected' (with the connection: connectionId, githubLogin, scopes; the token is stored encrypted and never returned), 'expired', 'denied' or 'failed' (with a message).",
			},
		})
		.input(apiGithubDeploymentCompleteConnect)
		.mutation(async ({ ctx, input }) => {
			assertSelfHosted();
			const owner = {
				organizationId: ctx.session.activeOrganizationId,
				userId: ctx.user.id,
			};
			const progress = await progressGithubConnect(deps(), input.flowId, owner);
			if (progress.status !== "connected") return progress;
			const connection = await upsertGithubConnection({
				organizationId: owner.organizationId,
				createdByUserId: owner.userId,
				githubLogin: progress.login,
				githubUserId: progress.userId,
				scopes: progress.scopes,
				accessToken: progress.accessToken,
			});
			await audit(ctx, {
				action: "create",
				resourceType: "gitProvider",
				resourceId: connection.connectionId,
				resourceName: `GitHub Deployments: ${connection.githubLogin}`,
			});
			return { status: "connected" as const, connection };
		}),

	disconnect: withPermission("gitProviders", "delete")
		.use(requireSensitiveVerification)
		.meta({
			openapi: {
				method: "POST",
				path: "/githubDeployment.disconnect",
				description:
					"Remove a GitHub connection and the token stored for it. Only the member who connected it or an organization owner or admin can. Every service watch that used the connection is removed with it, so those services stop following GitHub Deployments. To revoke the grant on GitHub's side too, remove 'Dokploy Community' under GitHub Settings > Applications.",
			},
		})
		.input(apiGithubDeploymentDisconnect)
		.mutation(async ({ ctx, input }) => {
			const connection = await findGithubConnectionInOrganization(
				input.connectionId,
				ctx.session.activeOrganizationId,
			);
			if (!connection) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "GitHub connection not found",
				});
			}
			if (!canRemoveGithubConnection(connection, viewerOf(ctx))) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You can only remove your own GitHub connections",
				});
			}
			// Services that follow GitHub Actions releases through this account keep
			// their saved source and watch cursor in their own rows: removing the
			// account would orphan them (the database refuses it too).
			// A connection whose service was deleted holds nothing: drop it, and its
			// watch, so it cannot block the removal.
			await pruneOrphanedGhaConnections(input.connectionId);
			const connected = await countGhaConnectionsForGithubConnection(
				input.connectionId,
			);
			if (connected > 0) {
				throw new TRPCError({
					code: "CONFLICT",
					message: `Disconnect the ${connected} service${connected === 1 ? "" : "s"} connected to GitHub Actions through this account first (ghaConnection-disconnect).`,
				});
			}
			await audit(ctx, {
				action: "delete",
				resourceType: "gitProvider",
				resourceId: connection.connectionId,
				resourceName: `GitHub Deployments: ${connection.githubLogin}`,
			});
			// The watches go with the connection (cascade), and so does the GitHub
			// token's login on the hosts: read them first, delete their docker
			// config dirs after.
			const watches = await listGithubWatchesForConnection(
				input.connectionId,
				ctx.session.activeOrganizationId,
			);
			await deleteGithubConnection(
				input.connectionId,
				ctx.session.activeOrganizationId,
			);
			await removeGhcrWatchConfigDirs(
				watches.map((watch) => watch.watchId),
				ctx.session.activeOrganizationId,
			);
			return true;
		}),

	watches: withPermission("gitProviders", "read")
		.meta({
			openapi: {
				method: "GET",
				path: "/githubDeployment.watches",
				description:
					"List the services of this organization that follow GitHub Deployments (a member only sees the services they were given access to): serviceType (application or compose), serviceId, connectionId, owner, repo, environment, enabled, postLogUrl, the last GitHub deployment id handled, the one in flight, when it was last checked and the last error.",
			},
		})
		.query(async ({ ctx }) => {
			const organizationId = ctx.session.activeOrganizationId;
			// Same scoping as the other service lists: owners and admins see the
			// organization, a member only the services in their accessedServices.
			const accessedServices =
				ctx.user.role !== "owner" && ctx.user.role !== "admin"
					? (await findMemberByUserId(ctx.user.id, organizationId))
							.accessedServices
					: null;
			const rows = await listGithubWatchesForOrganization(
				organizationId,
				accessedServices,
			);
			return rows.map(presentGithubWatch);
		}),

	watchOne: withPermission("gitProviders", "read")
		.meta({
			openapi: {
				method: "GET",
				path: "/githubDeployment.watchOne",
				description:
					"Read the 'Deploy from GitHub Deployments' settings of one application or compose stack, or null when it has none: connectionId, owner, repo, environment, enabled, postLogUrl and the poller's progress (last deployment id handled, in flight, last check, last error).",
			},
		})
		.input(apiGithubDeploymentWatchOne)
		.query(async ({ ctx, input }) => {
			await checkServicePermissionAndAccess(ctx, input.serviceId, {
				service: ["read"],
			});
			const watch = await findGithubWatch(input.serviceType, input.serviceId);
			if (!watch || watch.organizationId !== ctx.session.activeOrganizationId) {
				return null;
			}
			return presentGithubWatch(watch);
		}),

	watchSet: withPermission("gitProviders", "create")
		.use(requireSensitiveVerification)
		.meta({
			openapi: {
				method: "POST",
				path: "/githubDeployment.watchSet",
				description:
					'Make an application or compose stack follow GitHub Deployments, or change/disable it. Dokploy then polls owner/repo for deployments of the given environment (default production) and deploys the ones whose payload is {"dokploy":{"serviceId":"<this service>","image":"<repository>@sha256:<64 hex>"}}. The image must be pinned by digest and be a new digest of the repository the service already runs. Existing deployments are never replayed: only ones created after this is set. Changing the repository, environment or connection, or turning a disabled watch back on, resets that starting point. When several deployments are waiting only the newest is deployed; the older ones are answered as inactive. Statuses sent to GitHub carry fixed text only; set postLogUrl to also send the Dokploy dashboard link as log_url (off by default). Needs the gitProviders and deployment create permissions plus create access to the service, and a GitHub connection you may use (your own, one shared with the organization, or any for an owner or admin). Refused with a conflict when GitHub Actions deployed this service in the last 24 hours (or has a build live for it), because two deployers would write its image; send override true to proceed.',
			},
		})
		.input(apiGithubDeploymentWatchSet)
		.mutation(async ({ ctx, input }) => {
			assertSelfHosted();
			await checkServicePermissionAndAccess(ctx, input.serviceId, {
				service: ["create"],
				deployment: ["create"],
			});
			const organizationId = ctx.session.activeOrganizationId;
			await assertNotGhaConnected(input.serviceType, input.serviceId);
			// The service has to exist, be of the stated type and be this organization's.
			const service =
				input.serviceType === "application"
					? await findApplicationById(input.serviceId).catch(() => null)
					: await findComposeById(input.serviceId).catch(() => null);
			if (
				!service ||
				service.environment.project.organizationId !== organizationId
			) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Service not found",
				});
			}
			// Also on an unchanged connection: being allowed to deploy a service is
			// not being allowed to spend another member's GitHub token.
			const connection = await requireConnectionToUse(ctx, input.connectionId);
			// Two deployers: the dokploy-deploy action already pushes to this
			// service. Both would write its image; refuse unless told to go on.
			const { override, ...watchInput } = input;
			if (watchInput.enabled && !override) {
				const existing = await findGithubWatch(
					input.serviceType,
					input.serviceId,
				);
				// A watch that is already on is the pull deployer itself.
				if (!existing?.enabled) {
					const other = await findRecentOtherGithubDeployer(
						input.serviceType,
						input.serviceId,
					);
					if (other) {
						throw new TRPCError({
							code: "CONFLICT",
							message: `This service was deployed by GitHub Actions in the last 24 hours ("${other.title}"). Following GitHub Deployments as well would give it two deployers writing its image. Switch the workflow to the Deployments flow first, or set override to true to continue.`,
						});
					}
				}
			}
			const watch = await upsertGithubWatch({
				...watchInput,
				organizationId,
				// The saver claims the watch: the poller uses the connection's token for
				// it only while the connection is shared or this user owns it (or is an
				// owner or admin). T-13796.
				createdByUserId: ctx.user.id,
				// Only the connection's owner saving the watch takes it over; anyone
				// else saving an existing watch leaves its creator as it is.
				claim: ownsGithubConnection(connection, viewerOf(ctx)),
			});
			// A watch that is off has no use for a login on any host.
			if (!watch.enabled) {
				await removeGhcrWatchConfigDirs([watch.watchId], organizationId);
			}
			await audit(ctx, {
				action: "update",
				resourceType: input.serviceType,
				resourceId: input.serviceId,
				resourceName: `GitHub Deployments: ${input.owner}/${input.repo}`,
			});
			return presentGithubWatch(watch);
		}),

	watchRemove: withPermission("gitProviders", "create")
		.use(requireSensitiveVerification)
		.meta({
			openapi: {
				method: "POST",
				path: "/githubDeployment.watchRemove",
				description:
					"Stop a service from following GitHub Deployments and forget its progress. The service and its current deployment are left as they are.",
			},
		})
		.input(apiGithubDeploymentWatchOne)
		.mutation(async ({ ctx, input }) => {
			await checkServicePermissionAndAccess(ctx, input.serviceId, {
				service: ["create"],
				deployment: ["create"],
			});
			await assertNotGhaConnected(input.serviceType, input.serviceId);
			const watch = await findGithubWatch(input.serviceType, input.serviceId);
			if (!watch || watch.organizationId !== ctx.session.activeOrganizationId) {
				return true;
			}
			await deleteGithubWatch(input.serviceType, input.serviceId);
			await removeGhcrWatchConfigDirs([watch.watchId], watch.organizationId);
			await audit(ctx, {
				action: "update",
				resourceType: input.serviceType,
				resourceId: input.serviceId,
				resourceName: "GitHub Deployments: stopped following",
			});
			return true;
		}),
});
