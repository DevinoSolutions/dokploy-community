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

import { resyncVaultConfigSchema } from "@dokploy/server/db/schema";
import { maskVaultProviderConfig } from "@dokploy/server/services/vault-provider";
import { resolveVaultReferences } from "@dokploy/server/utils/vault";
import { resyncClient } from "@dokploy/server/utils/vault/resync";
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
	}) as Response;

beforeEach(() => {
	findMany.mockReset();
	mockFetch.mockReset();
});

const TOKEN = "s.resync-server-token-do-not-print";

const config = {
	providerType: "resync" as const,
	url: "https://engine.resyncsecrets.com",
	organizationId: "k3v9w2m8q1x7",
	projectId: "p4n6t0c2z8r5",
	token: TOKEN,
};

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
	it("reads from the organization namespace and the project mount", async () => {
		mockFetch.mockResolvedValue(
			jsonResponse({ data: { data: { DATABASE_URL: "postgres://x" } } }),
		);

		const result = await resyncClient.getSecrets(config, ["prod:DATABASE_URL"]);

		expect(result).toEqual({ "prod:DATABASE_URL": "postgres://x" });
		expect(requestedUrl()).toBe(
			"https://engine.resyncsecrets.com/v1/p-p4n6t0c2z8r5/data/prod/app",
		);
		expect(requestedHeaders()).toEqual({
			"X-Vault-Token": TOKEN,
			"X-Vault-Namespace": "o-k3v9w2m8q1x7",
		});
	});

	it("groups keys of one entry into one read and keys results by the reference written", async () => {
		mockFetch.mockImplementation(async (url: string) =>
			url.endsWith("/data/prod/app")
				? jsonResponse({ data: { data: { A: "1", B: "2" } } })
				: jsonResponse({ data: { data: { C: "3" } } }),
		);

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
		expect(mockFetch.mock.calls.map(([url]) => url).sort()).toEqual([
			"https://engine.resyncsecrets.com/v1/p-p4n6t0c2z8r5/data/prod/app",
			"https://engine.resyncsecrets.com/v1/p-p4n6t0c2z8r5/data/prod/worker",
		]);
	});

	it("refuses a mistyped reference before any request", async () => {
		const error = await errorOf(
			resyncClient.getSecrets(config, ["prod:GOOD", "Prod/app:KEY"]),
		);

		expect(error.message).toContain('Resync: invalid reference "Prod/app:KEY"');
		expect(mockFetch).not.toHaveBeenCalled();
	});

	it("names Resync and explains a read the token is not allowed", async () => {
		mockFetch.mockResolvedValue(jsonResponse({ errors: [] }, false, 403));

		const error = await errorOf(
			resyncClient.getSecrets(config, ["staging/api:KEY"]),
		);

		expect(error.message).toBe(
			'Resync: failed to read secret at "staging/api" (status 403): the token cannot read it. A Resync server token reads only the environment (or the one entry) it was created for',
		);
	});

	it("names Resync when a key is missing", async () => {
		mockFetch.mockResolvedValue(jsonResponse({ data: { data: { A: "1" } } }));

		await expect(
			resyncClient.getSecrets(config, ["prod:MISSING"]),
		).rejects.toThrow('Resync: field "MISSING" not found in secret "prod/app"');
	});

	it("tests the connection with lookup-self in the organization namespace", async () => {
		mockFetch.mockResolvedValue(jsonResponse({ data: {} }));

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
		mockFetch.mockRejectedValue(new TypeError("fetch failed"));

		await expect(
			resyncClient.testConnection({
				...config,
				url: "https://operator:hunter2@engine.example.com",
			}),
		).rejects.toThrow(
			"Resync: request to engine.example.com failed (fetch failed)",
		);
	});

	it("never puts the token in an error", async () => {
		const failures = [
			() => mockFetch.mockResolvedValue(jsonResponse({}, false, 403)),
			() => mockFetch.mockResolvedValue(jsonResponse({}, false, 404)),
			() => mockFetch.mockResolvedValue(jsonResponse({}, false, 500)),
			() => mockFetch.mockRejectedValue(new TypeError("fetch failed")),
			() => mockFetch.mockResolvedValue(jsonResponse({ data: { data: {} } })),
		];
		for (const fail of failures) {
			fail();
			for (const call of [
				() => resyncClient.getSecrets(config, ["prod:KEY"]),
				() => resyncClient.testConnection(config),
			]) {
				const error = await errorOf(call()).catch(() => null);
				if (!error) continue;
				expect(error.message).toMatch(/^Resync: /);
				expect(error.message).not.toContain(TOKEN);
				expect(error.message).not.toContain("HashiCorp");
			}
		}
	});

	it("lists keys as references for the secret picker", async () => {
		mockFetch.mockImplementation(async (url: string) => {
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
		expect(requestedUrl()).toBe(
			"https://engine.resyncsecrets.com/v1/p-p4n6t0c2z8r5/metadata?list=true",
		);
		expect(requestedHeaders()["X-Vault-Namespace"]).toBe("o-k3v9w2m8q1x7");
	});

	it("resolves env references end to end through a resync provider", async () => {
		findMany.mockResolvedValue([
			{
				name: "resync",
				providerType: "resync",
				config,
				assignments: [{ projectId: "proj-1", environmentIds: [] }],
			},
		]);
		mockFetch.mockResolvedValue(
			jsonResponse({ data: { data: { DATABASE_URL: "postgres://x" } } }),
		);

		const result = await resolveVaultReferences(
			"DATABASE_URL=${{vault.resync.prod:DATABASE_URL}}",
			{ organizationId: "org-1", projectId: "proj-1", environmentId: "env-1" },
		);

		expect(result).toBe("DATABASE_URL=postgres://x");
	});
});
