import { appendFile } from "node:fs/promises";
import { IS_CLOUD } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import { applications, compose, deployments } from "@dokploy/server/db/schema";
import {
	endQueuedLiveBuild,
	notWaitingForGithubRun,
} from "@dokploy/server/services/live-build-claim";
import { promoteVaultFingerprint } from "@dokploy/server/services/vault-redeploy";
import { getWebServerSettings } from "@dokploy/server/services/web-server-settings";
import { resolveComposeRolling } from "@dokploy/server/utils/builders/compose-rolling";
import {
	getKillRemoteBuildCommand,
	getReleaseCancelKey,
	getReleaseCancelTarget,
	getRemoteBuildCancelTarget,
	getServingHostDeployKey,
	getServingHostPullCancelTarget,
	getServingHostPullKey,
	parseKillResult,
	RELEASE_KILL_GRACE_SECONDS,
	type RemoteBuildKillResult,
} from "@dokploy/server/utils/builders/remote-build-cancel";
import {
	isWatchdogExcluded,
	resolveWatchdogConfig,
} from "@dokploy/server/utils/deployments/watchdog-config";
import {
	execAsync,
	execAsyncCancelable,
	execAsyncRemote,
} from "@dokploy/server/utils/process/execAsync";
import { skipWriteOfReleasedJob } from "@dokploy/server/utils/process/job-context";
import {
	abortRemoteBuild,
	beginReleaseCancel,
	discardReleaseCancel,
	hasRunningRemoteBuild,
	registerRemoteBuild,
	takeReleaseCancel,
} from "@dokploy/server/utils/process/remote-build-registry";
import { TRPCError } from "@trpc/server";
import { and, eq, isNull, notInArray, type SQL } from "drizzle-orm";

/**
 * Cancelling a deployment whose build runs on a build server.
 *
 * `docker build` / `docker compose` there run in their own session with a pid
 * file (see `utils/builders/remote-build-cancel.ts`), so a cancel signals that
 * one deployment's process group and nothing else. The deployment row is the
 * source of truth for "this was cancelled": the cancel flips it from `running`
 * to `cancelled` before it kills anything, and every step of the deploy flow
 * checks it, so a cancel that lands between two steps (for example between the
 * image push and the serving host's pull) still stops the deploy.
 */

/**
 * Thrown by a deploy flow whose deployment was cancelled. Recognised by a
 * property rather than `instanceof`, because the app can load this module
 * twice (see `utils/process/remote-build-registry.ts`).
 */
export class DeploymentCancelledError extends Error {
	readonly deploymentCancelled = true;
	/**
	 * The status the deploy flow put the service in when it settled the cancel.
	 * The deployment queue only moves the service on from there if it is still
	 * in that status (a Stop or Start clicked meanwhile must not be undone).
	 */
	readonly settledStatus?: string;
	/**
	 * True when the cancel stopped the release step on the serving host (the
	 * rolling replace), not a build: unlike a build, the release may already
	 * have replaced some services.
	 */
	readonly duringRelease: boolean;
	/**
	 * True when the release step ended with the status of a SIGKILL: it did not
	 * finish its cancel cleanup within the grace and was killed, so a step it
	 * had started may still be running on its own.
	 */
	readonly releaseKilled: boolean;

	constructor(
		message = "Deployment cancelled.",
		options: {
			settledStatus?: string;
			duringRelease?: boolean;
			releaseKilled?: boolean;
		} = {},
	) {
		super(message);
		this.name = "DeploymentCancelledError";
		this.settledStatus = options.settledStatus;
		this.duringRelease = options.duringRelease === true;
		this.releaseKilled = options.releaseKilled === true;
	}
}

export const isDeploymentCancelledError = (error: unknown): boolean =>
	typeof error === "object" &&
	error !== null &&
	(error as { deploymentCancelled?: unknown }).deploymentCancelled === true;

/**
 * What an error from a cancelable build step means. Cancelling kills the build
 * (or drops its connection), which surfaces as an ordinary exec error; once the
 * deployment row says `cancelled`, that error IS the cancellation. Anything
 * else is returned untouched, so a deploy only takes the cancelled path for a
 * `DeploymentCancelledError`, never for a genuine failure that merely happened
 * after a cancel (see `settleCancelled*Deploy`).
 */
export const toCancelledErrorIfCancelled = async (
	deploymentId: string | undefined,
	error: unknown,
): Promise<unknown> => {
	if (isDeploymentCancelledError(error)) return error;
	if (await isDeploymentCancelled(deploymentId)) {
		return new DeploymentCancelledError(
			"Deployment cancelled: the build was stopped.",
		);
	}
	return error;
};

/**
 * False once the deployment row is no longer `running` (the watchdog failed
 * it, it was cancelled, it ended). A failed lookup counts as still running:
 * the progress marks use this to know when to stop (T-11843), and a mark that
 * is written too many times does less harm than one that is missing.
 */
export const isDeploymentStillRunning = async (
	deploymentId: string | undefined,
): Promise<boolean> => {
	if (!deploymentId) return true;
	try {
		const row = await db.query.deployments.findFirst({
			where: eq(deployments.deploymentId, deploymentId),
			columns: { status: true },
		});
		return !row || row.status === "running";
	} catch (error) {
		console.warn(
			`Could not read the status of deployment ${deploymentId}:`,
			error instanceof Error ? error.message : error,
		);
		return true;
	}
};

/**
 * The watchdog's wall limit that applies to this deployment, in minutes, or
 * null when none does (cloud, watchdog off, service excluded, a failed read).
 * The progress marks name it (T-12495), so a log that keeps showing progress
 * still says the deployment can be stopped at that limit. One call reads the
 * settings once; the marks call it once per step, not per tick.
 */
export const getDeploymentWallLimitMinutes = async (
	deploymentId: string | undefined,
): Promise<number | null> => {
	if (!deploymentId || IS_CLOUD) return null;
	try {
		const [row, settings] = await Promise.all([
			db.query.deployments.findFirst({
				where: eq(deployments.deploymentId, deploymentId),
				columns: { applicationId: true, composeId: true },
			}),
			getWebServerSettings(),
		]);
		const config = resolveWatchdogConfig(settings);
		if (!config.enabled) return null;
		if (row && isWatchdogExcluded(config.exclusions, row)) return null;
		return config.maxMinutes;
	} catch (error) {
		console.warn(
			`Could not read the watchdog limit for deployment ${deploymentId}:`,
			error instanceof Error ? error.message : error,
		);
		return null;
	}
};

/**
 * True once the deployment has been marked cancelled. A failed lookup counts
 * as "not cancelled": the check runs inside the deploy flow (including its
 * failure path), where it must never replace the real error or fail a deploy
 * that nobody cancelled.
 */
