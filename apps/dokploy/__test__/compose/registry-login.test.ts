import { db } from "@dokploy/server/db";
import {
	loginOrganizationRegistries,
	ORGANIZATION_REGISTRY_LOGIN_TIMEOUT_MS,
	registryLoginHostKey,
} from "@dokploy/server/services/registry";
import { ExecError } from "@dokploy/server/utils/process/ExecError";
import {
	execAsync,
	execAsyncRemote,
} from "@dokploy/server/utils/process/execAsync";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Upstream #6134 (compose deploys log in to the organization's saved
 * registries), on the fork's login: the password goes on stdin through
 * runDockerLogin, ECR logs in with a fresh token, and a registry host that
 * several saved registries share is left alone.
 */

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	execFileAsync: vi.fn(),
}));

const getECRAuthToken = vi.hoisted(() => vi.fn());
vi.mock("@dokploy/server/utils/aws/ecr", () => ({ getECRAuthToken }));

const registry = (
	name: string,
	url: string,
	password: string,
	createdAt = "2026-01-01T00:00:00.000Z",
) => ({
	registryId: name,
	registryName: name,
	registryUrl: url,
	username: `${name}-user`,
	password,
	imagePrefix: null,
	registryType: "cloud" as const,
	awsAccessKeyId: null,
	awsSecretAccessKey: null,
	awsRegion: null,
	organizationId: "org-1",
	createdAt,
});

const gitlab = registry("GitLab", "registry.gitlab.com", "glpat-secret");
const ghcr = registry("GHCR", "ghcr.io", "ghp-secret");
const logPath = "/etc/dokploy/logs/app/deploy.log";

const findMany = vi.mocked(db.query.registry.findMany);
const localExec = vi.mocked(execAsync);
const remoteExec = vi.mocked(execAsyncRemote);

const loginCalls = () =>
	localExec.mock.calls.filter(([command]) => command.startsWith("docker "));

