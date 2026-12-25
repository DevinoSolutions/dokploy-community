import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.fn();

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			vaultProvider: {
				findMany: (...args: unknown[]) => findMany(...args),
			},
		},
	},
}));

import type { VaultRedeployStateRow } from "@dokploy/server/db/schema";
import {
	checkServiceVaultRedeploy,
	noteDeployVaultFingerprint,
	promoteVaultFingerprint,
	type VaultRedeployCandidate,
	type VaultRedeployDeps,
	type VaultRedeployServiceKind,
	type VaultRedeployServiceNow,
	type VaultRedeployStateValues,
	type VaultRedeployStore,
} from "@dokploy/server/services/vault-redeploy";
import {
	collectServiceVaultRefs,
	decideVaultRedeploy,
	vaultFingerprint,
	vaultRefsDigest,
} from "@dokploy/server/utils/vault/fingerprint";

/**
 * "Redeploy when a vault secret changes" (docs/vault-redeploy-on-change.md):
 * the fingerprint, and the two rules of the periodic check: never deploy on a
 * resolution error, and never queue twice for the same values.
 */

const sha256 = (text: string) =>
	createHash("sha256").update(text, "utf8").digest("hex");

const mockFetch = vi.fn();
global.fetch = mockFetch as typeof fetch;

/** A HashiCorp KV v2 answer, like OpenBao/Vault returns it. */
const kvResponse = (data: Record<string, string>) =>
	({
		ok: true,
		status: 200,
		json: async () => ({ data: { data } }),
	}) as Response;

const failingResponse = (status: number) =>
	({ ok: false, status, json: async () => ({}) }) as Response;

const hashicorpProvider = {
	name: "resync",
	providerType: "hashicorp",
	config: {
		providerType: "hashicorp",
		url: "http://openbao:8200",
		token: "test-token",
		mount: "secret",
	},
	assignments: [{ projectId: "proj-1", environmentIds: [] }],
};

const entity = (
	env: string,
	overrides: Partial<VaultRedeployCandidate> = {},
): VaultRedeployCandidate => ({
	serviceId: "app-1",
	appName: "oauth-app",
	serverId: null,
	status: "done",
	env,
	buildArgs: null,
	buildSecrets: null,
	environment: {
		environmentId: "env-1",
		env: null,
		project: { projectId: "proj-1", env: null, organizationId: "org-1" },
	},
	...overrides,
});

/** In-memory bookkeeping with the same merge-on-upsert behaviour as the table. */
const memoryStore = () => {
	const rows = new Map<string, Partial<VaultRedeployStateRow>>();
	const store: VaultRedeployStore = {
		find: async (kind, serviceId) =>
			rows.get(`${kind}:${serviceId}`) as VaultRedeployStateRow | undefined,
		upsert: async (
			kind: VaultRedeployServiceKind,
			serviceId: string,
			values: VaultRedeployStateValues,
		) => {
			const key = `${kind}:${serviceId}`;
			rows.set(key, { ...(rows.get(key) ?? {}), ...values });
		},
		promote: async (deploymentId, at) => {
			for (const [key, row] of rows) {
				if (row.pendingDeploymentId !== deploymentId) continue;
				rows.set(key, {
					...row,
					appliedFingerprint: row.pendingFingerprint ?? null,
					appliedRefsDigest: row.pendingRefsDigest ?? null,
					appliedAt: at,
					pendingFingerprint: null,
					pendingRefsDigest: null,
					pendingDeploymentId: null,
					queuedFingerprint: null,
					queuedAt: null,
				});
			}
		},
	};
	return { store, rows, row: () => rows.get("application:app-1") };
};

const ENV =
	"GOOGLE_CLIENT_ID=${{vault.resync.oauth:GOOGLE_CLIENT_ID}}\nGOOGLE_CLIENT_SECRET=${{vault.resync.oauth:GOOGLE_CLIENT_SECRET}}\nPORT=8080";

