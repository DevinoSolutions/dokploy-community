import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T-25329. The live row a GitHub Actions workflow registers while it builds
 * keeps its log on a host. For a prebuilt-image service that host is the one
 * serving it: registering over SSH on the build server failed whenever that
 * server was down, though nothing runs there. The build server stays the log
 * host for every other source type.
 */

const mocks = vi.hoisted(() => ({
	inserted: [] as Array<Record<string, unknown>>,
	findApplicationById: vi.fn(),
	execAsyncRemote: vi.fn(),
	mkdir: vi.fn(),
	writeFile: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		insert: () => ({
			values: (values: Record<string, unknown>) => ({
				returning: async () => {
					mocks.inserted.push(values);
					return [{ deploymentId: "dep-1" }];
				},
			}),
		}),
	},
}));
vi.mock("@dokploy/server/services/application", () => ({
	findApplicationById: mocks.findApplicationById,
}));
vi.mock("@dokploy/server/services/compose", () => ({
	findComposeById: vi.fn(),
}));
vi.mock("@dokploy/server/services/deployment", () => ({
	removeLastTenDeployments: vi.fn(),
}));
vi.mock("@dokploy/server/services/deployment-cancel", () => ({
	appendLogLine: vi.fn(),
}));
vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsyncRemote: mocks.execAsyncRemote,
}));
vi.mock("node:fs/promises", () => ({
	mkdir: mocks.mkdir,
	writeFile: mocks.writeFile,
}));

const { defaultRegisterDeps, externalBuildLogHost } = await import(
	"@dokploy/server/services/external-build"
);

const RUN = "https://github.com/acme/web/actions/runs/42";

const application = (extra: Record<string, unknown> = {}) => ({
	applicationId: "app-1",
	appName: "web",
	sourceType: "github-actions",
	serverId: null,
	buildServerId: "build-1",
	rollbackActive: false,
	rollbackRegistry: null,
	...extra,
});

/** The registration steps that touch a host, in the order registerExternalBuild runs them. */
const register = async () => {
	const target = await defaultRegisterDeps.loadTarget({
		applicationId: "app-1",
	});
	const logPath = await defaultRegisterDeps.createLog(target, "header\n");
	await defaultRegisterDeps.insertRow(target, {
		title: "GHA",
		description: "",
		logPath,
		startedAt: "2026-12-06T00:00:00.000Z",
		buildRunUrl: RUN,
		buildRunId: "42",
		buildRepository: "acme/web",
		buildCommitSha: "a".repeat(40),
	} as never);
	return target;
};

const remoteHosts = () =>
	(mocks.execAsyncRemote.mock.calls as Array<[string, string]>).map(
		([host]) => host,
	);

beforeEach(() => {
	vi.clearAllMocks();
	mocks.inserted = [];
	mocks.execAsyncRemote.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.mkdir.mockResolvedValue(undefined);
	mocks.writeFile.mockResolvedValue(undefined);
});

describe("registering an external build", () => {
	it.each([
		["a GitHub Actions service", "github-actions"],
		["a Docker image service", "docker"],
	])(
		"logs %s on the Dokploy host, not the build server",
		async (_n, sourceType) => {
			mocks.findApplicationById.mockResolvedValue(application({ sourceType }));

			const target = await register();

			expect(target.buildServerId).toBeNull();
			expect(externalBuildLogHost(target)).toBeNull();
			expect(remoteHosts()).toEqual([]);
			expect(mocks.writeFile).toHaveBeenCalledTimes(1);
			expect(mocks.inserted[0]).not.toHaveProperty("buildServerId");
		},
	);

	it("logs on the serving server when it has one", async () => {
		mocks.findApplicationById.mockResolvedValue(
			application({ serverId: "srv-1" }),
		);

		const target = await register();

		expect(externalBuildLogHost(target)).toBe("srv-1");
		expect(remoteHosts()).toEqual(["srv-1"]);
		expect(mocks.inserted[0]).toMatchObject({ serverId: "srv-1" });
		expect(mocks.inserted[0]).not.toHaveProperty("buildServerId");
	});

	it("keeps the build server while the rollback registry push is active", async () => {
		mocks.findApplicationById.mockResolvedValue(
			application({
				rollbackActive: true,
				rollbackRegistry: { registryId: "reg-1" },
			}),
		);

		const target = await register();

		expect(externalBuildLogHost(target)).toBe("build-1");
		expect(remoteHosts()).toEqual(["build-1"]);
		expect(mocks.inserted[0]).toMatchObject({ buildServerId: "build-1" });
	});

	it("keeps the build server for a source that builds", async () => {
		mocks.findApplicationById.mockResolvedValue(
			application({ sourceType: "github" }),
		);

		const target = await register();

		expect(externalBuildLogHost(target)).toBe("build-1");
		expect(remoteHosts()).toEqual(["build-1"]);
		expect(mocks.inserted[0]).toMatchObject({ buildServerId: "build-1" });
	});
});
