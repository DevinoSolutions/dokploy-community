import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.fn();
const findFirst = vi.fn();
const projectsFindMany = vi.fn();
const inserted: Record<string, unknown>[] = [];
const updates: Record<string, unknown>[] = [];

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			vaultProvider: {
				findMany: (...args: unknown[]) => findMany(...args),
				findFirst: (...args: unknown[]) => findFirst(...args),
			},
			projects: {
				findMany: (...args: unknown[]) => projectsFindMany(...args),
			},
		},
		insert: () => ({
			values: (row: Record<string, unknown>) => {
				inserted.push(row);
				return {
					returning: async () => [{ vaultProviderId: "vp-1", ...row }],
				};
			},
		}),
		update: () => ({
			set: (row: Record<string, unknown>) => {
				updates.push(row);
				return {
					where: () => ({
						returning: async () => [{ vaultProviderId: "vp-1", ...row }],
						// biome-ignore lint/suspicious/noThenProperty: drizzle's update builder is awaited directly (2026-12-08)
						then: (resolve: (v: unknown) => unknown) => resolve(undefined),
					}),
				};
			},
		}),
	},
}));

import { resyncVaultConfigSchema } from "@dokploy/server/db/schema";
import { isEncrypted } from "@dokploy/server/lib/encryption";
import {
	createVaultProvider,
	maskVaultProviderConfig,
	sealVaultProviderConfig,
	updateVaultProvider,
} from "@dokploy/server/services/vault-provider";
import { resolveVaultReferences } from "@dokploy/server/utils/vault";
import { describeCredentialExpiry } from "@dokploy/server/utils/vault/credential-expiry";
import {
	checkResyncServerToken,
	resyncClient,
} from "@dokploy/server/utils/vault/resync";
import {
	normalizeResyncId,
	parseResyncReference,
} from "@dokploy/server/utils/vault/resync-reference";

const mockFetch = vi.fn();
global.fetch = mockFetch as typeof fetch;

const jsonResponse = (body: unknown, ok = true, status = 200) =>
	({
		ok,
		status,
		json: async () => body,
		text: async () => JSON.stringify(body),
	}) as Response;

beforeEach(() => {
	findMany.mockReset();
	findFirst.mockReset();
	projectsFindMany.mockReset();
	projectsFindMany.mockResolvedValue([]);
	mockFetch.mockReset();
	inserted.length = 0;
	updates.length = 0;
});

const TOKEN = "s.resync-server-token-do-not-print";

const config = {
	providerType: "resync" as const,
	url: "https://engine.resyncsecrets.com",
	organizationId: "k3v9w2m8q1x7",
	projectId: "p4n6t0c2z8r5",
	token: TOKEN,
};

// The config as the fork stores it: the token sealed (services/vault-provider.ts).
const seal = (c: typeof config) => sealVaultProviderConfig(c) as typeof config;

const SERVER_POLICY = "p-p4n6t0c2z8r5-prod-m";
const EXPIRES = "2026-12-31T12:00:00Z";

// What OpenBao answers to lookup-self for a token control minted from m-<server>.
const lookupSelf = (data: Record<string, unknown> = {}) => ({
	data: {
		policies: [SERVER_POLICY],
		namespace_path: "o-k3v9w2m8q1x7/",
		expire_time: EXPIRES,
		...data,
	},
});

// A fake engine: lookup-self answers `self`, a KV read answers its entry from
// `reads` (a number is an error status, a missing entry is 404).
const engine = (
	reads: Record<string, Record<string, string> | number> = {},
	self: unknown = lookupSelf(),
) =>
	mockFetch.mockImplementation(async (url: string) => {
		if (url.endsWith("/v1/auth/token/lookup-self")) {
			return jsonResponse(self);
		}
		const read = reads[url.split("/data/")[1] ?? ""];
		if (typeof read === "number") {
			return jsonResponse({ errors: [] }, false, read);
		}
		if (!read) {
			return jsonResponse({ errors: [] }, false, 404);
		}
		return jsonResponse({ data: { data: read } });
	});

const requestedUrls = () => mockFetch.mock.calls.map(([url]) => url as string);
const requestedUrl = (call = 0) => mockFetch.mock.calls[call]?.[0] as string;
const requestedHeaders = (call = 0) =>
	(mockFetch.mock.calls[call]?.[1] as RequestInit).headers as Record<
		string,
		string
	>;

