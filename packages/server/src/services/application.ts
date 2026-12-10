import { docker } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import {
	type apiCreateApplication,
	applications,
	buildAppName,
} from "@dokploy/server/db/schema";
import { getAdvancedStats } from "@dokploy/server/monitoring/utils";
import { resyncBackupPoliciesForEnvironment } from "@dokploy/server/services/backup-policy";
import {
	getBuildCommand,
	mechanizeDockerContainer,
} from "@dokploy/server/utils/builders";
import { sendBuildErrorNotifications } from "@dokploy/server/utils/notifications/build-error";
import { sendBuildSuccessNotifications } from "@dokploy/server/utils/notifications/build-success";
import {
	getPreviewSourceMismatchMessage,
	PREVIEW_IMAGE_TEMPLATE_REQUIRED_MESSAGE,
	resolvePreviewDockerImage,
} from "@dokploy/server/utils/preview-image";
import {
	ExecError,
	execAsync,
	execAsyncRemote,
} from "@dokploy/server/utils/process/execAsync";
import { skipWriteOfReleasedJob } from "@dokploy/server/utils/process/job-context";
import { cloneBitbucketRepository } from "@dokploy/server/utils/providers/bitbucket";
import { buildRemoteDocker } from "@dokploy/server/utils/providers/docker";
import {
	cloneGitRepository,
	getGitCommitInfo,
} from "@dokploy/server/utils/providers/git";
import { cloneGiteaRepository } from "@dokploy/server/utils/providers/gitea";
import { cloneGithubRepository } from "@dokploy/server/utils/providers/github";
import { cloneGitlabRepository } from "@dokploy/server/utils/providers/gitlab";
import { buildPreviewHeadRef } from "@dokploy/server/utils/providers/head-ref";
import { createTraefikConfig } from "@dokploy/server/utils/traefik/application";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import { deployHook } from "../db/schema";
import { parseDeployHooks, runDeployHook } from "../utils/docker/hooks";
import { removeStagedFiles } from "../utils/docker/staging";
import { encodeBase64, waitForSwarmServiceStable } from "../utils/docker/utils";
import { getDokployUrl } from "./admin";
import {
	inferBuildOriginFromSource,
	resolveDeploymentBuildOrigin,
} from "./build-origin-shared";
// Fork module: enforced remote builds. See services/build-policy/README.md.
import {
	type BuildPolicyPlan,
	getBuildPolicyPushCommand,
	planApplicationBuild,
	prepareBuildPolicyDeploy,
	reportBuildPolicyPlanFailure,
	runBuildPolicyPreBuildGate,
	toBuildPolicyUnit,
} from "./build-policy/apply";
import { deploysOnServingHost, resolveDeployHost } from "./deploy-host";
import {
	createDeployment,
	createDeploymentPreview,
	getDeploymentErrorMessage,
	updateDeployment,
	updateDeploymentStatus,
	writeDeploymentErrorLog,
} from "./deployment";
import {
	appendLogLine,
	assertBuildNotCancelled,
	CANCELLED_THEN_FAILED_NOTE,
	CANCELLED_TOO_LATE_NOTE,
	type CancelAwareDeployment,
	DeploymentCancelledError,
	getDeploymentWallLimitMinutes,
	isCancelAwareDeployment,
	isDeploymentCancelled,
	isDeploymentCancelledError,
	isDeploymentStillRunning,
	markDeploymentDoneUnlessCancelled,
	markServingHostDeploy,
	runRemoteBuildScript,
	runServingHostScript,
	statusAfterCancelledDeploy,
} from "./deployment-cancel";
import {
	recordRegistryAccessFailure,
	recordVaultFailureReason,
	willRetryRegistryFailure,
} from "./deployment-error-message";
import {
	getBuildStartCommand,
	getBuildStartLine,
	withDeployLogHeartbeat,
} from "./deployment-heartbeat";
import { type Domain, getDomainHost } from "./domain";
import { asDeployable, checkRedeployable } from "./gha-connect/provider";
import { RegistryRetryPendingError } from "./gha-connect/registry-retry";
import { getIssueComment } from "./github";
import { claimLiveGithubBuild } from "./live-build-claim";
import { generateApplyPatchesCommand } from "./patch";
import {
	ensurePreviewComment,
	getPreviewCommentContext,
	updatePreviewComment,
} from "./preview-comment";
import {
	findPreviewDeploymentById,
	updatePreviewDeployment,
} from "./preview-deployment";
import { validUniqueServerAppName } from "./project";
import { assertDeployReferencesInOrganization } from "./service-reference-scope";
import { finalizePreviewBuildMetadata } from "./snapvisor";
export type Application = typeof applications.$inferSelect;

export const createApplication = async (
	input: z.infer<typeof apiCreateApplication>,
) => {
	const appName = buildAppName("app", input.appName);

	const valid = await validUniqueServerAppName(appName);
	if (!valid) {
		throw new TRPCError({
			code: "CONFLICT",
			message: "Application with this 'AppName' already exists",
		});
	}

	const createdApplication = await db.transaction(async (tx) => {
		const newApplication = await tx
			.insert(applications)
			.values({
				...input,
				appName,
			})
			.returning()
			.then((value) => value[0]);

		if (!newApplication) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error creating the application",
			});
		}

		if (process.env.NODE_ENV === "development") {
			createTraefikConfig(newApplication.appName);
		}

		return newApplication;
	});
	resyncBackupPoliciesForEnvironment(createdApplication.environmentId);
	return createdApplication;
};

export const findApplicationById = async (applicationId: string) => {
	const application = await db.query.applications.findFirst({
		where: eq(applications.applicationId, applicationId),
		with: {
			environment: { with: { project: true } },
			domains: true,
			deployments: true,
			mounts: true,
			redirects: true,
			security: true,
			ports: true,
			gitlab: {
				columns: {
					secret: false,
					accessToken: false,
					refreshToken: false,
					webhookSecret: false,
				},
			},
			github: {
				columns: {
					githubClientSecret: false,
					githubPrivateKey: false,
					githubWebhookSecret: false,
				},
			},
			bitbucket: { columns: { appPassword: false, apiToken: false } },
			gitea: {
				columns: {
					clientSecret: false,
					accessToken: false,
					refreshToken: false,
				},
			},
			server: true,
			previewDeployments: true,
			registry: { columns: { password: false } },
			buildRegistry: { columns: { password: false } },
			rollbackRegistry: { columns: { password: false } },
		},
	});
	if (!application) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Application not found",
		});
	}
	return application;
};