export const isDeploymentCancelled = async (
	deploymentId: string | undefined,
): Promise<boolean> => {
	if (!deploymentId) return false;
	try {
		const row = await db.query.deployments.findFirst({
			where: eq(deployments.deploymentId, deploymentId),
			columns: { status: true },
		});
		return row?.status === "cancelled";
	} catch (error) {
		console.warn(
			`Could not read the cancel flag of deployment ${deploymentId}:`,
			error instanceof Error ? error.message : error,
		);
		return false;
	}
};

/**
 * Records a finished deployment as `done` without overwriting a cancel that
 * landed while the serving host was pulling and starting the release (that part
 * cannot be interrupted). Returns false when the deployment is cancelled, so
 * the caller can say so instead of reporting a success. Only build-server
 * deployments can be cancelled; every other one keeps using
 * `updateDeploymentStatus` unchanged.
 */
export const markDeploymentDoneUnlessCancelled = async (
	deploymentId: string,
): Promise<boolean> => {
	// A job the watchdog released must not report a success late.
	if (
		skipWriteOfReleasedJob(
			`the status of deployment ${deploymentId}`,
			deploymentId,
		)
	) {
		return false;
	}
	const updated = await db
		.update(deployments)
		.set({ status: "done", finishedAt: new Date().toISOString() })
		.where(
			and(
				eq(deployments.deploymentId, deploymentId),
				// `error` is a failure the watchdog (or the flow) recorded: a late
				// success never replaces it.
				notInArray(deployments.status, ["cancelled", "error"]),
			),
		)
		.returning({ deploymentId: deployments.deploymentId });
	if (updated.length > 0) {
		// The values this deployment resolved are the running ones now.
		await promoteVaultFingerprint(deploymentId);
	}
	return updated.length > 0;
};

/** What the log says when a cancel arrived too late to stop the release. */
export const CANCELLED_TOO_LATE_NOTE =
	"Deployment cancelled ⛔ The cancel arrived while the release was being started, which cannot be interrupted: the new release is running.";

/**
 * What the log says when the release failed after a cancel was requested but
 * did not end it as cancelled: the deployment ends as `error` (it did fail),
 * not `cancelled`. Neutral on why, since a cancel that landed in time can still
 * be followed by a failed restore of the previous release.
 */
export const CANCELLED_THEN_FAILED_NOTE =
	"A cancel was requested earlier, and the deployment then failed.";

/**
 * The status a service returns to after a cancelled deploy. Nothing from the
 * cancelled build was pulled or started, so a service that has deployed before
 * is still serving its last release ("done"); one that never has stays "idle".
 * This is the fallback: the deployment queue, which knows the status the
 * service had when the job started, puts that exact status back afterwards.
 */
export const statusAfterCancelledDeploy = async (
	service: { applicationId: string } | { composeId: string },
): Promise<"done" | "idle"> => {
	const owner =
		"applicationId" in service
			? eq(deployments.applicationId, service.applicationId)
			: eq(deployments.composeId, service.composeId);
	const previous = await db.query.deployments.findFirst({
		where: and(owner, eq(deployments.status, "done")),
		columns: { deploymentId: true },
	});
	return previous ? "done" : "idle";
};

type StatusOwner = { applicationId: string } | { composeId: string };

/**
 * Just the status column of an application or compose, for the deployment
 * queue to remember what the service was before a job flipped it to "running".
 * One narrow select instead of loading the whole service with its relations.
 */
export const readServiceStatus = async (
	service: StatusOwner,
): Promise<string | undefined> => {
	if ("applicationId" in service) {
		const row = await db.query.applications.findFirst({
			where: eq(applications.applicationId, service.applicationId),
			columns: { applicationStatus: true },
		});
		return row?.applicationStatus;
	}
	const row = await db.query.compose.findFirst({
		where: eq(compose.composeId, service.composeId),
		columns: { composeStatus: true },
	});
	return row?.composeStatus;
};

/**
 * Moves a service from the status a cancelled deploy settled it in to the one
 * it had before the job, only if it is still in the settled status: a Stop or
 * Start clicked in between is the user's latest word and stays. Returns whether
 * the status was changed.
 */
export const restoreServiceStatusIfUnchanged = async (
	service: StatusOwner,
	from: "idle" | "done" | "running" | "error",
	to: "idle" | "done" | "error",
): Promise<boolean> => {
	if (from === to) return false;
	if ("applicationId" in service) {
		const updated = await db
			.update(applications)
			.set({ applicationStatus: to })
			.where(
				and(
					eq(applications.applicationId, service.applicationId),
					eq(applications.applicationStatus, from),
				),
			)
			.returning({ applicationId: applications.applicationId });
		return updated.length > 0;
	}
	const updated = await db
		.update(compose)
		.set({ composeStatus: to })
		.where(
			and(
				eq(compose.composeId, service.composeId),
				eq(compose.composeStatus, from),
			),
		)
		.returning({ composeId: compose.composeId });
	return updated.length > 0;
};

/** Throws `DeploymentCancelledError` when the deployment was cancelled. */
export const assertDeploymentNotCancelled = async (
	deploymentId: string | undefined,
) => {
	if (await isDeploymentCancelled(deploymentId)) {
		throw new DeploymentCancelledError(
			"Deployment cancelled: nothing more will be built, pushed or deployed.",
		);
	}
};

/**
 * Runs an application's build script on `serverId`. When the build runs on a
 * build server (the deployment recorded one) it is launched cancelable, in its
 * own session with a pid file, so `application.killBuild` can stop exactly this
 * deployment's build there. Any other command is sent exactly as before.
 */
export const runRemoteBuildScript = async (
	serverId: string,
	commandWithLog: string,
	deployment: { deploymentId: string; buildServerId?: string | null },
) => {
	if (!deployment.buildServerId) {
		await execAsyncRemote(serverId, commandWithLog);
		return;
	}
	await assertDeploymentNotCancelled(deployment.deploymentId);
	try {
		await execAsyncRemote(serverId, commandWithLog, undefined, {
			cancelable: getRemoteBuildCancelTarget(deployment.deploymentId),
		});
	} catch (error) {
		// A cancel kills the build (or drops its connection): that failure is the
		// cancellation itself, not a build error.
		throw await toCancelledErrorIfCancelled(deployment.deploymentId, error);
	}
};

/**
 * What the deploy flow knows about a deployment that can be cancelled: it builds
 * on a build server (`buildServerId`), or it pulls a prebuilt image on its
 * serving host under a pid file (`cancelableOnServingHost`, see
 * `runServingHostScript`).
 */
export interface CancelAwareDeployment {
	deploymentId: string;
	buildServerId?: string | null;
	cancelableOnServingHost?: boolean;
}

/**
 * True for a deployment whose row a cancel claims and whose flow checks that
 * claim between its steps. Every other deployment keeps its generic stop.
 */
