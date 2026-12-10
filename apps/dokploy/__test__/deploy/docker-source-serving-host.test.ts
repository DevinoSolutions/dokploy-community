import * as adminService from "@dokploy/server/services/admin";
import * as applicationService from "@dokploy/server/services/application";
import {
	deployApplication,
	rebuildApplication,
} from "@dokploy/server/services/application";
import * as buildPolicyApply from "@dokploy/server/services/build-policy/apply";
import * as deploymentService from "@dokploy/server/services/deployment";
import * as builders from "@dokploy/server/utils/builders";
import * as hooks from "@dokploy/server/utils/docker/hooks";
import * as dockerUtils from "@dokploy/server/utils/docker/utils";
import * as notifications from "@dokploy/server/utils/notifications/build-error";
import * as successNotifications from "@dokploy/server/utils/notifications/build-success";
import * as execProcess from "@dokploy/server/utils/process/execAsync";
import * as dockerProvider from "@dokploy/server/utils/providers/docker";
import * as gitProvider from "@dokploy/server/utils/providers/git";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@dokploy/server/db", () => {
	const createChainableMock = (): any => {
		const chain = {
			set: vi.fn(() => chain),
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
				// build-policy: the deploy path resolves org policy settings first.
				// No row means the policy is off, which is the default.
				buildPolicySettings: {
					findFirst: vi.fn().mockResolvedValue(undefined),
				},
				applications: {
					findFirst: vi.fn(),
				},
				// the cancel flag (deployment-cancel.ts)
				deployments: {
					findFirst: vi.fn().mockResolvedValue({ status: "running" }),
				},
				deployHook: {
					findFirst: vi.fn(),
				},
				patch: {
					findMany: vi.fn().mockResolvedValue([]),
				},
				member: {
					findMany: vi.fn().mockResolvedValue([]),
				},
			},
		},
	};
});

vi.mock("@dokploy/server/services/application", async () => {
	const actual = await vi.importActual<
		typeof import("@dokploy/server/services/application")
	>("@dokploy/server/services/application");
	return {
		...actual,
		findApplicationById: vi.fn(),
		updateApplicationStatus: vi.fn(),
	};
});

vi.mock("@dokploy/server/services/admin", () => ({
	getDokployUrl: vi.fn(),
}));

vi.mock("@dokploy/server/services/deployment", () => ({
	createDeployment: vi.fn(),
	updateDeploymentStatus: vi.fn(),
	updateDeployment: vi.fn(),
	getDeploymentErrorMessage: vi.fn(),
	writeDeploymentErrorLog: async (...args: unknown[]) =>
		(
			await import(
				"@/__test__/deploy/fixtures/actual-write-deployment-error-log"
			)
		).actualWriteDeploymentErrorLog(...(args as [any, any, any, any?])),
}));

vi.mock("@dokploy/server/utils/providers/git", async () => {
	const actual = await vi.importActual<
		typeof import("@dokploy/server/utils/providers/git")
	>("@dokploy/server/utils/providers/git");
	return {
		...actual,
		getGitCommitInfo: vi.fn(),
	};
});

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
	execAsyncCancelable: vi.fn(),
	ExecError: class ExecError extends Error {},
}));

vi.mock("@dokploy/server/utils/builders", async () => {
	const actual = await vi.importActual<
		typeof import("@dokploy/server/utils/builders")
	>("@dokploy/server/utils/builders");
	return {
		...actual,
		mechanizeDockerContainer: vi.fn(),
		getBuildCommand: vi.fn(),
	};
});

vi.mock("@dokploy/server/utils/docker/hooks", async () => {
	const actual = await vi.importActual<
		typeof import("@dokploy/server/utils/docker/hooks")
	>("@dokploy/server/utils/docker/hooks");
	return {
		...actual,
		runDeployHook: vi.fn(),
	};
});

vi.mock("@dokploy/server/utils/docker/utils", async () => {
	const actual = await vi.importActual<
		typeof import("@dokploy/server/utils/docker/utils")
	>("@dokploy/server/utils/docker/utils");
	return {
		...actual,
		waitForSwarmServiceStable: vi.fn(),
	};
});

vi.mock("@dokploy/server/utils/notifications/build-success", () => ({
	sendBuildSuccessNotifications: vi.fn(),
}));

vi.mock("@dokploy/server/utils/notifications/build-error", () => ({
	sendBuildErrorNotifications: vi.fn(),
}));

vi.mock("@dokploy/server/services/rollbacks", () => ({
	createRollback: vi.fn(),
}));

vi.mock("@dokploy/server/utils/providers/docker", () => ({
	buildRemoteDocker: vi.fn(),
}));

// The real planner, except where a test makes the policy name a build server.
vi.mock(
	"@dokploy/server/services/build-policy/apply",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("@dokploy/server/services/build-policy/apply")
			>();
		return {
			...actual,
			planApplicationBuild: vi.fn(actual.planApplicationBuild),
		};
	},
);

import { db } from "@dokploy/server/db";

