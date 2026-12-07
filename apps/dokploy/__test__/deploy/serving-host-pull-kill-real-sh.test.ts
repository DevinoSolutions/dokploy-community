import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	getKillRemoteBuildCommand,
	getRemoteBuildCancelTarget,
	getServingHostPullCancelTarget,
	getServingHostPullKey,
	type RemoteBuildCancelTarget,
	shSingleQuote,
	wrapCancelableRemoteBuild,
} from "@dokploy/server/utils/builders/remote-build-cancel";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
	boundedSh,
	boundedShellAvailable,
	boundedShSpawn,
	killLaunched,
} from "../compose/helpers/bounded-shell";

/**
 * The pull of a prebuilt image runs through `wrapCancelableRemoteBuild` under
 * the `<deploymentId>.pull` key, and a cancel runs the generated kill command
 * for that key (T-25543). Here both run for real in `sh`, around a `sleep`, next
 * to other wrapped `sleep`s: the cancel must end the one pull and nothing else.
 * Every shell is bounded by a hard timeout and every launch carries a token the
 * teardown kills by, even when an assertion fails.
 */

// Linux with setsid and /proc (the kill command reads it), like the detached-session tests.
const available =
	process.platform !== "win32" &&
	boundedShellAvailable &&
	boundedSh(["-c", "command -v setsid && [ -d /proc/self ]"], {
		encoding: "utf8",
		timeout: 30_000,
	}).status === 0;

const root = mkdtempSync(join(tmpdir(), "dokploy-pull-kill-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

afterEach(() => {
	// Every launch is tagged: whatever a failed test left behind is ended.
	killLaunched();
});

const isAlive = (pid: number) => {
	try {
		process.kill(pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
	}
	// A killed process nobody reaped yet (no init in a container) is a zombie.
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.charAt(stat.lastIndexOf(")") + 2) !== "Z";
	} catch {
		return false;
	}
};

const waitUntil = async (check: () => boolean, ms = 15_000) => {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return true;
};

/** Where a target's pid file goes for this test: the production file name in a temp dir. */
const inTemp = (
	dir: string,
	target: RemoteBuildCancelTarget,
): RemoteBuildCancelTarget => {
	mkdirSync(dir, { recursive: true });
	return { ...target, pidFile: join(dir, basename(target.pidFile)) };
};

/** Launches `sleep 100` through the wrapper; resolves once it runs and its pid file exists. */
const launchSleep = async (name: string, target: RemoteBuildCancelTarget) => {
	const marker = join(root, `${name}.sleep`);
	const child = boundedShSpawn(
		[
			"-c",
			wrapCancelableRemoteBuild(
				`echo $$ > ${shSingleQuote(marker)}; exec sleep 100`,
				target,
			),
		],
		{
			env: { ...process.env, SHELL: "/bin/sh" },
			stdio: "ignore",
			seconds: 60,
			leftovers: "kill",
		},
	);
	const exited = new Promise<number | string | null>((resolve) =>
		child.on("close", (code, signal) => resolve(code ?? signal)),
	);
	expect(
		await waitUntil(
			() =>
				existsSync(marker) &&
				readFileSync(marker, "utf8").trim() !== "" &&
				existsSync(target.pidFile),
		),
	).toBe(true);
	return { pid: Number(readFileSync(marker, "utf8").trim()), exited, child };
};

describe.skipIf(!available)(
	"the generated kill command, on a real pull",
	() => {
		it("ends only the targeted deployment's pull and removes its pid file", {
			timeout: 90_000,
		}, async () => {
			const dir = join(root, "pids");
			// The production target of the pull, with its pid file moved into a temp dir.
			const pullTarget = inTemp(
				dir,
				getServingHostPullCancelTarget("dep-1", true),
			);
			expect(pullTarget.deploymentId).toBe(getServingHostPullKey("dep-1"));
			expect(basename(pullTarget.pidFile)).toBe("dep-1_pull.pid");
			// Another deployment's pull on the same host, and the same deployment's
			// build (a different pid file and key): neither may be touched.
			const otherPull = inTemp(
				dir,
				getServingHostPullCancelTarget("dep-2", true),
			);
			const sameIdBuild = inTemp(dir, getRemoteBuildCancelTarget("dep-1"));
			expect(
				new Set([pullTarget.pidFile, otherPull.pidFile, sameIdBuild.pidFile])
					.size,
			).toBe(3);

			const pull = await launchSleep("pull", pullTarget);
			const other = await launchSleep("other", otherPull);
			const build = await launchSleep("build", sameIdBuild);
			expect(
				isAlive(pull.pid) && isAlive(other.pid) && isAlive(build.pid),
			).toBe(true);

			// The command a cancel sends, run as the remote host would (short grace).
			const killed = boundedSh(
				["-c", getKillRemoteBuildCommand(pullTarget, 3)],
				{
					encoding: "utf8",
					timeout: 30_000,
				},
			);
			expect(killed.status).toBe(0);
			expect(killed.stdout.trim()).toBe("KILLED");

			// Only the pull went, and its wrapper ended with it; its pid file is gone.
			expect(await waitUntil(() => !isAlive(pull.pid))).toBe(true);
			await pull.exited;
			expect(existsSync(pullTarget.pidFile)).toBe(false);

			// The others are untouched, pid files included.
			expect(isAlive(other.pid)).toBe(true);
			expect(isAlive(build.pid)).toBe(true);
			expect(existsSync(otherPull.pidFile)).toBe(true);
			expect(existsSync(sameIdBuild.pidFile)).toBe(true);

			// Run again for the pull that is gone: nothing to do, nothing signalled.
			const again = boundedSh(
				["-c", getKillRemoteBuildCommand(pullTarget, 3)],
				{
					encoding: "utf8",
					timeout: 30_000,
				},
			);
			expect(again.stdout.trim()).toBe("NONE");
			expect(isAlive(other.pid) && isAlive(build.pid)).toBe(true);

			// Teardown of the survivors (killLaunched in afterEach is the backstop).
			for (const pid of [other.pid, build.pid]) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
			expect(
				await waitUntil(() => !isAlive(other.pid) && !isAlive(build.pid)),
			).toBe(true);
		});
	},
);
