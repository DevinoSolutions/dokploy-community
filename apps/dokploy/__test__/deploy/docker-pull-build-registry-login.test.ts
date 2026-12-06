import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T-25329. A prebuilt-image application that has only a build registry (no
 * attached registry, no own username and password) pulled on the build server,
 * which is logged in to that registry. Its pre-pull now runs on the serving
 * host, which is not, so the pull logs in with the build registry, in a docker
 * config dir of its own, under the same rule `getAuthConfig` uses for the
 * swarm pull: only when the image is hosted there.
 */

const mocks = vi.hoisted(() => ({
	loadGhcrCredentials: vi.fn(),
	runDockerLogin: vi.fn(),
	findRegistryByIdWithCredentials: vi.fn(),
}));

vi.mock("@dokploy/server/services/github-deployments/store", () => ({
	loadGhcrCredentials: mocks.loadGhcrCredentials,
}));
vi.mock("@dokploy/server/utils/process/dockerLogin", () => ({
	runDockerLogin: mocks.runDockerLogin,
}));
vi.mock("@dokploy/server/services/registry", () => ({
	findRegistryByIdWithCredentials: mocks.findRegistryByIdWithCredentials,
}));
vi.mock("@dokploy/server/utils/aws/ecr", () => ({ getECRAuthToken: vi.fn() }));

import { getSafeRegistryLoginCommand } from "@dokploy/server/db/schema";
import { buildRemoteDocker } from "@dokploy/server/utils/providers/docker";

const IMAGE = "registry.example.com/acme/web@sha256:abc";
const SECRET = "s3cret-build-registry-password";

const buildRegistry = (extra: Record<string, unknown> = {}) => ({
	registryId: "reg-build",
	registryUrl: "registry.example.com",
	registryType: "cloud",
	...extra,
});

const application = (extra: Record<string, unknown> = {}) =>
	({
		applicationId: "app-1",
		dockerImage: IMAGE,
		registryUrl: null,
		username: null,
		password: null,
		registry: null,
		buildRegistry: buildRegistry(),
		...extra,
	}) as never;

const loginData = (call = 0) => mocks.runDockerLogin.mock.calls[call]?.[0];

beforeEach(() => {
	vi.clearAllMocks();
	mocks.loadGhcrCredentials.mockResolvedValue(null);
	mocks.runDockerLogin.mockResolvedValue(undefined);
	mocks.findRegistryByIdWithCredentials.mockImplementation(
		async (registryId: string) => ({
			registryId,
			registryUrl:
				registryId === "reg-attached"
					? "other.example.com"
					: "registry.example.com",
			username: "ci",
			password: SECRET,
		}),
	);
});

describe("pre-pull with a build registry only", () => {
	it("logs in with the build registry on the serving host, in its own config dir", async () => {
		const command = await buildRemoteDocker(application(), "srv-1");

		expect(mocks.runDockerLogin).toHaveBeenCalledTimes(1);
		expect(mocks.runDockerLogin).toHaveBeenCalledWith(
			expect.objectContaining({
				registryUrl: "registry.example.com",
				username: "ci",
				password: SECRET,
			}),
			"srv-1",
		);
		const dir = loginData().configDir as string;
		expect(dir).toContain("reg-build");
		expect(command).toContain(`docker --config ${dir} pull`);
	});

	it("never puts the password in the pull script or the login command line", async () => {
		const command = await buildRemoteDocker(application(), null);

		expect(command).not.toContain(SECRET);
		const { command: login, stdin } = getSafeRegistryLoginCommand(loginData());
		expect(login).not.toContain(SECRET);
		expect(login).toContain(`--config '${loginData().configDir}' login`);
		expect(stdin).toBe(SECRET);
	});

	it("does not log in when the image is hosted elsewhere", async () => {
		const command = await buildRemoteDocker(
			application({ dockerImage: "ghcr.io/acme/web@sha256:abc" }),
			"srv-1",
		);

		expect(mocks.runDockerLogin).not.toHaveBeenCalled();
		expect(command).not.toContain("--config");
	});

	it("matches the image the script pulls, not a pinned buildPolicyImage", async () => {
		// getAuthConfig matches the swarm pull on the pinned image; this script
		// always pulls dockerImage, so only dockerImage decides its login.
		await buildRemoteDocker(
			application({
				dockerImage: "ghcr.io/acme/web@sha256:abc",
				buildPolicyImage: "registry.example.com/acme/web@sha256:def",
			}),
			null,
		);
		expect(mocks.runDockerLogin).not.toHaveBeenCalled();

		await buildRemoteDocker(
			application({
				buildPolicyImage: "ghcr.io/acme/web@sha256:def",
			}),
			null,
		);
		expect(mocks.runDockerLogin).toHaveBeenCalledTimes(1);
	});

	it("prefers an attached registry (unchanged)", async () => {
		await buildRemoteDocker(
			application({
				registry: { registryId: "reg-attached", registryType: "cloud" },
			}),
			"srv-1",
		);

		expect(mocks.runDockerLogin).toHaveBeenCalledTimes(1);
		expect(loginData().registryUrl).toBe("other.example.com");
	});

	it("prefers the application's own username and password (unchanged)", async () => {
		await buildRemoteDocker(
			application({
				registryUrl: "registry.example.com",
				username: "own",
				password: "own-password",
			}),
			null,
		);

		expect(mocks.runDockerLogin).toHaveBeenCalledTimes(1);
		expect(loginData()).toMatchObject({
			username: "own",
			password: "own-password",
		});
		expect(mocks.findRegistryByIdWithCredentials).not.toHaveBeenCalled();
	});

	it("does nothing without any registry (unchanged)", async () => {
		const command = await buildRemoteDocker(
			application({ buildRegistry: null }),
			null,
		);

		expect(mocks.runDockerLogin).not.toHaveBeenCalled();
		expect(command).toContain("docker pull");
	});
});
