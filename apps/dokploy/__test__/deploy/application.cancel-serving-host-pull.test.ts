import * as adminService from "@dokploy/server/services/admin";
import * as applicationService from "@dokploy/server/services/application";
import {
	deployApplication,
	rebuildApplication,
} from "@dokploy/server/services/application";
import * as deploymentService from "@dokploy/server/services/deployment";
import * as builders from "@dokploy/server/utils/builders";
import { getServingHostDeployKey } from "@dokploy/server/utils/builders/remote-build-cancel";
import * as hooks from "@dokploy/server/utils/docker/hooks";
import * as dockerUtils from "@dokploy/server/utils/docker/utils";
import * as notifications from "@dokploy/server/utils/notifications/build-error";
import * as successNotifications from "@dokploy/server/utils/notifications/build-success";
import * as execProcess from "@dokploy/server/utils/process/execAsync";
import { hasRunningRemoteBuild } from "@dokploy/server/utils/process/remote-build-registry";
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
	vi.mocked(dockerProvider.buildRemoteDocker).mockResolvedValue("echo pull;");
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
 * T-25543. A prebuilt image of an application that has a build server is pulled
 * on its serving host, where its deployment records no build server. Its deploy
 * script runs cancelable (a pid file of this deployment), and a cancel ends the
 * deployment as `cancelled` exactly as a build-server cancel does: no error
 * status, no notification, the container is never replaced.
 */
const BUILD_SERVER = "build-server-id";
const APP_SERVER = "app-server-id";
const IMAGE = `ghcr.io/acme/web@sha256:${"a".repeat(64)}`;

const imageApp = (overrides = {}) =>
	createMockApplication({
		sourceType: "docker",
		dockerImage: IMAGE,
		serverId: APP_SERVER,
		buildServerId: BUILD_SERVER,
		...overrides,
	});

/** What createDeployment returns for a prebuilt image: logged on the serving host, no build server. */
const onServingHost = (serverId: string | null = APP_SERVER) => ({
	...createMockDeployment(),
	serverId,
	buildServerId: null,
});

const cancelFlag = (status: string) =>
	vi
		.mocked(db.query.deployments.findFirst)
		.mockResolvedValue({ status } as any);