const errorOf = async (promise: Promise<unknown>) => {
	try {
		await promise;
	} catch (error) {
		return error as Error;
	}
	throw new Error("expected the promise to reject");
};

describe("resync reference parsing", () => {
	it("reads <env>:KEY from the app entry, the one Resync writes by default", () => {
		expect(parseResyncReference("prod:DATABASE_URL")).toEqual({
			env: "prod",
			entry: "app",
			key: "DATABASE_URL",
			path: "prod/app",
		});
	});

	it("reads <env>/<entry>:KEY from that entry", () => {
		expect(parseResyncReference("prod/postify:GOOGLE_CLIENT_SECRET")).toEqual({
			env: "prod",
			entry: "postify",
			key: "GOOGLE_CLIENT_SECRET",
			path: "prod/postify",
		});
	});

	it.each([
		["prod", "missing the :KEY part"],
		[":KEY", "missing the :KEY part"],
		["prod:", "is not a valid key"],
		["prod:1KEY", "is not a valid key"],
		["prod:MY KEY", "is not a valid key"],
		["Prod:KEY", "is not a valid environment"],
		["pr:KEY", "is not a valid environment"],
		["prod-eu:KEY", "is not a valid environment"],
		["../prod:KEY", "is not a valid environment"],
		["prod/:KEY", "is not a valid entry"],
		["prod/..:KEY", "is not a valid entry"],
		["prod/ap*:KEY", "is not a valid entry"],
		["prod/a%2Fb:KEY", "is not a valid entry"],
		["prod/app/extra:KEY", "too many path segments"],
		[`prod/${"a".repeat(33)}:KEY`, "is not a valid entry"],
	])("refuses %s", (ref, why) => {
		expect(() => parseResyncReference(ref)).toThrow(why);
		expect(() => parseResyncReference(ref)).toThrow(
			`Resync: invalid reference "${ref}"`,
		);
	});
});

describe("resync config", () => {
	it("accepts the ids Resync gives and defaults the engine URL", () => {
		const { url: _url, ...withoutUrl } = config;
		expect(resyncVaultConfigSchema.parse(withoutUrl).url).toBe(
			"https://engine.resyncsecrets.com",
		);
	});

	it.each([
		["organizationId", "o-k3v9w2m8q1x7"],
		["organizationId", "K3V9W2M8Q1X7"],
		["organizationId", "ab"],
		["organizationId", "../k3v9"],
		["projectId", "p-p4n6t0c2z8r5"],
		["projectId", "proj_1"],
	])("refuses %s %s", (field, value) => {
		expect(
			resyncVaultConfigSchema.safeParse({ ...config, [field]: value }).success,
		).toBe(false);
	});

	it.each([
		"https://engine.resyncsecrets.com",
		"https://vault.example.com:8200/",
		"http://localhost:8200",
		"http://127.0.0.1:8200",
		"http://[::1]:8200",
		"http://rsp-openbao:8200",
		"http://openbao",
		"http://resync_openbao:8200",
	])("accepts the engine URL %s", (url) => {
		expect(resyncVaultConfigSchema.safeParse({ ...config, url }).success).toBe(
			true,
		);
	});

	it.each([
		["http://engine.resyncsecrets.com", "must use https"],
		["http://10.0.0.5:8200", "must use https"],
		["http://192.168.1.10", "must use https"],
		["http://localhost.attacker.example", "must use https"],
		["ftp://engine.resyncsecrets.com", "must use https"],
		["javascript:alert(1)", "must use https"],
		["engine.resyncsecrets.com", "Enter a valid URL"],
		["https://operator:hunter2@engine.resyncsecrets.com", "user and password"],
		["https://operator@engine.resyncsecrets.com", "user and password"],
		["http://u:p@localhost:8200", "user and password"],
	])("refuses the engine URL %s", (url, why) => {
		const parsed = resyncVaultConfigSchema.safeParse({ ...config, url });
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues[0]?.message).toContain(why);
		expect(JSON.stringify(parsed.error?.issues)).not.toContain("hunter2");
	});

	it.each([
		["a line break", `${TOKEN}\n`],
		["a carriage return", "s.abc\rdef"],
		["a NUL", "s.abc\u0000def"],
		["a space", "s.abc def"],
		["a tab", "s.abc\tdef"],
		["a non-ASCII letter", "s.abcdé"],
	])("refuses a server token with %s", (_why, token) => {
		const parsed = resyncVaultConfigSchema.safeParse({ ...config, token });
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues[0]?.message).toContain(
			"no space or line break",
		);
	});

	it("still takes the mask that keeps the saved token", () => {
		expect(
			resyncVaultConfigSchema.safeParse({ ...config, token: "********" })
				.success,
		).toBe(true);
	});

	it("takes the namespace and mount Resync shows as the bare ids", () => {
		expect(normalizeResyncId(" o-k3v9w2m8q1x7 ", "o-")).toBe("k3v9w2m8q1x7");
		expect(normalizeResyncId("p-p4n6t0c2z8r5", "p-")).toBe("p4n6t0c2z8r5");
		expect(normalizeResyncId("k3v9w2m8q1x7", "o-")).toBe("k3v9w2m8q1x7");
	});

	it("masks the server token", () => {
		expect(maskVaultProviderConfig(config)).toEqual({
			...config,
			token: "********",
		});
	});
});