beforeEach(() => {
	findMany.mockReset();
	findMany.mockResolvedValue([hashicorpProvider]);
	mockFetch.mockReset();
});

describe("vault fingerprint", () => {
	const refs = [
		{ provider: "resync", ref: "oauth:GOOGLE_CLIENT_SECRET" },
		{ provider: "resync", ref: "oauth:GOOGLE_CLIENT_ID" },
		{ provider: "other", ref: "db:PASSWORD" },
	];
	const values: Record<string, string> = {
		"resync oauth:GOOGLE_CLIENT_SECRET": "s3cret-value-1",
		"resync oauth:GOOGLE_CLIENT_ID": "client-id",
		"other db:PASSWORD": "pw",
	};
	const readValue = (ref: { provider: string; ref: string }) =>
		values[`${ref.provider} ${ref.ref}`] as string;

	it("does not depend on the order or on duplicate references", () => {
		const reordered = [refs[2], refs[0], refs[1], refs[0]] as typeof refs;
		expect(vaultFingerprint(reordered, readValue)).toBe(
			vaultFingerprint(refs, readValue),
		);
	});

	it("changes when one value changes", () => {
		const before = vaultFingerprint(refs, readValue);
		const after = vaultFingerprint(refs, (ref) =>
			ref.ref === "db:PASSWORD" ? "pw2" : readValue(ref),
		);
		expect(after).not.toBe(before);
	});

	it("changes when a reference is added or removed", () => {
		const all = vaultFingerprint(refs, readValue);
		expect(vaultFingerprint(refs.slice(0, 2), readValue)).not.toBe(all);
	});

	it("is one 64-hex digest that is neither a value nor a per-value hash", () => {
		const fingerprint = vaultFingerprint(refs, readValue);
		expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
		for (const value of Object.values(values)) {
			expect(fingerprint).not.toContain(value);
			expect(fingerprint).not.toBe(sha256(value));
		}
	});

	it("is the same when env text that is not a vault reference changes", () => {
		const fingerprintOf = (env: string) => {
			const { reaching } = collectServiceVaultRefs(entity(env));
			return vaultFingerprint(reaching, () => "same-value");
		};
		expect(fingerprintOf(`${ENV}\nLOG_LEVEL=debug`)).toBe(fingerprintOf(ENV));
		expect(fingerprintOf(ENV.replace("PORT=8080", "PORT=9090"))).toBe(
			fingerprintOf(ENV),
		);
	});

	it("names the references only in the refs digest, not their values", () => {
		expect(vaultRefsDigest(refs)).toBe(vaultRefsDigest([...refs].reverse()));
		expect(vaultRefsDigest(refs)).not.toBe(vaultRefsDigest(refs.slice(1)));
	});
});

describe("references that reach a service", () => {
	it("counts a shared env reference only when the service uses that line", () => {
		const shared = entity("API=${{project.USED}}", {
			environment: {
				environmentId: "env-1",
				env: "STAGE_TOKEN=${{vault.resync.stage:TOKEN}}",
				project: {
					projectId: "proj-1",
					env: "USED=${{vault.resync.shared:USED}}\nUNUSED=${{vault.resync.shared:UNUSED}}",
					organizationId: "org-1",
				},
			},
		});
		const { reaching, resolved } = collectServiceVaultRefs(shared);
		expect(reaching).toEqual([{ provider: "resync", ref: "shared:USED" }]);
		// A deploy resolves every shared line, so the check does too.
		expect(resolved).toHaveLength(3);
	});

	it("includes build args and build secrets", () => {
		const { reaching } = collectServiceVaultRefs(
			entity("", {
				buildArgs: "NPM_TOKEN=${{vault.resync.ci:NPM_TOKEN}}",
				buildSecrets: "SENTRY=${{vault.resync.ci:SENTRY}}",
			}),
		);
		expect(reaching.map((r) => r.ref)).toEqual(["ci:NPM_TOKEN", "ci:SENTRY"]);
	});
});

