import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T-25543. A prebuilt-image application that has a build server deploys on its
 * serving host (T-25329), and its `docker pull` runs there. "Kill build" has to
 * stop exactly that pull: the pull runs in its own session under a pid file
 * keyed by its deployment, and the cancel signals that one process group. Never
 * a pattern kill, which could hit another service's build or pull.
 */

const mocks = vi.hoisted(() => ({
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	execAsyncCancelable: vi.fn(),
	appendFile: vi.fn(),
	returning: vi.fn(),
	updateSets: [] as any[],
	deploymentsFindFirst: vi.fn(),
	deploymentsFindMany: vi.fn(),
	composeFindFirst: vi.fn(),
	applicationsFindFirst: vi.fn(),
}));

vi.mock("node:fs/promises", () => ({ appendFile: mocks.appendFile }));
vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
	execAsyncCancelable: mocks.execAsyncCancelable,
}));
vi.mock("@dokploy/server/db", () => {
	const update = vi.fn(() => ({
		set: (values: any) => {
			mocks.updateSets.push(values);
			const where = () => {
				const result: any = Promise.resolve([]);
				result.returning = mocks.returning;
				return result;
			};
			return { where };
		},
	}));
	return {
		db: {
			update,
			query: {
				deployments: {
					findFirst: mocks.deploymentsFindFirst,
					findMany: mocks.deploymentsFindMany,
				},
				compose: { findFirst: mocks.composeFindFirst },
				applications: { findFirst: mocks.applicationsFindFirst },
			},
		},
	};
});

import { paths } from "@dokploy/server/constants";
import {
	assertBuildNotCancelled,
	cancelBuildServerDeploymentById,
	cancelBuildServerDeploymentsForService,
	DeploymentCancelledError,
	isCancelAwareDeployment,
	markServingHostDeploy,
	runServingHostScript,
} from "@dokploy/server/services/deployment-cancel";
import {
	getRemoteBuildCancelTarget,
	getReleaseCancelTarget,
	getServingHostDeployKey,
	getServingHostPullCancelTarget,
	getServingHostPullKey,
} from "@dokploy/server/utils/builders/remote-build-cancel";
import {
	hasRunningRemoteBuild,
	registerRemoteBuild,
} from "@dokploy/server/utils/process/remote-build-registry";

const REMOTE_PID_DIR = "/etc/dokploy/logs/.build-pids";

const killCommandsOn = (serverId: string) =>
	mocks.execAsyncRemote.mock.calls
		.filter((call) => call[0] === serverId)
		.map((call) => String(call[1]))
		.filter((command) => command.includes("kill -s TERM"));

const allKillCommands = () =>
	[
		...mocks.execAsyncRemote.mock.calls.map((call) => String(call[1])),
		...mocks.execAsync.mock.calls.map((call) => String(call[0])),
	].filter((command) => command.includes("kill -s TERM"));

const decodedRemoteLogLines = () =>
	mocks.execAsyncRemote.mock.calls
		.map((call) => String(call[1]))
		.filter((command) => command.includes("base64 -d"))
		.map((command) =>
			Buffer.from(
				command.match(/echo "([^"]+)"/)?.[1] ?? "",
				"base64",
			).toString("utf8"),
		);

/** The application row `cancel` reads to know where the pull of a prebuilt image runs. */
const application = (extra: Record<string, unknown> = {}) => ({
	sourceType: "docker",
	serverId: "serving-1",
	buildServerId: "build-1",
	rollbackActive: false,
	rollbackRegistryId: null,
	...extra,
});

/** A running deployment as the cancel reads it. A prebuilt deploy records no build server. */
const row = (deploymentId: string, extra: Record<string, unknown> = {}) => ({
	deploymentId,
	logPath: `/etc/dokploy/logs/app/${deploymentId}.log`,
	buildServerId: null as string | null,
	serverId: "serving-1" as string | null,
	...extra,
});

