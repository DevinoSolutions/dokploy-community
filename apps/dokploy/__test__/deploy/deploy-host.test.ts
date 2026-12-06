import {
	deploysOnServingHost,
	isPrebuiltImageApplication,
	pushesRollbackImage,
	resolveDeployHost,
} from "@dokploy/server/services/deploy-host";
import { describe, expect, it } from "vitest";

/**
 * T-25329. Which host an application deploy runs and logs on: the serving host
 * for a prebuilt image, the build server for everything else and for the two
 * things that still run on one (an enforced policy, the rollback registry push).
 */

const app = (extra: Record<string, unknown> = {}) => ({
	sourceType: "docker",
	serverId: null as string | null,
	buildServerId: "build-1" as string | null,
	rollbackActive: false,
	rollbackRegistry: null,
	...extra,
});

describe("isPrebuiltImageApplication", () => {
	it.each([
		["docker", true],
		["github-actions", true],
		["github", false],
		["gitlab", false],
		["gitea", false],
		["bitbucket", false],
		["git", false],
		["drop", false],
	])("%s -> %s", (sourceType, expected) => {
		expect(isPrebuiltImageApplication({ sourceType })).toBe(expected);
	});
});

describe("pushesRollbackImage", () => {
	it.each([
		[
			"active with a linked registry",
			{ rollbackActive: true, rollbackRegistry: {} },
			true,
		],
		[
			"active with only the registry id",
			{ rollbackActive: true, rollbackRegistryId: "r" },
			true,
		],
		[
			"active, no registry",
			{ rollbackActive: true, rollbackRegistry: null },
			false,
		],
		[
			"inactive with a registry",
			{ rollbackActive: false, rollbackRegistry: {} },
			false,
		],
		["unknown flags", {}, false],
		["a null flag", { rollbackActive: null, rollbackRegistry: {} }, false],
	])("%s -> %s", (_name, fields, expected) => {
		expect(pushesRollbackImage(fields)).toBe(expected);
	});
});

describe("resolveDeployHost", () => {
	it("serves a prebuilt image on the Dokploy host", () => {
		expect(resolveDeployHost(app())).toBeNull();
		expect(deploysOnServingHost(app())).toBe(true);
	});

	it("serves a prebuilt image on its own server", () => {
		expect(resolveDeployHost(app({ serverId: "srv-1" }))).toBe("srv-1");
	});

	it("reads a GitHub Actions service as a prebuilt image", () => {
		expect(resolveDeployHost(app({ sourceType: "github-actions" }))).toBeNull();
	});

	it("an unenforced plan changes nothing", () => {
		expect(resolveDeployHost(app(), { buildServerId: null })).toBeNull();
	});

	it("uses the build server an enforced policy names", () => {
		expect(resolveDeployHost(app(), { buildServerId: "policy-build" })).toBe(
			"policy-build",
		);
		expect(deploysOnServingHost(app(), { buildServerId: "policy-build" })).toBe(
			false,
		);
	});

	it("uses the application's build server while the rollback push is active", () => {
		const active = app({ rollbackActive: true, rollbackRegistry: {} });
		expect(resolveDeployHost(active)).toBe("build-1");
		expect(deploysOnServingHost(active)).toBe(false);
	});

	it("keeps the build server when only the rollback registry id is known", () => {
		const active = app({
			rollbackActive: true,
			rollbackRegistry: undefined,
			rollbackRegistryId: "reg-1",
		});
		expect(resolveDeployHost(active)).toBe("build-1");
	});

	it("keeps build server, then serving host, for a source that builds", () => {
		expect(resolveDeployHost(app({ sourceType: "github" }))).toBe("build-1");
		expect(
			resolveDeployHost(
				app({ sourceType: "git", buildServerId: null, serverId: "srv-1" }),
			),
		).toBe("srv-1");
		expect(
			resolveDeployHost(
				app({ sourceType: "git", buildServerId: null, serverId: null }),
			),
		).toBeNull();
		expect(
			resolveDeployHost(app({ sourceType: "git" }), {
				buildServerId: "policy-build",
			}),
		).toBe("policy-build");
	});

	it("is the serving host for a prebuilt image that has no build server at all", () => {
		expect(
			resolveDeployHost(app({ buildServerId: null, serverId: "srv-1" })),
		).toBe("srv-1");
	});
});