export const isCancelAwareDeployment = (
	deployment: Partial<CancelAwareDeployment>,
): boolean =>
	Boolean(deployment.buildServerId) ||
	deployment.cancelableOnServingHost === true;

/**
 * Runs the deploy script of a prebuilt-image application that has a build server
 * on its serving host (T-25543): the pre-pull of the image, with its registry
 * login, is one command there. It is launched cancelable, in its own session with
 * a pid file of this deployment, so `application.killBuild` can stop exactly this
 * pull and nothing else on the host. `serverId` null is the Dokploy host itself.
 * The command registers before the cancel flag is read, so a cancel that lands
 * in between finds it (the kill script retries while it is registered).
 */
export const runServingHostScript = async (
	serverId: string | null,
	commandWithLog: string,
	deployment: { deploymentId: string },
) => {
	const { deploymentId } = deployment;
	await assertDeploymentNotCancelled(deploymentId);
	const cancelable = getServingHostPullCancelTarget(deploymentId, !!serverId);
	const beforeExec = () => assertDeploymentNotCancelled(deploymentId);
	try {
		if (serverId) {
			await execAsyncRemote(serverId, commandWithLog, undefined, {
				cancelable,
				beforeExec,
			});
		} else {
			await execAsyncCancelable(commandWithLog, cancelable, { beforeExec });
		}
	} catch (error) {
		// A cancel kills the pull (or drops its connection): that failure is the
		// cancellation itself, not a pull error.
		throw await toCancelledErrorIfCancelled(deploymentId, error);
	}
};

/**
 * Marks a prebuilt-image deploy that runs cancel-aware on its serving host
 * (`cancelableOnServingHost`) for as long as it runs in this process; returns
 * the function that removes the mark (safe to call more than once). Its row
 * records no build server, so without the mark "Kill build" only found it while
 * the pull was running: once the pull had ended (a long pre-deploy hook) it
 * claimed nothing and the deploy went on to replace the container. With the mark
 * the cancel claims the row whatever step the deploy is in, and the deploy stops
 * at its next check, as a build-server deploy does. Like the pull key, it is set
 * by the deploy path alone, so it proves what the row would not say.
 */
export const markServingHostDeploy = (
	deployment: CancelAwareDeployment,
): (() => void) =>
	deployment.cancelableOnServingHost && !deployment.buildServerId
		? registerRemoteBuild(
				getServingHostDeployKey(deployment.deploymentId),
				() => {},
			)
		: () => {};

/**
 * True while a prebuilt-image deploy of this deployment runs on its serving host
 * in this process (`markServingHostDeploy`), or its pull does.
 */
const isServingHostDeployRunning = (deploymentId: string) =>
	hasRunningRemoteBuild(getServingHostPullKey(deploymentId)) ||
	hasRunningRemoteBuild(getServingHostDeployKey(deploymentId));

/**
 * After the build script ended, a cancel-aware deployment (a build-server build,
 * or a pull on the serving host) that was cancelled meanwhile (the cancel landed
 * once the script was already done, so there was nothing to kill) must not go on
 * to run the image.
 */
export const assertBuildNotCancelled = async (
	deployment: CancelAwareDeployment,
) => {
	if (isCancelAwareDeployment(deployment)) {
		await assertDeploymentNotCancelled(deployment.deploymentId);
	}
};

/**
 * Runs the release script of a build-server compose on its serving host
 * (`serverId`, null: the Dokploy host) as a cancelable command: its own session
 * with a pid file, so a cancel can signal it and its trap can run (the rolling
 * replace removes the replica that was not promoted). Only for scripts that
 * have such a trap; any other release step is sent exactly as before and stays
 * uninterruptible (see `CANCELLED_TOO_LATE_NOTE`).
 *
 * The command registers before the cancel flag is read, so a cancel that lands
 * in between finds it (the kill script retries while it is registered).
 */
export const runReleaseScript = async ({
	serverId,
	command,
	deploymentId,
}: {
	serverId: string | null;
	command: string;
	deploymentId: string;
}) => {
	await assertDeploymentNotCancelled(deploymentId);
	const cancelable = getReleaseCancelTarget(deploymentId, !!serverId);
	const beforeExec = () => assertDeploymentNotCancelled(deploymentId);
	try {
		if (serverId) {
			await execAsyncRemote(serverId, command, undefined, {
				cancelable,
				beforeExec,
			});
		} else {
			await execAsyncCancelable(command, cancelable, { beforeExec });
		}
	} catch (error) {
		if (isDeploymentCancelledError(error)) throw error;
		// Only a failure that looks like the signal landing is the cancellation
		// (and the release may be half done). Any other failure after a cancel
		// is a real one: the signal did not land and the rollout failed or
		// ended on its own, which must still be reported as an error.
		if (
			isCancelSignalFailure(error) &&
			(await isDeploymentCancelled(deploymentId))
		) {
			throw new DeploymentCancelledError(
				"Deployment cancelled: the release step was stopped.",
				{
					duringRelease: true,
					releaseKilled: await wasReleaseKilled(error, cancelable.deploymentId),
				},
			);
		}
		throw error;
	} finally {
		discardReleaseCancel(cancelable.deploymentId);
	}
};

/**
 * Whether the release step had to be SIGKILLed. The exit status says so only
 * when the launching shell reports it (137); under a plain `sh` it dies of the
 * TERM itself and reports 143 either way, so what the cancel side saw decides.
 */
const wasReleaseKilled = async (
	error: unknown,
	releaseKey: string,
): Promise<boolean> => {
	if (getExitCode(error) === SIGKILL_EXIT_CODE) return true;
	// Waits at most as long as the kill script's own timeout, plus a moment.
	const cancel = await takeReleaseCancel(releaseKey, KILL_TIMEOUT_MS + 5_000);
	return cancel?.hardKilled === true;
};

/** Exit statuses of a shell whose command was ended by INT, KILL or TERM. */
const SIGNAL_EXIT_CODES = new Set([130, 137, 143]);

/** What a shell reports for a command that was ended by SIGKILL. */
const SIGKILL_EXIT_CODE = 137;

const getExitCode = (error: unknown): number | undefined => {
	if (typeof error !== "object" || error === null) return undefined;
	const { exitCode } = error as { exitCode?: unknown };
	return typeof exitCode === "number" ? exitCode : undefined;
};

/**
 * True when a release command failed the way a cancel makes it fail: its
 * connection was dropped by `abortRemoteBuild`, or it ended with the exit
 * status of an INT / KILL / TERM (the rolling replace's own trap exits 130).
 */