const createMockApplication = (overrides = {}) => ({
	applicationId: "test-app-id",
	name: "Test App",
	appName: "test-app",
	sourceType: "git" as const,
	customGitUrl: "https://github.com/Dokploy/examples.git",
	customGitBranch: "main",
	customGitSSHKeyId: null,
	buildType: "nixpacks" as const,
	buildPath: "/astro",
	env: "NODE_ENV=production",
	serverId: null,
	buildServerId: null,
	rollbackActive: false,
	enableSubmodules: false,
	environmentId: "env-id",
	deployHooks: null,
	environment: {
		projectId: "project-id",
		env: "",
		name: "production",
		project: {
			name: "Test Project",
			organizationId: "org-id",
			env: "",
		},
	},
	domains: [],
	...overrides,
});

const createMockDeployment = () => ({
	deploymentId: "deployment-id",
	logPath: "/tmp/test-deployment.log",
});

const primeMocks = (app = createMockApplication()) => {
	vi.mocked(db.query.applications.findFirst).mockResolvedValue(app as any);
	vi.mocked(applicationService.findApplicationById).mockResolvedValue(
		app as any,
	);
	// Hooks are stored in the deploy_hook side table (not an application column),
	// so route the mock application's deployHooks value through that query.
	vi.mocked(db.query.deployHook.findFirst).mockResolvedValue(
		(app as any).deployHooks != null
			? ({ hooks: (app as any).deployHooks } as any)
			: (undefined as any),
	);
	vi.mocked(adminService.getDokployUrl).mockResolvedValue(
		"http://localhost:3000",
	);
	vi.mocked(deploymentService.createDeployment).mockResolvedValue(
		createMockDeployment() as any,
	);
	vi.mocked(execProcess.execAsync).mockResolvedValue({
		stdout: "",
		stderr: "",
	} as any);
	vi.mocked(execProcess.execAsyncRemote).mockResolvedValue({
		stdout: "",
		stderr: "",
	} as any);
	vi.mocked(execProcess.execAsyncCancelable).mockResolvedValue({
		stdout: "",
		stderr: "",
	} as any);
	vi.mocked(builders.getBuildCommand).mockResolvedValue("echo build");
	vi.mocked(builders.mechanizeDockerContainer).mockResolvedValue(
		undefined as any,
	);
	vi.mocked(deploymentService.updateDeploymentStatus).mockResolvedValue(
		undefined as any,
	);
	vi.mocked(applicationService.updateApplicationStatus).mockResolvedValue(
		{} as any,
	);
	vi.mocked(
		successNotifications.sendBuildSuccessNotifications,
	).mockResolvedValue(undefined as any);
	vi.mocked(notifications.sendBuildErrorNotifications).mockResolvedValue(
		undefined as any,
	);
	vi.mocked(gitProvider.getGitCommitInfo).mockResolvedValue({
		message: "test commit",
		hash: "abc123",
	});
	vi.mocked(deploymentService.updateDeployment).mockResolvedValue({} as any);
	vi.mocked(deploymentService.getDeploymentErrorMessage).mockResolvedValue(
		"error message",
	);
	vi.mocked(hooks.runDeployHook).mockResolvedValue(undefined as any);
	vi.mocked(dockerUtils.waitForSwarmServiceStable).mockResolvedValue({
		stable: true,
	} as any);
};

/**
 * T-25329. An application whose source is a prebuilt Docker image (a GitHub
 * Actions service reads as one) builds nothing, so a deploy of it must not
 * depend on the build server: the 2026-12-06 outage made every such deploy
 * fail on an SSH connection to the build server, the rollback too. The build
 * server stays in use for an enforced build policy and for the rollback
 * registry push; every other source type is untouched.
 */
const BUILD = "build-1";
const APP_SERVER = "app-server-id";
const IMAGE = `ghcr.io/acme/web@sha256:${"a".repeat(64)}`;

const imageApp = (overrides = {}) =>
	createMockApplication({
		sourceType: "docker",
		dockerImage: IMAGE,
		serverId: null,
		buildServerId: BUILD,
		...overrides,
	});

const remoteHosts = () =>
	vi.mocked(execProcess.execAsyncRemote).mock.calls.map((call) => call[0]);

const dockerHosts = () =>
	vi.mocked(dockerProvider.buildRemoteDocker).mock.calls.map((call) => call[1]);

const buildHosts = () =>
	vi.mocked(builders.getBuildCommand).mock.calls.map((call) => call[1]);

const deploymentOptions = () =>
	vi.mocked(deploymentService.createDeployment).mock.calls[0]?.[1];