export const findApplicationByName = async (appName: string) => {
	const application = await db.query.applications.findFirst({
		where: eq(applications.appName, appName),
	});

	return application;
};

export const updateApplication = async (
	applicationId: string,
	applicationData: Partial<Application>,
) => {
	const { appName, ...rest } = applicationData;
	const application = await db
		.update(applications)
		.set({
			...rest,
		})
		.where(eq(applications.applicationId, applicationId))
		.returning();

	return application[0];
};

export const updateApplicationStatus = async (
	applicationId: string,
	applicationStatus: Application["applicationStatus"],
) => {
	// A job the watchdog released must not write over what happened since.
	if (skipWriteOfReleasedJob(`the status of application ${applicationId}`)) {
		return [];
	}
	const application = await db
		.update(applications)
		.set({
			applicationStatus: applicationStatus,
		})
		.where(eq(applications.applicationId, applicationId))
		.returning();

	return application;
};

/**
 * A cancelled build-server deployment ends here instead of in the generic
 * failure path: it stays `cancelled` (not `error`), sends no build-error
 * notification, and the application goes back to idle. Returns the error to
 * rethrow, or `null` when this was not a cancellation.
 *
 * Only a `DeploymentCancelledError` counts. A cancel that arrives too late
 * (the release is already starting) leaves the row `cancelled`, but if the
 * release then genuinely fails, that failure must not read as a cancel: it
 * takes the normal failure path (error status, notification) and the log notes
 * the earlier cancel request.
 */
const settleCancelledApplicationDeploy = async (
	applicationId: string,
	deployment: CancelAwareDeployment,
	error: unknown,
) => {
	if (!isCancelAwareDeployment(deployment)) return null;
	if (!isDeploymentCancelledError(error)) return null;
	const settledStatus = await statusAfterCancelledDeploy({ applicationId });
	await updateApplicationStatus(applicationId, settledStatus);
	return new DeploymentCancelledError(undefined, { settledStatus });
};

/**
 * What the deploy flow checks a cancel with. A prebuilt image of an application
 * that has a build server is pulled on its serving host (T-25329), where its
 * deployment records no build server; its pull runs under a pid file so "Kill
 * build" stops exactly it (T-25543, `runServingHostScript`).
 */
const cancelAwareOf = (
	deployment: { deploymentId: string; buildServerId?: string | null },
	application: Parameters<typeof deploysOnServingHost>[0],
	buildPolicy: Parameters<typeof deploysOnServingHost>[1],
): CancelAwareDeployment => ({
	deploymentId: deployment.deploymentId,
	buildServerId: deployment.buildServerId,
	cancelableOnServingHost:
		!!application.buildServerId &&
		deploysOnServingHost(application, buildPolicy),
});

/** What the progress lines of the build step call it (T-11843). */
const APPLICATION_BUILD_STEP_LABEL =
	"The build (and the registry push, if any)";

/**
 * Marks progress in the log while the build of the deploy script runs (T-11843).
 * The script is one command: the clone, the patches and the pull of a
 * docker-source image come first and keep the watchdog's idle limit. The marks
 * begin once the script has logged the line of this deployment's build start
 * (`getBuildStartLine`), which every deploy script gets right before its build
 * (`getBuildStartCommand`).
 */
const withBuildHeartbeat = <T>(
	target: { serverId: string | null | undefined; logPath: string },
	deploymentId: string,
	work: () => Promise<T>,
) =>
	withDeployLogHeartbeat(target, APPLICATION_BUILD_STEP_LABEL, work, {
		startsAfterLogLine: getBuildStartLine(deploymentId),
		isRunning: () => isDeploymentStillRunning(deploymentId),
		wallLimitMinutes: () => getDeploymentWallLimitMinutes(deploymentId),
	});

/**
 * The application as a deploy reads it. A service that follows GitHub Actions (T-13879) runs the image its release
 * set, so for the deploy it is a Docker image source: a manual deploy pulls that image again and builds nothing. With
 * no release yet there is no image, and the deploy is refused before it creates a deployment.
 */
const loadDeployableApplication = async (
	applicationId: string,
	log: { titleLog: string; descriptionLog: string },
) => {
	const loaded = await findApplicationById(applicationId);
	const redeploy = checkRedeployable("application", loaded);
	if (!redeploy.ok) {
		const refusal = new TRPCError({
			code: "BAD_REQUEST",
			message: redeploy.message,
		});
		// A queued deploy that cannot run leaves a failed deployment with the sentence, not only a worker error.
		await reportBuildPolicyPlanFailure({
			application: loaded,
			...log,
			error: refusal,
		});
		throw refusal;
	}
	return asDeployable("application", loaded);
};

