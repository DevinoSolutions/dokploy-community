import http from "node:http";
import {
	createDefaultMiddlewares,
	createDefaultServerTraefikConfig,
	createDefaultTraefikConfig,
	IS_CLOUD,
	initCancelDeployments,
	initCronJobs,
	initDeploymentCancelAuditPruneCronJob,
	initDoDomainSyncCronJobs,
	initEnterpriseBackupCronJobs,
	initializeNetwork,
	initMcpTokenPurgeCronJob,
	initSchedules,
	initSnapvisorBuildChecks,
	initVolumeBackupsCronJobs,
	isMcpDisabled,
	isNotSwarmManagerError,
	logRootOrganization,
	logUnitsWithRefusedWatchPaths,
	queueTraefikRecreate,
	repairCredentialAccountIds,
	restoreInterruptedTraefik,
	reloadTraefikDynamicConfig,
	sendDokployRestartNotifications,
	setBackgroundErrorReporter,
	setupDirectories,
	startTraefikAfterFailedBoot,
} from "@dokploy/server";
import { config } from "dotenv";
import next from "next";
import packageInfo from "../package.json";
import { captureError, flushSentry } from "./sentry";
import { auditHttpRequest } from "./utils/http-audit";
import { initInactiveAccountsJob } from "./utils/inactive-accounts";
import { initOnboardingEmailJobs } from "./utils/onboarding-emails";
import { setupDockerContainerLogsWebSocketServer } from "./wss/docker-container-logs";
import { setupDockerContainerTerminalWebSocketServer } from "./wss/docker-container-terminal";
import { setupDockerStatsMonitoringSocketServer } from "./wss/docker-stats";
import { setupDrawerLogsWebSocketServer } from "./wss/drawer-logs";
import { setupDeploymentLogsWebSocketServer } from "./wss/listen-deployment";
import { setupSandboxExecWebSocketServer } from "./wss/sandbox-exec";
import { setupTerminalWebSocketServer } from "./wss/terminal";

config({ path: ".env" });

// Unexpected (non-environment) failures in cron jobs, fire-and-forget work and
// websocket handlers are caught where they happen; report them from here since
// the server package cannot import this app's Sentry module.
setBackgroundErrorReporter(captureError);
const PORT = Number.parseInt(process.env.PORT || "3000", 10);
const HOST = process.env.HOST || "0.0.0.0";
const dev = process.env.NODE_ENV !== "production";

// Tracks whether the HTTP server has reached the "listening" state. Until then,
// any fatal error means the process can never serve requests and MUST exit(1) so
// the orchestrator restarts it cleanly. Without this, a startup failure (e.g. a
// rejected `app.prepare()`) leaves background handles — the Redis reconnect loop,
// open sockets — keeping the event loop alive, so the process never exits: it
// spins at ~100% CPU, the healthcheck never passes, and Docker Swarm crash-loops
// the container with only an opaque "ELIFECYCLE  Command failed." See issue #4253.
let isServerListening = false;

// Node terminates the process on an uncaught exception by default; preserve that
// but log the cause first so the failure point is never silent.
process.on("uncaughtException", (error) => {
	console.error("Uncaught exception:", error);
	captureError(error, { handler: "uncaughtException" });
	void flushSentry().finally(() => process.exit(1));
});

// A stray unhandled rejection BEFORE the server is listening means startup has
// failed — exit so we don't spin forever (see above). Once we are serving
// requests we only log, to avoid crashing an otherwise-healthy instance.
process.on("unhandledRejection", (reason) => {
	console.error("Unhandled rejection:", reason);
	captureError(reason, { handler: "unhandledRejection" });
	if (!isServerListening) {
		void flushSentry().finally(() => process.exit(1));
	}
});

// Initialize critical directories and Traefik config BEFORE Next.js starts
// This prevents race conditions with the install script
if (process.env.NODE_ENV === "production" && !IS_CLOUD) {
	try {
		setupDirectories();
		createDefaultTraefikConfig();
		createDefaultServerTraefikConfig();
		console.log("✅ initialization complete");
	} catch (error) {
		console.error("Failed to initialize directories/Traefik config:", error);
		process.exit(1);
	}
}