const isCancelSignalFailure = (error: unknown): boolean => {
	if (typeof error !== "object" || error === null) return false;
	const { exitCode, message } = error as {
		exitCode?: unknown;
		message?: unknown;
	};
	if (typeof exitCode === "number" && SIGNAL_EXIT_CODES.has(exitCode)) {
		return true;
	}
	return (
		typeof message === "string" &&
		/was cancelled: cancelled by user/.test(message)
	);
};

/** Longest a cancel waits for the build server's kill script (SSH included). */
export const KILL_TIMEOUT_MS = 30_000;
/** The pid file is written a moment after the ssh command starts. */
const PID_FILE_RETRY_MS = 1_000;
const PID_FILE_RETRIES = 3;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const withTimeout = <T>(promise: Promise<T>, ms: number, what: string) => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`${what} did not answer within ${ms / 1000}s`)),
			ms,
		);
	});
	// The loser keeps running; make sure its failure is not unhandled.
	promise.catch(() => {});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/**
 * Appends a line to a deployment log, wherever it lives. Never throws.
 * `failureMessage` is what the server log says when the write fails (the
 * default is about a cancellation; other callers name their own line).
 */
export const appendLogLine = async (
	logServerId: string | null,
	logPath: string,
	line: string,
	failureMessage = "Could not write the cancellation to the deployment log",
) => {
	if (!logPath || logPath === ".") return;
	const text = `\n${line}\n`;
	try {
		if (logServerId) {
			const encoded = Buffer.from(text, "utf8").toString("base64");
			await withTimeout(
				execAsyncRemote(
					logServerId,
					`echo "${encoded}" | base64 -d >> '${logPath.replace(/'/g, `'\\''`)}'`,
				),
				KILL_TIMEOUT_MS,
				"The server holding the deployment log",
			);
		} else {
			await appendFile(logPath, text);
		}
	} catch (error) {
		console.error(failureMessage, error);
	}
};

export interface CancellableDeployment {
	deploymentId: string;
	logPath: string;
	/** Host the deployment log is on (null: this Dokploy host). */
	logServerId: string | null;
	/**
	 * The build server the deployment builds on. Null for a compose that builds
	 * on its serving host: there is no build to stop, only the release step.
	 */
	buildServerId: string | null;
	/**
	 * Compose only: the serving host, where the release step (the rolling
	 * replace) runs once the images are built. A cancel signals it there too
	 * (serverId null: this Dokploy host).
	 */
	releaseHost?: { serverId: string | null };
	/**
	 * An application whose prebuilt image is pulled on its serving host (T-25543):
	 * `buildServerId` is null, nothing runs on a build server, and the pull is
	 * signalled on this host (serverId null: this Dokploy host). The deployment
	 * log is on the same host.
	 */
	servingHostPull?: { serverId: string | null };
}

export type CancelOutcome =
	| { status: "not-running" }
	| {
			status: "cancelled";
			result: RemoteBuildKillResult | "UNREACHABLE";
			warning?: string;
			/**
			 * True for a deployment with no build server whose release step was
			 * running but was not actually stopped (no pid file, no launcher, no
			 * /proc, the host unreachable, a process that survived SIGKILL): the
			 * row is cancelled, but the caller still has to run the generic stop
			 * it had before the release step became cancelable. False when no
			 * release step was running: the deploy has not reached it, and stops
			 * at its next step because the row says cancelled.
			 */
			genericStopNeeded?: boolean;
	  };

/**
 * Signals the release step of a deployment on its serving host (see
 * `runReleaseScript`): SIGTERM to its process group, which runs the rolling
 * replace's trap, then SIGKILL after the grace. Never throws.
 */
const stopReleaseStep = async (
	releaseHost: { serverId: string | null },
	deploymentId: string,
): Promise<{
	result: RemoteBuildKillResult | "UNREACHABLE";
	warning?: string;
}> => {
	// Announced before the signal: the deploy side sees its command end while
	// the kill script is still finishing, and waits for this outcome.
	const settle = beginReleaseCancel(getReleaseCancelKey(deploymentId));
	let hardKilled = false;
	try {
		const stopped = await signalReleaseStep(releaseHost, deploymentId);
		hardKilled = stopped.hardKilled === true;
		return stopped;
	} finally {
		settle({ hardKilled });
	}
};

const signalReleaseStep = async (
	releaseHost: { serverId: string | null },
	deploymentId: string,
): Promise<{
	result: RemoteBuildKillResult | "UNREACHABLE";
	warning?: string;
	hardKilled?: boolean;
}> => {
	const { serverId } = releaseHost;
	const cancelKey = getReleaseCancelKey(deploymentId);
	const command = getKillRemoteBuildCommand(
		getReleaseCancelTarget(deploymentId, !!serverId),
		RELEASE_KILL_GRACE_SECONDS,
		{ reportHardKill: true },
	);
	const where = serverId ? "the serving host" : "the Dokploy host";
	const Where = serverId ? "The serving host" : "The Dokploy host";
	try {
		let result: RemoteBuildKillResult = "NONE";
		for (let attempt = 0; ; attempt++) {
			const { stdout } = await withTimeout(
				serverId ? execAsyncRemote(serverId, command) : execAsync(command),
				KILL_TIMEOUT_MS,
				Where,
			);
			result = parseKillResult(stdout);
			// The release step registers a moment before its pid file exists.
			if (
				result === "NONE" &&
				hasRunningRemoteBuild(cancelKey) &&
				attempt < PID_FILE_RETRIES
			) {
				await sleep(PID_FILE_RETRY_MS);
				continue;
			}
			break;
		}
		if (result === "NONE" && hasRunningRemoteBuild(cancelKey)) {
			return {
				result,
				warning: `The release step of this deployment is running on ${where} but its pid file was not found (not written yet, or the launcher is missing there), so it could not be signalled. The local connection to it is being dropped; the rolling replace may still be running there.`,
			};
		}
		if (result === "KILLED_HARD") {
			return {
				// Stopped, but only by SIGKILL after the grace: the script's cancel
				// cleanup did not finish, and a shielded `docker compose up` it had
				// started may still be running on its own.
				result: "KILLED",
				hardKilled: true,
				warning: `The release step on ${where} did not finish its cleanup within ${RELEASE_KILL_GRACE_SECONDS}s of the cancel and was killed. A replica it had not promoted may be left over, and a docker compose step it had started may still be running on its own; the next deploy reconciles the replica.`,
			};
		}
		if (result === "FAILED") {
			return {
				result,
				warning: `The release step on ${where} did not stop after SIGKILL; it may still be running.`,
			};
		}
		if (result === "UNVERIFIED") {
			return {
				result,
				warning: `${Where} has no /proc, so the release process could not be identified safely and was not signalled; it may still be running.`,
			};
		}
		return { result };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return {
			result: "UNREACHABLE",
			warning: `Could not reach ${where} to stop the release step (${reason}). The deployment is cancelled here, but a rolling replace may keep running there until it finishes.`,
		};
	}
};

/**
 * Signals the pull of a deployment's prebuilt image on its serving host (see
 * `runServingHostScript`): by the deployment's own pid file, so no other
 * service's process on that host is ever matched. Never throws: a host that
 * cannot be reached comes back as `UNREACHABLE` with a warning.
 */
const stopPullOnServingHost = async (
	servingHost: { serverId: string | null },
	deploymentId: string,
): Promise<{
	result: RemoteBuildKillResult | "UNREACHABLE";
	warning?: string;
}> => {
	const { serverId } = servingHost;
	const pullKey = getServingHostPullKey(deploymentId);
	const where = serverId ? "the serving host" : "the Dokploy host";
	const Where = serverId ? "The serving host" : "The Dokploy host";
	let result: RemoteBuildKillResult | "UNREACHABLE" = "UNREACHABLE";
	let warning: string | undefined;
	try {
		const command = getKillRemoteBuildCommand(
			getServingHostPullCancelTarget(deploymentId, !!serverId),
		);
		for (let attempt = 0; ; attempt++) {
			const { stdout } = await withTimeout(
				serverId ? execAsyncRemote(serverId, command) : execAsync(command),
				KILL_TIMEOUT_MS,
				Where,
			);
			result = parseKillResult(stdout);
			// The pull registers a moment before its pid file exists.
			if (
				result === "NONE" &&
				hasRunningRemoteBuild(pullKey) &&
				attempt < PID_FILE_RETRIES
			) {
				await sleep(PID_FILE_RETRY_MS);
				continue;
			}
			break;
		}
		if (result === "NONE" && hasRunningRemoteBuild(pullKey)) {
			warning = `The image pull of this deployment is running on ${where} but its pid file was not found (not written yet, or the launcher is missing there), so it could not be signalled. The local connection to it is being dropped; the pull may still be running there.`;
		} else if (result === "FAILED") {
			warning = `The image pull on ${where} did not stop after SIGKILL; it may still be running.`;
		} else if (result === "UNVERIFIED") {
			warning = `${Where} has no /proc, so the image pull could not be identified safely and was not signalled; it may still be running.`;
		}
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		result = "UNREACHABLE";
		warning = `Could not reach ${where} to stop the image pull (${reason}). The deployment is cancelled here, but the pull may keep running there until it ends.`;
	}
	return { result, warning };
};

/**
 * Signals the build of a deployment on its build server (see
 * `remote-build-cancel.ts`). Never throws: a build server that cannot be
 * reached comes back as `UNREACHABLE` with a warning.
 */
export const stopBuildOnBuildServer = async (
	buildServerId: string,
	deploymentId: string,
): Promise<{
	result: RemoteBuildKillResult | "UNREACHABLE";
	warning?: string;
}> => {
	let result: RemoteBuildKillResult | "UNREACHABLE" = "UNREACHABLE";
	let warning: string | undefined;
	try {
		const command = getKillRemoteBuildCommand(
			getRemoteBuildCancelTarget(deploymentId),
		);
		for (let attempt = 0; ; attempt++) {
			const { stdout } = await withTimeout(
				execAsyncRemote(buildServerId, command),
				KILL_TIMEOUT_MS,
				"The build server",
			);
			result = parseKillResult(stdout);
			// No pid file while a build step is starting in this process: it will
			// appear in a moment, so look again before giving up.
			if (
				result === "NONE" &&
				hasRunningRemoteBuild(deploymentId) &&
				attempt < PID_FILE_RETRIES
			) {
				await sleep(PID_FILE_RETRY_MS);
				continue;
			}
			break;
		}
		if (result === "NONE" && hasRunningRemoteBuild(deploymentId)) {
			// A command of this deployment is still running here but left no pid
			// file after the retries: the launcher is missing on that server or
			// the file could not be written. That is not "finished".
			warning =
				"A build command of this deployment is running on the build server but its pid file was not found (not written yet, or the launcher is missing there), so it could not be signalled. The local connection to it is being dropped; the build may still be running on the build server.";
		} else if (result === "FAILED") {
			warning =
				"The build process on the build server did not stop after SIGKILL; it may still be running.";
		} else if (result === "UNVERIFIED") {
			warning =
				"The build server has no /proc, so the build process could not be identified safely and was not signalled; it may still be running.";
		}
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		warning = `Could not reach the build server to stop the build (${reason}). The deployment is cancelled here, but the build may keep running on the build server until it finishes.`;
	}
	return { result, warning };
};

/**
 * Stops one deployment's build on its build server and marks the deployment
 * cancelled. Best effort on the server side: when the build server cannot be
 * reached, the deployment is still cancelled locally (its job ends and frees
 * its queue slot and group lock) and the log says the build may still be
 * running there.
 *
 * Without a `buildServerId` (a rolling compose that builds on its serving
 * host) there is no build to stop: only the release step is signalled, on
 * `releaseHost`.
 */
export const cancelBuildServerDeployment = async (
	target: CancellableDeployment,
): Promise<CancelOutcome> => {
	const {
		deploymentId,
		logPath,
		logServerId,
		buildServerId,
		releaseHost,
		servingHostPull,
	} = target;

	// Claim it first and atomically: only a deployment that is still running
	// can be cancelled, and from here on every deploy step sees the flag.
	const [claimed] = await db
		.update(deployments)
		.set({ status: "cancelled", finishedAt: new Date().toISOString() })
		.where(
			and(
				eq(deployments.deploymentId, deploymentId),
				eq(deployments.status, "running"),
			),
		)
		.returning({ deploymentId: deployments.deploymentId });
	if (!claimed) return { status: "not-running" };

	await appendLogLine(
		logServerId,
		logPath,
		buildServerId
			? "⛔ Deployment cancelled by user. Stopping the build on the build server..."
			: servingHostPull
				? "⛔ Deployment cancelled by user. Stopping the image pull on the serving host..."
				: "⛔ Deployment cancelled by user. Stopping the rolling replace on the serving host...",
	);

	let result: RemoteBuildKillResult | "UNREACHABLE" = "NONE";
	let warning: string | undefined;
	if (buildServerId) {
		({ result, warning } = await stopBuildOnBuildServer(
			buildServerId,
			deploymentId,
		));
	}

	// A prebuilt image is pulled on the serving host under this deployment's own
	// pid file: signal that pull only. Read once, after the claim above: a pull
	// that registers later checks the row before it starts (see
	// `runServingHostScript`) and stops itself.
	let pullStopped = false;
	if (
		servingHostPull &&
		hasRunningRemoteBuild(getServingHostPullKey(deploymentId))
	) {
		const pull = await stopPullOnServingHost(servingHostPull, deploymentId);
		result = pull.result;
		warning = pull.warning;
		pullStopped = pull.result === "KILLED";
	}

	// The images are built and this process is waiting on the release script
	// (the rolling replace) on the serving host: the build server had nothing
	// to kill, signal the host that is running it. Skipped when a build was
	// just killed, and when no release step is running (no extra ssh call).
	let releaseStopped = false;
	// Read once, after the claim above: a release step that registers later
	// checks the row before it starts (see `runReleaseScript`) and stops itself.
	const releaseRunning =
		!!releaseHost &&
		result !== "KILLED" &&
		hasRunningRemoteBuild(getReleaseCancelKey(deploymentId));
	if (releaseHost && releaseRunning) {
		const release = await stopReleaseStep(releaseHost, deploymentId);
		releaseStopped = release.result === "KILLED";
		if (release.warning) {
			warning = warning ? `${warning} ${release.warning}` : release.warning;
		}
	}

	// Release the job even if the build server never answers: drop the local
	// connection waiting on it. A no-op when the command already ended.
	abortRemoteBuild(deploymentId, "cancelled by user");
	if (releaseHost) {
		abortRemoteBuild(getReleaseCancelKey(deploymentId), "cancelled by user");
	}
	if (servingHostPull) {
		abortRemoteBuild(getServingHostPullKey(deploymentId), "cancelled by user");
	}

	if (warning) {
		console.warn(`Cancelling deployment ${deploymentId}: ${warning}`);
		await appendLogLine(logServerId, logPath, `⚠️ ${warning}`);
		await db
			.update(deployments)
			.set({ errorMessage: warning })
			.where(eq(deployments.deploymentId, deploymentId))
			.catch(() => {});
	} else {
		await appendLogLine(
			logServerId,
			logPath,
			releaseStopped
				? "✅ The release step was stopped on the serving host. A rolling replace removes the replica it had not promoted; services it had already updated stay on the new release; a step it had started is let finish."
				: pullStopped
					? "✅ Image pull stopped on the serving host. Nothing more will be deployed; the service keeps running its current release."
					: result === "KILLED"
						? "✅ Build stopped on the build server."
						: buildServerId
							? "ℹ️ No build was running on the build server (it had not started, or had just finished). Nothing more will be built or deployed."
							: servingHostPull
								? "ℹ️ No image pull was running on the serving host (it had not started, or had just finished). Nothing more will be deployed; a step already in progress is let finish."
								: "ℹ️ No release step was running (it had not started, or had just finished). A step already in progress (fetching the source, applying patches) is let finish; the deployment then stops, and nothing more will be deployed.",
		);
	}
	return {
		status: "cancelled",
		result: releaseStopped ? "KILLED" : result,
		warning,
		genericStopNeeded: !buildServerId && releaseRunning && !releaseStopped,
	};
};

/**
 * True for a compose without a build server that has a rolling replace: its
 * deploy flow checks the cancel flag between its steps and runs the release
 * step cancelable, so a cancel claims the row whatever step it is in.
 */
const hasRollingReplace = (owner: { rollingReplace?: unknown }) =>
	resolveComposeRolling(owner.rollingReplace) !== null;

/**
 * Cancels the running deployments of a compose with a rolling replace and no
 * build server, wherever they are in the flow. Inside the rolling replace
 * (this process is waiting on the cancelable release step) the release script
 * is signalled; before it (fetching the source, applying patches) there is no
 * release step yet, so the claim alone stops the deploy: it checks the row
 * before each step and before it starts the release step. Any other
 * deployment (no rolling replace configured, no release step running) is left
 * alone and keeps the caller's generic stop.
 */
const cancelRollingReleases = async (
	composeId: string,
	owner: { serverId: string | null; rollingReplace?: unknown } | undefined,
): Promise<{
	cancelled: number;
	stopped: number;
	warnings: string[];
	deploymentIds: string[];
}> => {
	const warnings: string[] = [];
	const deploymentIds: string[] = [];
	let cancelled = 0;
	let stopped = 0;
	if (!owner) return { cancelled, stopped, warnings, deploymentIds };
	const rolling = hasRollingReplace(owner);
	const running = await db.query.deployments.findMany({
		where: and(
			eq(deployments.composeId, composeId),
			eq(deployments.status, "running"),
			// Service-level stops target the build Dokploy runs, never a row that waits for GitHub.
			notWaitingForGithubRun,
		),
		columns: { deploymentId: true, logPath: true },
	});
	for (const row of running) {
		if (
			!rolling &&
			!hasRunningRemoteBuild(getReleaseCancelKey(row.deploymentId))
		) {
			continue;
		}
		const outcome = await cancelBuildServerDeployment({
			deploymentId: row.deploymentId,
			logPath: row.logPath,
			logServerId: owner.serverId,
			buildServerId: null,
			releaseHost: { serverId: owner.serverId },
		});
		if (outcome.status === "cancelled") {
			cancelled++;
			deploymentIds.push(row.deploymentId);
			// Only a release step that was really signalled counts as stopped: the
			// caller keeps its generic stop otherwise (a rolling compose can still
			// run a plain `up`, which only that stop interrupts).
			if (outcome.result === "KILLED") stopped++;
			if (outcome.warning) warnings.push(outcome.warning);
		}
	}
	return { cancelled, stopped, warnings, deploymentIds };
};

/**
 * What `application.killBuild` / `compose.killBuild` need: cancel every running
 * build-server deployment of the service. `usesBuildServer` is true when the
 * service builds on a build server, in which case the caller must not run the
 * generic `pkill` on the serving host (it would hit unrelated deployments).
 *
 * A compose without a build server is cancelled here too while its rolling
 * replace is running: the release script is signalled by its pid file, so the
 * caller must not `pkill -f "docker compose"` either (`stopped` > 0), which
 * ignores the shield around the `up` steps and can cut a recreate short. When
 * no release step is running (`cancelled` 0), or it was cancelled but could
 * not be signalled (`stopped` 0: no pid file, no launcher, no /proc, host
 * unreachable), the caller keeps its generic stop.
 */
export const cancelBuildServerDeploymentsForService = async (
	service:
		| { type: "application"; applicationId: string }
		| { type: "compose"; composeId: string },
): Promise<{
	usesBuildServer: boolean;
	cancelled: number;
	/**
	 * How many of them were really stopped. Equal to `cancelled` for a build
	 * server; for a compose without one, a cancel whose release step could not
	 * be signalled counts as cancelled but not as stopped.
	 */
	stopped: number;
	warnings: string[];
	/** The deployments that were cancelled, for the cancel trail. */
	deploymentIds: string[];
}> => {
	const warnings: string[] = [];
	const deploymentIds: string[] = [];
	let cancelled = 0;

	if (service.type === "application") {
		const running = await db.query.deployments.findMany({
			where: and(
				eq(deployments.applicationId, service.applicationId),
				eq(deployments.status, "running"),
				notWaitingForGithubRun,
			),
			columns: {
				deploymentId: true,
				logPath: true,
				buildServerId: true,
				serverId: true,
			},
		});
		const onBuildServer = running.filter((row) => !!row.buildServerId);
		for (const row of onBuildServer) {
			const outcome = await cancelBuildServerDeployment({
				deploymentId: row.deploymentId,
				logPath: row.logPath,
				// The application's log is created on the host that builds.
				logServerId: row.buildServerId,
				buildServerId: row.buildServerId as string,
			});
			if (outcome.status === "cancelled") {
				cancelled++;
				deploymentIds.push(row.deploymentId);
				if (outcome.warning) warnings.push(outcome.warning);
			}
		}
		// A prebuilt image pulled on the serving host records no build server on its
		// row: its pull is stopped there, by deployment (see `runServingHostScript`),
		// and a deploy past its pull (a pre-deploy hook) stops at its next check.
		// Only a deployment whose deploy is running in this process: its marks are
		// registered by that path alone (`markServingHostDeploy`), so they prove
		// what the application's own row would say, and a change of that row
		// mid-deploy cannot hide a running deploy. Any other deployment of the
		// service keeps the paths it had.
		const onServingHost = running.filter(
			(row) =>
				!row.buildServerId && isServingHostDeployRunning(row.deploymentId),
		);
		for (const row of onServingHost) {
			const outcome = await cancelBuildServerDeployment({
				deploymentId: row.deploymentId,
				logPath: row.logPath,
				// The log was created on the host that serves the application.
				logServerId: row.serverId ?? null,
				buildServerId: null,
				servingHostPull: { serverId: row.serverId ?? null },
			});
			if (outcome.status === "cancelled") {
				cancelled++;
				deploymentIds.push(row.deploymentId);
				if (outcome.warning) warnings.push(outcome.warning);
			}
		}
		return {
			usesBuildServer: onBuildServer.length > 0 || onServingHost.length > 0,
			cancelled,
			stopped: cancelled,
			warnings,
			deploymentIds,
		};
	}

	const owner = await db.query.compose.findFirst({
		where: eq(compose.composeId, service.composeId),
		columns: { buildServerId: true, serverId: true, rollingReplace: true },
	});
	if (!owner?.buildServerId) {
		const rolling = await cancelRollingReleases(service.composeId, owner);
		return { usesBuildServer: false, ...rolling };
	}
	const running = await db.query.deployments.findMany({
		where: and(
			eq(deployments.composeId, service.composeId),
			eq(deployments.status, "running"),
			notWaitingForGithubRun,
		),
		columns: { deploymentId: true, logPath: true },
	});
	for (const row of running) {
		const outcome = await cancelBuildServerDeployment({
			deploymentId: row.deploymentId,
			logPath: row.logPath,
			// A compose's log stays on its serving host.
			logServerId: owner.serverId,
			buildServerId: owner.buildServerId,
			releaseHost: { serverId: owner.serverId },
		});
		if (outcome.status === "cancelled") {
			cancelled++;
			deploymentIds.push(row.deploymentId);
			if (outcome.warning) warnings.push(outcome.warning);
		}
	}
	return {
		usesBuildServer: true,
		cancelled,
		stopped: cancelled,
		warnings,
		deploymentIds,
	};
};

/**
 * What the cancel of a registered GitHub Actions row needs from the deploy queue once a deploy was asked for it
 * (T-19913). The queue lives in the app, not in this package: the app installs this control when it creates the queue
 * (queueSetup.ts, through `apps/dokploy/server/queues/queued-deploy-control.ts`), in a slot on `globalThis` that every
 * copy of this module shares. A caller may also hand one in.
 *
 * `removeDeployOf` takes the deploy job that carries the registered deployment out of the queue while it still waits:
 * `removed` (it will never run), `started` (it is running or just started, so it was left alone) or `none` (no job
 * of the queue carries it).
 */
export type QueuedDeployControl = {
	removeDeployOf: (
		deploymentId: string,
	) => Promise<"removed" | "started" | "none" | "starting">;
};

/**
 * How long after a deploy was asked for (`deployQueuedAt`) a row with no job in the queue is still taken for "the job is
 * about to be added" (the deploy routes mark the row first and queue afterwards, with reads in between). Past it the job
 * is lost and the row is closed, so a lost job can never make the row uncancellable. 90 s: a manual deploy can wait up to
 * 60 s for a previous deploy of the same service (serializeManualDeploy) between marking the row and adding the job, plus
 * the reads around it.
 */
export const QUEUED_DEPLOY_ENQUEUE_GRACE_MS = 90_000;

// The same key as `QUEUED_DEPLOY_CONTROL_SLOT` in the app's queued-deploy-control.ts.
const QUEUED_DEPLOY_CONTROL_SLOT = Symbol.for("dokploy.queuedDeployControl");

const installedQueuedDeployControl = (): QueuedDeployControl | undefined =>
	(globalThis as unknown as Record<symbol, QueuedDeployControl | undefined>)[
		QUEUED_DEPLOY_CONTROL_SLOT
	];

/** What the user is told when a registered row is cancelled while its deploy waits in the queue. */
export const QUEUED_DEPLOY_CANCELLED_MESSAGE =
	"Cancelled by user. The deploy that was waiting for this GitHub Actions build was removed from the queue; the run itself is not stopped.";

const closeRegisteredRowByUser = (
	deploymentId: string,
	...extra: Array<SQL | undefined>
) =>
	db
		.update(deployments)
		.set({
			status: "cancelled",
			finishedAt: new Date().toISOString(),
			errorMessage:
				"Cancelled by user. The GitHub Actions run itself is not stopped.",
			buildRunStatus: "completed",
			buildRunStep: null,
		})
		.where(
			and(
				eq(deployments.deploymentId, deploymentId),
				eq(deployments.status, "running"),
				eq(deployments.externalBuildOnly, true),
				...extra,
			),
		)
		.returning({ deploymentId: deployments.deploymentId });

/**
 * The user's cancel of a registered row whose deploy was already asked for (`deployQueuedAt`): the deploy waits in
 * Dokploy's queue and would take the row over, or write a row of its own, once it starts, so closing the row alone
 * would show "cancelled" and still deploy. The queued job leaves the queue first (one synchronous step in the queue,
 * so it cannot start in between), then the row is closed. A deploy that is already running is not stopped here: the
 * cancel is refused and the normal cancel of the running deployment applies.
 */
const cancelRegisteredRowWithQueuedDeploy = async (
	deploymentId: string,
	queue: QueuedDeployControl | undefined,
	deployQueuedAt: string | null,
): Promise<CancelOutcome> => {
	if (!queue) {
		throw new TRPCError({
			code: "CONFLICT",
			message:
				"A deploy is waiting for this deployment in the queue, and this cancel cannot take it out of the queue. Remove the queued deploy first.",
		});
	}
	const removal = await queue.removeDeployOf(deploymentId);
	if (removal === "starting") {
		throw new TRPCError({
			code: "CONFLICT",
			message:
				"Dokploy is still starting and has not put its waiting deploys back in the queue yet, so this cancel did nothing. Try again in a moment.",
		});
	}
	if (removal === "none") {
		// The deploy routes mark the row before they queue the job: a row asked for a moment ago may not have its job yet.
		const askedAt = deployQueuedAt ? Date.parse(deployQueuedAt) : Number.NaN;
		// A clock that stepped backwards makes the age negative: that counts as just queued (refused), never as old.
		const age = Math.max(0, Date.now() - askedAt);
		if (age < QUEUED_DEPLOY_ENQUEUE_GRACE_MS) {
			throw new TRPCError({
				code: "CONFLICT",
				message:
					"The deploy for this GitHub Actions build is being queued right now, so this cancel did nothing. Try again in a moment.",
			});
		}
	}
	if (removal === "started") {
		throw new TRPCError({
			code: "CONFLICT",
			message:
				"The deploy for this GitHub Actions build has already started, so this cancel did nothing. Cancel the deployment again in a moment: once the deploy has taken it over, the normal cancel of a running deployment stops it.",
		});
	}
	// `removed`: the job is out of the queue. `none`: no job carries the row any more. No deploy takes the row either way.
	const closed = await endQueuedLiveBuild(
		deploymentId,
		"cancelled",
		QUEUED_DEPLOY_CANCELLED_MESSAGE,
	);
	if (closed) {
		return { status: "cancelled", result: "NONE", genericStopNeeded: false };
	}
	// The queue's own hook for a removed job may have closed the row a moment earlier: still this cancel.
	if (removal !== "removed") return { status: "not-running" };
	const settled = await db.query.deployments.findFirst({
		where: eq(deployments.deploymentId, deploymentId),
		columns: { status: true, externalBuildOnly: true },
	});
	return settled?.status === "cancelled" && settled.externalBuildOnly
		? { status: "cancelled", result: "NONE", genericStopNeeded: false }
		: { status: "not-running" };
};

/**
 * `deployment.killProcess` for a deployment that builds on a build server, or
 * a compose deployment that is inside its rolling replace. Returns `null` when
 * it is neither (so the caller keeps its existing behaviour), otherwise the
 * outcome. `queue` (default: the one the app installed) is how a registered
 * GitHub Actions row whose deploy waits in the queue takes that deploy out of
 * it (see `QueuedDeployControl`).
 */
export const cancelBuildServerDeploymentById = async (
	deploymentId: string,
	queue: QueuedDeployControl | undefined = installedQueuedDeployControl(),
): Promise<CancelOutcome | null> => {
	const row = await db.query.deployments.findFirst({
		where: eq(deployments.deploymentId, deploymentId),
		columns: {
			deploymentId: true,
			logPath: true,
			buildServerId: true,
			serverId: true,
			applicationId: true,
			composeId: true,
			previewDeploymentId: true,
			externalBuildOnly: true,
			deployQueuedAt: true,
			status: true,
		},
	});
	if (!row) return null;

	// A row registered while GitHub builds runs nothing on Dokploy, so the user's cancel only closes the row (the
	// build on GitHub keeps going). Only this explicit cancel does it: the automatic stops skip these rows. A row
	// whose deploy is already queued is the queue's: that deploy leaves the queue with it.
	if (row.externalBuildOnly) {
		let queuedAt = row.deployQueuedAt;
		if (!queuedAt) {
			const [claimed] = await closeRegisteredRowByUser(
				row.deploymentId,
				isNull(deployments.deployQueuedAt),
			);
			if (claimed) {
				return {
					status: "cancelled",
					result: "NONE",
					genericStopNeeded: false,
				};
			}
			// Not closed: it ended, or a deploy was asked for since the row was read.
			const now = await db.query.deployments.findFirst({
				where: eq(deployments.deploymentId, row.deploymentId),
				columns: {
					status: true,
					externalBuildOnly: true,
					deployQueuedAt: true,
				},
			});
			if (
				!(
					now?.status === "running" &&
					now.externalBuildOnly &&
					now.deployQueuedAt
				)
			) {
				return { status: "not-running" };
			}
			queuedAt = now.deployQueuedAt;
		}
		// A row that already ended has nothing to cancel (the branch above finds that out in its UPDATE).
		if (row.status !== "running") return { status: "not-running" };
		return cancelRegisteredRowWithQueuedDeploy(
			row.deploymentId,
			queue,
			queuedAt,
		);
	}

	if (row.applicationId && row.buildServerId) {
		return cancelBuildServerDeployment({
			deploymentId: row.deploymentId,
			logPath: row.logPath,
			logServerId: row.buildServerId,
			buildServerId: row.buildServerId,
		});
	}
	// A prebuilt image of an application with a build server records no build
	// server on its row: its pull runs on the serving host (a preview is not that),
	// and only a deploy that is running in this process is cancelled here (its
	// pull signalled if it is running): its keys are registered by that path
	// alone, so no look at the application is needed.
	if (
		row.applicationId &&
		!row.buildServerId &&
		!row.previewDeploymentId &&
		isServingHostDeployRunning(row.deploymentId)
	) {
		return cancelBuildServerDeployment({
			deploymentId: row.deploymentId,
			logPath: row.logPath,
			logServerId: row.serverId ?? null,
			buildServerId: null,
			servingHostPull: { serverId: row.serverId ?? null },
		});
	}
	if (row.composeId) {
		const owner = await db.query.compose.findFirst({
			where: eq(compose.composeId, row.composeId),
			columns: { buildServerId: true, serverId: true, rollingReplace: true },
		});
		if (owner?.buildServerId) {
			return cancelBuildServerDeployment({
				deploymentId: row.deploymentId,
				logPath: row.logPath,
				logServerId: owner.serverId,
				buildServerId: owner.buildServerId,
				releaseHost: { serverId: owner.serverId },
			});
		}
		// Without a build server only a compose with a rolling replace is
		// cancelled through its row (signalling its release step if it is
		// running); any other compose deploy keeps its generic stop.
		if (
			owner &&
			(hasRunningRemoteBuild(getReleaseCancelKey(row.deploymentId)) ||
				hasRollingReplace(owner))
		) {
			return cancelBuildServerDeployment({
				deploymentId: row.deploymentId,
				logPath: row.logPath,
				logServerId: owner.serverId,
				buildServerId: null,
				releaseHost: { serverId: owner.serverId },
			});
		}
	}
	return null;
};