export const deployApplication = async ({
	applicationId,
	titleLog = "Manual deployment",
	descriptionLog = "",
	buildOrigin,
	buildRunUrl,
	deploymentId,
}: {
	applicationId: string;
	titleLog: string;
	descriptionLog: string;
	/** Where the caller says the image was built (T-12149); inferred when omitted. */
	buildOrigin?: string | null;
	buildRunUrl?: string | null;
	/** The live GitHub Actions row this deploy continues (T-12686); used only when it still fits. */
	deploymentId?: string | null;
}) => {
	const application = await loadDeployableApplication(applicationId, {
		titleLog,
		descriptionLog,
	});
	// >>> build-policy hook 1/4: enforced remote builds. Runs before
	// `createDeployment` because the deployment log has to be created on the
	// host that will build. A refusal still produces a deployment row, an error
	// status and a build-failure notification before it is rethrown.
	// See packages/server/src/services/build-policy/README.md
	let buildPolicy: BuildPolicyPlan;
	try {
		buildPolicy = await planApplicationBuild(toBuildPolicyUnit(application));
	} catch (error) {
		await reportBuildPolicyPlanFailure({
			application,
			titleLog,
			descriptionLog,
			error,
		});
		throw error;
	}
	// A prebuilt-image application runs on its serving host (T-25329).
	const serverId = resolveDeployHost(application, buildPolicy);
	// <<< build-policy hook 1/4
	const applicationEntity = {
		...application,
		serverId: serverId,
	};

	const buildLink = `${await getDokployUrl()}/dashboard/project/${application.environment.projectId}/environment/${application.environmentId}/services/application/${application.applicationId}?tab=deployments`;
	// The row the workflow registered while GitHub built the image (T-12686), when this deploy continues it.
	const liveDeployment = deploymentId
		? await claimLiveGithubBuild(
				{
					deploymentId,
					kind: "application",
					serviceId: applicationId,
					logHost: serverId ?? null,
				},
				{ title: titleLog, description: descriptionLog },
			)
		: null;
	const deployment =
		liveDeployment ??
		(await createDeployment(
			{
				applicationId: applicationId,
				title: titleLog,
				description: descriptionLog,
			},
			// build-policy hook: create the log on the host that will build.
			{
				buildServerId: buildPolicy.buildServerId,
				logOnServingHost: deploysOnServingHost(application, buildPolicy),
				...resolveDeploymentBuildOrigin({
					requestedOrigin: buildOrigin,
					requestedRunUrl: buildRunUrl,
					title: titleLog,
					inferred: inferBuildOriginFromSource({
						kind: "application",
						sourceType: application.sourceType,
					}),
				}),
			},
		));

	const stagedBuildFiles: string[] = [];
	const cancelAware = cancelAwareOf(deployment, application, buildPolicy);
	// "Kill build" finds this deploy whatever step it is in, not only its pull.
	const unmarkServingHostDeploy = markServingHostDeploy(cancelAware);
	try {
		// A row can still hold a registry or provider of another organization.
		await assertDeployReferencesInOrganization(application);
		let command = "set -e;";
		if (application.sourceType === "github") {
			command += await cloneGithubRepository(applicationEntity);
		} else if (application.sourceType === "gitlab") {
			command += await cloneGitlabRepository(applicationEntity);
		} else if (application.sourceType === "gitea") {
			command += await cloneGiteaRepository(applicationEntity);
		} else if (application.sourceType === "bitbucket") {
			command += await cloneBitbucketRepository(applicationEntity);
		} else if (application.sourceType === "git") {
			command += await cloneGitRepository(applicationEntity);
		} else if (application.sourceType === "docker") {
			command += await buildRemoteDocker(application, serverId);
		}

		if (application.sourceType !== "docker") {
			command += await generateApplyPatchesCommand(
				{
					id: application.applicationId,
					type: "application",
					serverId,
				},
				{ deploymentId: deployment.deploymentId },
			);
		}

		// >>> build-policy hook 2a/4: the required-checks gate, between the clone
		// and the build. Runs the clone half itself and returns a fresh prefix
		// when it is active; returns `command` unchanged and executes nothing
		// when it is not, which is every deploy while the policy is off.
		command = await runBuildPolicyPreBuildGate({
			application,
			plan: buildPolicy,
			deployment,
			serverId,
			command,
		});
		// <<< build-policy hook 2a/4

		// Everything before this line keeps the watchdog's idle limit (T-11843).
		command += getBuildStartCommand(deployment.deploymentId);
		command += await getBuildCommand(application, serverId, {
			deploymentId: deployment.deploymentId,
			onStaged: (paths) => stagedBuildFiles.push(...paths),
		});

		// >>> build-policy hook 2/4: tag `<repository>:<sha>`, push to the
		// organization registry and echo the digest. Empty when not enforcing.
		command += await getBuildPolicyPushCommand(buildPolicy, {
			appName: application.appName,
			serverId,
		});
		// <<< build-policy hook 2/4

		const commandWithLog = `(${command}) >> ${deployment.logPath} 2>&1`;
		await withBuildHeartbeat(
			{ serverId, logPath: deployment.logPath },
			deployment.deploymentId,
			async () => {
				if (cancelAware.cancelableOnServingHost) {
					await runServingHostScript(serverId, commandWithLog, deployment);
				} else if (serverId) {
					await runRemoteBuildScript(serverId, commandWithLog, deployment);
				} else {
					await execAsync(commandWithLog);
				}
			},
		);
		await assertBuildNotCancelled(cancelAware);

		// >>> build-policy hook 3/4: gate on required checks, then pin the deploy
		// to the digest that was just published. Identity when not enforcing.
		const deployTarget = await prepareBuildPolicyDeploy({
			application,
			plan: buildPolicy,
			deployment,
			serverId,
		});
		// <<< build-policy hook 3/4

		const hookRow = await db.query.deployHook.findFirst({
			where: eq(deployHook.applicationId, application.applicationId),
		});
		const deployHooks = parseDeployHooks(hookRow?.hooks);

		// Hooks exec inside the application's own container, which only exists
		// on the deploy host. `serverId` above is `buildServerId || serverId` —
		// using it here would target the build server, where the container is
		// absent (pre would silently no-op, post would throw).
		await assertBuildNotCancelled(cancelAware);
		await runDeployHook({
			kind: "pre",
			appName: application.appName,
			serverId: application.serverId,
			command: deployHooks.pre,
			logPath: deployment.logPath,
			logServerId: deployment.buildServerId || deployment.serverId,
		});

		// build-policy hook 4/4: `deployTarget` is `application` plus the pinned
		// digest when a remote build was enforced. See hook 3/4 above.
		// The pre-deploy hook can take a while: a cancel meanwhile must stop the
		// container from being replaced.
		await assertBuildNotCancelled(cancelAware);
		await mechanizeDockerContainer(deployTarget);

		const stability = await waitForSwarmServiceStable(application.appName, {
			serverId: application.serverId,
		});
		if (!stability.stable) {
			throw new Error(
				`Container did not stay running after deployment: ${stability.reason}`,
			);
		}

		if (deployHooks.post?.trim()) {
			await runDeployHook({
				kind: "post",
				appName: application.appName,
				serverId: application.serverId,
				command: deployHooks.post,
				logPath: deployment.logPath,
				logServerId: deployment.buildServerId || deployment.serverId,
				containerId: stability.containerId,
			});
		}

		// A cancel that landed while the container was being replaced cannot be
		// honoured (the release is already running); it stays recorded as
		// cancelled instead of being overwritten by "done".
		let finished = true;
		if (isCancelAwareDeployment(cancelAware)) {
			finished = await markDeploymentDoneUnlessCancelled(
				deployment.deploymentId,
			);
		} else {
			await updateDeploymentStatus(deployment.deploymentId, "done");
		}
		await updateApplicationStatus(applicationId, "done");

		if (!finished) {
			await appendLogLine(
				deployment.buildServerId || deployment.serverId,
				deployment.logPath,
				CANCELLED_TOO_LATE_NOTE,
			);
		} else {
			await sendBuildSuccessNotifications({
				projectName: application.environment.project.name,
				applicationName: application.name,
				applicationType: "application",
				serviceId: applicationId,
				buildLink,
				organizationId: application.environment.project.organizationId,
				domains: application.domains,
				environmentName: application.environment.name,
			});
		}
	} catch (error) {
		// From here on the deploy only reports how it ended.
		unmarkServingHostDeploy();
		void removeStagedFiles(serverId, stagedBuildFiles);
		const cancelled = await settleCancelledApplicationDeploy(
			applicationId,
			cancelAware,
			error,
		);
		if (cancelled) throw cancelled;

		// A cancel that came too late, followed by a real failure: say so, the
		// deployment ends as `error` (it did fail), not `cancelled`.
		let cancelNote = "";
		if (
			isCancelAwareDeployment(cancelAware) &&
			(await isDeploymentCancelled(deployment.deploymentId))
		) {
			cancelNote = `echo "\n${CANCELLED_THEN_FAILED_NOTE}" >> ${deployment.logPath};`;
		}
		await writeDeploymentErrorLog(deployment, serverId, error, cancelNote);
		// A registry that does not serve the image yet is retried by the GitHub Actions poll
		// (T-15783): the row below still ends as `error`, but the service is not broken (the
		// previous release keeps serving after the swarm rollback) and nobody is notified
		// until the release finally settles as failed.
		const retryLater = await willRetryRegistryFailure(
			deployment.title,
			applicationId,
			error,
		);
		await recordRegistryAccessFailure(deployment.deploymentId, error);
		await updateDeploymentStatus(deployment.deploymentId, "error");
		await recordVaultFailureReason(deployment.deploymentId, error);
		if (retryLater) {
			// The queue puts back the status the service had when this job started.
			const settledStatus = await statusAfterCancelledDeploy({ applicationId });
			await updateApplicationStatus(applicationId, settledStatus);
			throw new RegistryRetryPendingError(
				error instanceof Error ? error.message : String(error),
				settledStatus,
				{ cause: error },
			);
		}
		await updateApplicationStatus(applicationId, "error");

		const errorMessage = await getDeploymentErrorMessage({
			logPath: deployment.logPath,
			serverId,
			fallback: "Error building, check the logs for details.",
			error,
		});

		await sendBuildErrorNotifications({
			projectName: application.environment.project.name,
			applicationName: application.name,
			applicationType: "application",
			serviceId: applicationId,
			errorMessage,
			buildLink,
			organizationId: application.environment.project.organizationId,
		});

		throw error;
	} finally {
		unmarkServingHostDeploy();
		// Only extract commit info for non-docker sources
		if (application.sourceType !== "docker") {
			const commitInfo = await getGitCommitInfo({
				appName: application.appName,
				type: "application",
				serverId: serverId,
			});
			if (commitInfo) {
				await updateDeployment(deployment.deploymentId, {
					title: commitInfo.message,
					description: `Commit: ${commitInfo.hash}`,
				});
			}
		}
	}
	return true;
};

