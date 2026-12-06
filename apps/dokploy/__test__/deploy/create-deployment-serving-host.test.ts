import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T-25329. `createDeployment` creates the log over SSH on the application's
 * build server, so a prebuilt-image deploy failed the moment that server was
 * down. With `logOnServingHost` it creates the log where the application is
 * served and records no build server, so the later log reads go there too.
 */

const mocks = vi.hoisted(() => ({
	inserted: [] as Array<Record<string, unknown>>,
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	findApplicationById: vi.fn(),
	findPreviewDeploymentById: vi.fn(),
	mkdir: vi.fn(),
	writeFile: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const promises = {
		...actual.promises,
		mkdir: mocks.mkdir,
		writeFile: mocks.writeFile,
	};
	return { ...actual, default: { ...actual, promises }, promises };
});

vi.mock("@dokploy/server/db", () => ({
	dbUrl: "postgres://mock:mock@localhost:5432/mock",
	db: {
		query: { deployments: { findMany: vi.fn(async () => []) } },
		insert: () => ({
			values: (values: Record<string, unknown>) => ({
				returning: async () => {
					mocks.inserted.push(values);
					return [{ deploymentId: "new-deployment", ...values }];
				},
			}),
		}),
		update: () => ({
			set: () => ({ where: () => ({ returning: async () => [{}] }) }),
		}),
	},
}));

vi.mock("@dokploy/server/services/application", async (importOriginal) => ({
	...(await importOriginal<object>()),
	findApplicationById: mocks.findApplicationById,
	updateApplicationStatus: vi.fn(),
}));

vi.mock(
	"@dokploy/server/services/preview-deployment",
	async (importOriginal) => ({
		...(await importOriginal<object>()),
		findPreviewDeploymentById: mocks.findPreviewDeploymentById,
	}),
);

vi.mock("@dokploy/server/services/server", async (importOriginal) => ({
	...(await importOriginal<object>()),
	findServerById: vi.fn(async (serverId: string) => ({ serverId })),
}));

vi.mock("@dokploy/server/utils/process/execAsync", async (importOriginal) => ({
	...(await importOriginal<object>()),
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

const { createDeployment, createDeploymentPreview } = await import(
	"@dokploy/server/services/deployment"
);

const remoteHosts = () =>
	(mocks.execAsyncRemote.mock.calls as Array<[string, string]>).map(
		([host]) => host,
	);

const application = (extra: Record<string, unknown> = {}) => ({
	applicationId: "app-1",
	appName: "web",
	serverId: null,
	buildServerId: "build-1",
	...extra,
});

const deploy = (options?: Parameters<typeof createDeployment>[1]) =>
	createDeployment(
		{ applicationId: "app-1", title: "Deploy" } as never,
		options,
	);

beforeEach(() => {
	vi.clearAllMocks();
	mocks.inserted = [];
	mocks.execAsyncRemote.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.execAsync.mockResolvedValue({ stdout: "", stderr: "" });
	mocks.mkdir.mockResolvedValue(undefined);
	mocks.writeFile.mockResolvedValue(undefined);
	mocks.findApplicationById.mockResolvedValue(application());
});

describe("createDeployment with logOnServingHost", () => {
	it("creates the log on the Dokploy host and records no build server", async () => {
		await deploy({ logOnServingHost: true });

		expect(remoteHosts()).toEqual([]);
		expect(mocks.mkdir).toHaveBeenCalledTimes(1);
		expect(mocks.writeFile).toHaveBeenCalledTimes(1);
		expect(mocks.inserted).toHaveLength(1);
		expect(mocks.inserted[0]).not.toHaveProperty("buildServerId");
		expect(mocks.inserted[0]?.status).toBe("running");
	});

	it("creates the log on the serving server and never connects to the build server", async () => {
		mocks.findApplicationById.mockResolvedValue(
			application({ serverId: "srv-1" }),
		);

		await deploy({ buildServerId: null, logOnServingHost: true });

		expect(remoteHosts()).toEqual(["srv-1"]);
		expect(mocks.inserted[0]).toMatchObject({ serverId: "srv-1" });
		expect(mocks.inserted[0]).not.toHaveProperty("buildServerId");
	});

	it("lets a build server the policy forced win", async () => {
		await deploy({ buildServerId: "policy-build", logOnServingHost: true });

		expect(remoteHosts()).toEqual(["policy-build"]);
		expect(mocks.inserted[0]).toMatchObject({ buildServerId: "policy-build" });
	});
});

describe("createDeployment without it keeps the build server", () => {
	it("falls back to the application's build server", async () => {
		await deploy();

		expect(remoteHosts()).toEqual(["build-1"]);
		expect(mocks.inserted[0]).toMatchObject({ buildServerId: "build-1" });
	});

	it("treats buildServerId: null as 'not given' (why the flag exists)", async () => {
		await deploy({ buildServerId: null });

		expect(remoteHosts()).toEqual(["build-1"]);
		expect(mocks.inserted[0]).toMatchObject({ buildServerId: "build-1" });
	});

	it("a false flag changes nothing", async () => {
		await deploy({ logOnServingHost: false });

		expect(remoteHosts()).toEqual(["build-1"]);
	});
});

describe("previews keep using the build server", () => {
	it("a preview of a Docker image application still logs on the build server", async () => {
		mocks.findPreviewDeploymentById.mockResolvedValue({
			previewDeploymentId: "preview-1",
			appName: "web-preview-abc",
			application: {
				applicationId: "app-1",
				sourceType: "docker",
				serverId: "srv-1",
				buildServerId: "build-1",
			},
			compose: null,
		});

		await createDeploymentPreview({
			previewDeploymentId: "preview-1",
			title: "t",
		} as never);

		expect(remoteHosts()).toEqual(["build-1"]);
		expect(mocks.inserted[0]).toMatchObject({ buildServerId: "build-1" });
	});
});