describe("resync client", () => {
	it("checks the token, then reads from the organization namespace and the project mount", async () => {
		engine({ "prod/app": { DATABASE_URL: "postgres://x" } });

		const result = await resyncClient.getSecrets(config, ["prod:DATABASE_URL"]);

		expect(result).toEqual({ "prod:DATABASE_URL": "postgres://x" });
		expect(requestedUrls()).toEqual([
			"https://engine.resyncsecrets.com/v1/auth/token/lookup-self",
			"https://engine.resyncsecrets.com/v1/p-p4n6t0c2z8r5/data/prod/app",
		]);
		for (const call of [0, 1]) {
			expect(requestedHeaders(call)).toEqual({
				"X-Vault-Token": TOKEN,
				"X-Vault-Namespace": "o-k3v9w2m8q1x7",
			});
		}
	});

	it("reports the token's expiry to the caller of every read", async () => {
		engine({ "prod/app": { A: "1" } });
		const seen: (Date | null)[] = [];

		await resyncClient.getSecrets(config, ["prod:A"], {
			onCredential: (info) => seen.push(info.expiresAt),
		});

		expect(seen).toEqual([new Date(EXPIRES)]);
	});

	it("groups keys of one entry into one read and keys results by the reference written", async () => {
		engine({ "prod/app": { A: "1", B: "2" }, "prod/worker": { C: "3" } });

		const result = await resyncClient.getSecrets(config, [
			"prod:A",
			"prod/app:B",
			"prod/worker:C",
		]);

		expect(result).toEqual({
			"prod:A": "1",
			"prod/app:B": "2",
			"prod/worker:C": "3",
		});
		expect(requestedUrls().slice(1).sort()).toEqual([
			"https://engine.resyncsecrets.com/v1/p-p4n6t0c2z8r5/data/prod/app",
			"https://engine.resyncsecrets.com/v1/p-p4n6t0c2z8r5/data/prod/worker",
		]);
	});

	it("refuses a mistyped reference before any request", async () => {
		engine();
		const error = await errorOf(
			resyncClient.getSecrets(config, ["prod:GOOD", "Prod/app:KEY"]),
		);

		expect(error.message).toContain('Resync: invalid reference "Prod/app:KEY"');
		expect(mockFetch).not.toHaveBeenCalled();
	});

	it("refuses a reference to another environment than the token's, before any read", async () => {
		engine({ "staging/app": { KEY: "x" } });

		const error = await errorOf(
			resyncClient.getSecrets(config, ["staging:KEY"]),
		);

		expect(error.message).toBe(
			'Resync: the reference "staging:KEY" reads environment "staging", but this provider\'s server token reads only "prod". Use a provider whose token Resync created for "staging"',
		);
		expect(requestedUrls()).toEqual([
			"https://engine.resyncsecrets.com/v1/auth/token/lookup-self",
		]);
	});

	it("names Resync and explains a read the token is not allowed (an entry-limited token)", async () => {
		engine(
			{ "prod/api": 403 },
			lookupSelf({ policies: ["p-p4n6t0c2z8r5-prod-m-dok1"] }),
		);

		const error = await errorOf(
			resyncClient.getSecrets(config, ["prod/api:KEY"]),
		);

		expect(error.message).toBe(
			'Resync: failed to read secret at "prod/api" (status 403): the token cannot read it. A Resync server token reads only the environment (or the one entry) it was created for',
		);
	});

	it("names Resync when a key is missing", async () => {
		engine({ "prod/app": { A: "1" } });

		await expect(
			resyncClient.getSecrets(config, ["prod:MISSING"]),
		).rejects.toThrow('Resync: field "MISSING" not found in secret "prod/app"');
	});

	it("tests the connection with lookup-self in the organization namespace", async () => {
		engine();

		await resyncClient.testConnection(config);

		expect(requestedUrl()).toBe(
			"https://engine.resyncsecrets.com/v1/auth/token/lookup-self",
		);
		expect(requestedHeaders()["X-Vault-Namespace"]).toBe("o-k3v9w2m8q1x7");
	});

	it("points at the organization when the engine refuses the token", async () => {
		mockFetch.mockResolvedValue(jsonResponse({ errors: [] }, false, 403));

		await expect(resyncClient.testConnection(config)).rejects.toThrow(
			"Resync: token validation failed (status 403): the engine refused the token in namespace o-k3v9w2m8q1x7",
		);
	});

	it("points at the organization when the engine has no such namespace", async () => {
		mockFetch.mockResolvedValue(jsonResponse({ errors: [] }, false, 404));

		await expect(resyncClient.testConnection(config)).rejects.toThrow(
			"Resync: token validation failed (status 404): the engine has no namespace o-k3v9w2m8q1x7. Check the Organization ID",
		);
	});

	it("names the engine host, not the URL, when it cannot be reached", async () => {
		mockFetch.mockRejectedValue(
			new TypeError("fetch failed", {
				cause: Object.assign(new Error("connect ECONNREFUSED"), {
					code: "ECONNREFUSED",
				}),
			}),
		);

		await expect(
			resyncClient.testConnection({
				...config,
				url: "https://operator:hunter2@engine.example.com",
			}),
		).rejects.toThrow(
			"Resync: request to engine.example.com failed (TypeError: ECONNREFUSED)",
		);
	});

	it("reports a failed request by its name and code, never its message", async () => {
		mockFetch.mockRejectedValue(
			new TypeError(`Headers.append: "${TOKEN}" is an invalid header value.`),
		);

		const error = await errorOf(resyncClient.testConnection(config));

		expect(error.message).toBe(
			"Resync: request to engine.resyncsecrets.com failed (TypeError)",
		);
	});

	it("never lets a request follow a redirect", async () => {
		engine({ "prod/app": { A: "1" } });
		await resyncClient.getSecrets(config, ["prod:A"]);
		await resyncClient.testConnection(config);
		mockFetch.mockImplementation(async (url: string) =>
			url.endsWith("/lookup-self")
				? jsonResponse(lookupSelf())
				: jsonResponse({ data: { keys: [] } }),
		);
		await resyncClient.listSecretNames?.(config);

		expect(mockFetch.mock.calls.length).toBeGreaterThanOrEqual(5);
		for (const [, init] of mockFetch.mock.calls) {
			expect((init as RequestInit).redirect).toBe("manual");
		}
	});

	it("names the redirect when the engine answers with one", async () => {
		mockFetch.mockResolvedValue(jsonResponse({}, false, 307));

		await expect(resyncClient.testConnection(config)).rejects.toThrow(
			"Resync: token validation failed (status 307): the engine answered with a redirect, and Dokploy never follows one with the token",
		);

		engine({ "prod/app": 308 });
		await expect(resyncClient.getSecrets(config, ["prod:A"])).rejects.toThrow(
			"(status 308): the engine answered with a redirect",
		);
	});

	it("never puts the token in an error", async () => {
		const failures = [
			() => mockFetch.mockResolvedValue(jsonResponse({}, false, 403)),
			() => mockFetch.mockResolvedValue(jsonResponse({}, false, 404)),
			() => mockFetch.mockResolvedValue(jsonResponse({}, false, 500)),
			() => mockFetch.mockRejectedValue(new TypeError("fetch failed")),
			() => engine({ "prod/app": 403 }),
			() => engine({ "prod/app": {} }),
			() => engine({}, lookupSelf({ policies: ["p-p4n6t0c2z8r5-prod-rw"] })),
			() => engine({}, lookupSelf({ policies: ["root"] })),
			() => engine({}, lookupSelf({ expire_time: null })),
			() => engine({}, { not: "json-shaped" }),
		];
		for (const fail of failures) {
			fail();
			for (const call of [
				() => resyncClient.getSecrets(config, ["prod:KEY"]),
				() => resyncClient.testConnection(config),
				() => resyncClient.getSecrets(seal(config), ["prod:KEY"]),
			]) {
				const error = await errorOf(call()).catch(() => null);
				if (!error) continue;
				expect(error.message).toMatch(/^Resync: /);
				expect(error.message).not.toContain(TOKEN);
				expect(error.message).not.toContain("enc:v1:");
				expect(error.message).not.toContain("HashiCorp");
			}
		}
	});

	it("lists keys as references for the secret picker", async () => {
		mockFetch.mockImplementation(async (url: string) => {
			if (url.endsWith("/v1/auth/token/lookup-self")) {
				return jsonResponse(lookupSelf());
			}
			if (url.endsWith("/metadata?list=true")) {
				return jsonResponse({ data: { keys: ["prod/"] } });
			}
			if (url.endsWith("/metadata/prod?list=true")) {
				return jsonResponse({ data: { keys: ["app"] } });
			}
			return jsonResponse({ data: { data: { DATABASE_URL: "x" } } });
		});

		const names = await resyncClient.listSecretNames?.(config);

		expect(names).toEqual(["prod/app:DATABASE_URL"]);
		expect(requestedUrl(0)).toBe(
			"https://engine.resyncsecrets.com/v1/auth/token/lookup-self",
		);
		expect(requestedUrl(1)).toBe(
			"https://engine.resyncsecrets.com/v1/p-p4n6t0c2z8r5/metadata?list=true",
		);
		expect(requestedHeaders(1)["X-Vault-Namespace"]).toBe("o-k3v9w2m8q1x7");
	});

	it("lists nothing for a token that is not a server token", async () => {
		engine({}, lookupSelf({ policies: ["p-p4n6t0c2z8r5-prod-rw"] }));

		await expect(resyncClient.listSecretNames?.(config)).rejects.toThrow(
			"Resync: this is not a Resync server token for project p-p4n6t0c2z8r5",
		);
		expect(requestedUrls()).toEqual([
			"https://engine.resyncsecrets.com/v1/auth/token/lookup-self",
		]);
	});

	it("resolves env references end to end through a resync provider and records the expiry", async () => {
		findMany.mockResolvedValue([
			{
				vaultProviderId: "vp-1",
				name: "resync",
				providerType: "resync",
				config: seal(config),
				assignments: [{ projectId: "proj-1", environmentIds: [] }],
				credentialExpiresAt: null,
			},
		]);
		engine({ "prod/app": { DATABASE_URL: "postgres://x" } });

		const result = await resolveVaultReferences(
			"DATABASE_URL=${{vault.resync.prod:DATABASE_URL}}",
			{ organizationId: "org-1", projectId: "proj-1", environmentId: "env-1" },
		);

		expect(result).toBe("DATABASE_URL=postgres://x");
		expect(requestedHeaders(1)["X-Vault-Token"]).toBe(TOKEN);
		expect(updates).toEqual([
			{ credentialExpiresAt: new Date(EXPIRES).toISOString() },
		]);
	});

	it("fails the deploy when the stored token is no longer a server token", async () => {
		findMany.mockResolvedValue([
			{
				vaultProviderId: "vp-1",
				name: "resync",
				providerType: "resync",
				config: seal(config),
				assignments: [{ projectId: "proj-1", environmentIds: [] }],
				credentialExpiresAt: null,
			},
		]);
		engine(
			{ "prod/app": { DATABASE_URL: "postgres://x" } },
			lookupSelf({ policies: ["p-p4n6t0c2z8r5-prod-rw"] }),
		);

		await expect(
			resolveVaultReferences("A=${{vault.resync.prod:DATABASE_URL}}", {
				organizationId: "org-1",
				projectId: "proj-1",
			}),
		).rejects.toThrow("Resync: this is not a Resync server token");
		expect(requestedUrls()).toEqual([
			"https://engine.resyncsecrets.com/v1/auth/token/lookup-self",
		]);
		expect(updates).toEqual([]);
	});
});