beforeEach(() => {
	vi.clearAllMocks();
	mocks.updateSets.length = 0;
	mocks.returning.mockResolvedValue([{ deploymentId: "dep-1" }]);
	mocks.applicationsFindFirst.mockResolvedValue(undefined);
	const killAnswer = (command: string) =>
		command.includes("kill -s TERM")
			? { stdout: "KILLED\n", stderr: "" }
			: { stdout: "", stderr: "" };
	mocks.execAsyncRemote.mockImplementation(
		async (_s: string, command: string) => killAnswer(command),
	);
	mocks.execAsync.mockImplementation(async (command: string) =>
		killAnswer(command),
	);
});

describe("the pull's cancel target", () => {
	it("keeps its pid file on the serving host, apart from the build's and the release step's", () => {
		const pull = getServingHostPullCancelTarget("dep-1", true);

		expect(pull.deploymentId).toBe("dep-1.pull");
		expect(getServingHostPullKey("dep-1")).toBe("dep-1.pull");
		expect(pull.pidFile).toBe(`${REMOTE_PID_DIR}/dep-1_pull.pid`);
		expect(pull.pidFile).not.toBe(getRemoteBuildCancelTarget("dep-1").pidFile);
		expect(pull.pidFile).not.toBe(
			getReleaseCancelTarget("dep-1", true).pidFile,
		);
		// A pull has no cleanup to wait for.
		expect(pull.drainSeconds).toBeUndefined();
	});

	it("follows the path layout of the Dokploy host when the pull runs there", () => {
		expect(getServingHostPullCancelTarget("dep-1", false).pidFile).toBe(
			`${paths(false).LOGS_PATH}/.build-pids/dep-1_pull.pid`,
		);
	});

	it("never lets a hostile id leave the pid directory", () => {
		const { pidFile } = getServingHostPullCancelTarget("../../x' y", true);

		expect(pidFile.startsWith(`${REMOTE_PID_DIR}/`)).toBe(true);
		expect(pidFile.slice(REMOTE_PID_DIR.length + 1)).toMatch(
			/^[A-Za-z0-9_.-]+$/,
		);
		expect(pidFile).not.toContain("..");
	});
});

