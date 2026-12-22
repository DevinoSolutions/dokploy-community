import {
	assertCanUseServiceGitProviders,
	assertNetworkIdsAttachableToResource,
	assertPreviewMatchesAuthSettings,
	// build-policy hook: required-checks support check at the API boundary.
	assertRequiredChecksSupportedForUpdate,
	assertServiceCredentialAccess,
	assertServiceReferencesInOrganization,
	cancelBuildServerDeploymentsForService,
	clearOldDeployments,
	createApplication,
	createDomain,
	deleteAllMiddlewares,
	deprovisionCloudflareForDomains,
	disableHighAvailability,
	enableHighAvailability,
	findApplicationById,
	findDomainsByApplicationId,
	findEnvironmentById,
	findPreviewDeploymentsByApplicationId,
	findProjectById,
	generateTraefikMeDomain,
	getAccessibleServerIds,
	getApplicationStats,
	getContainerLogs,
	getForwardAuthSettings,
	getHighAvailabilityReplicas,
	getHighAvailabilityStatus,
	getWebServerSettings,
	IS_CLOUD,
	// build-policy hook: narrows a thrown support error to a 400.
	isBuildPolicyError,
	mechanizeDockerContainer,
	readConfig,
	readRemoteConfig,
	rebalanceHighAvailability,
	removeDeployments,
	removeDirectoryCode,
	removeMonitoringDirectory,
	removePreviewDeployment,
	removeService,
	removeTraefikConfig,
	removeUptimelyServiceRows,
	requestLiveBuildDeploy,
	startService,
	startServiceRemote,
	stopService,
	stopServiceRemote,
	unzipDrop,
	updateApplication,
	updateApplicationStatus,
	updateDeploymentStatus,
	withdrawLiveBuildDeploy,
	writeConfig,
	writeConfigRemote,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { getBuildOriginsByService } from "@dokploy/server/services/build-origin";
import {
	buildOriginJobFields,
	describeServiceBuild,
} from "@dokploy/server/services/build-origin-shared";
import { removeGhaConnectionsForServices } from "@dokploy/server/services/gha-connect/store";
import { canEditDeployGitSource } from "@dokploy/server/services/git-provider";
import {
	addNewService,
	assertEnvironmentInOrganization,
	assertNoTraefikLabels,
	checkEnvironmentAccess,
	checkServiceAccess,
	checkServicePermissionAndAccess,
	findMemberByUserId,
	getDomainRestriction,
	hasPermission,
	isDomainAllowed,
	previewViolation,
} from "@dokploy/server/services/permission";
import {
	deletedServiceResult,
	listEnvKeys,
	movedServiceResult,
	redactBasicAuthPasswords,
	redactRegistryAwsKeys,
	serviceStatusResult,
	shapeServiceRead,
} from "@dokploy/server/services/service-secrets";
import {
	getVaultRedeployStatus,
	resetVaultRedeployState,
} from "@dokploy/server/services/vault-redeploy";
import { checkoutPathSchema } from "@dokploy/server/utils/compose-path";
import { assertGitUrlSaveable } from "@dokploy/server/utils/providers/git-url";
import { watchPathsSaveGuard } from "@dokploy/server/utils/watch-paths/assert-watch-paths-saveable";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import { zfd } from "zod-form-data";
import {
	createTRPCRouter,
	protectedProcedure,
	requireSensitiveVerification,
	withPermission,
} from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import { auditCancel } from "@/server/api/utils/cancel-audit";
import {
	assertAppNameReadable,
	assertServerReachable,
} from "@/server/api/utils/container-service-access";
import {
	assertCanPrioritize,
	recordPriorityUse,
} from "@/server/api/utils/deploy-priority";
import {
	assertRedeployable,
	assertSourceChangeAllowed,
} from "@/server/api/utils/gha-provider-guard";
import { cancelRunningDeploymentLocally } from "@/server/api/utils/local-cancel";
import { assertLocalHostAccess } from "@/server/api/utils/local-host-access";
import { coalesceManualApplicationDeploy } from "@/server/api/utils/manual-application-coalesce";
import { serializeManualDeploy } from "@/server/api/utils/manual-deploy-lock";
import { getRailpackVersions } from "@/server/api/utils/railpack-versions";
import { assertServerInOrganization } from "@/server/api/utils/server-org-scope";
import {
	readServiceWatchdogExclusion,
	writeServiceWatchdogExclusion,
} from "@/server/api/utils/watchdog-exclusion";
import {
	apiCreateApplication,
	apiDeployApplication,
	apiFindMonitoringStats,
	apiFindOneApplication,
	apiReadApplication,
	apiRedeployApplication,
	apiReloadApplication,
	apiSaveBitbucketProvider,
	apiSaveBuildType,
	apiSaveDockerProvider,
	apiSaveEnvironmentVariables,
	apiSaveGiteaProvider,
	apiSaveGithubProvider,
	apiSaveGitlabProvider,
	apiSaveGitProvider,
	apiUpdateApplication,
	applications,
	deployHook,
	environments,
	projects,
} from "@/server/db/schema";
import type { DeploymentJob } from "@/server/queues/queue-types";
import {
	cleanQueuesByApplication,
	keepOldestQueuesByApplication,
	killDockerBuild,
	myQueue,
} from "@/server/queues/queueSetup";
import { cancelDeployment, deploy } from "@/server/utils/deploy";

function resolveDockerProviderFields(
	input: z.infer<typeof apiSaveDockerProvider>,
) {
	const base = {
		dockerImage: input.dockerImage,
		sourceType: "docker" as const,
		isPreviewDeploymentsActive: false,
	};

	if (input.registryId && input.registryId !== "none") {
		return {
			...base,
			registryId: input.registryId,
			username: null,
			password: null,
			registryUrl: null,
		};
	}

	return {
		...base,
		registryId: null,
		username: input.username,
		password: input.password,
		registryUrl: input.registryUrl,
	};
}

// picomatch GHSA-fc5q-39xc-vjpf: a pattern the validator refuses is saveable
// only when it is already stored on the unit being saved.
const assertApplicationWatchPaths = watchPathsSaveGuard((id) =>
	findApplicationById(id),
);

export const applicationRouter = createTRPCRouter({
	create: protectedProcedure
		.input(apiCreateApplication)
		.mutation(async ({ input, ctx }) => {
			try {
				const environment = await findEnvironmentById(input.environmentId);
				const project = await findProjectById(environment.projectId);

				await checkServiceAccess(ctx, project.projectId, "create");

				const webServerSettings = await getWebServerSettings();
				if (
					(IS_CLOUD || webServerSettings?.remoteServersOnly) &&
					!input.serverId
				) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You need to use a server to create an application",
					});
				}

				if (project.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to access this project",
					});
				}

				if (input.serverId) {
					const accessibleIds = await getAccessibleServerIds(ctx.session);
					if (!accessibleIds.has(input.serverId)) {
						throw new TRPCError({
							code: "UNAUTHORIZED",
							message: "You are not authorized to access this server",
						});
					}
				}

				const newApplication = await createApplication(input);

				await addNewService(ctx, newApplication.applicationId);
				await audit(ctx, {
					action: "create",
					resourceType: "service",
					resourceId: newApplication.applicationId,
					resourceName: newApplication.appName,
				});
				return newApplication;
			} catch (error: unknown) {
				console.log("error", error);
				if (error instanceof TRPCError) {
					throw error;
				}
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error creating the application",
					cause: error,
				});
			}
		}),

	deployNginxQuickstart: protectedProcedure
		.input(
			z.object({
				environmentId: z.string().min(1),
				serverId: z.string().min(1).optional(),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			const environment = await findEnvironmentById(input.environmentId);
			const project = await findProjectById(environment.projectId);

			await checkServiceAccess(ctx, project.projectId, "create");

			if (project.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this project",
				});
			}

			if (IS_CLOUD && !input.serverId) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "You need to use a server to create an application",
				});
			}

			if (input.serverId) {
				const accessibleIds = await getAccessibleServerIds(ctx.session);
				if (!accessibleIds.has(input.serverId)) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to access this server",
					});
				}
			}

			const suffix = nanoid(6).toLowerCase();
			const newApplication = await createApplication({
				name: "Hello World",
				appName: `hello-world-${suffix}`,
				description: "Nginx demo app created by the onboarding wizard",
				environmentId: input.environmentId,
				serverId: input.serverId,
				sourceType: "docker",
			});

			await addNewService(ctx, newApplication.applicationId);

			await updateApplication(newApplication.applicationId, {
				dockerImage: "nginxdemos/hello",
				sourceType: "docker",
				applicationStatus: "idle",
			});

			// The fork's `generateTraefikMeDomain` takes the project id (so the
			// organization/project wildcard base applies) and returns
			// `{ domain, baseDomain, source }` rather than a bare host string.
			const generated = await generateTraefikMeDomain(
				newApplication.appName,
				ctx.user.ownerId,
				input.serverId,
				project.projectId,
			);

			const host = generated.domain;
			const domain = isDomainAllowed(await getDomainRestriction(ctx), {
				host,
				https: false,
			})
				? await createDomain({
						host,
						port: 80,
						https: false,
						applicationId: newApplication.applicationId,
						domainType: "application",
					})
				: null;

			await audit(ctx, {
				action: "create",
				resourceType: "service",
				resourceId: newApplication.applicationId,
				resourceName: newApplication.appName,
			});

			const jobData: DeploymentJob = {
				applicationId: newApplication.applicationId,
				titleLog: "Onboarding quickstart deployment",
				descriptionLog: "",
				type: "deploy",
				applicationType: "application",
				server: !!input.serverId,
				serverId: input.serverId,
			};

			if (IS_CLOUD && input.serverId) {
				deploy(jobData).catch((error) => {
					console.error("Background deployment failed:", error);
				});
			} else {
				await myQueue.add(
					"deployments",
					{ ...jobData },
					{ removeOnComplete: true, removeOnFail: true },
				);
			}

			await audit(ctx, {
				action: "deploy",
				resourceType: "application",
				resourceId: newApplication.applicationId,
				resourceName: newApplication.appName,
			});

			return {
				applicationId: newApplication.applicationId,
				domainUrl: domain ? `http://${domain.host}` : null,
			};
		}),

	one: protectedProcedure
		.meta({
			openapi: {
				method: "GET",
				path: "/application.one",
				description:
					"Read one application. Also returns buildOrigin and buildRunUrl for the service as a whole (the latest deployment with status done, else the latest of any status), and every entry of deployments carries its own buildOrigin and buildRunUrl. buildOrigin: where the image was built ('dokploy' = Dokploy built it from source, 'github-actions' = built in GitHub Actions and deployed by digest, 'external' = a prebuilt image Dokploy only pulls). buildRunUrl: the GitHub Actions run that built it, when known. For GitHub Actions services also buildRepository (owner/repo), buildCommitSha, buildEnvironment, buildRunId and buildDeployedAt, each null when not known, and buildRolledBack (true when the GitHub Actions rollback deploy is what runs now: the workflow checks failed and the earlier image runs again; buildCommitSha and buildDeployedAt are then the rollback's), plus buildRollbackRunId (the run the action rolled back after) and buildRollbackFailure ('checks' = it deployed and then failed its checks, 'deploy' = the deploy itself failed), each null when not rolled back.",
			},
		})
		.input(apiReadApplication)
		.query(async ({ input, ctx }) => {
			await checkServiceAccess(ctx, input.applicationId, "read");
			const application = await findApplicationById(input.applicationId);
			if (
				application.environment.project.organizationId !==
				ctx.session.activeOrganizationId
			) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this application",
				});
			}

			let hasGitProviderAccess = true;
			let unauthorizedProvider: string | null = null;

			const getGitProviderId = () => {
				switch (application.sourceType) {
					case "github":
						return application.github?.gitProviderId;
					case "gitlab":
						return application.gitlab?.gitProviderId;
					case "bitbucket":
						return application.bitbucket?.gitProviderId;
					case "gitea":
						return application.gitea?.gitProviderId;
					default:
						return null;
				}
			};

			const gitProviderId = getGitProviderId();

			if (gitProviderId) {
				const canEdit = await canEditDeployGitSource(
					gitProviderId,
					ctx.session,
				);
				if (!canEdit) {
					hasGitProviderAccess = false;
					unauthorizedProvider = application.sourceType;
				}
			}

			const canEdit = await hasPermission(ctx, { service: ["create"] });
			const canDeploy = await hasPermission(ctx, { deployment: ["create"] });
			const shaped = shapeServiceRead(application, input.includeEnv);
			return {
				// The AWS ECR keys of a linked registry are never part of a read
				// (the finder loads them for the deploy path only).
				// The basic-auth passwords of the Security tab go only to a caller who
				// may edit the service (its edit form reads them back).
				...redactBasicAuthPasswords(
					redactRegistryAwsKeys(shaped, { keepAccessKeyId: canEdit }),
					{ keepPasswords: canEdit },
				),
				// The registry password and the deploy webhook token go only to
				// the roles that can edit or deploy the service. Read from the
				// shaped row so an MCP redaction (includeEnv: false) stays blanked.
				password: canEdit ? shaped.password : null,
				refreshToken: canDeploy ? shaped.refreshToken : null,
				hasGitProviderAccess,
				unauthorizedProvider,
				// Where the image was built, from the latest done deployment (T-12149).
				...describeServiceBuild(application.deployments ?? [], {
					kind: "application",
					sourceType: application.sourceType,
				}),
			};
		}),

	envKeys: protectedProcedure
		.input(apiFindOneApplication)
		.query(async ({ input, ctx }) => {
			await checkServiceAccess(ctx, input.applicationId, "read");
			const application = await findApplicationById(input.applicationId);
			if (
				application.environment.project.organizationId !==
				ctx.session.activeOrganizationId
			) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this application",
				});
			}
			// Names only: the values never leave the server.
			return {
				env: listEnvKeys(application.env),
				buildArgs: listEnvKeys(application.buildArgs),
				buildSecrets: listEnvKeys(application.buildSecrets),
			};
		}),

	reload: protectedProcedure
		.input(apiReloadApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			const application = await findApplicationById(input.applicationId);

			try {
				await updateApplicationStatus(input.applicationId, "idle");
				await mechanizeDockerContainer(application);
				await updateApplicationStatus(input.applicationId, "done");
				await audit(ctx, {
					action: "reload",
					resourceType: "application",
					resourceId: application.applicationId,
					resourceName: application.appName,
				});
				return true;
			} catch (error) {
				await updateApplicationStatus(input.applicationId, "error");
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: "Error reloading application",
					cause: error,
				});
			}
		}),

	delete: protectedProcedure
		.use(requireSensitiveVerification)
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServiceAccess(ctx, input.applicationId, "delete");
			const application = await findApplicationById(input.applicationId);

			if (
				application.environment.project.organizationId !==
				ctx.session.activeOrganizationId
			) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to delete this application",
				});
			}

			// Domains are FK-cascade deleted with the application, so de-provision
			// any Cloudflare publishing BEFORE the row (and its domains) is removed.
			const appDomains = await findDomainsByApplicationId(input.applicationId);
			await deprovisionCloudflareForDomains(appDomains);
			const previewDeploymentsList =
				await findPreviewDeploymentsByApplicationId(input.applicationId);

			for (const previewDeployment of previewDeploymentsList) {
				try {
					await removePreviewDeployment(previewDeployment.previewDeploymentId);
				} catch (_) {}
			}

			// A service that follows GitHub Actions releases owns a connection row and
			// a watch: they go with it, in the same transaction.
			const result = await db.transaction(async (tx) => {
				const deleted = await tx
					.delete(applications)
					.where(eq(applications.applicationId, input.applicationId))
					.returning();
				await removeGhaConnectionsForServices(
					[{ serviceType: "application", serviceId: input.applicationId }],
					tx,
				);
				return deleted;
			});

			await removeUptimelyServiceRows([
				{ serviceType: "application", serviceId: input.applicationId },
			]);

			if (!IS_CLOUD) {
				await cleanQueuesByApplication(input.applicationId);
			}

			const cleanupOperations = [
				async () => await deleteAllMiddlewares(application),
				async () => await removeDeployments(application),
				async () =>
					await removeDirectoryCode(application.appName, application.serverId),
				async () =>
					await removeMonitoringDirectory(
						application.appName,
						application.serverId,
					),
				async () =>
					await removeTraefikConfig(application.appName, application.serverId),
				async () =>
					await removeService(application?.appName, application.serverId),
			];

			for (const operation of cleanupOperations) {
				try {
					await operation();
				} catch (_) {}
			}

			await audit(ctx, {
				action: "delete",
				resourceType: "service",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return deletedServiceResult(application, "applicationId");
		}),

	stop: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			const service = await findApplicationById(input.applicationId);
			if (service.serverId) {
				await stopServiceRemote(service.serverId, service.appName);
			} else {
				await stopService(service.appName);
			}
			await updateApplicationStatus(input.applicationId, "idle");
			await audit(ctx, {
				action: "stop",
				resourceType: "application",
				resourceId: service.applicationId,
				resourceName: service.appName,
			});
			return serviceStatusResult(service, "applicationId", "idle");
		}),

	start: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			const service = await findApplicationById(input.applicationId);
			if (service.serverId) {
				await startServiceRemote(service.serverId, service.appName);
			} else {
				await startService(service.appName);
			}
			await updateApplicationStatus(input.applicationId, "done");
			await audit(ctx, {
				action: "start",
				resourceType: "application",
				resourceId: service.applicationId,
				resourceName: service.appName,
			});
			return serviceStatusResult(service, "applicationId", "done");
		}),

	redeploy: protectedProcedure
		.input(apiRedeployApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			if (input.priority) await assertCanPrioritize(ctx);
			if (input.deploymentId) {
				await requestLiveBuildDeploy({
					deploymentId: input.deploymentId,
					kind: "application",
					serviceId: input.applicationId,
				});
			}
			try {
				const application = await findApplicationById(input.applicationId);
				await assertRedeployable(application, input.applicationId);
				const jobData: DeploymentJob = {
					applicationId: input.applicationId,
					titleLog: input.title || "Rebuild deployment",
					descriptionLog: input.description || "",
					type: "redeploy",
					applicationType: "application",
					server: !!application.serverId,
					serverId: application.serverId ?? undefined,
					...buildOriginJobFields(input),
				};

				if (IS_CLOUD && application.serverId) {
					deploy(jobData).catch((error) => {
						console.error("Background deployment failed:", error);
					});
					await audit(ctx, {
						action: "rebuild",
						resourceType: "application",
						resourceId: application.applicationId,
						resourceName: application.appName,
					});
					if (!input.priority) return true;
					// Cloud runs the deploy straight away: there is no queue to go ahead
					// in, and the caller is told so rather than left to assume.
					return {
						success: true,
						message: "Redeployment started",
						applicationId: application.applicationId,
						priority: await recordPriorityUse(ctx, {
							resourceType: "application",
							resourceId: application.applicationId,
							resourceName: application.appName,
							via: "redeploy",
							outcome: undefined,
						}),
					};
				}
				const addJob = () =>
					myQueue.add(
						"deployments",
						{
							...jobData,
							...(input.priority
								? { priority: true, priorityBy: ctx.user.id }
								: {}),
						},
						{
							removeOnComplete: true,
							removeOnFail: true,
						},
					);
				// A priority request wants to jump the queue, so it is never folded into
				// a waiting job. Everything else coalesces and queues as one step per
				// application (see the compose router). A waiting deploy that took this
				// one over means there is nothing to enqueue.
				const queued = input.priority
					? await addJob()
					: await serializeManualDeploy(
							`application:${input.applicationId}`,
							async () =>
								(
									await coalesceManualApplicationDeploy(
										application,
										jobData,
										ctx,
									)
								).merged
									? undefined
									: addJob(),
						);
				await audit(ctx, {
					action: "rebuild",
					resourceType: "application",
					resourceId: application.applicationId,
					resourceName: application.appName,
				});
				if (!input.priority) return;
				const priority = await recordPriorityUse(ctx, {
					resourceType: "application",
					resourceId: application.applicationId,
					resourceName: application.appName,
					via: "redeploy",
					jobId: queued?.id,
					outcome: queued?.priority,
				});
				return {
					success: true,
					message: "Redeployment queued",
					applicationId: application.applicationId,
					priority,
				};
			} catch (error) {
				// The deploy was never queued: the run poller owns the row again.
				if (input.deploymentId)
					await withdrawLiveBuildDeploy(input.deploymentId);
				throw error;
			}
		}),
	saveEnvironment: protectedProcedure
		.input(apiSaveEnvironmentVariables)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				envVars: ["write"],
			});
			await updateApplication(input.applicationId, {
				env: input.env,
				buildArgs: input.buildArgs,
				buildSecrets: input.buildSecrets,
				createEnvFile: input.createEnvFile,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	saveBuildType: protectedProcedure
		.input(apiSaveBuildType)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await updateApplication(input.applicationId, {
				buildType: input.buildType,
				dockerfile: input.dockerfile,
				publishDirectory: input.publishDirectory,
				dockerContextPath: input.dockerContextPath,
				dockerBuildStage: input.dockerBuildStage,
				herokuVersion: input.herokuVersion,
				isStaticSpa: input.isStaticSpa,
				railpackVersion: input.railpackVersion,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	saveGithubProvider: protectedProcedure
		.input(apiSaveGithubProvider)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertSourceChangeAllowed({
				serviceType: "application",
				serviceId: input.applicationId,
				nextSourceType: "github",
			});
			// The provider supplies the credentials this application clones with: it has to be
			// the caller's organization's (T-6895).
			await assertServiceReferencesInOrganization(
				{ githubId: input.githubId },
				ctx.session.activeOrganizationId,
			);
			// Being in the organization is not enough: the caller has to be able to use
			// this provider (own, shared or assigned), as the provider picker implies.
			await assertCanUseServiceGitProviders(
				{
					githubId: input.githubId,
					repository: input.repository,
					owner: input.owner,
					sourceType: "github",
				},
				() => findApplicationById(input.applicationId),
				ctx.session,
			);
			// picomatch GHSA-fc5q-39xc-vjpf: a refused pattern is saveable only
			// when it is already stored on this application.
			await assertApplicationWatchPaths(input.applicationId, input.watchPaths);
			await assertServiceCredentialAccess(ctx.session, input);
			await updateApplication(input.applicationId, {
				repository: input.repository,
				branch: input.branch,
				sourceType: "github",
				owner: input.owner,
				buildPath: input.buildPath,
				githubId: input.githubId,
				watchPaths: input.watchPaths,
				triggerType: input.triggerType,
				enableSubmodules: input.enableSubmodules,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	saveGitlabProvider: protectedProcedure
		.input(apiSaveGitlabProvider)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertSourceChangeAllowed({
				serviceType: "application",
				serviceId: input.applicationId,
				nextSourceType: "gitlab",
			});
			// The provider supplies the credentials this application clones with: it has to be
			// the caller's organization's (T-6895).
			await assertServiceReferencesInOrganization(
				{ gitlabId: input.gitlabId },
				ctx.session.activeOrganizationId,
			);
			// Being in the organization is not enough: the caller has to be able to use
			// this provider (own, shared or assigned), as the provider picker implies.
			await assertCanUseServiceGitProviders(
				{
					gitlabId: input.gitlabId,
					gitlabRepository: input.gitlabRepository,
					gitlabOwner: input.gitlabOwner,
					gitlabProjectId: input.gitlabProjectId,
					gitlabPathNamespace: input.gitlabPathNamespace,
					sourceType: "gitlab",
				},
				() => findApplicationById(input.applicationId),
				ctx.session,
			);
			// picomatch GHSA-fc5q-39xc-vjpf: a refused pattern is saveable only
			// when it is already stored on this application.
			await assertApplicationWatchPaths(input.applicationId, input.watchPaths);
			await assertServiceCredentialAccess(ctx.session, input);
			await updateApplication(input.applicationId, {
				gitlabRepository: input.gitlabRepository,
				gitlabOwner: input.gitlabOwner,
				gitlabBranch: input.gitlabBranch,
				gitlabBuildPath: input.gitlabBuildPath,
				sourceType: "gitlab",
				gitlabId: input.gitlabId,
				gitlabProjectId: input.gitlabProjectId,
				gitlabPathNamespace: input.gitlabPathNamespace,
				watchPaths: input.watchPaths,
				enableSubmodules: input.enableSubmodules,
				isPreviewDeploymentsActive: false,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	saveBitbucketProvider: protectedProcedure
		.input(apiSaveBitbucketProvider)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertSourceChangeAllowed({
				serviceType: "application",
				serviceId: input.applicationId,
				nextSourceType: "bitbucket",
			});
			// The provider supplies the credentials this application clones with: it has to be
			// the caller's organization's (T-6895).
			await assertServiceReferencesInOrganization(
				{ bitbucketId: input.bitbucketId },
				ctx.session.activeOrganizationId,
			);
			// Being in the organization is not enough: the caller has to be able to use
			// this provider (own, shared or assigned), as the provider picker implies.
			await assertCanUseServiceGitProviders(
				{
					bitbucketId: input.bitbucketId,
					bitbucketRepository: input.bitbucketRepository,
					bitbucketOwner: input.bitbucketOwner,
					bitbucketRepositorySlug: input.bitbucketRepositorySlug,
					sourceType: "bitbucket",
				},
				() => findApplicationById(input.applicationId),
				ctx.session,
			);
			// picomatch GHSA-fc5q-39xc-vjpf: a refused pattern is saveable only
			// when it is already stored on this application.
			await assertApplicationWatchPaths(input.applicationId, input.watchPaths);
			await assertServiceCredentialAccess(ctx.session, input);
			await updateApplication(input.applicationId, {
				bitbucketRepository: input.bitbucketRepository,
				bitbucketRepositorySlug: input.bitbucketRepositorySlug,
				bitbucketOwner: input.bitbucketOwner,
				bitbucketBranch: input.bitbucketBranch,
				bitbucketBuildPath: input.bitbucketBuildPath,
				sourceType: "bitbucket",
				bitbucketId: input.bitbucketId,
				watchPaths: input.watchPaths,
				enableSubmodules: input.enableSubmodules,
				isPreviewDeploymentsActive: false,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	saveGiteaProvider: protectedProcedure
		.input(apiSaveGiteaProvider)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertSourceChangeAllowed({
				serviceType: "application",
				serviceId: input.applicationId,
				nextSourceType: "gitea",
			});
			// The provider supplies the credentials this application clones with: it has to be
			// the caller's organization's (T-6895).
			await assertServiceReferencesInOrganization(
				{ giteaId: input.giteaId },
				ctx.session.activeOrganizationId,
			);
			// Being in the organization is not enough: the caller has to be able to use
			// this provider (own, shared or assigned), as the provider picker implies.
			await assertCanUseServiceGitProviders(
				{
					giteaId: input.giteaId,
					giteaRepository: input.giteaRepository,
					giteaOwner: input.giteaOwner,
					sourceType: "gitea",
				},
				() => findApplicationById(input.applicationId),
				ctx.session,
			);
			// picomatch GHSA-fc5q-39xc-vjpf: a refused pattern is saveable only
			// when it is already stored on this application.
			await assertApplicationWatchPaths(input.applicationId, input.watchPaths);
			await assertServiceCredentialAccess(ctx.session, input);
			await updateApplication(input.applicationId, {
				giteaRepository: input.giteaRepository,
				giteaOwner: input.giteaOwner,
				giteaBranch: input.giteaBranch,
				giteaBuildPath: input.giteaBuildPath,
				sourceType: "gitea",
				giteaId: input.giteaId,
				watchPaths: input.watchPaths,
				enableSubmodules: input.enableSubmodules,
				isPreviewDeploymentsActive: false,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	saveDockerProvider: protectedProcedure
		.input(apiSaveDockerProvider)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertSourceChangeAllowed({
				serviceType: "application",
				serviceId: input.applicationId,
				nextSourceType: "docker",
			});
			const fields = resolveDockerProviderFields(input);
			// The registry supplies the credentials the image is pulled with: it has
			// to be the caller's organization's (T-6895).
			await assertServiceReferencesInOrganization(
				{ registryId: fields.registryId },
				ctx.session.activeOrganizationId,
			);
			await updateApplication(input.applicationId, fields);
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	saveGitProvider: protectedProcedure
		.input(apiSaveGitProvider)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertSourceChangeAllowed({
				serviceType: "application",
				serviceId: input.applicationId,
				nextSourceType: "git",
			});
			// The SSH key supplies the credentials this application clones with: it has to be
			// the caller's organization's (T-6895).
			await assertServiceReferencesInOrganization(
				{ customGitSSHKeyId: input.customGitSSHKeyId },
				ctx.session.activeOrganizationId,
			);
			// Only a remote repository is cloned; a value kept as it is stays saveable (T-8420).
			assertGitUrlSaveable(
				input.customGitUrl,
				(await findApplicationById(input.applicationId)).customGitUrl,
			);
			// picomatch GHSA-fc5q-39xc-vjpf: a refused pattern is saveable only
			// when it is already stored on this application.
			await assertApplicationWatchPaths(input.applicationId, input.watchPaths);
			await assertServiceCredentialAccess(ctx.session, input);
			await updateApplication(input.applicationId, {
				customGitBranch: input.customGitBranch,
				customGitBuildPath: input.customGitBuildPath,
				customGitUrl: input.customGitUrl,
				customGitSSHKeyId: input.customGitSSHKeyId,
				sourceType: "git",
				watchPaths: input.watchPaths,
				enableSubmodules: input.enableSubmodules,
				isPreviewDeploymentsActive: false,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	disconnectGitProvider: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertSourceChangeAllowed({
				serviceType: "application",
				serviceId: input.applicationId,
				nextSourceType: "github",
			});
			await updateApplication(input.applicationId, {
				repository: null,
				branch: null,
				owner: null,
				buildPath: "/",
				githubId: null,
				triggerType: "push",

				gitlabRepository: null,
				gitlabOwner: null,
				gitlabBranch: null,
				gitlabBuildPath: null,
				gitlabId: null,
				gitlabProjectId: null,
				gitlabPathNamespace: null,

				bitbucketRepository: null,
				bitbucketOwner: null,
				bitbucketBranch: null,
				bitbucketBuildPath: null,
				bitbucketId: null,

				giteaRepository: null,
				giteaOwner: null,
				giteaBranch: null,
				giteaBuildPath: null,
				giteaId: null,

				customGitBranch: null,
				customGitBuildPath: null,
				customGitUrl: null,
				customGitSSHKeyId: null,

				sourceType: "github", // Reset to default
				watchPaths: null,
				enableSubmodules: false,
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	markRunning: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			await updateApplicationStatus(input.applicationId, "running");
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "deploy",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
		}),
	update: protectedProcedure
		.input(apiUpdateApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await assertServiceCredentialAccess(ctx.session, input);
			await assertNoTraefikLabels(ctx, input.labelsSwarm, () =>
				findApplicationById(input.applicationId),
			);

			if (
				input.isPreviewDeploymentsActive !== undefined ||
				input.previewWildcard !== undefined ||
				input.previewHttps !== undefined ||
				input.previewPath !== undefined
			) {
				const restriction = await getDomainRestriction(ctx);
				if (restriction) {
					const current = await findApplicationById(input.applicationId);
					const message = previewViolation(restriction, {
						active:
							input.isPreviewDeploymentsActive ??
							current.isPreviewDeploymentsActive,
						wildcard: input.previewWildcard ?? current.previewWildcard,
						https: input.previewHttps ?? current.previewHttps,
						path: input.previewPath ?? current.previewPath,
					});
					if (message) throw new TRPCError({ code: "FORBIDDEN", message });
				}
			}

			if (
				input.previewWildcard !== undefined ||
				input.previewHttps !== undefined
			) {
				const current = await findApplicationById(input.applicationId);
				const next = {
					previewWildcard: input.previewWildcard ?? current.previewWildcard,
					previewHttps: input.previewHttps ?? current.previewHttps,
				};
				const changed =
					next.previewWildcard !== current.previewWildcard ||
					next.previewHttps !== current.previewHttps;
				const settings =
					current.previewForwardAuthEnabled && changed
						? await getForwardAuthSettings(current.serverId ?? null)
						: undefined;
				if (settings) {
					assertPreviewMatchesAuthSettings(settings, next);
				}
			}

			// Registries, git providers and the SSH key give the build credentials: each
			// one that is set has to be the caller's organization's (T-6895).
			await assertServiceReferencesInOrganization(
				input,
				ctx.session.activeOrganizationId,
			);
			await assertCanUseServiceGitProviders(
				input,
				() => findApplicationById(input.applicationId),
				ctx.session,
			);

			if (input.buildServerId) {
				const accessibleIds = await getAccessibleServerIds(ctx.session);
				if (!accessibleIds.has(input.buildServerId)) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to access this build server",
					});
				}
			}

			await assertSourceChangeAllowed({
				serviceType: "application",
				serviceId: input.applicationId,
				nextSourceType: input.sourceType,
			});
			const { applicationId, ...rest } = input;

			// A URL that is not a remote repository is refused when it is set or
			// changed; a row that already holds one can still be saved (T-8420).
			if (typeof input.customGitUrl === "string") {
				assertGitUrlSaveable(
					input.customGitUrl,
					(await findApplicationById(applicationId)).customGitUrl,
				);
			}
			// Same rule for watch paths (picomatch GHSA-fc5q-39xc-vjpf): a pattern
			// the validator refuses is saveable only when it is already stored.
			await assertApplicationWatchPaths(applicationId, input.watchPaths);

			// >>> build-policy hook: refuse a required check the unit can never
			// satisfy, here rather than on every deploy for ever after. Reading a
			// commit's checks needs a github.com source, a resolvable owner/repo and
			// an authenticated GitHub App installation; without all three the deploy
			// would build, tag and push and only then fail. See finding F in the
			// round-2 review and build-policy/source.ts.
			if (input.requiredChecks !== undefined) {
				const current = await findApplicationById(applicationId);
				try {
					assertRequiredChecksSupportedForUpdate(
						{
							unitName: current.name,
							sourceType: current.sourceType,
							githubId: current.githubId,
							owner: current.owner,
							repository: current.repository,
							customGitUrl: current.customGitUrl,
						},
						{ ...rest, unitName: current.name },
					);
				} catch (error) {
					if (isBuildPolicyError(error)) {
						throw new TRPCError({
							code: "BAD_REQUEST",
							message: error.message,
						});
					}
					throw error;
				}
			}
			// <<< build-policy hook

			if (input.networkIds !== undefined) {
				const application = await findApplicationById(applicationId);
				rest.networkIds = await assertNetworkIdsAttachableToResource(
					input.networkIds,
					ctx.session.activeOrganizationId,
					application.serverId,
				);
			}

			// Switching "Redeploy when a vault secret changes" forgets what was
			// recorded, so the next check takes a fresh baseline.
			const vaultSettingChanged =
				input.vaultRedeployOnChange !== undefined &&
				(await findApplicationById(applicationId)).vaultRedeployOnChange !==
					input.vaultRedeployOnChange;

			const updateApp = await updateApplication(applicationId, {
				...rest,
			});

			if (!updateApp) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error updating application",
				});
			}
			if (vaultSettingChanged) {
				await resetVaultRedeployState("application", applicationId);
			}
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: updateApp.applicationId,
				resourceName: updateApp.appName,
			});
			return true;
		}),
	vaultRedeployStatus: protectedProcedure
		.meta({
			openapi: {
				method: "GET",
				path: "/application.vaultRedeployStatus",
				description:
					"Status of 'Redeploy when a vault secret changes' for one application: whether it is on, whether its env uses ${{vault.*}} references, when the last check ran and how it ended, whether the values differ from the running deployment, the last resolution error (redacted) and when a redeploy was queued. Never returns a value or a fingerprint.",
			},
		})
		.input(apiReadApplication)
		.query(async ({ input, ctx }) => {
			await checkServiceAccess(ctx, input.applicationId, "read");
			const application = await findApplicationById(input.applicationId);
			if (
				application.environment.project.organizationId !==
				ctx.session.activeOrganizationId
			) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this application",
				});
			}
			return getVaultRedeployStatus(
				"application",
				application,
				application.applicationId,
			);
		}),
	getDeployHooks: protectedProcedure
		.input(z.object({ applicationId: z.string().min(1) }))
		.query(async ({ input, ctx }) => {
			await checkServiceAccess(ctx, input.applicationId, "read");
			const row = await db.query.deployHook.findFirst({
				where: eq(deployHook.applicationId, input.applicationId),
			});
			return { deployHooks: row?.hooks ?? null };
		}),
	saveDeployHooks: protectedProcedure
		.input(
			z.object({
				applicationId: z.string().min(1),
				deployHooks: z.string().max(20000).nullable(),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			const existing = await db.query.deployHook.findFirst({
				where: eq(deployHook.applicationId, input.applicationId),
			});
			if (existing) {
				await db
					.update(deployHook)
					.set({ hooks: input.deployHooks })
					.where(eq(deployHook.applicationId, input.applicationId));
			} else {
				await db.insert(deployHook).values({
					applicationId: input.applicationId,
					hooks: input.deployHooks,
				});
			}
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: input.applicationId,
				metadata: { type: "deployHooks" },
			});
			return { success: true };
		}),
	refreshToken: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			await updateApplication(input.applicationId, {
				refreshToken: nanoid(),
			});
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	deploy: protectedProcedure
		.input(apiDeployApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			if (input.priority) await assertCanPrioritize(ctx);
			if (input.deploymentId) {
				await requestLiveBuildDeploy({
					deploymentId: input.deploymentId,
					kind: "application",
					serviceId: input.applicationId,
				});
			}
			try {
				const application = await findApplicationById(input.applicationId);
				await assertRedeployable(application, input.applicationId);
				// Allow overriding the Docker image/tag at deploy time for
				// Docker-source applications. This mirrors the manual "save Docker
				// provider then deploy" workaround as a single call so external
				// pipelines can push a specific tag to deploy.
				if (input.dockerImage?.trim() && application.sourceType === "docker") {
					await updateApplication(input.applicationId, {
						dockerImage: input.dockerImage.trim(),
					});
				}
				const jobData: DeploymentJob = {
					applicationId: input.applicationId,
					titleLog: input.title || "Manual deployment",
					descriptionLog: input.description || "",
					type: "deploy",
					applicationType: "application",
					server: !!application.serverId,
					serverId: application.serverId ?? undefined,
					...buildOriginJobFields(input),
				};
				if (IS_CLOUD && application.serverId) {
					deploy(jobData).catch((error) => {
						console.error("Background deployment failed:", error);
					});
					await audit(ctx, {
						action: "deploy",
						resourceType: "application",
						resourceId: application.applicationId,
						resourceName: application.appName,
					});
					if (!input.priority) return true;
					// Cloud runs the deploy straight away: there is no queue to go ahead
					// in, and the caller is told so rather than left to assume.
					return {
						success: true,
						message: "Deployment started",
						applicationId: application.applicationId,
						priority: await recordPriorityUse(ctx, {
							resourceType: "application",
							resourceId: application.applicationId,
							resourceName: application.appName,
							via: "deploy",
							outcome: undefined,
						}),
					};
				}
				const addJob = () =>
					myQueue.add(
						"deployments",
						{
							...jobData,
							...(input.priority
								? { priority: true, priorityBy: ctx.user.id }
								: {}),
						},
						{
							removeOnComplete: true,
							removeOnFail: true,
						},
					);
				// A priority request wants to jump the queue, so it is never folded into
				// a waiting job. Everything else coalesces and queues as one step per
				// application (see the compose router). A waiting deploy that took this
				// one over means there is nothing to enqueue.
				const queued = input.priority
					? await addJob()
					: await serializeManualDeploy(
							`application:${input.applicationId}`,
							async () =>
								(
									await coalesceManualApplicationDeploy(
										application,
										jobData,
										ctx,
									)
								).merged
									? undefined
									: addJob(),
						);
				await audit(ctx, {
					action: "deploy",
					resourceType: "application",
					resourceId: application.applicationId,
					resourceName: application.appName,
				});
				if (!input.priority) return;
				const priority = await recordPriorityUse(ctx, {
					resourceType: "application",
					resourceId: application.applicationId,
					resourceName: application.appName,
					via: "deploy",
					jobId: queued?.id,
					outcome: queued?.priority,
				});
				return {
					success: true,
					message: "Deployment queued",
					applicationId: application.applicationId,
					priority,
				};
			} catch (error) {
				// The deploy was never queued: the run poller owns the row again.
				if (input.deploymentId)
					await withdrawLiveBuildDeploy(input.deploymentId);
				throw error;
			}
		}),

	cleanQueues: protectedProcedure
		.input(
			apiFindOneApplication.extend({
				mode: z
					.enum(["all", "keepOldest"])
					.default("all")
					.describe(
						'"all" (default) removes every waiting job of the application, PR previews included. "keepOldest" keeps the earliest waiting job of each group of duplicates and removes the later ones; only plain deploy and redeploy jobs of the application are considered (never PR previews), deploy and redeploy are separate, and jobs that differ in freshVolumes, pinnedImage or priority are not duplicates. Active jobs are never touched. keepOldest returns { kept, removed }, each a list of { jobId, enqueuedAt, type }.',
					),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["cancel"],
			});
			const application = await findApplicationById(input.applicationId);
			// The jobs are already gone once the queue helper returns, so a failing
			// audit must not turn the answer into an error and hide what was removed.
			const auditRemoved = async (
				action: "clean_queue" | "keep_oldest_queue",
				metadata: Record<string, unknown>,
			) => {
				await auditCancel(ctx, {
					action,
					targetType: "application",
					targetId: application.applicationId,
					targetName: application.appName,
					applicationId: application.applicationId,
					metadata,
				});
				try {
					await audit(ctx, {
						action: "cancel",
						resourceType: "application",
						resourceId: application.applicationId,
						resourceName: application.appName,
						metadata,
					});
				} catch (error) {
					console.error("cleanQueues audit failed:", error);
				}
			};
			if (input.mode === "keepOldest") {
				const result = await keepOldestQueuesByApplication(input.applicationId);
				if (result.removed.length > 0) {
					await auditRemoved("keep_oldest_queue", {
						queue: "keepOldest",
						removedJobIds: result.removed.map((job) => job.jobId),
					});
				}
				return result;
			}
			const removed = await cleanQueuesByApplication(input.applicationId);
			if (removed > 0) {
				await auditRemoved("clean_queue", { queue: "all", removed });
			}
		}),
	clearDeployments: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			const application = await findApplicationById(input.applicationId);
			await clearOldDeployments(application.applicationId, "application");
			await auditCancel(ctx, {
				action: "clear_deployments",
				targetType: "application",
				targetId: application.applicationId,
				targetName: application.appName,
				applicationId: application.applicationId,
			});
			await audit(ctx, {
				action: "delete",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	// "Exclude from the stuck-deployment watchdog": the service owner can opt out
	// of the automatic failing of stuck deployments (see queues/deployment-watchdog.ts).
	watchdogExclusion: protectedProcedure
		.input(apiFindOneApplication)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["read"],
			});
			return readServiceWatchdogExclusion({
				type: "application",
				id: input.applicationId,
			});
		}),

	setWatchdogExclusion: protectedProcedure
		.input(apiFindOneApplication.extend({ excluded: z.boolean() }))
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			const application = await findApplicationById(input.applicationId);
			const result = await writeServiceWatchdogExclusion(
				{ type: "application", id: input.applicationId },
				input.excluded,
			);
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: input.applicationId,
				resourceName: application.appName,
				metadata: { watchdogExcluded: input.excluded },
			});
			return result;
		}),

	killBuild: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["cancel"],
			});
			const application = await findApplicationById(input.applicationId);
			// A build on a build server is stopped there, by deployment (see
			// deployment-cancel.ts). The `pkill` below only ever runs on the host
			// that serves the application, where it would hit unrelated builds.
			const remote = await cancelBuildServerDeploymentsForService({
				type: "application",
				applicationId: input.applicationId,
			});
			// Not for an application with a build server, even a prebuilt image that
			// deploys on the serving host: this pkill matches "docker build" only, so
			// it cannot stop that pull but could interrupt another app's build here.
			const hostWide = !remote.usesBuildServer && !application.buildServerId;
			if (hostWide) {
				await killDockerBuild("application", application.serverId);
			}
			// One entry per deployment it stopped, so each cancelled deployment can
			// show who stopped it; the one service-level entry when none was.
			for (const deploymentId of remote.deploymentIds.length
				? remote.deploymentIds
				: [undefined]) {
				await auditCancel(ctx, {
					action: "kill_build",
					targetType: "application",
					targetId: application.applicationId,
					targetName: application.appName,
					applicationId: application.applicationId,
					deploymentId,
				});
			}
			await audit(ctx, {
				action: "cancel",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			// What the button tells the user: how many deployments were stopped by
			// id, and what could not be checked. `hostWide` marks the generic stop
			// by command name, which cannot say how many processes it ended.
			return {
				cancelled: remote.cancelled,
				warnings: remote.warnings,
				hostWide,
			};
		}),
	highAvailabilityStatus: protectedProcedure
		.input(
			apiFindOneApplication.extend({ workersOnly: z.boolean().optional() }),
		)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["read"],
			});
			return getHighAvailabilityStatus(input.applicationId, input.workersOnly);
		}),

	highAvailabilityReplicas: protectedProcedure
		.input(apiFindOneApplication)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["read"],
			});
			return getHighAvailabilityReplicas(input.applicationId);
		}),

	setHighAvailability: protectedProcedure
		.input(
			apiFindOneApplication.extend({
				enabled: z.boolean(),
				workersOnly: z.boolean().default(false),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});
			if (input.enabled) {
				try {
					await enableHighAvailability(input.applicationId, input.workersOnly);
				} catch (error) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: error instanceof Error ? error.message : String(error),
					});
				}
			} else {
				await disableHighAvailability(input.applicationId);
			}
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "service",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),

	rebalanceHighAvailability: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["create"],
			});
			await rebalanceHighAvailability(input.applicationId);
			const application = await findApplicationById(input.applicationId);
			await audit(ctx, {
				action: "update",
				resourceType: "service",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),

	readTraefikConfig: protectedProcedure
		.input(apiFindOneApplication)
		.query(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				traefikFiles: ["read"],
			});
			const application = await findApplicationById(input.applicationId);
			let traefikConfig = null;
			if (application.serverId) {
				traefikConfig = await readRemoteConfig(
					application.serverId,
					application.appName,
				);
			} else {
				traefikConfig = readConfig(application.appName);
			}
			return traefikConfig;
		}),

	dropDeployment: protectedProcedure
		.input(
			zfd.formData({
				applicationId: z.string(),
				zip: zfd.file(),
				dropBuildPath: checkoutPathSchema("the build path").optional(),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			const zipFile = input.zip;
			const applicationId = input.applicationId;
			const dropBuildPath = input.dropBuildPath ?? null;

			await checkServicePermissionAndAccess(ctx, applicationId, {
				deployment: ["create"],
			});
			await assertSourceChangeAllowed({
				serviceType: "application",
				serviceId: applicationId,
				nextSourceType: "drop",
			});
			const app = await findApplicationById(applicationId);

			await updateApplication(applicationId, {
				sourceType: "drop",
				dropBuildPath: dropBuildPath || "",
				isPreviewDeploymentsActive: false,
			});

			await unzipDrop(zipFile, app);
			const jobData: DeploymentJob = {
				applicationId: app.applicationId,
				titleLog: "Manual deployment",
				descriptionLog: "",
				type: "deploy",
				applicationType: "application",
				server: !!app.serverId,
				serverId: app.serverId ?? undefined,
			};
			if (IS_CLOUD && app.serverId) {
				deploy(jobData).catch((error) => {
					console.error("Background deployment failed:", error);
				});
				return true;
			}

			await myQueue.add(
				"deployments",
				{ ...jobData },
				{
					removeOnComplete: true,
					removeOnFail: true,
				},
			);
			await audit(ctx, {
				action: "deploy",
				resourceType: "application",
				resourceId: app.applicationId,
				resourceName: app.appName,
			});
			return true;
		}),
	updateTraefikConfig: protectedProcedure
		.input(z.object({ applicationId: z.string(), traefikConfig: z.string() }))
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				traefikFiles: ["write"],
			});
			const application = await findApplicationById(input.applicationId);
			if (application.serverId) {
				await writeConfigRemote(
					application.serverId,
					application.appName,
					input.traefikConfig,
				);
			} else {
				writeConfig(application.appName, input.traefikConfig);
			}
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: application.applicationId,
				resourceName: application.appName,
			});
			return true;
		}),
	readAppMonitoring: withPermission("monitoring", "read")
		.input(apiFindMonitoringStats)
		.query(async ({ input, ctx }) => {
			if (IS_CLOUD) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "Functionality not available in cloud version",
				});
			}
			// "dokploy" is the stats history of the Dokploy host, which serves every
			// organization of the instance, and "dokploy-<serverId>" that of a remote
			// server. The first is limited to the organization that owns the
			// instance, the second to a server the caller can reach; any other name
			// is the stats history of a service, which the caller has to be able to
			// read.
			const hostBucket = /^dokploy(?:-([A-Za-z0-9_-]{21}))?$/.exec(
				input.appName,
			);
			if (hostBucket) {
				const hostServerId = hostBucket[1];
				await assertLocalHostAccess(
					hostServerId,
					ctx.session.activeOrganizationId,
				);
				await assertServerInOrganization(
					hostServerId,
					ctx.session.activeOrganizationId,
				);
				await assertServerReachable(ctx, hostServerId);
			} else {
				await assertAppNameReadable(ctx, input.appName);
			}
			const stats = await getApplicationStats(input.appName);

			return stats;
		}),
	move: protectedProcedure
		.input(
			z.object({
				applicationId: z.string(),
				targetEnvironmentId: z.string(),
			}),
		)
		.mutation(async ({ input, ctx }) => {
			await checkEnvironmentAccess(ctx, input.targetEnvironmentId, "read");
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				service: ["create"],
			});

			// The target must be an environment of the caller's active organization.
			await assertEnvironmentInOrganization(
				input.targetEnvironmentId,
				ctx.session.activeOrganizationId,
			);

			const updatedApplication = await db
				.update(applications)
				.set({
					environmentId: input.targetEnvironmentId,
				})
				.where(eq(applications.applicationId, input.applicationId))
				.returning()
				.then((res) => res[0]);

			if (!updatedApplication) {
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: "Failed to move application",
				});
			}
			await audit(ctx, {
				action: "update",
				resourceType: "application",
				resourceId: updatedApplication.applicationId,
				resourceName: updatedApplication.appName,
			});
			return movedServiceResult(updatedApplication, "applicationId");
		}),

	cancelDeployment: protectedProcedure
		.input(apiFindOneApplication)
		.mutation(async ({ input, ctx }) => {
			await checkServicePermissionAndAccess(ctx, input.applicationId, {
				deployment: ["cancel"],
			});
			const application = await findApplicationById(input.applicationId);

			if (IS_CLOUD && application.serverId) {
				try {
					await updateApplicationStatus(input.applicationId, "idle");

					if (application.deployments[0]) {
						await updateDeploymentStatus(
							application.deployments[0].deploymentId,
							"done",
						);
					}

					await cancelDeployment({
						applicationId: input.applicationId,
						applicationType: "application",
					});
					await auditCancel(ctx, {
						action: "cancel_deployment",
						targetType: "application",
						targetId: application.applicationId,
						targetName: application.appName,
						applicationId: application.applicationId,
					});
					await audit(ctx, {
						action: "cancel",
						resourceType: "application",
						resourceId: application.applicationId,
						resourceName: application.appName,
					});
					return {
						success: true,
						message: "Deployment cancellation requested",
					};
				} catch (error) {
					throw new TRPCError({
						code: "INTERNAL_SERVER_ERROR",
						message:
							error instanceof Error
								? error.message
								: "Failed to cancel deployment",
					});
				}
			}

			// Self-hosted: stop the running deployment on its host and let the job
			// free its queue slot (see cancel-active-deployment.ts).
			if (!IS_CLOUD) {
				return cancelRunningDeploymentLocally(ctx, {
					type: "application",
					applicationId: application.applicationId,
					appName: application.appName,
					name: application.name,
				});
			}

			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "This service has no server to cancel its deployment on",
			});
		}),

	search: protectedProcedure
		.input(
			z.object({
				q: z.string().optional(),
				name: z.string().optional(),
				appName: z.string().optional(),
				description: z.string().optional(),
				repository: z.string().optional(),
				owner: z.string().optional(),
				dockerImage: z.string().optional(),
				projectId: z.string().optional(),
				environmentId: z.string().optional(),
				limit: z.number().min(1).max(100).default(20),
				offset: z.number().min(0).default(0),
			}),
		)
		.query(async ({ ctx, input }) => {
			const baseConditions = [
				eq(projects.organizationId, ctx.session.activeOrganizationId),
			];

			if (input.projectId) {
				baseConditions.push(eq(environments.projectId, input.projectId));
			}
			if (input.environmentId) {
				baseConditions.push(
					eq(applications.environmentId, input.environmentId),
				);
			}

			if (input.q?.trim()) {
				const term = `%${input.q.trim()}%`;
				baseConditions.push(
					or(
						ilike(applications.name, term),
						ilike(applications.appName, term),
						ilike(applications.description ?? "", term),
						ilike(applications.repository ?? "", term),
						ilike(applications.owner ?? "", term),
						ilike(applications.dockerImage ?? "", term),
					)!,
				);
			}

			if (input.name?.trim()) {
				baseConditions.push(ilike(applications.name, `%${input.name.trim()}%`));
			}
			if (input.appName?.trim()) {
				baseConditions.push(
					ilike(applications.appName, `%${input.appName.trim()}%`),
				);
			}
			if (input.description?.trim()) {
				baseConditions.push(
					ilike(
						applications.description ?? "",
						`%${input.description.trim()}%`,
					),
				);
			}
			if (input.repository?.trim()) {
				baseConditions.push(
					ilike(applications.repository ?? "", `%${input.repository.trim()}%`),
				);
			}
			if (input.owner?.trim()) {
				baseConditions.push(
					ilike(applications.owner ?? "", `%${input.owner.trim()}%`),
				);
			}
			if (input.dockerImage?.trim()) {
				baseConditions.push(
					ilike(
						applications.dockerImage ?? "",
						`%${input.dockerImage.trim()}%`,
					),
				);
			}

			const member = await findMemberByUserId(
				ctx.user.id,
				ctx.session.activeOrganizationId,
			);
			if (member.role !== "owner" && member.role !== "admin") {
				if (member.accessedServices.length === 0)
					return { items: [], total: 0 };
				baseConditions.push(
					sql`${applications.applicationId} IN (${sql.join(
						member.accessedServices.map((id) => sql`${id}`),
						sql`, `,
					)})`,
				);
			}

			const where = and(...baseConditions);

			const [items, countResult] = await Promise.all([
				db
					.select({
						applicationId: applications.applicationId,
						name: applications.name,
						appName: applications.appName,
						description: applications.description,
						environmentId: applications.environmentId,
						applicationStatus: applications.applicationStatus,
						sourceType: applications.sourceType,
						createdAt: applications.createdAt,
					})
					.from(applications)
					.innerJoin(
						environments,
						eq(applications.environmentId, environments.environmentId),
					)
					.innerJoin(projects, eq(environments.projectId, projects.projectId))
					.where(where)
					.orderBy(desc(applications.createdAt))
					.limit(input.limit)
					.offset(input.offset),
				db
					.select({ count: sql<number>`count(*)::int` })
					.from(applications)
					.innerJoin(
						environments,
						eq(applications.environmentId, environments.environmentId),
					)
					.innerJoin(projects, eq(environments.projectId, projects.projectId))
					.where(where),
			]);

			// Where each hit was built (T-12149), from its own deployments.
			const origins = await getBuildOriginsByService({
				applicationIds: items.map((item) => item.applicationId),
				composeIds: [],
			});
			return {
				items: items.map((item) => ({
					...item,
					buildOrigin: origins.get(item.applicationId)?.buildOrigin ?? null,
					buildRunUrl: origins.get(item.applicationId)?.buildRunUrl ?? null,
				})),
				total: countResult[0]?.count ?? 0,
			};
		}),

	getRailpackVersions: protectedProcedure.query(() => getRailpackVersions()),

	readLogs: protectedProcedure
		.input(
			apiFindOneApplication.extend({
				tail: z.number().int().min(1).max(10000).default(100),
				since: z
					.string()
					.regex(/^(all|\d+[smhd])$/, "Invalid since format")
					.default("all"),
				search: z
					.string()
					.regex(/^[a-zA-Z0-9 ._-]{0,500}$/)
					.optional(),
			}),
		)
		.query(async ({ input, ctx }) => {
			await checkServiceAccess(ctx, input.applicationId, "read");
			const application = await findApplicationById(input.applicationId);
			if (
				application.environment.project.organizationId !==
				ctx.session.activeOrganizationId
			) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this application",
				});
			}
			return await getContainerLogs(
				application.appName,
				input.tail,
				input.since,
				input.search,
				application.serverId,
			);
		}),
});