describe.each([
	["deployApplication", deployApplication],
	["rebuildApplication", rebuildApplication],
])(
	"%s - cancelling the pull of a prebuilt image on the serving host",
	(name, run) => {
		const args = {
			applicationId: "test-app-id",
			titleLog: "t",
			descriptionLog: "",
		};

		beforeEach(() => {
			vi.clearAllMocks();
			primeMocks(imageApp());
			cancelFlag("running");
			vi.mocked(deploymentService.createDeployment).mockResolvedValue(
				onServingHost() as any,
			);
		});

		it("launches the script on the serving host cancelable, for this deployment only", async () => {
			await run(args);

			expect(execProcess.execAsyncRemote).toHaveBeenCalledWith(
				APP_SERVER,
				expect.stringContaining("/tmp/test-deployment.log"),
				undefined,
				expect.objectContaining({
					cancelable: {
						pidFile: "/etc/dokploy/logs/.build-pids/deployment-id_pull.pid",
						deploymentId: "deployment-id.pull",
					},
				}),
			);
			expect(builders.mechanizeDockerContainer).toHaveBeenCalledTimes(1);
		});

		it("ends cancelled, without error status or notification, when the cancel drops the pull", async () => {
			vi.mocked(execProcess.execAsyncRemote).mockImplementation(async () => {
				cancelFlag("cancelled");
				throw new Error("Remote build was cancelled: cancelled by user");
			});

			const outcome = await run(args).catch((error) => error);

			expect(outcome).toMatchObject({ deploymentCancelled: true });
			// The queue moves the service on from the status the flow settled it in:
			// the service is not left as "running a deploy".
			expect(outcome.settledStatus).toBe("done");
			expect(deploymentService.updateDeploymentStatus).not.toHaveBeenCalled();
			expect(
				applicationService.updateApplicationStatus,
			).not.toHaveBeenCalledWith("test-app-id", "error");
			expect(notifications.sendBuildErrorNotifications).not.toHaveBeenCalled();
			expect(builders.mechanizeDockerContainer).not.toHaveBeenCalled();
		});

		it("does the same when the serving host is the Dokploy host", async () => {
			primeMocks(imageApp({ serverId: null }));
			vi.mocked(deploymentService.createDeployment).mockResolvedValue(
				onServingHost(null) as any,
			);
			vi.mocked(execProcess.execAsyncCancelable).mockImplementation(
				async () => {
					cancelFlag("cancelled");
					throw new Error("Local build was cancelled: cancelled by user");
				},
			);

			const outcome = await run(args).catch((error) => error);

			expect(execProcess.execAsyncCancelable).toHaveBeenCalledTimes(1);
			expect(execProcess.execAsync).not.toHaveBeenCalled();
			expect(outcome).toMatchObject({ deploymentCancelled: true });
			expect(deploymentService.updateDeploymentStatus).not.toHaveBeenCalled();
			expect(notifications.sendBuildErrorNotifications).not.toHaveBeenCalled();
			expect(builders.mechanizeDockerContainer).not.toHaveBeenCalled();
		});

		it("does not start the container when the cancel lands after the pull finished", async () => {
			vi.mocked(execProcess.execAsyncRemote).mockImplementation(async () => {
				cancelFlag("cancelled");
				return { stdout: "", stderr: "" } as any;
			});

			const outcome = await run(args).catch((error) => error);

			expect(outcome).toMatchObject({ deploymentCancelled: true });
			expect(builders.mechanizeDockerContainer).not.toHaveBeenCalled();
			expect(deploymentService.updateDeploymentStatus).not.toHaveBeenCalledWith(
				"deployment-id",
				"done",
			);
		});

		it("does not replace the container when the cancel lands during the pre-deploy hook", async () => {
			vi.mocked(hooks.runDeployHook).mockImplementation((async (options: {
				kind: string;
			}) => {
				if (options.kind === "pre") cancelFlag("cancelled");
			}) as any);

			const outcome = await run(args).catch((error) => error);

			expect(outcome).toMatchObject({ deploymentCancelled: true });
			expect(builders.mechanizeDockerContainer).not.toHaveBeenCalled();
		});

		// "Kill build" finds the deploy by this mark once the pull has ended (see
		// markServingHostDeploy): it has to be there for the pre-deploy hook, and
		// gone once the deploy is over, whichever way it ends.
		it("stays findable by Kill build past its pull, until it ends", async () => {
			const key = getServingHostDeployKey("deployment-id");
			const seen: boolean[] = [];
			vi.mocked(hooks.runDeployHook).mockImplementation((async () => {
				seen.push(hasRunningRemoteBuild(key));
			}) as any);

			await run(args);

			expect(seen).toEqual([true]);
			expect(hasRunningRemoteBuild(key)).toBe(false);
		});

		it("drops that mark when the deploy fails", async () => {
			const key = getServingHostDeployKey("deployment-id");
			vi.mocked(builders.mechanizeDockerContainer).mockRejectedValue(
				new Error("service update failed"),
			);

			await run(args).catch(() => {});

			expect(hasRunningRemoteBuild(key)).toBe(false);
		});

		it("a cancel that lands during the container swap stays cancelled instead of being overwritten by done", async () => {
			const allSets: Array<Record<string, unknown>> = [];
			const doneWrites: Array<Record<string, unknown>> = [];
			vi.mocked(db.update).mockImplementation((() => {
				let values: Record<string, unknown> = {};
				const chain: any = {
					set: (next: Record<string, unknown>) => {
						values = next;
						allSets.push(next);
						return chain;
					},
					where: () => chain,
					returning: () => {
						if (values.status === "done") {
							doneWrites.push(values);
							// The conditional write matches nothing: the row is cancelled.
							return Promise.resolve([]);
						}
						return Promise.resolve([{}]);
					},
					// biome-ignore lint/suspicious/noThenProperty: drizzle's query builder is itself a thenable, so the fake standing in for it must be one too
					then: (resolve: (v: unknown) => void) => resolve([]),
				};
				return chain;
			}) as any);
			vi.spyOn(console, "error").mockImplementation(() => {});

			await run(args);

			expect(doneWrites).toHaveLength(1);
			expect(deploymentService.updateDeploymentStatus).not.toHaveBeenCalledWith(
				"deployment-id",
				"done",
			);
			expect(
				successNotifications.sendBuildSuccessNotifications,
			).not.toHaveBeenCalled();
		});

		it("a genuine pull failure is still an error", async () => {
			const failure = new Error("pull access denied");
			vi.mocked(execProcess.execAsyncRemote).mockRejectedValue(failure);

			const outcome = await run(args).catch((error) => error);

			expect(outcome).toBe(failure);
			expect(deploymentService.updateDeploymentStatus).toHaveBeenCalledWith(
				"deployment-id",
				"error",
			);
			expect(builders.mechanizeDockerContainer).not.toHaveBeenCalled();
		});

		it("never starts a pull for a deployment cancelled while it waited", async () => {
			cancelFlag("cancelled");

			const outcome = await run(args).catch((error) => error);

			expect(outcome).toMatchObject({ deploymentCancelled: true });
			expect(execProcess.execAsyncRemote).not.toHaveBeenCalled();
		});

		it("an application without a build server keeps the plain script (no pid file)", async () => {
			primeMocks(imageApp({ buildServerId: null }));
			vi.mocked(deploymentService.createDeployment).mockResolvedValue(
				onServingHost() as any,
			);

			await run(args);

			expect(execProcess.execAsyncRemote).toHaveBeenCalledWith(
				APP_SERVER,
				expect.stringContaining("/tmp/test-deployment.log"),
			);
			expect(execProcess.execAsyncCancelable).not.toHaveBeenCalled();
		});

		it("a source-built application with a build server keeps the build-server path", async () => {
			primeMocks(
				createMockApplication({
					serverId: APP_SERVER,
					buildServerId: BUILD_SERVER,
				}),
			);
			vi.mocked(deploymentService.createDeployment).mockResolvedValue({
				...createMockDeployment(),
				serverId: APP_SERVER,
				buildServerId: BUILD_SERVER,
			} as any);

			const seen: boolean[] = [];
			vi.mocked(hooks.runDeployHook).mockImplementation((async () => {
				seen.push(
					hasRunningRemoteBuild(getServingHostDeployKey("deployment-id")),
				);
			}) as any);

			await run(args);

			expect(execProcess.execAsyncRemote).toHaveBeenCalledWith(
				BUILD_SERVER,
				expect.any(String),
				undefined,
				{
					cancelable: {
						pidFile: "/etc/dokploy/logs/.build-pids/deployment-id.pid",
						deploymentId: "deployment-id",
					},
				},
			);
			expect(execProcess.execAsyncCancelable).not.toHaveBeenCalled();
			// Its row records the build server: the cancel finds it by that.
			expect(seen).toEqual([false]);
		});

		it("an application that pushes a rollback image runs on the build server, not as a serving-host pull", async () => {
			primeMocks(
				imageApp({
					rollbackActive: true,
					rollbackRegistry: { registryId: "reg-1" },
					rollbackRegistryId: "reg-1",
				}),
			);
			vi.mocked(deploymentService.createDeployment).mockResolvedValue({
				...createMockDeployment(),
				serverId: APP_SERVER,
				buildServerId: BUILD_SERVER,
			} as any);

			await run(args);

			expect(execProcess.execAsyncRemote).toHaveBeenCalledWith(
				BUILD_SERVER,
				expect.any(String),
				undefined,
				{
					cancelable: {
						pidFile: "/etc/dokploy/logs/.build-pids/deployment-id.pid",
						deploymentId: "deployment-id",
					},
				},
			);
			expect(name).toBeTruthy();
		});
	},
);