describe("application.killBuild: a prebuilt image pulled on the serving host", () => {
	it("stops that deployment's pull on the serving host, by pid file, and nothing else", async () => {
		mocks.deploymentsFindMany.mockResolvedValue([row("dep-1")]);
		mocks.applicationsFindFirst.mockResolvedValue(application());
		const abort = vi.fn();
		const unregister = registerRemoteBuild("dep-1.pull", abort);

		const result = await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});
		unregister();

		expect(result).toEqual({
			usesBuildServer: true,
			cancelled: 1,
			stopped: 1,
			warnings: [],
			deploymentIds: ["dep-1"],
		});
		const [kill, ...others] = killCommandsOn("serving-1");
		expect(others).toHaveLength(0);
		expect(kill).toContain(`f='${REMOTE_PID_DIR}/dep-1_pull.pid'`);
		expect(kill).toContain("id='dep-1.pull'");
		// No pattern kill, so no other service's build or pull can be hit.
		expect(kill).not.toMatch(/pkill|killall|pgrep|docker (kill|stop|ps)/);
		// The build server is never contacted: nothing runs there.
		expect(
			mocks.execAsyncRemote.mock.calls.some((c) => c[0] === "build-1"),
		).toBe(false);
		expect(mocks.execAsync).not.toHaveBeenCalled();
		// The local ssh connection waiting on the pull is dropped.
		expect(abort).toHaveBeenCalledTimes(1);
	});

	it("ends the deployment as cancelled, claimed before anything is signalled", async () => {
		mocks.deploymentsFindMany.mockResolvedValue([row("dep-1")]);
		mocks.applicationsFindFirst.mockResolvedValue(application());
		const order: string[] = [];
		mocks.returning.mockImplementationOnce(async () => {
			order.push("claim");
			return [{ deploymentId: "dep-1" }];
		});
		mocks.execAsyncRemote.mockImplementation(
			async (_s: string, command: string) => {
				if (command.includes("kill -s TERM")) order.push("kill");
				return {
					stdout: command.includes("kill -s TERM") ? "KILLED\n" : "",
					stderr: "",
				};
			},
		);
		const unregister = registerRemoteBuild("dep-1.pull", vi.fn());

		await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});
		unregister();

		expect(order).toEqual(["claim", "kill"]);
		expect(mocks.updateSets[0]).toMatchObject({ status: "cancelled" });
		expect(mocks.updateSets[0].finishedAt).toBeTruthy();
	});

	it("writes the outcome to the deployment log on the serving host", async () => {
		mocks.deploymentsFindMany.mockResolvedValue([row("dep-1")]);
		mocks.applicationsFindFirst.mockResolvedValue(application());
		const unregister = registerRemoteBuild("dep-1.pull", vi.fn());

		await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});
		unregister();

		const lines = decodedRemoteLogLines().join("\n");
		expect(lines).toContain("Deployment cancelled by user");
		expect(lines).toContain("image pull");
		expect(
			mocks.execAsyncRemote.mock.calls
				.filter((c) => String(c[1]).includes("base64 -d"))
				.every((c) => c[0] === "serving-1"),
		).toBe(true);
	});

	it("signals locally, and logs locally, when the serving host is the Dokploy host", async () => {
		mocks.deploymentsFindMany.mockResolvedValue([
			row("dep-1", { serverId: null }),
		]);
		mocks.applicationsFindFirst.mockResolvedValue(
			application({ serverId: null }),
		);
		const unregister = registerRemoteBuild("dep-1.pull", vi.fn());

		const result = await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});
		unregister();

		expect(result.cancelled).toBe(1);
		const [kill] = allKillCommands();
		expect(kill).toContain(
			`f='${paths(false).LOGS_PATH}/.build-pids/dep-1_pull.pid'`,
		);
		expect(mocks.execAsync).toHaveBeenCalledTimes(1);
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.appendFile).toHaveBeenCalled();
	});

	it("leaves a deployment alone while its pull is not running (no claim, no signal): it keeps the paths it had", async () => {
		// Pinned-image deploys, the login before the pull, the release after it.
		mocks.deploymentsFindMany.mockResolvedValue([row("dep-1")]);
		mocks.applicationsFindFirst.mockResolvedValue(application());

		const result = await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});

		expect(result).toEqual({
			usesBuildServer: false,
			cancelled: 0,
			stopped: 0,
			warnings: [],
			deploymentIds: [],
		});
		expect(allKillCommands()).toHaveLength(0);
		expect(mocks.updateSets).toHaveLength(0);
		expect(mocks.applicationsFindFirst).not.toHaveBeenCalled();
	});

	// The pull has ended and the deploy runs its pre-deploy hook: the claim alone
	// stops it before it replaces the container (its next check), as a
	// build-server deploy is stopped. There is no pull left to signal.
	it("cancels a deployment past its pull (a pre-deploy hook), without signalling anything", async () => {
		mocks.deploymentsFindMany.mockResolvedValue([row("dep-1")]);
		const unmark = markServingHostDeploy({
			deploymentId: "dep-1",
			buildServerId: null,
			cancelableOnServingHost: true,
		});

		const result = await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});
		unmark();

		expect(result).toEqual({
			usesBuildServer: true,
			cancelled: 1,
			stopped: 1,
			warnings: [],
			deploymentIds: ["dep-1"],
		});
		expect(mocks.updateSets[0]).toMatchObject({ status: "cancelled" });
		expect(allKillCommands()).toHaveLength(0);
		expect(decodedRemoteLogLines().join("\n")).toContain(
			"No image pull was running on the serving host",
		);
	});

	it("marks only a deploy that pulls cancel-aware on its serving host, until it ends", () => {
		const key = getServingHostDeployKey("dep-1");
		const unmark = markServingHostDeploy({
			deploymentId: "dep-1",
			buildServerId: null,
			cancelableOnServingHost: true,
		});
		expect(hasRunningRemoteBuild(key)).toBe(true);
		unmark();
		unmark();
		expect(hasRunningRemoteBuild(key)).toBe(false);
		for (const deployment of [
			{ deploymentId: "dep-1", buildServerId: null },
			{ deploymentId: "dep-1", buildServerId: "build-1" },
			{
				deploymentId: "dep-1",
				buildServerId: "build-1",
				cancelableOnServingHost: true,
			},
		]) {
			markServingHostDeploy(deployment);
			expect(hasRunningRemoteBuild(key)).toBe(false);
		}
	});

	it("says so in the log when the pull ended just before the signal", async () => {
		mocks.deploymentsFindMany.mockResolvedValue([row("dep-1")]);
		mocks.applicationsFindFirst.mockResolvedValue(application());
		const unregister = registerRemoteBuild("dep-1.pull", vi.fn());
		// The pull ends (and unregisters) between the claim and the signal.
		mocks.returning.mockImplementationOnce(async () => {
			unregister();
			return [{ deploymentId: "dep-1" }];
		});

		const result = await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});

		expect(result).toMatchObject({ cancelled: 1, deploymentIds: ["dep-1"] });
		expect(allKillCommands()).toHaveLength(0);
		expect(mocks.updateSets[0]).toMatchObject({ status: "cancelled" });
		expect(decodedRemoteLogLines().join("\n")).toContain(
			"No image pull was running",
		);
	});

	it("looks again when the pull is starting in this process but has no pid file yet", async () => {
		vi.useFakeTimers();
		try {
			mocks.deploymentsFindMany.mockResolvedValue([row("dep-1")]);
			mocks.applicationsFindFirst.mockResolvedValue(application());
			let kills = 0;
			mocks.execAsyncRemote.mockImplementation(
				async (_s: string, command: string) => {
					if (!command.includes("kill -s TERM"))
						return { stdout: "", stderr: "" };
					kills++;
					return { stdout: kills === 1 ? "NONE\n" : "KILLED\n", stderr: "" };
				},
			);
			const unregister = registerRemoteBuild("dep-1.pull", vi.fn());

			const pending = cancelBuildServerDeploymentsForService({
				type: "application",
				applicationId: "a1",
			});
			await vi.advanceTimersByTimeAsync(2_000);
			const result = await pending;
			unregister();

			expect(kills).toBe(2);
			expect(result.warnings).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("still cancels, with a warning, when the serving host cannot be reached", async () => {
		mocks.deploymentsFindMany.mockResolvedValue([row("dep-1")]);
		mocks.applicationsFindFirst.mockResolvedValue(application());
		mocks.execAsyncRemote.mockImplementation(
			async (_s: string, command: string) => {
				if (command.includes("kill -s TERM"))
					throw new Error("connect ETIMEDOUT");
				return { stdout: "", stderr: "" };
			},
		);
		const abort = vi.fn();
		const unregister = registerRemoteBuild("dep-1.pull", abort);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const result = await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});
		unregister();
		warn.mockRestore();

		expect(result.cancelled).toBe(1);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain("serving host");
		expect(result.warnings[0]).toContain("ETIMEDOUT");
		// The job is released even though the host never answered.
		expect(abort).toHaveBeenCalledTimes(1);
		expect(mocks.updateSets.some((set) => set.errorMessage)).toBe(true);
	});

	it("signals only the deployment whose pull this process runs: not another candidate row, not another service's pull", async () => {
		// Two running rows come back for the service. Only dep-A's pull is
		// registered here (dep-B's deployment is not pulling in this process).
		// dep-C belongs to another service on the same serving host.
		mocks.deploymentsFindMany.mockResolvedValue([row("dep-A"), row("dep-B")]);
		const abortA = vi.fn();
		const abortB = vi.fn();
		const abortC = vi.fn();
		const unregisterA = registerRemoteBuild("dep-A.pull", abortA);
		// dep-B has a build (not a pull) registered under its own key: not its pull.
		const unregisterB = registerRemoteBuild("dep-B", abortB);
		const unregisterC = registerRemoteBuild("dep-C.pull", abortC);

		const result = await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "app-A",
		});
		unregisterA();
		unregisterB();
		unregisterC();

		const kills = killCommandsOn("serving-1");
		expect(kills).toHaveLength(1);
		expect(kills[0]).toContain("dep-A_pull.pid");
		expect(kills[0]).toContain("id='dep-A.pull'");
		expect(kills[0]).not.toContain("dep-B");
		expect(kills[0]).not.toContain("dep-C");
		expect(result.deploymentIds).toEqual(["dep-A"]);
		// Only dep-A was claimed and released.
		expect(mocks.updateSets).toHaveLength(1);
		expect(abortA).toHaveBeenCalledTimes(1);
		expect(abortB).not.toHaveBeenCalled();
		expect(abortC).not.toHaveBeenCalled();
	});

	it("keeps a hostile deployment id inside quotes", async () => {
		const id = "x'; touch /tmp/pwned; echo '";
		mocks.deploymentsFindMany.mockResolvedValue([row(id)]);
		mocks.applicationsFindFirst.mockResolvedValue(application());
		const unregister = registerRemoteBuild(`${id}.pull`, vi.fn());

		await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});
		unregister();

		const [kill] = killCommandsOn("serving-1");
		expect(kill).toContain("id='x'\\''; touch /tmp/pwned; echo '\\''.pull'");
		expect(kill).not.toMatch(/(^|\n)touch /);
	});

	it("is a no-op, without an error, when nothing is running", async () => {
		mocks.deploymentsFindMany.mockResolvedValue([]);
		mocks.applicationsFindFirst.mockResolvedValue(application());

		const result = await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});

		expect(result).toEqual({
			usesBuildServer: false,
			cancelled: 0,
			stopped: 0,
			warnings: [],
			deploymentIds: [],
		});
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.execAsync).not.toHaveBeenCalled();
		expect(mocks.updateSets).toHaveLength(0);
	});

	it("leaves a deployment that already ended alone (the claim matches nothing)", async () => {
		mocks.deploymentsFindMany.mockResolvedValue([row("dep-1")]);
		mocks.applicationsFindFirst.mockResolvedValue(application());
		mocks.returning.mockResolvedValueOnce([]);
		const unregister = registerRemoteBuild("dep-1.pull", vi.fn());

		const result = await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});
		unregister();

		expect(result.cancelled).toBe(0);
		expect(result.deploymentIds).toEqual([]);
		expect(allKillCommands()).toHaveLength(0);
	});
});