export const rebuildApplication = async ({
	applicationId,
	titleLog = "Rebuild deployment",
	descriptionLog = "",
	buildOrigin,
	buildRunUrl,
	deploymentId,
}: {
	applicationId: string;
	titleLog: string;
	descriptionLog: string;
	/** Where the caller says the image was built (T-12149); inferred when omitted. */
	buildOrigin?: string | null;
	buildRunUrl?: string | null;
	/** The live GitHub Actions row this deploy continues (T-12686); used only when it still fits. */
	deploymentId?: string | null;
}) => {
	const application = await loadDeployableApplication(applicationId, {
		titleLog,
		descriptionLog,
	});
	// >>> build-policy hook 1/4 (rebuild). See services/build-policy/README.md
	let buildPolicy: BuildPolicyPlan;
	try {
		buildPolicy = await planApplicationBuild(toBuildPolicyUnit(application));
	} catch (error) {
		await reportBuildPolicyPlanFailure({
			application,
			titleLog,
			descriptionLog,
			error,
		});
		throw error;
	}
	// A prebuilt-image application runs on its serving host (T-25329).
	const serverId = resolveDeployHost(application, buildPolicy);
	// <<< build-policy hook 1/4
	const buildLink = `${await getDokployUrl()}/dashboard/project/${application.environment.projectId}/environment/${application.environmentId}/services/application/${application.applicationId}?tab=deployments`;

	// The row the workflow registered while GitHub built the image (T-12686), when this deploy continues it.
	const liveDeployment = deploymentId
		? await claimLiveGithubBuild(
				{
					deploymentId,
					kind: "application",
					serviceId: applicationId,
					logHost: serverId ?? null,
				},
				{ title: titleLog, description: descriptionLog },
			)
		: null;
	const deployment =
		liveDeployment ??
		(await createDeployment(
			{
				applicationId: applicationId,
				title: titleLog,
				description: descriptionLog,
			},
			// build-policy hook: create the log on the host that will build.
			{
				buildServerId: buildPolicy.buildServerId,
				logOnServingHost: deploysOnServingHost(application, buildPolicy),
				...resolveDeploymentBuildOrigin({
					requestedOrigin: buildOrigin,
					requestedRunUrl: buildRunUrl,
					title: titleLog,
					inferred: inferBuildOriginFromSource({
						kind: "application",
						sourceType: application.sourceType,
					}),
				}),
			},
		));

	const stagedBuildFiles: string[] = [];
	const cancelAware = cancelAwareOf(deployment, application, buildPolicy);
	// "Kill build" finds this deploy whatever step it is in, not only its pull.
	const unmarkServingHostDeploy = markServingHostDeploy(cancelAware);
	try {
		// A row can still hold a registry or provider of another organization.
		await assertDeployReferencesInOrganization(application);
		let command = "set -e;";
		// >>> build-policy hook 2a/4 (rebuild): the required-checks gate. A
		// rebuild has no clone, so this only waits; the existing checkout is
		// already the commit being rebuilt.
		command = await runBuildPolicyPreBuildGate({
			application,
			plan: buildPolicy,
			deployment,
			serverId,
			command,
		});
		// <<< build-policy hook 2a/4 (rebuild)
		// Check case for docker only
		// Everything before this line keeps the watchdog's idle limit (T-11843).
		command += getBuildStartCommand(deployment.deploymentId);
		command += await getBuildCommand(application, serverId, {
			deploymentId: deployment.deploymentId,
			onStaged: (paths) => stagedBuildFiles.push(...paths),
		});
		// >>> build-policy hook 2/4 (rebuild)
		command += await getBuildPolicyPushCommand(buildPolicy, {
			appName: application.appName,
			serverId,
		});
		// <<< build-policy hook 2/4
		const commandWithLog = `(${command}) >> ${deployment.logPath} 2>&1`;
		await withBuildHeartbeat(
			{ serverId, logPath: deployment.logPath },
			deployment.deploymentId,
			async () => {
				if (cancelAware.cancelableOnServingHost) {
					await runServingHostScript(serverId, commandWithLog, deployment);
				} else if (serverId) {
					await runRemoteBuildScript(serverId, commandWithLog, deployment);
				} else {
					await execAsync(commandWithLog);
				}
			},
		);
		await assertBuildNotCancelled(cancelAware);

		// >>> build-policy hook 3/4 (rebuild)
		const deployTarget = await prepareBuildPolicyDeploy({
			application,
			plan: buildPolicy,
			deployment,
			serverId,
		});
		// <<< build-policy hook 3/4

		const hookRow = await db.query.deployHook.findFirst({
			where: eq(deployHook.applicationId, application.applicationId),
		});
		const deployHooks = parseDeployHooks(hookRow?.hooks);

		// See deployApplication: hooks must target the deploy host
		// (`application.serverId`), never the build server.
		await assertBuildNotCancelled(cancelAware);
		await runDeployHook({
			kind: "pre",
			appName: application.appName,
			serverId: application.serverId,
			command: deployHooks.pre,
			logPath: deployment.logPath,
			logServerId: deployment.buildServerId || deployment.serverId,
		});

		// build-policy hook 4/4 (rebuild): see hook 3/4 above.
		// The pre-deploy hook can take a while: a cancel meanwhile must stop the
		// container from being replaced.
		await assertBuildNotCancelled(cancelAware);
		await mechanizeDockerContainer(deployTarget);

		const stability = await waitForSwarmServiceStable(application.appName, {
			serverId: application.serverId,
		});
		if (!stability.stable) {
			throw new Error(
				`Container did not stay running after rebuild: ${stability.reason}`,
			);
		}

		if (deployHooks.post?.trim()) {
			await runDeployHook({
				kind: "post",
				appName: application.appName,
				serverId: application.serverId,
				command: deployHooks.post,
				logPath: deployment.logPath,
				logServerId: deployment.buildServerId || deployment.serverId,
				containerId: stability.containerId,
			});
		}

		// A cancel that landed while the container was being replaced cannot be
		// honoured (the release is already running); it stays recorded as
		// cancelled instead of being overwritten by "done".
		let finished = true;
		if (isCancelAwareDeployment(cancelAware)) {
			finished = await markDeploymentDoneUnlessCancelled(
				deployment.deploymentId,
			);
		} else {
			await updateDeploymentStatus(deployment.deploymentId, "done");
		}
		await updateApplicationStatus(applicationId, "done");

		if (!finished) {
			await appendLogLine(
				deployment.buildServerId || deployment.serverId,
				deployment.logPath,
				CANCELLED_TOO_LATE_NOTE,
			);
		} else {
			await sendBuildSuccessNotifications({
				projectName: application.environment.project.name,
				applicationName: application.name,
				applicationType: "application",
				serviceId: applicationId,
				buildLink,
				organizationId: application.environment.project.organizationId,
				domains: application.domains,
				environmentName: application.environment.name,
			});
		}
	} catch (error) {
		// From here on the deploy only reports how it ended.
		unmarkServingHostDeploy();
		void removeStagedFiles(serverId, stagedBuildFiles);
		const cancelled = await settleCancelledApplicationDeploy(
			applicationId,
			cancelAware,
			error,
		);
		if (cancelled) throw cancelled;

		// A cancel that came too late, followed by a real failure: say so, the
		// deployment ends as `error` (it did fail), not `cancelled`.
		let cancelNote = "";
		if (
			isCancelAwareDeployment(cancelAware) &&
			(await isDeploymentCancelled(deployment.deploymentId))
		) {
			cancelNote = `echo "\n${CANCELLED_THEN_FAILED_NOTE}" >> ${deployment.logPath};`;
		}
		await writeDeploymentErrorLog(deployment, serverId, error, cancelNote);
		await updateDeploymentStatus(deployment.deploymentId, "error");
		await recordVaultFailureReason(deployment.deploymentId, error);
		await updateApplicationStatus(applicationId, "error");
		throw error;
	} finally {
		unmarkServingHostDeploy();
	}

	return true;
};