describe("decideVaultRedeploy", () => {
	const current = { fingerprint: "f2", refsDigest: "r1" };
	it.each([
		[null, "baseline"],
		[
			{
				appliedFingerprint: "f2",
				appliedRefsDigest: "r1",
				queuedFingerprint: null,
			},
			"unchanged",
		],
		[
			{
				appliedFingerprint: "f1",
				appliedRefsDigest: "r0",
				queuedFingerprint: null,
			},
			"refs-changed",
		],
		[
			{
				appliedFingerprint: "f1",
				appliedRefsDigest: "r1",
				queuedFingerprint: "f2",
			},
			"already-queued",
		],
		[
			{
				appliedFingerprint: "f1",
				appliedRefsDigest: "r1",
				queuedFingerprint: "f0",
			},
			"deploy",
		],
		[
			{
				appliedFingerprint: "f1",
				appliedRefsDigest: "r1",
				queuedFingerprint: null,
			},
			"deploy",
		],
	] as const)("%o -> %s", (state, expected) => {
		expect(decideVaultRedeploy(state, current)).toBe(expected);
	});
});

describe("checkServiceVaultRedeploy", () => {
	let secret = "rotated-0";
	const answer = () =>
		kvResponse({ GOOGLE_CLIENT_ID: "client-id", GOOGLE_CLIENT_SECRET: secret });

	const setup = (overrides: Partial<VaultRedeployDeps> = {}) => {
		const memory = memoryStore();
		const enqueueRedeploy = vi.fn(async () => {});
		const hasDeployInFlight = vi.fn(async () => false);
		const readServiceNow = vi.fn(
			async (): Promise<VaultRedeployServiceNow | undefined> => ({
				status: "done",
				vaultRedeployOnChange: true,
			}),
		);
		const deps: VaultRedeployDeps = {
			enqueueRedeploy,
			hasDeployInFlight,
			readServiceNow,
			store: memory.store,
			...overrides,
		};
		const check = (candidate = entity(ENV)) =>
			checkServiceVaultRedeploy("application", candidate, deps);
		return {
			...memory,
			enqueueRedeploy,
			hasDeployInFlight,
			readServiceNow,
			deps,
			check,
		};
	};

	beforeEach(() => {
		secret = "rotated-0";
		mockFetch.mockImplementation(async () => answer());
	});

	it("takes a baseline first and never deploys for it", async () => {
		const { check, enqueueRedeploy, row } = setup();
		expect(await check()).toBe("baseline");
		expect(enqueueRedeploy).not.toHaveBeenCalled();
		expect(row()?.appliedFingerprint).toMatch(/^[0-9a-f]{64}$/);
	});

	it("does nothing over many checks while the values stay the same", async () => {
		const { check, enqueueRedeploy } = setup();
		await check();
		for (let i = 0; i < 5; i++) expect(await check()).toBe("unchanged");
		expect(enqueueRedeploy).not.toHaveBeenCalled();
		// One provider read per check: both refs share one KV path.
		expect(mockFetch).toHaveBeenCalledTimes(6);
	});

	it("queues one redeploy when a value changes, and only once for those values", async () => {
		const { check, enqueueRedeploy, row } = setup();
		await check();
		secret = "rotated-1";
		expect(await check()).toBe("queued");
		expect(enqueueRedeploy).toHaveBeenCalledTimes(1);
		// The redeploy failed (nothing recorded it as running): never re-queued.
		for (let i = 0; i < 5; i++) expect(await check()).toBe("already-queued");
		expect(enqueueRedeploy).toHaveBeenCalledTimes(1);
		// A further change is a new fingerprint: queued once more.
		secret = "rotated-2";
		expect(await check()).toBe("queued");
		expect(enqueueRedeploy).toHaveBeenCalledTimes(2);
		expect(row()?.queuedAt).toBeInstanceOf(Date);
	});

	it("queues again for the same values once they went back to the running ones", async () => {
		const { check, enqueueRedeploy } = setup();
		await check();
		secret = "rotated-1";
		await check(); // queued, and say the redeploy failed
		secret = "rotated-0";
		expect(await check()).toBe("unchanged");
		secret = "rotated-1";
		expect(await check()).toBe("queued");
		expect(enqueueRedeploy).toHaveBeenCalledTimes(2);
	});

	it.each([
		[
			"the provider is down",
			() => Promise.reject(new TypeError("fetch failed")),
		],
		["the token is revoked", () => Promise.resolve(failingResponse(403))],
		["the secret is gone", () => Promise.resolve(failingResponse(404))],
	])(
		"never deploys when %s, and keeps the error for the operator",
		async (_, fail) => {
			const { check, enqueueRedeploy, row } = setup();
			await check();
			const applied = row()?.appliedFingerprint;
			secret = "rotated-1";
			mockFetch.mockImplementation(fail);
			for (let i = 0; i < 3; i++) expect(await check()).toBe("error");
			expect(enqueueRedeploy).not.toHaveBeenCalled();
			expect(row()?.appliedFingerprint).toBe(applied);
			expect(row()?.lastCheckError).toEqual(expect.any(String));
			expect(row()?.lastCheckError).not.toContain("rotated");
			expect(row()?.lastCheckErrorAt).toBeInstanceOf(Date);
			// The provider is back: the change is applied, and the error clears.
			mockFetch.mockImplementation(async () => answer());
			expect(await check()).toBe("queued");
			expect(enqueueRedeploy).toHaveBeenCalledTimes(1);
			expect(row()?.lastCheckError).toBeNull();
		},
	);

	it("asks a Resync that is away once per check, without the minute a deploy waits", async () => {
		findMany.mockResolvedValue([
			{
				name: "resync",
				providerType: "resync",
				config: {
					providerType: "resync",
					url: "http://openbao:8200",
					organizationId: "k3v9w2m8q1x7",
					projectId: "p4n6t0c2z8r5",
					token: "test-token",
				},
				assignments: [{ projectId: "proj-1", environmentIds: [] }],
			},
		]);
		mockFetch.mockImplementation(async () => failingResponse(502));
		const { check, enqueueRedeploy, row } = setup();

		expect(await check(entity("KEY=${{vault.resync.prod:KEY}}"))).toBe("error");

		expect(mockFetch).toHaveBeenCalledTimes(1);
		expect(enqueueRedeploy).not.toHaveBeenCalled();
		expect(row()?.lastCheckError).toContain("status 502");
	});

	it("never deploys when a provider is not assigned to the project any more", async () => {
		const { check, enqueueRedeploy } = setup();
		await check();
		secret = "rotated-1";
		findMany.mockResolvedValue([
			{
				...hashicorpProvider,
				assignments: [{ projectId: "other", environmentIds: [] }],
			},
		]);
		expect(await check()).toBe("error");
		expect(enqueueRedeploy).not.toHaveBeenCalled();
	});

	it("waits while a deploy of the service is waiting or running, without reading the vault", async () => {
		const { check, enqueueRedeploy, hasDeployInFlight } = setup();
		await check();
		secret = "rotated-1";
		mockFetch.mockClear();
		hasDeployInFlight.mockResolvedValue(true);
		expect(await check()).toBe("busy");
		expect(await check(entity(ENV, { status: "running" }))).toBe("busy");
		expect(mockFetch).not.toHaveBeenCalled();
		expect(enqueueRedeploy).not.toHaveBeenCalled();
	});

	it("never starts a service that is not deployed or was stopped", async () => {
		const { check, enqueueRedeploy } = setup();
		expect(await check(entity(ENV, { status: "idle" }))).toBe("not-deployed");
		expect(enqueueRedeploy).not.toHaveBeenCalled();
		expect(mockFetch).not.toHaveBeenCalled();
	});

	it.each([
		[
			"stopped (idle)",
			{ status: "idle", vaultRedeployOnChange: true },
			"not-deployed",
		],
		[
			"deploying (running)",
			{ status: "running", vaultRedeployOnChange: true },
			"busy",
		],
		[
			"switched off",
			{ status: "done", vaultRedeployOnChange: false },
			"switched-off",
		],
		["deleted", undefined, "switched-off"],
	] as const)(
		"never queues for a service %s after the pass took its snapshot",
		async (_, now, expected) => {
			let current: VaultRedeployServiceNow | undefined = {
				status: "done",
				vaultRedeployOnChange: true,
			};
			const { check, enqueueRedeploy, readServiceNow, row } = setup();
			readServiceNow.mockImplementation(async () => current);
			await check();
			const before = { ...row() };
			secret = "rotated-1";
			// The candidate still says "done" with the setting on; the change lands
			// while the check waits on the provider, between the snapshot and the
			// decision.
			const candidate = entity(ENV);
			mockFetch.mockImplementation(async () => {
				current = now;
				return answer();
			});
			expect(await check(candidate)).toBe(expected);
			expect(candidate.status).toBe("done");
			expect(readServiceNow).toHaveBeenLastCalledWith("application", "app-1");
			expect(enqueueRedeploy).not.toHaveBeenCalled();
			expect(row()?.queuedFingerprint ?? null).toBeNull();
			if (expected === "switched-off") expect(row()).toEqual(before);
		},
	);

	it("queues once the service is back to deployed after being stopped mid-pass", async () => {
		let current: VaultRedeployServiceNow = {
			status: "idle",
			vaultRedeployOnChange: true,
		};
		const { check, enqueueRedeploy, readServiceNow } = setup();
		readServiceNow.mockImplementation(async () => current);
		await check();
		secret = "rotated-1";
		expect(await check()).toBe("not-deployed");
		current = { status: "done", vaultRedeployOnChange: true };
		expect(await check()).toBe("queued");
		expect(enqueueRedeploy).toHaveBeenCalledTimes(1);
	});

	it("does not deploy an env edit that names other references (it waits for a deploy)", async () => {
		const { check, enqueueRedeploy } = setup();
		await check();
		const edited = `${ENV}\nEXTRA=\${{vault.resync.oauth:GOOGLE_CLIENT_ID}}-x\nNEW=\${{vault.resync.extra:NEW}}`;
		mockFetch.mockImplementation(async (url: string) =>
			url.includes("/extra") ? kvResponse({ NEW: "n" }) : answer(),
		);
		expect(await check(entity(edited))).toBe("refs-changed");
		expect(enqueueRedeploy).not.toHaveBeenCalled();
	});

	it("takes the queued mark back when the queue refuses the job, so a later check retries", async () => {
		const enqueueRedeploy = vi
			.fn()
			.mockRejectedValueOnce(new Error("queue closed"))
			.mockResolvedValue(undefined);
		const { check, row } = setup({ enqueueRedeploy });
		await check();
		secret = "rotated-1";
		await expect(check()).rejects.toThrow("queue closed");
		expect(row()?.queuedFingerprint).toBeNull();
		expect(row()?.lastCheckError).toContain("Could not queue the redeploy");
		expect(await check()).toBe("queued");
		expect(enqueueRedeploy).toHaveBeenCalledTimes(2);
	});

	it("says so when the service has no vault reference", async () => {
		const { check } = setup();
		expect(await check(entity("PORT=8080"))).toBe("no-references");
		expect(mockFetch).not.toHaveBeenCalled();
	});
});