describe("application.killBuild: everything else keeps its behaviour", () => {
	it("a deployment that really builds on the build server is cancelled there, by its own pid file", async () => {
		// A rollback image push or an enforced policy records the build server on the row.
		mocks.deploymentsFindMany.mockResolvedValue([
			row("dep-1", { buildServerId: "build-1" }),
		]);

		const result = await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});

		expect(result).toEqual({
			usesBuildServer: true,
			cancelled: 1,
			stopped: 1,
			warnings: [],
			deploymentIds: ["dep-1"],
		});
		const [kill] = killCommandsOn("build-1");
		expect(kill).toContain(`f='${REMOTE_PID_DIR}/dep-1.pid'`);
		expect(kill).toContain("id='dep-1'");
		expect(killCommandsOn("serving-1")).toHaveLength(0);
		// Its application is not even read: the row already says where it runs.
		expect(mocks.applicationsFindFirst).not.toHaveBeenCalled();
	});

	it("a registered pull is stopped whatever the application's row says by now (a rollback registry switched on mid-deploy)", async () => {
		// The key is registered by the serving-host pull path alone, so it is the
		// proof: the application is not read again.
		mocks.deploymentsFindMany.mockResolvedValue([row("dep-1")]);
		mocks.applicationsFindFirst.mockResolvedValue(
			application({
				rollbackActive: true,
				rollbackRegistryId: "reg-1",
				sourceType: "git",
				buildServerId: null,
			}),
		);
		const unregister = registerRemoteBuild("dep-1.pull", vi.fn());

		const result = await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});
		unregister();

		expect(result).toMatchObject({
			usesBuildServer: true,
			cancelled: 1,
			deploymentIds: ["dep-1"],
		});
		expect(killCommandsOn("serving-1")).toHaveLength(1);
		expect(mocks.applicationsFindFirst).not.toHaveBeenCalled();
	});

	it("a running deployment with no pull registered here keeps the generic host path (nothing cancelled)", async () => {
		// A source-built deploy, an application without a build server, or a pull
		// of another process: no `.pull` key, so none of it is claimed or signalled.
		mocks.deploymentsFindMany.mockResolvedValue([row("dep-1")]);

		const result = await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});

		expect(result).toEqual({
			usesBuildServer: false,
			cancelled: 0,
			stopped: 0,
			warnings: [],
			deploymentIds: [],
		});
		expect(allKillCommands()).toHaveLength(0);
		expect(mocks.updateSets).toHaveLength(0);
		expect(mocks.applicationsFindFirst).not.toHaveBeenCalled();
	});

	it("a GitHub Actions service reads as a prebuilt image", async () => {
		mocks.deploymentsFindMany.mockResolvedValue([row("dep-1")]);
		mocks.applicationsFindFirst.mockResolvedValue(
			application({ sourceType: "github-actions" }),
		);
		const unregister = registerRemoteBuild("dep-1.pull", vi.fn());

		const result = await cancelBuildServerDeploymentsForService({
			type: "application",
			applicationId: "a1",
		});
		unregister();

		expect(result.deploymentIds).toEqual(["dep-1"]);
		expect(killCommandsOn("serving-1")).toHaveLength(1);
	});
});