describe("resync server token check", () => {
	const check = (data: Record<string, unknown>) => () =>
		checkResyncServerToken(config, lookupSelf(data));

	it("accepts the token of a server of a whole environment", () => {
		expect(check({})()).toEqual({
			expiresAt: new Date(EXPIRES),
			policy: SERVER_POLICY,
			environment: "prod",
		});
	});

	it("reads OpenBao's own expiry format, with nanoseconds", () => {
		expect(
			check({ expire_time: "2027-01-07T09:02:01.662306255Z" })().expiresAt,
		).toEqual(new Date("2027-01-07T09:02:01.662Z"));
	});

	it("accepts the token of a server limited to one entry", () => {
		expect(check({ policies: ["p-p4n6t0c2z8r5-staging-m-dok1"] })()).toEqual({
			expiresAt: new Date(EXPIRES),
			policy: "p-p4n6t0c2z8r5-staging-m-dok1",
			environment: "staging",
			server: "dok1",
		});
	});

	it.each([
		["a member's read token", { policies: ["p-p4n6t0c2z8r5-prod-r"] }],
		["a member's read-write token", { policies: ["p-p4n6t0c2z8r5-prod-rw"] }],
		[
			"a member's token after a reopened delete",
			{ policies: ["p-p4n6t0c2z8r5-prod-r-g1"] },
		],
		["an operator's root token", { policies: ["root"] }],
		[
			"a server token that also holds default",
			{ policies: ["default", SERVER_POLICY] },
		],
		[
			"a token of two servers",
			{ policies: [SERVER_POLICY, "p-p4n6t0c2z8r5-staging-m"] },
		],
		["a token with no policy", { policies: [] }],
		["another project's server token", { policies: ["p-x7d2q9m4c1v8-prod-m"] }],
		["a policy name with a glob", { policies: ["p-p4n6t0c2z8r5-*-m"] }],
		["an upper-case environment", { policies: ["p-p4n6t0c2z8r5-Prod-m"] }],
		["a too-short server id", { policies: ["p-p4n6t0c2z8r5-prod-m-g1"] }],
		[
			"a policy with a trailing part",
			{ policies: [`${SERVER_POLICY}-dok1-x`] },
		],
		[
			"a server token that also has identity policies",
			{ identity_policies: ["p-p4n6t0c2z8r5-prod-rw"] },
		],
		["a token of another organization", { namespace_path: "o-zzz999aaa111/" }],
		["a token of the root namespace", { namespace_path: "" }],
		["a token of a child namespace", { namespace_path: "o-k3v9w2m8q1x7/x/" }],
		["an answer without a namespace", { namespace_path: undefined }],
		["a token that never expires", { expire_time: null }],
		["a token with a malformed expiry", { expire_time: "soon" }],
		["a malformed policy list", { policies: "p-p4n6t0c2z8r5-prod-m" }],
	])("refuses %s", (_name, data) => {
		expect(check(data)).toThrow(
			"Resync: this is not a Resync server token for project p-p4n6t0c2z8r5",
		);
	});

	it("names what the token holds, and what a server token holds", () => {
		expect(check({ policies: ["root"] })).toThrow(
			'Resync: this is not a Resync server token for project p-p4n6t0c2z8r5: it holds the policy "root". Use the read-only token Resync shows when you connect a server; it holds exactly one policy, p-p4n6t0c2z8r5-<env>-m (or p-p4n6t0c2z8r5-<env>-m-<server> for one entry)',
		);
	});
});

