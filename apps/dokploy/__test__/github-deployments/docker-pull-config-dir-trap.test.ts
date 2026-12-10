import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	boundedSh,
	boundedShellAvailable,
	boundedShSpawn,
} from "../compose/helpers/bounded-shell";

/**
 * The docker config dir of a GitHub Deployments pull holds a GitHub token. A
 * cancel ends the pull by signalling the whole session of the script, so the
 * removal after the pull never ran; the script now removes the dir from a trap
 * too. The generated script runs here in a real `sh` against a stand-in for
 * `docker` (a shell function of that name: it shadows the binary the same way),
 * every shell bounded by a hard timeout and every sleep short.
 */

const mocks = vi.hoisted(() => ({
	loginGhcrForApplication: vi.fn(),
}));

vi.mock(
	"@dokploy/server/services/github-deployments/registry-auth",
	async () => {
		const actual = await vi.importActual<
			typeof import("@dokploy/server/services/github-deployments/registry-auth")
		>("@dokploy/server/services/github-deployments/registry-auth");
		return {
			...actual,
			loginGhcrForApplication: mocks.loginGhcrForApplication,
		};
	},
);
vi.mock("@dokploy/server/services/registry", () => ({
	findRegistryByIdWithCredentials: vi.fn(),
}));
vi.mock("@dokploy/server/utils/aws/ecr", () => ({ getECRAuthToken: vi.fn() }));

import { buildRemoteDocker } from "@dokploy/server/utils/providers/docker";

const IMAGE = "ghcr.io/devinosolutions/sendly-web@sha256:abc";
const application = {
	applicationId: "app-1",
	dockerImage: IMAGE,
	registryUrl: null,
	username: null,
	password: null,
	registry: null,
} as never;

const root = mkdtempSync(join(tmpdir(), "dokploy-pull-trap-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The path as `sh` spells it (Git Bash on Windows: /c/Users/...). */
const forSh = (path: string) => {
	if (process.platform !== "win32") return path;
	const out = boundedSh(["-c", 'cygpath -u "$0"', path], {
		encoding: "utf8",
		timeout: 30_000,
	});
	return out.stdout.trim();
};

let n = 0;
let configDir: string;
let ready: string;
const spawned: Array<ReturnType<typeof boundedShSpawn>> = [];

beforeEach(() => {
	n += 1;
	// The removal only accepts <something>/docker-config/ghcr-<watch>.
	const dir = join(root, `case-${n}`, "docker-config", "ghcr-w_1-Abc");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "config.json"), '{"auths":{"ghcr.io":{}}}');
	configDir = forSh(dir);
	ready = forSh(join(root, `ready-${n}`));
	mocks.loginGhcrForApplication.mockResolvedValue(configDir);
});

afterEach(() => {
	// Whatever a failed test left running is ended; the bound is the backstop.
	for (const child of spawned.splice(0)) child.kill("SIGKILL");
	for (const suffix of [".child", ".shell"]) {
		const file = join(root, `ready-${n}${suffix}`);
		if (!existsSync(file)) continue;
		const pid = readFileSync(file, "utf8").trim();
		if (/^[0-9]+$/.test(pid)) {
			boundedSh(["-c", 'kill -KILL "$0" 2>/dev/null; true', pid], {
				encoding: "utf8",
				timeout: 30_000,
			});
		}
	}
});

const waitUntil = async (check: () => boolean, ms = 15_000) => {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return true;
};

const dirGone = () =>
	!existsSync(join(root, `case-${n}`, "docker-config", "ghcr-w_1-Abc"));

/** Runs the generated pull script with the given stand-in for `docker`. */
const run = async (dockerBody: string, after = "") => {
	const command = await buildRemoteDocker(application, null);
	const script = `docker() {\n${dockerBody}\n}\n${command}\n${after}`;
	const child = boundedShSpawn(["-c", script], {
		seconds: 30,
		stdio: ["ignore", "pipe", "pipe"],
	});
	spawned.push(child);
	let output = "";
	child.stdout?.on("data", (chunk) => {
		output += chunk;
	});
	child.stderr?.on("data", (chunk) => {
		output += chunk;
	});
	const exited = new Promise<number | string | null>((resolve) =>
		child.on("close", (code, signal) => resolve(code ?? signal)),
	);
	return { exited, output: () => output };
};

describe.skipIf(!boundedShellAvailable)(
	"the pull script's config dir trap",
	() => {
		it("removes the dir after a pull that worked, keeps the exit code and leaves no trap behind", {
			timeout: 60_000,
		}, async () => {
			const result = await run("return 0", "trap");
			expect(await result.exited).toBe(0);
			expect(dirGone()).toBe(true);
			expect(result.output()).toContain("Pulling image completed");
			// `trap` with no argument lists the active traps: none is left for the
			// rest of the deploy script (and the removal did not run a second time).
			expect(result.output()).not.toMatch(/trap --/);
		});

		it("removes the dir after a pull that failed and ends the script with 1", {
			timeout: 60_000,
		}, async () => {
			const result = await run("return 7");
			expect(await result.exited).toBe(1);
			expect(dirGone()).toBe(true);
			expect(result.output()).toContain("Pulling image failed");
			expect(result.output()).not.toContain("Pulling image completed");
		});

		it("removes the dir when a cancel kills a pull that hangs, and the script does not carry on", {
			timeout: 60_000,
		}, async () => {
			// The stand-in runs as a child of the shell and sleeps (a hung pull); it
			// reports its own pid and the shell's, like a session the cancel signals.
			const result = await run(
				[
					`printf '%s\\n' "$$" > '${ready}.shell'`,
					`sh -c 'echo $$ > "$0"; exec sleep 20' '${ready}.child'`,
				].join("\n"),
				"echo carried-on",
			);
			const shellFile = join(root, `ready-${n}.shell`);
			const childFile = join(root, `ready-${n}.child`);
			expect(
				await waitUntil(
					() =>
						existsSync(shellFile) &&
						existsSync(childFile) &&
						readFileSync(childFile, "utf8").trim() !== "",
				),
			).toBe(true);
			// The token is still on disk while the pull hangs.
			expect(dirGone()).toBe(false);
			const shellPid = readFileSync(shellFile, "utf8").trim();
			const childPid = readFileSync(childFile, "utf8").trim();
			expect(shellPid).toMatch(/^[0-9]+$/);
			expect(childPid).toMatch(/^[0-9]+$/);

			// What a cancel does: TERM to the pull and to the script's shell together.
			const kill = boundedSh(
				["-c", 'kill -TERM "$0" "$1"', childPid, shellPid],
				{ encoding: "utf8", timeout: 30_000 },
			);
			expect(kill.status).toBe(0);

			// 143 = TERM, from the handler; the dir is gone and nothing after the
			// pull ran.
			expect(await result.exited).toBe(143);
			expect(dirGone()).toBe(true);
			expect(result.output()).not.toContain("carried-on");
			expect(result.output()).not.toContain("Pulling image completed");
		});
	},
);
