import { beforeEach, describe, expect, it, vi } from "vitest";

const queue = vi.hoisted(() => ({
	add: vi.fn(async () => ({ id: "job-1" })),
	jobs: [] as { data: Record<string, unknown> }[],
	intakeClosed: false,
}));

vi.mock("../../server/queues/queueSetup", () => ({
	myQueue: { add: queue.add },
	isDeployIntakeClosed: () => queue.intakeClosed,
	getJobsByApplicationId: async (id: string) =>
		queue.jobs.filter((job) => job.data.applicationId === id),
	getJobsByComposeId: async (id: string) =>
		queue.jobs.filter((job) => job.data.composeId === id),
}));

import type { VaultRedeployCandidate } from "@dokploy/server/services/vault-redeploy";
import {
	VAULT_REDEPLOY_DEFAULT_CRON,
	vaultRedeployCron,
	vaultRedeployQueueDeps,
} from "../../server/queues/vault-redeploy-poller";

const candidate = (
	serviceId: string,
	serverId: string | null = null,
): VaultRedeployCandidate => ({
	serviceId,
	appName: "svc",
	serverId,
	status: "done",
	env: "",
	environment: {
		environmentId: "env-1",
		env: null,
		project: { projectId: "proj-1", env: null, organizationId: "org-1" },
	},
});

beforeEach(() => {
	queue.add.mockClear();
	queue.jobs = [];
	queue.intakeClosed = false;
});

describe("vault redeploy poller", () => {
	it("queues a normal deploy titled for the vault change, like the Deploy button", async () => {
		await vaultRedeployQueueDeps.enqueueRedeploy(
			"application",
			candidate("app-1", "srv-1"),
		);
		expect(queue.add).toHaveBeenCalledWith(
			"deployments",
			expect.objectContaining({
				applicationId: "app-1",
				applicationType: "application",
				type: "deploy",
				titleLog: "Vault secret changed",
				server: true,
				serverId: "srv-1",
			}),
			{ removeOnComplete: true, removeOnFail: true },
		);
		await vaultRedeployQueueDeps.enqueueRedeploy("compose", candidate("cmp-1"));
		expect(queue.add).toHaveBeenLastCalledWith(
			"deployments",
			expect.objectContaining({
				composeId: "cmp-1",
				applicationType: "compose",
				type: "deploy",
				titleLog: "Vault secret changed",
				server: false,
			}),
			{ removeOnComplete: true, removeOnFail: true },
		);
	});

	it("refuses to queue while Dokploy is shutting down", async () => {
		queue.intakeClosed = true;
		await expect(
			vaultRedeployQueueDeps.enqueueRedeploy("application", candidate("app-1")),
		).rejects.toThrow("not taking jobs");
		expect(queue.add).not.toHaveBeenCalled();
	});

	it("sees the service's own waiting or running deploys, not its previews", async () => {
		queue.jobs = [
			{
				data: {
					applicationId: "app-1",
					applicationType: "application-preview",
				},
			},
		];
		expect(
			await vaultRedeployQueueDeps.hasDeployInFlight(
				"application",
				candidate("app-1"),
			),
		).toBe(false);
		queue.jobs.push({
			data: { applicationId: "app-1", applicationType: "application" },
		});
		expect(
			await vaultRedeployQueueDeps.hasDeployInFlight(
				"application",
				candidate("app-1"),
			),
		).toBe(true);
	});

	it("reads its schedule from DOKPLOY_VAULT_REDEPLOY_CRON", () => {
		expect(vaultRedeployCron(undefined)).toBe(VAULT_REDEPLOY_DEFAULT_CRON);
		expect(vaultRedeployCron("  ")).toBe(VAULT_REDEPLOY_DEFAULT_CRON);
		expect(vaultRedeployCron("*/1 * * * *")).toBe("*/1 * * * *");
		expect(vaultRedeployCron("off")).toBeNull();
		expect(vaultRedeployCron("OFF")).toBeNull();
	});
});
