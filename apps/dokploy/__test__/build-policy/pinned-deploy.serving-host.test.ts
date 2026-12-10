import { beforeEach, describe, expect, it, vi } from "vitest";

// T-25329. `deployPinnedApplicationImage` (deploy-hook image jobs and the
// build-policy rollback) pulls an image and never builds, yet its deployment
// log was created on the application's build server: with that server down the
// rollback of a prebuilt-image service failed on the SSH connection. A
// prebuilt-image service now logs on its serving host.
const sets = vi.hoisted(() => [] as Record<string, unknown>[]);

vi.mock("@dokploy/server/db", () => {
	const createChainableMock = (): any => {
		const chain = {
			set: vi.fn((values: Record<string, unknown>) => {
				sets.push(values);
				return chain;
			}),
			where: vi.fn(() => chain),
			returning: vi.fn().mockResolvedValue([{}] as any),
			from: vi.fn(() => chain),
			innerJoin: vi.fn(() => chain),
			// biome-ignore lint/suspicious/noThenProperty: drizzle's query builder is itself a thenable, so the fake standing in for it must be one too
			then: (resolve: (v: any) => void) => {
				resolve([]);
			},
		} as any;
		return chain;
	};

	return {
		db: {
			select: vi.fn(() => createChainableMock()),
			insert: vi.fn(),
			update: vi.fn(() => createChainableMock()),
			delete: vi.fn(),
			query: {
				vaultProvider: {
					findMany: vi.fn(),
				},
			},
		},
	};
});

vi.mock("@dokploy/server/services/application", () => ({
	findApplicationById: vi.fn(),
	updateApplicationStatus: vi.fn(),
}));

vi.mock("@dokploy/server/services/admin", () => ({
	getDokployUrl: vi.fn(),
}));

vi.mock("@dokploy/server/services/deployment", () => ({
	createDeployment: vi.fn(),
	updateDeploymentStatus: vi.fn(),
	updateDeployment: vi.fn(),
}));

vi.mock("@dokploy/server/services/registry", () => ({
	findAllRegistryByOrganizationId: vi.fn(),
	findRegistryByIdWithCredentials: vi.fn(),
	findRegistryById: vi.fn(),
}));

vi.mock("@dokploy/server/services/build-policy/audit", () => ({
	recordBuildPolicyAudit: vi.fn(),
	findPendingBreakGlass: vi.fn(),
	consumeBreakGlass: vi.fn(),
	grantBreakGlass: vi.fn(),
	listBuildPolicyAudit: vi.fn(),
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	ExecError: class ExecError extends Error {},
}));

vi.mock("@dokploy/server/utils/builders", () => ({
	mechanizeDockerContainer: vi.fn(),
}));

vi.mock("@dokploy/server/utils/docker/utils", async () => {
	const actual = await vi.importActual<
		typeof import("@dokploy/server/utils/docker/utils")
	>("@dokploy/server/utils/docker/utils");
	return { ...actual, waitForSwarmServiceStable: vi.fn() };
});

vi.mock("@dokploy/server/utils/notifications/build-success", () => ({
	sendBuildSuccessNotifications: vi.fn(),
}));

vi.mock("@dokploy/server/utils/notifications/build-error", () => ({
	sendBuildErrorNotifications: vi.fn(),
}));

import * as adminService from "@dokploy/server/services/admin";
import * as applicationService from "@dokploy/server/services/application";
import { deployPinnedApplicationImage } from "@dokploy/server/services/build-policy/pinned-deploy";
import * as deploymentService from "@dokploy/server/services/deployment";
import * as registryService from "@dokploy/server/services/registry";
import * as builders from "@dokploy/server/utils/builders";
import * as dockerUtils from "@dokploy/server/utils/docker/utils";
import * as execProcess from "@dokploy/server/utils/process/execAsync";

const DIGEST = `sha256:${"a".repeat(64)}`;

const application = (extra: Record<string, unknown> = {}) => ({
	applicationId: "app-1",
	name: "Test App",
	appName: "test-app",
	env: "",
	sourceType: "docker",
	serverId: null,
	buildServerId: "build-1",
	environmentId: "env-id",
	domains: [],
	buildRegistry: null,
	environment: {
		environmentId: "env-id",
		projectId: "project-id",
		env: "",
		name: "production",
		project: {
			projectId: "project-id",
			name: "Test Project",
			organizationId: "org-id",
			env: "",
		},
	},
	...extra,
});

const run = () =>
	deployPinnedApplicationImage({
		applicationId: "app-1",
		pinnedImage: {
			ref: "ghcr.io/devinosolutions/app",
			tag: "abc123",
			digest: DIGEST,
		},
		skipRequiredChecks: true,
	});

describe("deployPinnedApplicationImage and the build server", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		sets.length = 0;
		vi.mocked(applicationService.updateApplicationStatus).mockResolvedValue(
			{} as never,
		);
		vi.mocked(adminService.getDokployUrl).mockResolvedValue(
			"http://localhost:3000",
		);
		vi.mocked(deploymentService.createDeployment).mockResolvedValue({
			deploymentId: "deployment-id",
			logPath: "/tmp/test-deployment.log",
		} as never);
		vi.mocked(deploymentService.updateDeployment).mockResolvedValue(
			{} as never,
		);
		vi.mocked(deploymentService.updateDeploymentStatus).mockResolvedValue(
			undefined as never,
		);
		vi.mocked(
			registryService.findAllRegistryByOrganizationId,
		).mockResolvedValue([] as never);
		vi.mocked(execProcess.execAsync).mockResolvedValue({
			stdout: "",
			stderr: "",
		} as never);
		vi.mocked(builders.mechanizeDockerContainer).mockResolvedValue(
			undefined as never,
		);
		vi.mocked(dockerUtils.waitForSwarmServiceStable).mockResolvedValue({
			stable: true,
		} as never);
	});

	const options = () =>
		vi.mocked(deploymentService.createDeployment).mock.calls[0]?.[1];

	it("logs a Docker image service on its serving host", async () => {
		vi.mocked(applicationService.findApplicationById).mockResolvedValue(
			application() as never,
		);

		await run();

		expect(options()).toMatchObject({ logOnServingHost: true });
	});

	it("logs a GitHub Actions service on its serving host", async () => {
		vi.mocked(applicationService.findApplicationById).mockResolvedValue(
			application({ sourceType: "github-actions" }) as never,
		);

		await run();

		expect(options()).toMatchObject({ logOnServingHost: true });
	});

	it("leaves every other source type as it was", async () => {
		vi.mocked(applicationService.findApplicationById).mockResolvedValue(
			application({ sourceType: "github" }) as never,
		);

		await run();

		expect(options()?.logOnServingHost).toBe(false);
	});
});