describe.each([
	["deployApplication", deployApplication],
	["rebuildApplication", rebuildApplication],
])(
	"%s - a prebuilt-image application with a build server (T-25329)",
	(name, run) => {
		const args = {
			applicationId: "test-app-id",
			titleLog: "t",
			descriptionLog: "",
		};

		beforeEach(() => {
			vi.clearAllMocks();
			vi.mocked(dockerProvider.buildRemoteDocker).mockResolvedValue(
				"echo pull;",
			);
		});

		it("runs and logs on the Dokploy host when it is served there", async () => {
			primeMocks(imageApp());

			await run(args);

			expect(remoteHosts()).toEqual([]);
			expect(dockerHosts()).not.toContain(BUILD);
			expect(buildHosts()).toEqual([null]);
			// The pull runs on this host under this deployment's own pid file, so
			// Kill build can stop exactly it (T-25543).
			expect(execProcess.execAsync).not.toHaveBeenCalled();
			expect(execProcess.execAsyncCancelable).toHaveBeenCalledTimes(1);
			expect(execProcess.execAsyncCancelable).toHaveBeenCalledWith(
				expect.stringContaining("/tmp/test-deployment.log"),
				expect.objectContaining({ deploymentId: "deployment-id.pull" }),
				expect.anything(),
			);
			// createDeployment would otherwise fall back to application.buildServerId.
			expect(deploymentOptions()).toMatchObject({ logOnServingHost: true });
			expect(deploymentOptions()?.buildServerId ?? null).toBeNull();
			if (name === "deployApplication") {
				expect(dockerHosts()).toEqual([null]);
			}
		});

		it("runs and logs on the serving server when it has one, never on the build server", async () => {
			primeMocks(imageApp({ serverId: APP_SERVER }));

			await run(args);

			expect(new Set(remoteHosts())).toEqual(new Set([APP_SERVER]));
			expect(execProcess.execAsync).not.toHaveBeenCalled();
			expect(execProcess.execAsyncCancelable).not.toHaveBeenCalled();
			// The deploy script is sent cancelable: Kill build stops this pull by pid file (T-25543).
			expect(execProcess.execAsyncRemote).toHaveBeenCalledWith(
				APP_SERVER,
				expect.stringContaining("/tmp/test-deployment.log"),
				undefined,
				expect.objectContaining({
					cancelable: expect.objectContaining({
						deploymentId: "deployment-id.pull",
					}),
				}),
			);
			expect(buildHosts()).toEqual([APP_SERVER]);
			expect(deploymentOptions()).toMatchObject({ logOnServingHost: true });
			if (name === "deployApplication") {
				expect(dockerHosts()).toEqual([APP_SERVER]);
			}
		});

		it("treats a GitHub Actions service the same way", async () => {
			primeMocks(imageApp({ sourceType: "github-actions" }));

			await run(args);

			expect(remoteHosts()).toEqual([]);
			expect(buildHosts()).toEqual([null]);
			expect(deploymentOptions()).toMatchObject({ logOnServingHost: true });
		});

		it("keeps using the build server when the build policy names one", async () => {
			primeMocks(imageApp());
			// An unenforced plan that still names a host: it is only the helper's
			// input being exercised, the enforced pipeline has its own tests.
			vi.mocked(buildPolicyApply.planApplicationBuild).mockResolvedValueOnce({
				enforced: false,
				buildServerId: "policy-build",
				registryId: null,
				repository: null,
				settings: null,
			});

			await run(args);

			expect(deploymentOptions()).toMatchObject({
				buildServerId: "policy-build",
			});
			expect(deploymentOptions()?.logOnServingHost).toBeFalsy();
			expect(new Set(remoteHosts())).toEqual(new Set(["policy-build"]));
			expect(buildHosts()).toEqual(["policy-build"]);
			// It really runs on the build server: not the serving-host pull path.
			expect(execProcess.execAsyncCancelable).not.toHaveBeenCalled();
		});

		it("keeps using the build server while the rollback registry push is active", async () => {
			primeMocks(
				imageApp({
					rollbackActive: true,
					rollbackRegistry: { registryId: "reg-1" },
					rollbackRegistryId: "reg-1",
				}),
			);

			await run(args);

			expect(deploymentOptions()?.logOnServingHost).toBeFalsy();
			expect(new Set(remoteHosts())).toEqual(new Set([BUILD]));
			expect(buildHosts()).toEqual([BUILD]);
			if (name === "deployApplication") {
				expect(dockerHosts()).toEqual([BUILD]);
			}
		});

		it("does not need the build server when rollbacks are on but no registry is linked", async () => {
			primeMocks(imageApp({ rollbackActive: true, rollbackRegistry: null }));

			await run(args);

			expect(remoteHosts()).toEqual([]);
			expect(deploymentOptions()).toMatchObject({ logOnServingHost: true });
		});

		it("does not need the build server when a registry is linked but rollbacks are off", async () => {
			primeMocks(
				imageApp({
					rollbackActive: false,
					rollbackRegistry: { registryId: "reg-1" },
				}),
			);

			await run(args);

			expect(remoteHosts()).toEqual([]);
			expect(deploymentOptions()).toMatchObject({ logOnServingHost: true });
		});

		it("still builds a git application on the build server", async () => {
			primeMocks(createMockApplication({ buildServerId: BUILD }));

			await run(args);

			expect(deploymentOptions()?.logOnServingHost).toBeFalsy();
			expect(new Set(remoteHosts())).toEqual(new Set([BUILD]));
			expect(buildHosts()).toEqual([BUILD]);
		});
	},
);