const resolvePreviewTemplateVariables = (
	value: string,
	pullRequestNumber: string,
) => value.replaceAll("${{preview.prNumber}}", pullRequestNumber);

/**
 * Previews of a Docker-image application have no repository to clone: CI pushes
 * an image for the change and the preview pulls it. The image comes from the
 * application's preview image template, with `${{preview.prNumber}}` replaced
 * by the preview's identifier, and the pull reuses the application's registry
 * credentials like a regular Docker-image deploy does. Every (re)deploy pulls
 * again, so a tag that CI re-pushes is picked up by redeploying the preview.
 */
const buildPreviewDockerPullCommand = async ({
	application,
	identifier,
	serverId,
}: {
	application: Parameters<typeof buildRemoteDocker>[0];
	identifier: string;
	serverId: string | null | undefined;
}) => {
	const image = resolvePreviewDockerImage(
		application.previewDockerImage,
		identifier,
	);
	if (!image) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: PREVIEW_IMAGE_TEMPLATE_REQUIRED_MESSAGE,
		});
	}
	application.dockerImage = image;
	return await buildRemoteDocker(application, serverId);
};

/**
 * Build a writer that keeps the pull request comment of a preview deployment up
 * to date, no matter which git provider hosts the pull request. The comment can
 * be deleted by users, so it is recreated (and the new id persisted) on demand.
 *
 * Source types that do not write preview comments through this layer (GitLab
 * previews report status as merge request notes from the webhook handler, and a
 * half-configured provider has no coordinates to post with) resolve to no
 * comment context, in which case the writer is a no-op instead of failing the
 * deployment.
 */
const buildPreviewCommentWriter = ({
	application,
	previewDeployment,
	previewDeploymentId,
	previewDomain,
}: {
	application: { name: string } & Parameters<
		typeof getPreviewCommentContext
	>[0];
	previewDeployment: {
		pullRequestNumber: string;
		pullRequestCommentId: string;
	};
	previewDeploymentId: string;
	previewDomain: string;
}) => {
	let commentId = previewDeployment.pullRequestCommentId;
	const issueNumber = previewDeployment.pullRequestNumber;

	return async (status: "running" | "success" | "error") => {
		const commentContext = getPreviewCommentContext(application);

		if (!commentContext) {
			return;
		}

		const comment = getIssueComment(application.name, status, previewDomain);
		const body = `### Dokploy Preview Deployment\n\n${comment}`;

		const ensured = await ensurePreviewComment(commentContext, {
			issueNumber,
			commentId,
			body,
		});

		if (ensured.created) {
			// The freshly created comment already carries `body`, only the new id
			// has to be remembered for the next status update.
			commentId = ensured.commentId;
			await updatePreviewDeployment(previewDeploymentId, {
				pullRequestCommentId: commentId,
			});
			return;
		}

		await updatePreviewComment(commentContext, {
			issueNumber,
			commentId,
			body,
		});
	};
};

