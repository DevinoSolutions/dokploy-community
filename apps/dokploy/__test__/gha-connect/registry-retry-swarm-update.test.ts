import { isRegistryAccessError } from "@dokploy/server/services/gha-connect/registry-retry";
import { waitForSwarmServiceUpdate } from "@dokploy/server/utils/docker/swarm-update";
import { describe, expect, it, vi } from "vitest";

type DockerClient = Parameters<typeof waitForSwarmServiceUpdate>[0];
type DockerService = Parameters<typeof waitForSwarmServiceUpdate>[1];

/**
 * The error text of a swarm update that paused on a failed task, built by the
 * real update path (upstream v0.31.8): "Swarm service update paused: ...
 * Latest task failure: <task Err>", with no "Container did not stay running"
 * wrapper and no "Task rejected:" prefix. The GHA pull retry reads this text.
 */
const pausedUpdateError = async (taskStatus: Record<string, unknown>) => {
	const service = {
		id: "app-1",
		inspect: vi.fn(async () => ({
			Version: { Index: 12 },
			Spec: { TaskTemplate: { ForceUpdate: 4 } },
			UpdateStatus: {
				State: "paused",
				Message:
					"update paused due to failure or early termination of task x1y2z3",
				StartedAt: "operation-1",
			},
		})),
	} as unknown as DockerService;
	const docker = {
		listTasks: vi.fn(async () => [
			{ Version: { Index: 20 }, Spec: { ForceUpdate: 4 }, Status: taskStatus },
		]),
	} as unknown as DockerClient;
	const error = await waitForSwarmServiceUpdate(docker, service, {
		expectedForceUpdate: 4,
		previousVersion: 10,
		timeoutMs: 1_000,
	}).catch((caught: unknown) => caught);
	if (!(error instanceof Error)) throw new Error("the update did not fail");
	return error.message;
};

const MANIFEST = `https://ghcr.io/v2/devinosolutions/voicelabs/landing/manifests/sha256:${"a".repeat(64)}`;

describe("a paused swarm update is still classified for the GHA pull retry", () => {
	it.each([
		["denied", `Get "${MANIFEST}": denied: denied`],
		[
			"unauthorized",
			`Head "${MANIFEST}": unauthorized: authentication required`,
		],
		[
			"manifest unknown",
			`Get "${MANIFEST}": manifest unknown: manifest unknown`,
		],
	])("counts a rejected task the registry refused (%s)", async (_, err) => {
		const message = await pausedUpdateError({ State: "rejected", Err: err });
		expect(message).toBe(
			`Swarm service update paused: update paused due to failure or early termination of task x1y2z3. Latest task failure: ${err}`,
		);
		expect(isRegistryAccessError(message)).toBe(true);
	});

	it("does not count a task whose container failed", async () => {
		const message = await pausedUpdateError({
			State: "failed",
			Err: "task: non-zero exit (1)",
			ContainerStatus: { ExitCode: 1 },
		});
		expect(message).toContain(
			"Latest task failure: task: non-zero exit (1), exit code 1",
		);
		expect(isRegistryAccessError(message)).toBe(false);
	});
});