describe("deployment cancel by id (Kill process, the watchdog, the queue)", () => {
	const deploymentRow = (extra: Record<string, unknown> = {}) => ({
		deploymentId: "dep-1",
		logPath: "/etc/dokploy/logs/app/dep-1.log",
		buildServerId: null,
		serverId: "serving-1",
		applicationId: "a1",
		composeId: null,
		previewDeploymentId: null,
		externalBuildOnly: false,
		deployQueuedAt: null,
		status: "running",
		...extra,
	});

	it("stops the pull of a prebuilt image on its serving host", async () => {
		mocks.deploymentsFindFirst.mockResolvedValue(deploymentRow());
		mocks.applicationsFindFirst.mockResolvedValue(application());
		const unregister = registerRemoteBuild("dep-1.pull", vi.fn());

		const outcome = await cancelBuildServerDeploymentById("dep-1");
		unregister();

		expect(outcome).toMatchObject({
			status: "cancelled",
			result: "KILLED",
			genericStopNeeded: false,
		});
		const kills = killCommandsOn("serving-1");
		expect(kills).toHaveLength(1);
		expect(kills[0]).toContain("dep-1_pull.pid");
		expect(
			mocks.execAsyncRemote.mock.calls.some((c) => c[0] === "build-1"),
		).toBe(false);
	});

	it("reports a deployment that ended just before the claim as not running", async () => {
		mocks.deploymentsFindFirst.mockResolvedValue(deploymentRow());
		mocks.applicationsFindFirst.mockResolvedValue(application());
		mocks.returning.mockResolvedValueOnce([]);
		const unregister = registerRemoteBuild("dep-1.pull", vi.fn());

		expect(await cancelBuildServerDeploymentById("dep-1")).toEqual({
			status: "not-running",
		});
		unregister();
		expect(allKillCommands()).toHaveLength(0);
	});

	it("cancels a deployment past its pull by id, without signalling anything", async () => {
		mocks.deploymentsFindFirst.mockResolvedValue(deploymentRow());
		const unmark = markServingHostDeploy({
			deploymentId: "dep-1",
			buildServerId: null,
			cancelableOnServingHost: true,
		});

		const outcome = await cancelBuildServerDeploymentById("dep-1");
		unmark();

		expect(outcome).toMatchObject({
			status: "cancelled",
			result: "NONE",
			genericStopNeeded: false,
		});
		expect(mocks.updateSets[0]).toMatchObject({ status: "cancelled" });
		expect(allKillCommands()).toHaveLength(0);
	});

	it("returns null while no pull of the deployment is running: the pid and generic stops keep their paths", async () => {
		mocks.deploymentsFindFirst.mockResolvedValue(deploymentRow());
		mocks.applicationsFindFirst.mockResolvedValue(application());

		expect(await cancelBuildServerDeploymentById("dep-1")).toBeNull();
		expect(mocks.updateSets).toHaveLength(0);
		expect(mocks.applicationsFindFirst).not.toHaveBeenCalled();
	});

	it("leaves a preview deployment to its own path (it still builds on the build server)", async () => {
		mocks.deploymentsFindFirst.mockResolvedValue(
			deploymentRow({ applicationId: null, previewDeploymentId: "p1" }),
		);
		mocks.applicationsFindFirst.mockResolvedValue(application());
		const unregister = registerRemoteBuild("dep-1.pull", vi.fn());

		expect(await cancelBuildServerDeploymentById("dep-1")).toBeNull();
		unregister();
		expect(mocks.applicationsFindFirst).not.toHaveBeenCalled();
		expect(allKillCommands()).toHaveLength(0);
	});

	it("stops a registered pull whatever the application's row says by now, without reading it", async () => {
		mocks.deploymentsFindFirst.mockResolvedValue(deploymentRow());
		mocks.applicationsFindFirst.mockResolvedValue(
			application({ buildServerId: null, sourceType: "git" }),
		);
		const unregister = registerRemoteBuild("dep-1.pull", vi.fn());

		const outcome = await cancelBuildServerDeploymentById("dep-1");
		unregister();

		expect(outcome).toMatchObject({ status: "cancelled", result: "KILLED" });
		expect(killCommandsOn("serving-1")).toHaveLength(1);
		expect(mocks.applicationsFindFirst).not.toHaveBeenCalled();
	});

	it("a row that records its build server is still cancelled there", async () => {
		mocks.deploymentsFindFirst.mockResolvedValue(
			deploymentRow({ buildServerId: "build-1" }),
		);

		const outcome = await cancelBuildServerDeploymentById("dep-1");

		expect(outcome).toMatchObject({ status: "cancelled", result: "KILLED" });
		expect(killCommandsOn("build-1")).toHaveLength(1);
		expect(killCommandsOn("serving-1")).toHaveLength(0);
	});
});