export const deployPreviewApplication = async ({
	applicationId,
	titleLog = "Preview Deployment",
	descriptionLog = "",
	previewDeploymentId,
}: {
	applicationId: string;
	titleLog: string;
	descriptionLog: string;
	previewDeploymentId: string;
}) => {
	const application = await findApplicationById(applicationId);
	// >>> build-policy hook 1/4 (preview): a PR preview is GitHub App sourced
	// like any other deploy, so spec 5.2.1 forces it onto the build server too.
	// The plan needs the preview's own appName, so the preview row is read
	// before the deployment record is created rather than after; the read is
	// idempotent and `createDeploymentPreview` reads it again itself.
	// A refused plan is rethrown inside the try below, so the preview status,
	// the log and the PR comment all report it. See build-policy/README.md
	const previewDeployment =
		await findPreviewDeploymentById(previewDeploymentId);
	let buildPolicy: BuildPolicyPlan | null = null;
	let buildPolicyError: unknown = null;
	try {
		buildPolicy = await planApplicationBuild({
			...toBuildPolicyUnit(application),
			appName: previewDeployment.appName,
		});
	} catch (error) {
		buildPolicyError = error;
	}

	const deployment = await createDeploymentPreview(
		{
			title: titleLog,
			description: descriptionLog,
			previewDeploymentId: previewDeploymentId,
		},
		{ buildServerId: buildPolicy?.buildServerId },
	);
	// <<< build-policy hook 1/4 (preview)

	await updatePreviewDeployment(previewDeploymentId, {
		createdAt: new Date().toISOString(),
	});

	const previewDomain = getDomainHost(previewDeployment?.domain as Domain);
	const writePreviewComment = buildPreviewCommentWriter({
		application,
		previewDeployment,
		previewDeploymentId,
		previewDomain,
	});
	const stagedBuildFiles: string[] = [];
	let stagedBuildServerId: string | null | undefined;
	// A row can still hold a registry or provider of another organization. Checked
	// before the first PR comment so a stale foreign token never posts one, and
	// the failure comment is skipped for the same reason.
	let referenceRefusal: unknown = null;
	try {
		await assertDeployReferencesInOrganization(application);
	} catch (error) {
		referenceRefusal = error;
	}
	try {
		if (referenceRefusal) throw referenceRefusal;
		await writePreviewComment("running");

		// build-policy hook 1/4 (preview), continued: refusing here rather than
		// above means the preview status, the log and the PR comment all say why.
		if (!buildPolicy) throw buildPolicyError;

		// A preview row only fits the source it was created for (see
		// getPreviewSourceMismatchMessage); refuse before cloning or pulling.
		const sourceMismatch = getPreviewSourceMismatchMessage(
			application.sourceType === "docker",
			previewDeployment.pullRequestId,
		);
		if (sourceMismatch) {
			throw new TRPCError({ code: "BAD_REQUEST", message: sourceMismatch });
		}

		application.appName = previewDeployment.appName;
		application.env = resolvePreviewTemplateVariables(
			`${application.previewEnv}\nDOKPLOY_DEPLOY_URL=${previewDeployment?.domain?.host}`,
			previewDeployment.pullRequestNumber,
		);
		application.buildArgs = resolvePreviewTemplateVariables(
			`${application.previewBuildArgs}\nDOKPLOY_DEPLOY_URL=${previewDeployment?.domain?.host}`,
			previewDeployment.pullRequestNumber,
		);
		application.buildSecrets = resolvePreviewTemplateVariables(
			`${application.previewBuildSecrets}\nDOKPLOY_DEPLOY_URL=${previewDeployment?.domain?.host}`,
			previewDeployment.pullRequestNumber,
		);
		application.rollbackActive = false;
		if (
			!application.buildServerId ||
			application.buildServerId === application.serverId
		) {
			application.buildRegistry = null;
		}
		application.rollbackRegistry = null;
		// The preview keeps the application's registry: a Docker-image preview pulls
		// from it with its credentials, and a built one is pushed there so every
		// node of a swarm can pull it (upstream #5765, previews use the configured registry).
		const isDockerPreview = application.sourceType === "docker";

		const buildServerId =
			buildPolicy.buildServerId ||
			application.buildServerId ||
			application.serverId;
		const applicationEntity = {
			...application,
			serverId: buildServerId,
		};
		let command = "set -e;";
		// Preview checkouts resolve the pull-request head ref (fork-safe) — see
		// utils/providers/head-ref.ts. Falls back to the branch when null.
		const previewHeadRef = buildPreviewHeadRef(
			application.sourceType,
			previewDeployment.pullRequestNumber,
		);
		if (isDockerPreview) {
			command += await buildPreviewDockerPullCommand({
				application,
				identifier: previewDeployment.pullRequestNumber,
				serverId: buildServerId,
			});
		} else if (application.sourceType === "github") {
			command += await cloneGithubRepository({
				...applicationEntity,
				appName: previewDeployment.appName,
				branch: previewDeployment.branch,
				headRef: previewHeadRef,
			});
		} else if (application.sourceType === "gitlab") {
			command += await cloneGitlabRepository({
				...applicationEntity,
				appName: previewDeployment.appName,
				gitlabBranch: previewDeployment.branch,
				headRef: previewHeadRef,
			});
		} else if (application.sourceType === "gitea") {
			command += await cloneGiteaRepository({
				...applicationEntity,
				appName: previewDeployment.appName,
				giteaBranch: previewDeployment.branch,
				headRef: previewHeadRef,
			});
		} else {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: `Preview deployments are not supported for the '${application.sourceType}' source type`,
			});
		}
		// >>> build-policy hook 2a/4 (preview): the required-checks gate, on the
		// preview's own checkout, between the clone and the build.
		command = await runBuildPolicyPreBuildGate({
			application,
			plan: buildPolicy,
			deployment,
			serverId: buildServerId,
			command,
			appName: previewDeployment.appName,
		});
		// <<< build-policy hook 2a/4 (preview)

		// Everything before this line keeps the watchdog's idle limit (T-11843).
		command += getBuildStartCommand(deployment.deploymentId);
		// A pulled image needs no build, and must not be re-tagged and pushed to
		// the application's registry either.
		if (!isDockerPreview) {
			command += await getBuildCommand(application, buildServerId, {
				deploymentId: deployment.deploymentId,
				// `buildServerId` is only in scope here: remember the host the files are on.
				onStaged: (paths) => {
					stagedBuildServerId = buildServerId;
					stagedBuildFiles.push(...paths);
				},
			});
		}

		// >>> build-policy hook 2/4 (preview): tag and push the preview image by
		// sha. Empty when not enforcing.
		command += await getBuildPolicyPushCommand(buildPolicy, {
			appName: previewDeployment.appName,
			serverId: buildServerId,
		});
		// <<< build-policy hook 2/4 (preview)

		const commandWithLog = `(${command}) >> ${deployment.logPath} 2>&1`;
		await withBuildHeartbeat(
			{ serverId: buildServerId, logPath: deployment.logPath },
			deployment.deploymentId,
			async () => {
				if (buildServerId) {
					await execAsyncRemote(buildServerId, commandWithLog);
				} else {
					await execAsync(commandWithLog);
				}
			},
		);
		// >>> build-policy hook 3/4 (preview): pin to the digest just published.
		// Identity when not enforcing.
		const deployTarget = await prepareBuildPolicyDeploy({
			application,
			plan: buildPolicy,
			deployment,
			serverId: buildServerId,
		});
		// <<< build-policy hook 3/4 (preview)
		// build-policy hook 4/4 (preview): `deployTarget` is `application` plus
		// the pinned digest when a remote build was enforced.
		await mechanizeDockerContainer(deployTarget);

		await finalizePreviewBuildMetadata({
			type: "application",
			hasGitSource: application.sourceType !== "docker",
			previewDeploymentId,
			appName: previewDeployment.appName,
			deploymentId: deployment.deploymentId,
			serverId: buildServerId,
		});

		await writePreviewComment("success");
		await updateDeploymentStatus(deployment.deploymentId, "done");
		await updatePreviewDeployment(previewDeploymentId, {
			previewStatus: "done",
		});
	} catch (error) {
		void removeStagedFiles(stagedBuildServerId, stagedBuildFiles);
		let command = "";
		if (!(error instanceof ExecError)) {
			const message = error instanceof Error ? error.message : String(error);
			const encodedMessage = encodeBase64(message);
			command += `echo "${encodedMessage}" | base64 -d >> "${deployment.logPath}";`;
		}
		command += `echo "\nError occurred ❌, check the logs for details." >> ${deployment.logPath};`;
		// The log lives where the deployment was built; the row records it.
		const buildServerId = deployment.buildServerId || deployment.serverId;
		try {
			if (buildServerId) {
				await execAsyncRemote(buildServerId, command);
			} else {
				await execAsync(command);
			}
		} catch (logError) {
			console.error(logError);
		}

		// Never let a failing status comment hide the actual build error.
		if (!referenceRefusal) {
			await writePreviewComment("error").catch((commentError) => {
				console.error(
					"Error reporting the preview deployment failure:",
					commentError,
				);
			});
		}
		await updateDeploymentStatus(deployment.deploymentId, "error");
		await recordVaultFailureReason(deployment.deploymentId, error);
		await updatePreviewDeployment(previewDeploymentId, {
			previewStatus: "error",
		});
		throw error;
	}

	return true;
};

