import {
	runVaultRedeployCycle,
	VAULT_REDEPLOY_DESCRIPTION,
	VAULT_REDEPLOY_TITLE,
	type VaultRedeployDeps,
} from "@dokploy/server/services/vault-redeploy";
import { backgroundJob } from "@dokploy/server/utils/process/background";
import { scheduleJob } from "node-schedule";
import type { DeploymentJob } from "./queue-types";
import {
	getJobsByApplicationId,
	getJobsByComposeId,
	isDeployIntakeClosed,
	myQueue,
} from "./queueSetup";

/**
 * "Redeploy when a vault secret changes" (docs/vault-redeploy-on-change.md):
 * the schedule and the deploy queue behind runVaultRedeployCycle. Self-hosted
 * only (the caller starts it with the deployment worker).
 *
 * The schedule is the server-level setting DOKPLOY_VAULT_REDEPLOY_CRON (a cron
 * expression, default every 5 minutes; "off" turns the check off). A pass that
 * is still running when the next is due is skipped.
 */
export const VAULT_REDEPLOY_DEFAULT_CRON = "*/5 * * * *";
const JOB_NAME = "vault-redeploy-check";

/** A job of the service's own deploys (previews are other services). */
const isServiceDeployJob = (data: unknown) => {
	const type = (data as { applicationType?: string } | undefined)
		?.applicationType;
	return type === "application" || type === "compose";
};

export const vaultRedeployQueueDeps: VaultRedeployDeps = {
	hasDeployInFlight: async (kind, candidate) => {
		const jobs =
			kind === "application"
				? await getJobsByApplicationId(candidate.serviceId)
				: await getJobsByComposeId(candidate.serviceId);
		return jobs.some((job) => isServiceDeployJob(job.data));
	},
	enqueueRedeploy: async (kind, candidate) => {
		if (isDeployIntakeClosed()) {
			throw new Error(
				"the deploy queue is not taking jobs (Dokploy is stopping)",
			);
		}
		const common = {
			titleLog: VAULT_REDEPLOY_TITLE,
			descriptionLog: VAULT_REDEPLOY_DESCRIPTION,
			type: "deploy" as const,
			server: !!candidate.serverId,
			serverId: candidate.serverId ?? undefined,
		};
		const job: DeploymentJob =
			kind === "application"
				? {
						...common,
						applicationId: candidate.serviceId,
						applicationType: "application",
					}
				: {
						...common,
						composeId: candidate.serviceId,
						applicationType: "compose",
					};
		// Same queue and options as the Deploy button and the deploy webhook.
		await myQueue.add("deployments", job, {
			removeOnComplete: true,
			removeOnFail: true,
		});
	},
};

/** The cron the check runs on, or null when DOKPLOY_VAULT_REDEPLOY_CRON is "off". */
export const vaultRedeployCron = (
	value = process.env.DOKPLOY_VAULT_REDEPLOY_CRON,
): string | null => {
	const trimmed = value?.trim();
	if (!trimmed) return VAULT_REDEPLOY_DEFAULT_CRON;
	if (trimmed.toLowerCase() === "off") return null;
	return trimmed;
};

export const startVaultRedeployPoller = () => {
	const cron = vaultRedeployCron();
	if (!cron) {
		console.log(
			"[vault-redeploy] check is off (DOKPLOY_VAULT_REDEPLOY_CRON=off)",
		);
		return;
	}
	let running = false;
	const tick = backgroundJob("Vault redeploy check", async () => {
		if (running) return;
		running = true;
		try {
			const outcomes = await runVaultRedeployCycle(vaultRedeployQueueDeps);
			if (Object.keys(outcomes).length > 0) {
				console.log("[vault-redeploy] check done", outcomes);
			}
		} finally {
			running = false;
		}
	});
	let effective = cron;
	if (!scheduleJob(JOB_NAME, cron, tick)) {
		console.error(
			`[vault-redeploy] DOKPLOY_VAULT_REDEPLOY_CRON "${cron}" is not a valid cron expression; using "${VAULT_REDEPLOY_DEFAULT_CRON}"`,
		);
		effective = VAULT_REDEPLOY_DEFAULT_CRON;
		scheduleJob(JOB_NAME, effective, tick);
	}
	console.log(
		`[vault-redeploy] checking services with "Redeploy when a vault secret changes" on (cron ${effective})`,
	);
};