describe("runServingHostScript", () => {
	it("launches the script on a remote serving host as a cancelable command of this deployment", async () => {
		mocks.deploymentsFindFirst.mockResolvedValue({ status: "running" });

		await runServingHostScript("serving-1", "docker pull x", {
			deploymentId: "dep-1",
		});

		expect(mocks.execAsyncRemote).toHaveBeenCalledTimes(1);
		const [serverId, command, onData, options] =
			mocks.execAsyncRemote.mock.calls[0]!;
		expect(serverId).toBe("serving-1");
		expect(command).toBe("docker pull x");
		expect(onData).toBeUndefined();
		expect(options.cancelable).toEqual({
			pidFile: `${REMOTE_PID_DIR}/dep-1_pull.pid`,
			deploymentId: "dep-1.pull",
		});
		expect(typeof options.beforeExec).toBe("function");
	});

	it("launches it cancelable on this host when the serving host is the Dokploy host", async () => {
		mocks.deploymentsFindFirst.mockResolvedValue({ status: "running" });

		await runServingHostScript(null, "docker pull x", {
			deploymentId: "dep-1",
		});

		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
		expect(mocks.execAsyncCancelable).toHaveBeenCalledTimes(1);
		const [command, target, options] = mocks.execAsyncCancelable.mock.calls[0]!;
		expect(command).toBe("docker pull x");
		expect(target).toEqual({
			pidFile: `${paths(false).LOGS_PATH}/.build-pids/dep-1_pull.pid`,
			deploymentId: "dep-1.pull",
		});
		expect(typeof options.beforeExec).toBe("function");
	});

	it("does not start a pull for a deployment cancelled while it was queued", async () => {
		mocks.deploymentsFindFirst.mockResolvedValue({ status: "cancelled" });

		await expect(
			runServingHostScript("serving-1", "docker pull x", {
				deploymentId: "dep-1",
			}),
		).rejects.toMatchObject({ deploymentCancelled: true });
		expect(mocks.execAsyncRemote).not.toHaveBeenCalled();
	});

	it("the failure caused by a cancel is the cancellation, any other failure stays itself", async () => {
		mocks.execAsyncRemote.mockRejectedValueOnce(
			new Error("Remote build was cancelled: cancelled by user"),
		);
		mocks.deploymentsFindFirst
			.mockResolvedValueOnce({ status: "running" })
			.mockResolvedValueOnce({ status: "cancelled" });

		await expect(
			runServingHostScript("serving-1", "docker pull x", {
				deploymentId: "dep-1",
			}),
		).rejects.toBeInstanceOf(DeploymentCancelledError);

		const failure = new Error("pull access denied");
		mocks.execAsyncRemote.mockRejectedValueOnce(failure);
		mocks.deploymentsFindFirst.mockResolvedValue({ status: "running" });

		await expect(
			runServingHostScript("serving-1", "docker pull x", {
				deploymentId: "dep-1",
			}),
		).rejects.toBe(failure);
	});
});