export const rebuildPreviewApplication = async ({
	applicationId,
	titleLog = "Rebuild Preview Deployment",
	descriptionLog = "",
	previewDeploymentId,
}: {
	applicationId: string;
	titleLog: string;
	descriptionLog: string;
	previewDeploymentId: string;
}) => {
	const application = await findApplicationById(applicationId);
	const previewDeployment =
		await findPreviewDeploymentById(previewDeploymentId);

	// >>> build-policy hook 1/4 (preview rebuild). See build-policy/README.md
	let buildPolicy: BuildPolicyPlan | null = null;
	let buildPolicyError: unknown = null;
	try {
		buildPolicy = await planApplicationBuild({
			...toBuildPolicyUnit(application),
			appName: previewDeployment.appName,
		});
	} catch (error) {
		buildPolicyError = error;
	}

	const deployment = await createDeploymentPreview(
		{
			title: titleLog,
			description: descriptionLog,
			previewDeploymentId: previewDeploymentId,
		},
		{ buildServerId: buildPolicy?.buildServerId },
	);
	// <<< build-policy hook 1/4 (preview rebuild)

	const previewDomain = getDomainHost(previewDeployment?.domain as Domain);
	const writePreviewComment = buildPreviewCommentWriter({
		application,
		previewDeployment,
		previewDeploymentId,
		previewDomain,
	});

	const stagedBuildFiles: string[] = [];
	let stagedBuildServerId: string | null | undefined;
	// A row can still hold a registry or provider of another organization. Checked
	// before the first PR comment so a stale foreign token never posts one, and
	// the failure comment is skipped for the same reason.
	let referenceRefusal: unknown = null;
	try {
		await assertDeployReferencesInOrganization(application);
	} catch (error) {
		referenceRefusal = error;
	}
	try {
		if (referenceRefusal) throw referenceRefusal;
		await writePreviewComment("running");

		// build-policy hook 1/4 (preview rebuild), continued.
		if (!buildPolicy) throw buildPolicyError;

		// A preview row only fits the source it was created for (see
		// getPreviewSourceMismatchMessage); refuse before cloning or pulling.
		const sourceMismatch = getPreviewSourceMismatchMessage(
			application.sourceType === "docker",
			previewDeployment.pullRequestId,
		);
		if (sourceMismatch) {
			throw new TRPCError({ code: "BAD_REQUEST", message: sourceMismatch });
		}

		// Set application properties for preview deployment
		application.appName = previewDeployment.appName;
		application.env = resolvePreviewTemplateVariables(
			`${application.previewEnv}\nDOKPLOY_DEPLOY_URL=${previewDeployment?.domain?.host}`,
			previewDeployment.pullRequestNumber,
		);
		application.buildArgs = resolvePreviewTemplateVariables(
			`${application.previewBuildArgs}\nDOKPLOY_DEPLOY_URL=${previewDeployment?.domain?.host}`,
			previewDeployment.pullRequestNumber,
		);
		application.buildSecrets = resolvePreviewTemplateVariables(
			`${application.previewBuildSecrets}\nDOKPLOY_DEPLOY_URL=${previewDeployment?.domain?.host}`,
			previewDeployment.pullRequestNumber,
		);
		application.rollbackActive = false;
		if (
			!application.buildServerId ||
			application.buildServerId === application.serverId
		) {
			application.buildRegistry = null;
		}
		application.rollbackRegistry = null;
		// The preview keeps the application's registry: a Docker-image preview pulls
		// from it with its credentials, and a built one is pushed there so every
		// node of a swarm can pull it (upstream #5765, previews use the configured registry).
		const isDockerPreview = application.sourceType === "docker";

		const buildServerId =
			buildPolicy.buildServerId ||
			application.buildServerId ||
			application.serverId;
		const applicationEntity = {
			...application,
			serverId: buildServerId,
		};
		let command = "set -e;";
		// Re-clone the repository at the latest tip of the preview branch
		// before rebuilding. Without this, every PR `synchronize` event
		// (i.e., every push to an existing PR) only re-runs `docker build`
		// against the original snapshot taken at PR open. BuildKit then
		// cache-hits every layer including `COPY . .` and the deploy
		// finishes in seconds while still serving the original commit.
		// Symmetric with `deployPreviewApplication` above.
		const previewHeadRef = buildPreviewHeadRef(
			application.sourceType,
			previewDeployment.pullRequestNumber,
		);
		if (isDockerPreview) {
			// Pull the image again: CI may have re-pushed the tag since.
			command += await buildPreviewDockerPullCommand({
				application,
				identifier: previewDeployment.pullRequestNumber,
				serverId: buildServerId,
			});
		} else if (application.sourceType === "github") {
			command += await cloneGithubRepository({
				...applicationEntity,
				appName: previewDeployment.appName,
				branch: previewDeployment.branch,
				headRef: previewHeadRef,
			});
		} else if (application.sourceType === "gitlab") {
			command += await cloneGitlabRepository({
				...applicationEntity,
				appName: previewDeployment.appName,
				gitlabBranch: previewDeployment.branch,
				headRef: previewHeadRef,
			});
		} else if (application.sourceType === "gitea") {
			command += await cloneGiteaRepository({
				...applicationEntity,
				appName: previewDeployment.appName,
				giteaBranch: previewDeployment.branch,
				headRef: previewHeadRef,
			});
		} else {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: `Preview deployments are not supported for the '${application.sourceType}' source type`,
			});
		}
		// >>> build-policy hook 2a/4 (preview rebuild): the required-checks gate.
		command = await runBuildPolicyPreBuildGate({
			application,
			plan: buildPolicy,
			deployment,
			serverId: buildServerId,
			command,
			appName: previewDeployment.appName,
		});
		// <<< build-policy hook 2a/4 (preview rebuild)
		// Everything before this line keeps the watchdog's idle limit (T-11843).
		command += getBuildStartCommand(deployment.deploymentId);
		// A pulled image needs no build, and must not be re-tagged and pushed to
		// the application's registry either.
		if (!isDockerPreview) {
			command += await getBuildCommand(application, buildServerId, {
				deploymentId: deployment.deploymentId,
				// `buildServerId` is only in scope here: remember the host the files are on.
				onStaged: (paths) => {
					stagedBuildServerId = buildServerId;
					stagedBuildFiles.push(...paths);
				},
			});
		}
		// >>> build-policy hook 2/4 (preview rebuild)
		command += await getBuildPolicyPushCommand(buildPolicy, {
			appName: previewDeployment.appName,
			serverId: buildServerId,
		});
		// <<< build-policy hook 2/4 (preview rebuild)
		const commandWithLog = `(${command}) >> ${deployment.logPath} 2>&1`;
		await withBuildHeartbeat(
			{ serverId: buildServerId, logPath: deployment.logPath },
			deployment.deploymentId,
			async () => {
				if (buildServerId) {
					await execAsyncRemote(buildServerId, commandWithLog);
				} else {
					await execAsync(commandWithLog);
				}
			},
		);
		// >>> build-policy hook 3/4 (preview rebuild)
		const deployTarget = await prepareBuildPolicyDeploy({
			application,
			plan: buildPolicy,
			deployment,
			serverId: buildServerId,
		});
		// <<< build-policy hook 3/4 (preview rebuild)
		// build-policy hook 4/4 (preview rebuild)
		await mechanizeDockerContainer(deployTarget);

		await finalizePreviewBuildMetadata({
			type: "application",
			hasGitSource: application.sourceType !== "docker",
			previewDeploymentId,
			appName: previewDeployment.appName,
			deploymentId: deployment.deploymentId,
			serverId: buildServerId,
		});

		await writePreviewComment("success");
		await updateDeploymentStatus(deployment.deploymentId, "done");
		await updatePreviewDeployment(previewDeploymentId, {
			previewStatus: "done",
		});
	} catch (error) {
		void removeStagedFiles(stagedBuildServerId, stagedBuildFiles);
		// The log lives where the deployment was built; the row records it.
		const serverId = deployment.buildServerId || deployment.serverId;
		await writeDeploymentErrorLog(deployment, serverId, error);

		// Never let a failing status comment hide the actual build error.
		if (!referenceRefusal) {
			await writePreviewComment("error").catch((commentError) => {
				console.error(
					"Error reporting the preview deployment failure:",
					commentError,
				);
			});
		}
		await updateDeploymentStatus(deployment.deploymentId, "error");
		await recordVaultFailureReason(deployment.deploymentId, error);
		await updatePreviewDeployment(previewDeploymentId, {
			previewStatus: "error",
		});
		throw error;
	}

	return true;
};

// Matches the literal `dokploy` bucket plus `dokploy-<serverId>` where the
// suffix is the same character set as a nanoid (alphanumeric + `_`/`-`).
// Used as a defense-in-depth guard before treating `appName` as a host-stats
// directory under MONITORING_PATH.
// The {21} length constraint matches the default nanoid() output exactly, so
// names like `dokploy-traefik` cannot be mis-routed through host-stats lookup.
const DOKPLOY_HOST_STATS_PATTERN = /^dokploy(-[A-Za-z0-9_-]{21})?$/;

export const getApplicationStats = async (appName: string) => {
	// "dokploy" = main server host stats; "dokploy-<serverId>" = remote
	// server host stats. Both read from MONITORING_PATH/<appName>/*.json
	// directly without going through a Docker container lookup.
	if (DOKPLOY_HOST_STATS_PATTERN.test(appName)) {
		return await getAdvancedStats(appName);
	}
	const filter = {
		status: ["running"],
		label: [`com.docker.swarm.service.name=${appName}`],
	};

	const containers = await docker.listContainers({
		filters: JSON.stringify(filter),
	});

	const container = containers[0];
	if (!container || container?.State !== "running") {
		return null;
	}

	const data = await getAdvancedStats(appName);

	return data;
};