const app = next({ dev, turbopack: process.env.TURBOPACK === "1" });
const handle = app.getRequestHandler();
void app
	.prepare()
	.then(async () => {
		try {
			console.log("Running DokployVersion: ", packageInfo.version);
			const server = http.createServer((req, res) => {
				auditHttpRequest(req, res);
				handle(req, res);
			});

			// WEBSOCKET
			setupDrawerLogsWebSocketServer(server);
			setupDeploymentLogsWebSocketServer(server);
			setupDockerContainerLogsWebSocketServer(server);
			setupDockerContainerTerminalWebSocketServer(server);
			setupTerminalWebSocketServer(server);
			setupSandboxExecWebSocketServer(server);
			if (!IS_CLOUD) {
				setupDockerStatsMonitoringSocketServer(server);
			}

			// Wait for the bind to succeed (or fail, e.g. EADDRINUSE) before
			// continuing, so a listen failure exits cleanly instead of spinning.
			await new Promise<void>((resolve, reject) => {
				const onError = (error: Error) => reject(error);
				server.once("error", onError);
				server.listen(PORT, HOST, () => {
					server.removeListener("error", onError);
					resolve();
				});
			});
			isServerListening = true;
			console.log(`Server Started on: http://${HOST}:${PORT}`);
			await logRootOrganization().catch((error) => {
				console.error("Failed to read the root organization:", error);
			});
			await repairCredentialAccountIds().catch((error) => {
				console.error("Failed to repair credential accounts:", error);
			});
			await logUnitsWithRefusedWatchPaths().catch((error) => {
				console.error("Failed to list refused watch paths:", error);
			});

			if (process.env.NODE_ENV === "production" && !IS_CLOUD) {
				createDefaultMiddlewares();
				try {
					await initializeNetwork();
				} catch (e) {
					// Do not skip the cron/schedule setup below because the overlay
					// network could not be created.
					if (isNotSwarmManagerError(e)) {
						// Operator setup problem, not a bug: say how to fix it and keep
						// it out of error reporting.
						console.warn(
							"Skipped creating dokploy-network: this Docker node is not a swarm manager. Run `docker swarm init` on this host (or point Dokploy at the manager node).",
						);
					} else {
						console.error("Failed to initialize dokploy-network", e);
						captureError(e, { handler: "initializeNetwork" });
					}
				}
				// Queued: the server is already listening, so a Traefik action may
				// have a recreate in flight on this host.
				await queueTraefikRecreate(undefined, () =>
					restoreInterruptedTraefik(),
				).catch((error) => {
					console.error("Failed to restore Traefik:", error);
				});
				// Only starts a Traefik that Docker failed to start at boot (it
				// exited with a start error, e.g. the swarm network was not up yet).
				// A running, stopped-on-purpose or removed Traefik is left alone.
				await startTraefikAfterFailedBoot().catch((error) => {
					console.error("Failed to start Traefik:", error);
				});
				// Traefik does not watch subdirectories of the dynamic config path:
				// bump its mtime so files written while Dokploy was down are read.
				reloadTraefikDynamicConfig();
				await initCronJobs();
				await initSchedules();
				await initCancelDeployments();
				await initVolumeBackupsCronJobs();
				// Outbound DoDomain status polling; webhooks are only a fast path.
				initDoDomainSyncCronJobs();
				await sendDokployRestartNotifications();
			}
			await initEnterpriseBackupCronJobs();
			if (IS_CLOUD) {
				initOnboardingEmailJobs();
				initInactiveAccountsJob();
				// Cloud Servers (Dokploy Cloud only): billing/bandwidth crons.
				const { initCloudServerCrons } = await import(
					"./utils/cloud-server-billing"
				);
				initCloudServerCrons();
			}
			initDeploymentCancelAuditPruneCronJob();

			if (!isMcpDisabled()) {
				initMcpTokenPurgeCronJob();
			}

			initSnapvisorBuildChecks();

			if (!IS_CLOUD) {
				console.log("Starting Deployment Worker");
				const { startDeploymentWorker, restoreQueuedDeployments } =
					await import("./queues/queueSetup");
				await startDeploymentWorker();
				// Jobs the previous process left waiting or running. Never throws:
				// failures are logged and reported inside, startup carries on.
				await restoreQueuedDeployments();
				// After the restore, which closes what the previous process left
				// running: the watchdog only looks at what runs from now on.
				const { startDeploymentWatchdog } = await import(
					"./queues/deployment-control"
				);
				startDeploymentWatchdog();
				// Follows the GitHub Actions runs behind the live deployment rows
				// (deployment.registerExternalBuild): one loop, one cheap query when none.
				const { startGithubRunPoller } = await import("@dokploy/server");
				startGithubRunPoller();
				// Services connected before GitHub Actions became a provider (T-13879) get its
				// source type, once; a no-op when there are none. Never throws.
				const { adoptConnectedServicesAtStart } = await import(
					"@dokploy/server/services/gha-connect"
				);
				await adoptConnectedServicesAtStart();
				// Services that follow GitHub Deployments (T-12166): one poll every
				// 20s, started after the restore so a restart never replays a deploy
				// it already queued.
				const { startGithubDeploymentsPoller } = await import(
					"./queues/github-deployments-poller"
				);
				const stopGithubDeploymentsPoller = startGithubDeploymentsPoller();
				// First in line on SIGTERM, ahead of the queue's own handler (see
				// registerShutdownHandler): no tick may enqueue a deploy into a queue
				// that is draining.
				process.prependListener("SIGTERM", stopGithubDeploymentsPoller);
				// "Redeploy when a vault secret changes" (opt-in per service): a
				// periodic check that queues a deploy when a ${{vault.*}} value a
				// service uses changed. Started after the restore, like the poller.
				const { startVaultRedeployPoller } = await import(
					"./queues/vault-redeploy-poller"
				);
				startVaultRedeployPoller();
			}
		} catch (e) {
			console.error("Main Server Error", e);
			captureError(e, { handler: "mainServer" });
			// If we failed before binding, the process can never serve traffic —
			// exit so the orchestrator restarts us instead of leaving it spinning.
			if (!isServerListening) {
				void flushSentry().finally(() => process.exit(1));
			}
		}
	})
	.catch((error) => {
		console.error("Failed to prepare Next.js app server:", error);
		captureError(error, { handler: "nextPrepare" });
		void flushSentry().finally(() => process.exit(1));
	});