describe("cancel checkpoints of a serving-host deployment", () => {
	it("a deployment that pulls on its serving host is cancel-aware; a plain host deployment is not", () => {
		expect(
			isCancelAwareDeployment({ deploymentId: "d", buildServerId: "b" }),
		).toBe(true);
		expect(
			isCancelAwareDeployment({
				deploymentId: "d",
				buildServerId: null,
				cancelableOnServingHost: true,
			}),
		).toBe(true);
		expect(
			isCancelAwareDeployment({ deploymentId: "d", buildServerId: null }),
		).toBe(false);
		expect(isCancelAwareDeployment({ deploymentId: "d" })).toBe(false);
	});

	it("stops a cancelled serving-host deployment before it replaces the container", async () => {
		mocks.deploymentsFindFirst.mockResolvedValue({ status: "cancelled" });

		await expect(
			assertBuildNotCancelled({
				deploymentId: "dep-1",
				buildServerId: null,
				cancelableOnServingHost: true,
			}),
		).rejects.toBeInstanceOf(DeploymentCancelledError);
	});

	it("still ignores a deployment that is not cancel-aware", async () => {
		mocks.deploymentsFindFirst.mockResolvedValue({ status: "cancelled" });

		await expect(
			assertBuildNotCancelled({ deploymentId: "dep-1", buildServerId: null }),
		).resolves.toBeUndefined();
		expect(mocks.deploymentsFindFirst).not.toHaveBeenCalled();
	});
});