describe("loginOrganizationRegistries (upstream #6134, fork login)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		remoteExec.mockResolvedValue({ stdout: "", stderr: "" });
		localExec.mockResolvedValue({ stdout: "", stderr: "" });
	});

	it("reads the registries with their credentials", async () => {
		findMany.mockResolvedValue([gitlab] as never);

		await loginOrganizationRegistries("org-1", null, logPath);

		const query = findMany.mock.calls[0]?.[0] as { columns?: unknown };
		expect(query?.columns).toBeUndefined();
	});

	it("logs in on the Dokploy host with the password on stdin", async () => {
		findMany.mockResolvedValue([gitlab] as never);

		await loginOrganizationRegistries("org-1", null, logPath);

		expect(localExec).toHaveBeenCalledWith(
			"docker login 'registry.gitlab.com' -u 'GitLab-user' --password-stdin",
			{ stdin: "glpat-secret" },
		);
	});

	it("logs in on a remote server without putting the password in the command", async () => {
		findMany.mockResolvedValue([gitlab] as never);

		await loginOrganizationRegistries("org-1", "server-1", logPath);

		expect(remoteExec).toHaveBeenCalledWith(
			"server-1",
			"docker login 'registry.gitlab.com' -u 'GitLab-user' --password-stdin",
			undefined,
			{ stdin: "glpat-secret", cancelable: undefined },
		);
		for (const call of remoteExec.mock.calls) {
			expect(call[1]).not.toContain("glpat-secret");
		}
	});

	it("logs in to every registry host in creation order", async () => {
		const older = registry("Old", "ghcr.io", "old", "2026-01-01T00:00:00.000Z");
		const newer = registry(
			"New",
			"registry.gitlab.com",
			"new",
			"2026-02-01T00:00:00.000Z",
		);
		findMany.mockResolvedValue([newer, older] as never);

		await loginOrganizationRegistries("org-1", null, logPath);

		expect(loginCalls().map((call) => call[1])).toEqual([
			{ stdin: "old" },
			{ stdin: "new" },
		]);
	});

	it("leaves a host that several saved registries share alone", async () => {
		const older = registry("Old", "ghcr.io", "old", "2026-01-01T00:00:00.000Z");
		const newer = registry(
			"New",
			"https://GHCR.io/",
			"new",
			"2026-02-01T00:00:00.000Z",
		);
		findMany.mockResolvedValue([newer, older, gitlab] as never);

		await loginOrganizationRegistries("org-1", null, logPath);

		expect(loginCalls().map((call) => call[0])).toEqual([
			"docker login 'registry.gitlab.com' -u 'GitLab-user' --password-stdin",
		]);
		const notes = localExec.mock.calls
			.map(([command]) => command)
			.filter((command) => command.startsWith("echo"));
		expect(notes).toHaveLength(1);
		expect(notes[0]).toContain("Skipped the registry login for ghcr.io");
	});

	it("treats the Docker Hub names as one host", () => {
		expect(registryLoginHostKey("")).toBe("docker.io");
		expect(registryLoginHostKey("https://index.docker.io/v1/")).toBe(
			"docker.io",
		);
		expect(registryLoginHostKey("registry-1.docker.io")).toBe("docker.io");
		expect(registryLoginHostKey("ghcr.io")).toBe("ghcr.io");
	});

	it("logs in to a Docker Hub registry saved with a blank URL as-is", async () => {
		findMany.mockResolvedValue([registry("Docker Hub", "", "hub")] as never);

		await loginOrganizationRegistries("org-1", null, logPath);

		expect(localExec).toHaveBeenCalledWith(
			"docker login '' -u 'Docker Hub-user' --password-stdin",
			{ stdin: "hub" },
		);
	});

	it("logs in to ECR with a fresh token, never the AWS secret", async () => {
		getECRAuthToken.mockResolvedValue({ password: "ecr-token" });
		findMany.mockResolvedValue([
			{
				...registry("ECR", "123.dkr.ecr.us-east-1.amazonaws.com", ""),
				registryType: "awsEcr" as const,
				awsAccessKeyId: "AKIA",
				awsSecretAccessKey: "aws-secret",
				awsRegion: "us-east-1",
			},
		] as never);

		await loginOrganizationRegistries("org-1", null, logPath);

		expect(getECRAuthToken).toHaveBeenCalledWith({
			awsAccessKeyId: "AKIA",
			awsSecretAccessKey: "aws-secret",
			awsRegion: "us-east-1",
		});
		expect(localExec).toHaveBeenCalledWith(
			"docker login --username AWS --password-stdin '123.dkr.ecr.us-east-1.amazonaws.com'",
			{ stdin: "ecr-token" },
		);
	});

	it("logs the failure without the password and continues", async () => {
		findMany.mockResolvedValue([gitlab, ghcr] as never);
		localExec.mockImplementation(async (command: string) => {
			if (
				command.includes("registry.gitlab.com") &&
				command.includes("login")
			) {
				throw new Error("unauthorized: bad token glpat-secret");
			}
			return { stdout: "", stderr: "" };
		});

		await loginOrganizationRegistries("org-1", null, logPath);

		const warning = localExec.mock.calls
			.map(([command]) => command)
			.find((command) => command.startsWith("echo"));
		expect(warning).toContain("Could not log in to registry GitLab");
		expect(warning).toContain("unauthorized: bad token ***");
		expect(warning).not.toContain("glpat-secret");
		expect(warning).toContain(`>> '${logPath}'`);
		expect(loginCalls()).toHaveLength(2);
	});

	it("keeps Docker's reason from a remote failure without the password", async () => {
		findMany.mockResolvedValue([gitlab] as never);
		remoteExec.mockRejectedValueOnce(
			new ExecError("Remote command failed with exit code 1", {
				command: "docker login",
				stderr: "unauthorized: Access denied for glpat-secret\n",
				exitCode: 1,
				serverId: "server-1",
			}),
		);

		await loginOrganizationRegistries("org-1", "server-1", logPath);

		const warning = remoteExec.mock.lastCall?.[1] as string;
		expect(warning).toContain("Could not log in to registry GitLab");
		expect(warning).toContain("unauthorized: Access denied for ***");
		expect(warning).not.toContain("glpat-secret");
	});

	it("does not fail the deploy when the warning cannot be written", async () => {
		findMany.mockResolvedValue([gitlab] as never);
		remoteExec
			.mockRejectedValueOnce(new Error("login failed"))
			.mockRejectedValueOnce(new Error("ssh down"));

		await expect(
			loginOrganizationRegistries("org-1", "server-1", logPath),
		).resolves.toBeUndefined();
	});

	it("goes on with the deploy when a registry does not answer", async () => {
		vi.useFakeTimers();
		try {
			findMany.mockResolvedValue([gitlab, ghcr] as never);
			localExec.mockImplementation(async (command: string) => {
				if (command.startsWith("docker login 'registry.gitlab.com'")) {
					return new Promise(() => {});
				}
				return { stdout: "", stderr: "" };
			});

			const done = loginOrganizationRegistries("org-1", null, logPath);
			await vi.advanceTimersByTimeAsync(ORGANIZATION_REGISTRY_LOGIN_TIMEOUT_MS);
			await expect(done).resolves.toBeUndefined();

			const warning = localExec.mock.calls
				.map(([command]) => command)
				.find((command) => command.startsWith("echo"));
			expect(warning).toContain(
				"Could not log in to registry GitLab: no answer after 60 s",
			);
			expect(loginCalls()).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not fail the deploy when the registries cannot be read", async () => {
		findMany.mockRejectedValueOnce(new Error("db down"));

		await expect(
			loginOrganizationRegistries("org-1", null, logPath),
		).resolves.toBeUndefined();
		expect(loginCalls()).toHaveLength(0);
	});
});