describe("deploy hooks and the check together", () => {
	let secret = "A";
	beforeEach(() => {
		secret = "A";
		mockFetch.mockImplementation(async () =>
			kvResponse({
				GOOGLE_CLIENT_ID: "client-id",
				GOOGLE_CLIENT_SECRET: secret,
			}),
		);
	});

	it("never deploys a reference added back without a deploy after a deploy that ran without it", async () => {
		const { store, row } = memoryStore();
		const enqueueRedeploy = vi.fn(async () => {});
		const deps: VaultRedeployDeps = {
			enqueueRedeploy,
			hasDeployInFlight: async () => false,
			readServiceNow: async () => ({
				status: "done",
				vaultRedeployOnChange: true,
			}),
			store,
		};
		const deploy = async (env: string, deploymentId: string) => {
			await noteDeployVaultFingerprint(
				"application",
				{ ...entity(env), vaultRedeployOnChange: true },
				"app-1",
				deploymentId,
				store,
			);
			await promoteVaultFingerprint(deploymentId, store);
		};
		const check = (env: string) =>
			checkServiceVaultRedeploy("application", entity(env), deps);

		// The service runs with its references at value A.
		await deploy(ENV, "dep-1");
		expect(await check(ENV)).toBe("unchanged");
		const withRefs = row()?.appliedFingerprint;

		// The references are removed from the env and the service is deployed:
		// it now runs without any vault value, and that replaces the old state.
		await deploy("PORT=8080", "dep-2");
		expect(row()?.appliedFingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(row()?.appliedFingerprint).not.toBe(withRefs);
		expect(row()?.pendingDeploymentId).toBeNull();
		expect(await check("PORT=8080")).toBe("no-references");

		// Added back in the panel but not deployed, then the value changes: an
		// env edit waiting for a deploy, never a rotation to redeploy.
		secret = "B";
		expect(await check(ENV)).toBe("refs-changed");
		expect(enqueueRedeploy).not.toHaveBeenCalled();

		// Deploying the edit makes it the running state again; a later rotation
		// then redeploys as usual.
		await deploy(ENV, "dep-3");
		expect(await check(ENV)).toBe("unchanged");
		secret = "C";
		expect(await check(ENV)).toBe("queued");
		expect(enqueueRedeploy).toHaveBeenCalledTimes(1);
	});
});

describe("noteDeployVaultFingerprint (deploy hook)", () => {
	it("records the pending fingerprint of a deploy when the setting is on", async () => {
		mockFetch.mockImplementation(async () =>
			kvResponse({ GOOGLE_CLIENT_ID: "a", GOOGLE_CLIENT_SECRET: "b" }),
		);
		const { store, row } = memoryStore();
		await noteDeployVaultFingerprint(
			"application",
			{ ...entity(ENV), vaultRedeployOnChange: true },
			"app-1",
			"dep-1",
			store,
		);
		expect(row()?.pendingDeploymentId).toBe("dep-1");
		expect(row()?.pendingFingerprint).toMatch(/^[0-9a-f]{64}$/);
	});

	it("records an empty pending state, without reading the vault, for a deploy with no reference", async () => {
		const { store, row } = memoryStore();
		await noteDeployVaultFingerprint(
			"application",
			{ ...entity("PORT=8080"), vaultRedeployOnChange: true },
			"app-1",
			"dep-1",
			store,
		);
		expect(row()?.pendingDeploymentId).toBe("dep-1");
		expect(row()?.pendingFingerprint).toBe(vaultFingerprint([], () => ""));
		expect(row()?.pendingRefsDigest).toBe(vaultRefsDigest([]));
		expect(mockFetch).not.toHaveBeenCalled();
	});

	it("does nothing (and reads no vault) when the setting is off", async () => {
		const { store, rows } = memoryStore();
		await noteDeployVaultFingerprint(
			"application",
			{ ...entity(ENV), vaultRedeployOnChange: false },
			"app-1",
			"dep-1",
			store,
		);
		expect(rows.size).toBe(0);
		expect(mockFetch).not.toHaveBeenCalled();
	});

	it("never throws into the deploy when the vault cannot be read", async () => {
		mockFetch.mockRejectedValue(new TypeError("fetch failed"));
		const { store, rows } = memoryStore();
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(
			noteDeployVaultFingerprint(
				"application",
				{ ...entity(ENV), vaultRedeployOnChange: true },
				"app-1",
				"dep-1",
				store,
			),
		).resolves.toBeUndefined();
		expect(rows.size).toBe(0);
		expect(error).toHaveBeenCalled();
		error.mockRestore();
	});
});