describe("resync token at rest", () => {
	it("seals the server token and nothing else", () => {
		const sealed = seal(config);

		expect(isEncrypted(sealed.token)).toBe(true);
		expect(sealed.token).not.toContain(TOKEN);
		expect({ ...sealed, token: TOKEN }).toEqual(config);
		expect(seal(sealed)).toEqual(sealed);
	});

	it("leaves the other providers on upstream's plaintext", () => {
		const hashicorp = {
			providerType: "hashicorp" as const,
			url: "https://vault.example.com",
			token: "hvs.x",
			mount: "secret",
		};
		expect(sealVaultProviderConfig(hashicorp)).toEqual(hashicorp);
	});

	it("masks the sealed token like a plain one", () => {
		expect(maskVaultProviderConfig(seal(config))).toEqual({
			...config,
			token: "********",
		});
	});

	it("refuses a sealed-looking token typed in, so the server never decrypts one for someone", () => {
		const typed = seal(config);
		expect(resyncVaultConfigSchema.safeParse(typed).success).toBe(false);
	});

	it("names Resync, not the token, when the stored token cannot be decrypted", async () => {
		engine();
		const error = await errorOf(
			resyncClient.testConnection({
				...config,
				token: `enc:v1:${Buffer.alloc(48, 7).toString("base64")}`,
			}),
		);

		expect(error.message).toBe(
			"Resync: the stored server token cannot be decrypted (ENCRYPTION_KEY or BETTER_AUTH_SECRET changed since it was saved). Enter the token again.",
		);
		expect(mockFetch).not.toHaveBeenCalled();
	});
});

describe("saving a resync provider", () => {
	const input = {
		name: "resync",
		config,
		assignments: [] as { projectId: string; environmentIds: string[] }[],
	};

	it("checks the token, then stores it sealed with its expiry", async () => {
		engine();

		await createVaultProvider(input, "org-1");

		expect(requestedUrls()).toEqual([
			"https://engine.resyncsecrets.com/v1/auth/token/lookup-self",
		]);
		expect(inserted).toHaveLength(1);
		const row = inserted[0] as {
			config: typeof config;
			credentialExpiresAt: string;
		};
		expect(isEncrypted(row.config.token)).toBe(true);
		expect(JSON.stringify(row)).not.toContain(TOKEN);
		expect(row.credentialExpiresAt).toBe(new Date(EXPIRES).toISOString());
	});

	it("refuses a member's token and stores nothing", async () => {
		engine({}, lookupSelf({ policies: ["p-p4n6t0c2z8r5-prod-rw"] }));

		const error = await errorOf(createVaultProvider(input, "org-1"));

		expect(error.message).toContain(
			'Resync: this is not a Resync server token for project p-p4n6t0c2z8r5: it holds the policy "p-p4n6t0c2z8r5-prod-rw"',
		);
		expect(error.message).not.toContain(TOKEN);
		expect(inserted).toEqual([]);
	});

	it("keeps the saved token on an update that leaves it masked, and checks it again", async () => {
		const sealed = seal(config);
		findFirst.mockResolvedValue({
			vaultProviderId: "vp-1",
			organizationId: "org-1",
			config: sealed,
		});
		engine();

		await updateVaultProvider(
			"vp-1",
			"resync",
			{ ...config, token: "********" },
			[],
		);

		expect(requestedHeaders(0)["X-Vault-Token"]).toBe(TOKEN);
		const row = updates[0] as {
			config: typeof config;
			credentialExpiresAt: string;
		};
		expect(row.config.token).toBe((sealed as typeof config).token);
		expect(row.credentialExpiresAt).toBe(new Date(EXPIRES).toISOString());
	});
});

describe("credential expiry on the provider card", () => {
	const now = new Date("2026-12-08T12:00:00Z");

	it.each([
		[null, null],
		["not a date", null],
		[
			"2027-01-07T12:00:00Z",
			{ label: "Token expires in 30 days", level: "ok" },
		],
		["2026-12-15T12:00:00Z", { label: "Token expires in 7 days", level: "ok" }],
		[
			"2026-12-15T11:59:00Z",
			{ label: "Token expires in 6 days", level: "warning" },
		],
		[
			"2026-12-09T13:00:00Z",
			{ label: "Token expires in 1 day", level: "warning" },
		],
		[
			"2026-12-08T20:00:00Z",
			{ label: "Token expires today", level: "warning" },
		],
		["2026-12-08T12:00:00Z", { label: "Token expired", level: "expired" }],
		["2026-11-30T12:00:00Z", { label: "Token expired", level: "expired" }],
	])("%s -> %j", (expiresAt, expected) => {
		expect(describeCredentialExpiry(expiresAt, now)).toEqual(expected);
	});
});
