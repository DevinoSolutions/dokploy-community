import { parse } from "dotenv";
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

import { getAppEnvFileContent } from "@dokploy/server/utils/builders/utils";
import {
	dotenvValueNeedsQuotes,
	quoteDotenvValue,
} from "@dokploy/server/utils/docker/dotenv-quote";
import { buildEnvFileContent } from "@dokploy/server/utils/docker/env-file";
import {
	getEnvironmentVariablesObject,
	mergePredefinedEnvVariables,
	prepareEnvironmentVariables,
	prepareEnvironmentVariablesForFile,
} from "@dokploy/server/utils/docker/utils";
import {
	getVaultResolutionMessage,
	resolveVaultReferences,
	VaultResolutionError,
	withResolvedVaultRefs,
} from "@dokploy/server/utils/vault";
import { azureClient } from "@dokploy/server/utils/vault/azure";
import { dopplerClient } from "@dokploy/server/utils/vault/doppler";
import { hashicorpClient } from "@dokploy/server/utils/vault/hashicorp";
import { infisicalClient } from "@dokploy/server/utils/vault/infisical";
import { phaseClient } from "@dokploy/server/utils/vault/phase";
import { scalewayClient } from "@dokploy/server/utils/vault/scaleway";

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

const scope = {
	organizationId: "org-1",
	projectId: "proj-1",
	environmentId: "env-1",
};

const assignedEverywhere = [{ projectId: "proj-1", environmentIds: [] }];

describe("resolveVaultReferences", () => {
	it("returns input untouched and skips the db when no refs are present", async () => {
		const env = "FOO=bar\nBAZ=${{project.QUX}}";
		const result = await resolveVaultReferences(env, scope);
		expect(result).toBe(env);
		expect(findMany).not.toHaveBeenCalled();
	});

	it("returns null/empty inputs unchanged", async () => {
		expect(await resolveVaultReferences(null, scope)).toBeNull();
		expect(await resolveVaultReferences("", scope)).toBe("");
	});

	it("throws when refs exist but no organization context is given", async () => {
		await expect(
			resolveVaultReferences("FOO=${{vault.prod.SECRET}}"),
		).rejects.toThrow("not supported in this context");
	});

	it("throws for an unknown provider", async () => {
		findMany.mockResolvedValue([]);
		await expect(
			resolveVaultReferences("FOO=${{vault.missing.SECRET}}", scope),
		).rejects.toThrow('Vault provider "missing" not found');
	});

	it("throws when the provider is not assigned to the project", async () => {
		findMany.mockResolvedValue([
			{
				name: "prod",
				providerType: "doppler",
				config: { providerType: "doppler", serviceToken: "dp.st.token" },
				assignments: [{ projectId: "other-project", environmentIds: [] }],
			},
		]);
		await expect(
			resolveVaultReferences("FOO=${{vault.prod.SECRET}}", scope),
		).rejects.toThrow("not enabled for this project/environment");
	});

	it("throws when the provider is restricted to another environment", async () => {
		findMany.mockResolvedValue([
			{
				name: "prod",
				providerType: "doppler",
				config: { providerType: "doppler", serviceToken: "dp.st.token" },
				assignments: [
					{ projectId: "proj-1", environmentIds: ["production-env"] },
				],
			},
		]);
		await expect(
			resolveVaultReferences("FOO=${{vault.prod.SECRET}}", scope),
		).rejects.toThrow("not enabled for this project/environment");
	});

	it("allows a provider restricted to the matching environment", async () => {
		findMany.mockResolvedValue([
			{
				name: "prod",
				providerType: "doppler",
				config: { providerType: "doppler", serviceToken: "dp.st.token" },
				assignments: [{ projectId: "proj-1", environmentIds: ["env-1"] }],
			},
		]);
		mockFetch.mockResolvedValue(jsonResponse({ SECRET: "value-1" }));
		const result = await resolveVaultReferences(
			"FOO=${{vault.prod.SECRET}}",
			scope,
		);
		expect(result).toBe("FOO=value-1");
	});

	it("resolves refs through a doppler provider", async () => {
		findMany.mockResolvedValue([
			{
				name: "doppler-prod",
				providerType: "doppler",
				config: { providerType: "doppler", serviceToken: "dp.st.token" },
				assignments: assignedEverywhere,
			},
		]);
		mockFetch.mockResolvedValue(
			jsonResponse({ DB_URL: "postgres://real", API_KEY: "key-123" }),
		);

		const result = await resolveVaultReferences(
			"DB_URL=${{vault.doppler-prod.DB_URL}}\nAPI_KEY=${{vault.doppler-prod.API_KEY}}",
			scope,
		);

		expect(result).toBe("DB_URL=postgres://real\nAPI_KEY=key-123");
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});

	it("throws when the secret is missing in the provider", async () => {
		findMany.mockResolvedValue([
			{
				name: "doppler-prod",
				providerType: "doppler",
				config: { providerType: "doppler", serviceToken: "dp.st.token" },
				assignments: assignedEverywhere,
			},
		]);
		mockFetch.mockResolvedValue(jsonResponse({ OTHER: "x" }));

		await expect(
			resolveVaultReferences("FOO=${{vault.doppler-prod.MISSING}}", scope),
		).rejects.toThrow('secret "MISSING" not found');
	});
});

describe("withResolvedVaultRefs + prepareEnvironmentVariables", () => {
	it("resolves entity env sources so sync interpolation sees real values", async () => {
		findMany.mockResolvedValue([
			{
				name: "prod",
				providerType: "doppler",
				config: { providerType: "doppler", serviceToken: "dp.st.token" },
				assignments: assignedEverywhere,
			},
		]);
		mockFetch.mockResolvedValue(jsonResponse({ DB_PASSWORD: "s3cret" }));

		const entity = {
			env: "DATABASE_URL=postgres://user:${{project.DB_PASSWORD}}@db",
			environment: {
				environmentId: "env-1",
				env: null,
				project: {
					projectId: "proj-1",
					env: "DB_PASSWORD=${{vault.prod.DB_PASSWORD}}",
					organizationId: "org-1",
				},
			},
		};

		const resolved = await withResolvedVaultRefs(entity);
		const prepared = prepareEnvironmentVariables(
			resolved.env,
			resolved.environment.project.env,
			resolved.environment.env,
		);

		expect(prepared).toEqual(["DATABASE_URL=postgres://user:s3cret@db"]);
	});

	it("resolves buildArgs and buildSecrets when present", async () => {
		findMany.mockResolvedValue([
			{
				name: "prod",
				providerType: "doppler",
				config: { providerType: "doppler", serviceToken: "dp.st.token" },
				assignments: assignedEverywhere,
			},
		]);
		mockFetch.mockResolvedValue(jsonResponse({ NPM_TOKEN: "npm-123" }));

		const resolved = await withResolvedVaultRefs({
			env: "FOO=bar",
			buildArgs: "NPM_TOKEN=${{vault.prod.NPM_TOKEN}}",
			buildSecrets: null,
			environment: {
				environmentId: "env-1",
				env: null,
				project: { projectId: "proj-1", env: null, organizationId: "org-1" },
			},
		});

		expect(resolved.buildArgs).toBe("NPM_TOKEN=npm-123");
		expect(resolved.buildSecrets).toBeNull();
		expect(resolved.env).toBe("FOO=bar");
	});

	it.each([
		["service env", { env: "SECRET=${{vault.locked.X}}" }],
		["environment env", { environmentEnv: "SECRET=${{vault.locked.X}}" }],
		["project env", { projectEnv: "SECRET=${{vault.locked.X}}" }],
		["build args", { buildArgs: "SECRET=${{vault.locked.X}}" }],
	])(
		"rejects a ref to an unassigned provider placed in the %s",
		async (_source, overrides) => {
			findMany.mockResolvedValue([
				{
					name: "locked",
					providerType: "doppler",
					config: { providerType: "doppler", serviceToken: "dp.st.token" },
					assignments: [{ projectId: "other-project", environmentIds: [] }],
				},
			]);

			const entity = {
				env: (overrides as { env?: string }).env ?? "FOO=bar",
				buildArgs: (overrides as { buildArgs?: string }).buildArgs ?? null,
				environment: {
					environmentId: "env-1",
					env:
						(overrides as { environmentEnv?: string }).environmentEnv ?? null,
					project: {
						projectId: "proj-1",
						env: (overrides as { projectEnv?: string }).projectEnv ?? null,
						organizationId: "org-1",
					},
				},
			};

			await expect(withResolvedVaultRefs(entity)).rejects.toThrow(
				"not enabled for this project/environment",
			);
			expect(mockFetch).not.toHaveBeenCalled();
		},
	);

	it("rejects a ref restricted to another environment from the environment env", async () => {
		findMany.mockResolvedValue([
			{
				name: "prod-only",
				providerType: "doppler",
				config: { providerType: "doppler", serviceToken: "dp.st.token" },
				assignments: [
					{ projectId: "proj-1", environmentIds: ["production-env"] },
				],
			},
		]);

		await expect(
			withResolvedVaultRefs({
				env: null,
				environment: {
					environmentId: "dev-env",
					env: "SECRET=${{vault.prod-only.X}}",
					project: { projectId: "proj-1", env: null, organizationId: "org-1" },
				},
			}),
		).rejects.toThrow("not enabled for this project/environment");
		expect(mockFetch).not.toHaveBeenCalled();
	});

	it("prepareEnvironmentVariables throws on unresolved vault refs", () => {
		expect(() =>
			prepareEnvironmentVariables("FOO=${{vault.prod.SECRET}}", "", ""),
		).toThrow("Unresolved vault reference");
	});

	it("keeps working without vault refs", () => {
		const prepared = prepareEnvironmentVariables(
			"FOO=${{project.BAR}}",
			"BAR=baz",
		);
		expect(prepared).toEqual(["FOO=baz"]);
		expect(findMany).not.toHaveBeenCalled();
	});
});

describe("hashicorp client", () => {
	const config = {
		providerType: "hashicorp" as const,
		url: "https://vault.example.com",
		token: "hvs.token",
		mount: "secret",
	};

	it("rejects refs without a field", async () => {
		await expect(
			hashicorpClient.getSecrets(config, ["myapp/prod"]),
		).rejects.toThrow("expected format <path>:<field>");
	});

	it("groups refs by path and picks fields from KV v2 data", async () => {
		mockFetch.mockResolvedValue(
			jsonResponse({ data: { data: { USER: "admin", PASS: "pw" } } }),
		);

		const result = await hashicorpClient.getSecrets(config, [
			"myapp/prod:USER",
			"myapp/prod:PASS",
		]);

		expect(result).toEqual({
			"myapp/prod:USER": "admin",
			"myapp/prod:PASS": "pw",
		});
		expect(mockFetch).toHaveBeenCalledTimes(1);
		expect(mockFetch.mock.calls[0]?.[0]).toBe(
			"https://vault.example.com/v1/secret/data/myapp/prod",
		);
	});

	it("throws when a field is missing", async () => {
		mockFetch.mockResolvedValue(jsonResponse({ data: { data: { A: "1" } } }));
		await expect(
			hashicorpClient.getSecrets(config, ["myapp/prod:MISSING"]),
		).rejects.toThrow('field "MISSING" not found');
	});

	it("lists full path:field refs by walking directories", async () => {
		mockFetch.mockImplementation(async (url: string) => {
			if (url.includes("/metadata?list=true")) {
				return jsonResponse({ data: { keys: ["myapp/", "shared"] } });
			}
			if (url.includes("/metadata/myapp?list=true")) {
				return jsonResponse({ data: { keys: ["prod"] } });
			}
			if (url.includes("/data/myapp/prod")) {
				return jsonResponse({
					data: { data: { API_KEY: "a", DB_PASSWORD: "b" } },
				});
			}
			if (url.includes("/data/shared")) {
				return jsonResponse({ data: { data: { STRIPE_KEY: "c" } } });
			}
			return jsonResponse({}, false, 404);
		});

		const names = await hashicorpClient.listSecretNames?.(config);

		expect(names).toEqual([
			"myapp/prod:API_KEY",
			"myapp/prod:DB_PASSWORD",
			"shared:STRIPE_KEY",
		]);
	});
});

describe("azure client", () => {
	const config = {
		providerType: "azure" as const,
		vaultUri: "https://my-vault.vault.azure.net",
		tenantId: "tenant-1",
		clientId: "client-1",
		clientSecret: "secret-1",
	};

	it("authenticates and reads secrets by name", async () => {
		mockFetch.mockImplementation(async (url: string) => {
			if (url.includes("login.microsoftonline.com/tenant-1")) {
				return jsonResponse({ access_token: "azure-token" });
			}
			if (url.includes("/secrets/db-password?")) {
				return jsonResponse({ value: "azure-pw" });
			}
			return jsonResponse({}, false, 404);
		});

		const result = await azureClient.getSecrets(config, ["db-password"]);

		expect(result).toEqual({ "db-password": "azure-pw" });
	});

	it("throws a clear error for missing secrets", async () => {
		mockFetch.mockImplementation(async (url: string) => {
			if (url.includes("login.microsoftonline.com")) {
				return jsonResponse({ access_token: "azure-token" });
			}
			return jsonResponse({}, false, 404);
		});

		await expect(azureClient.getSecrets(config, ["nope"])).rejects.toThrow(
			'secret "nope" not found',
		);
	});

	it("lists secret names from paged results", async () => {
		mockFetch.mockImplementation(async (url: string) => {
			if (url.includes("login.microsoftonline.com")) {
				return jsonResponse({ access_token: "azure-token" });
			}
			if (url.includes("skiptoken")) {
				return jsonResponse({
					value: [{ id: `${config.vaultUri}/secrets/second` }],
					nextLink: null,
				});
			}
			return jsonResponse({
				value: [{ id: `${config.vaultUri}/secrets/first` }],
				nextLink: `${config.vaultUri}/secrets?api-version=7.4&skiptoken=abc`,
			});
		});

		const names = await azureClient.listSecretNames?.(config);

		expect(names).toEqual(["first", "second"]);
	});
});

describe("infisical client", () => {
	const config = {
		providerType: "infisical" as const,
		siteUrl: "https://app.infisical.com",
		clientId: "client-1",
		clientSecret: "client-secret",
		projectId: "workspace-1",
		environmentSlug: "prod",
		secretPath: "/frontend",
	};

	const loginResponse = () => jsonResponse({ accessToken: "token-1" });
	const list = (secrets: Record<string, string>) =>
		jsonResponse({
			secrets: Object.entries(secrets).map(([secretKey, secretValue]) => ({
				secretKey,
				secretValue,
			})),
		});
	const listPathOf = (callIndex: number) => {
		const [url] = mockFetch.mock.calls[callIndex] as [string];
		return new URL(url).searchParams.get("secretPath");
	};

	it("asks the list endpoint to expand secret references", async () => {
		mockFetch
			.mockResolvedValueOnce(loginResponse())
			.mockResolvedValueOnce(list({ DB_URL: "postgres://real" }));

		const result = await infisicalClient.getSecrets(config, ["DB_URL"]);

		expect(result).toEqual({ DB_URL: "postgres://real" });
		const [listUrl] = mockFetch.mock.calls[1] as [string];
		const params = new URL(listUrl).searchParams;
		expect(params.get("expandSecretReferences")).toBe("true");
		expect(params.get("workspaceId")).toBe("workspace-1");
		expect(params.get("environment")).toBe("prod");
		expect(params.get("secretPath")).toBe("/frontend");
	});

	it("asks for imported secrets and merges them", async () => {
		mockFetch.mockResolvedValueOnce(loginResponse()).mockResolvedValueOnce(
			jsonResponse({
				secrets: [],
				imports: [
					{
						secretPath: "/shared",
						secrets: [
							{ secretKey: "DB_URL", secretValue: "postgres://imported" },
						],
					},
				],
			}),
		);

		const result = await infisicalClient.getSecrets(config, ["DB_URL"]);

		expect(result).toEqual({ DB_URL: "postgres://imported" });
		const [listUrl] = mockFetch.mock.calls[1] as [string];
		// snake_case on purpose: `includeImports` is silently ignored and the
		// response comes back with an empty `imports` array.
		expect(new URL(listUrl).searchParams.get("include_imports")).toBe("true");
	});

	it("lets the later import win when two define the same key", async () => {
		mockFetch.mockResolvedValueOnce(loginResponse()).mockResolvedValueOnce(
			jsonResponse({
				secrets: [],
				imports: [
					{
						secretPath: "/base",
						secrets: [{ secretKey: "DB_URL", secretValue: "postgres://base" }],
					},
					{
						secretPath: "/override",
						secrets: [
							{ secretKey: "DB_URL", secretValue: "postgres://override" },
						],
					},
				],
			}),
		);

		const result = await infisicalClient.getSecrets(config, ["DB_URL"]);

		// Infisical documents this order: "If two imports carry a secret with the
		// same name, the value from the bottom-most import wins." The response
		// lists imports in that order, so assigning them in sequence matches it.
		expect(result).toEqual({ DB_URL: "postgres://override" });
	});

	it("lets a folder's own secret win over an imported one of the same name", async () => {
		mockFetch.mockResolvedValueOnce(loginResponse()).mockResolvedValueOnce(
			jsonResponse({
				secrets: [{ secretKey: "DB_URL", secretValue: "postgres://local" }],
				imports: [
					{
						secretPath: "/shared",
						secrets: [
							{ secretKey: "DB_URL", secretValue: "postgres://imported" },
						],
					},
				],
			}),
		);

		const result = await infisicalClient.getSecrets(config, ["DB_URL"]);

		expect(result).toEqual({ DB_URL: "postgres://local" });
	});

	it("throws a clear error for a missing secret", async () => {
		mockFetch
			.mockResolvedValueOnce(loginResponse())
			.mockResolvedValueOnce(jsonResponse({ secrets: [] }));

		await expect(
			infisicalClient.getSecrets(config, ["ABSENT"]),
		).rejects.toThrow('secret "ABSENT" not found in environment "prod"');
	});

	it("propagates authentication failures with the status code", async () => {
		mockFetch.mockResolvedValueOnce(jsonResponse({}, false, 401));

		await expect(
			infisicalClient.getSecrets(config, ["DB_URL"]),
		).rejects.toThrow("authentication failed (status 401)");
	});

	it("resolves a relative <path>:<KEY> ref against the provider path", async () => {
		mockFetch
			.mockResolvedValueOnce(loginResponse())
			.mockResolvedValueOnce(list({ SENTRY_DSN: "https://key@sentry.io/1" }));

		const result = await infisicalClient.getSecrets(config, [
			"shared/sentry:SENTRY_DSN",
		]);

		expect(result).toEqual({
			"shared/sentry:SENTRY_DSN": "https://key@sentry.io/1",
		});
		expect(listPathOf(1)).toBe("/frontend/shared/sentry");
	});

	it("treats a leading slash as an absolute path", async () => {
		mockFetch
			.mockResolvedValueOnce(loginResponse())
			.mockResolvedValueOnce(list({ SENTRY_DSN: "https://key@sentry.io/1" }));

		await infisicalClient.getSecrets(config, ["/external/sentry:SENTRY_DSN"]);

		expect(listPathOf(1)).toBe("/external/sentry");
	});

	it("keeps the root path clean when the provider sits at /", async () => {
		mockFetch
			.mockResolvedValueOnce(loginResponse())
			.mockResolvedValueOnce(list({ KEY: "value" }));

		await infisicalClient.getSecrets({ ...config, secretPath: "/" }, [
			"external/sentry:KEY",
		]);

		expect(listPathOf(1)).toBe("/external/sentry");
	});

	it("logs in once and fetches each path once", async () => {
		const byPath: Record<string, Record<string, string>> = {
			"/frontend": { A: "a", B: "b" },
			"/frontend/other": { C: "c" },
		};
		mockFetch.mockImplementation(async (url: string) => {
			if (url.includes("/auth/universal-auth/login")) return loginResponse();
			const path = new URL(url).searchParams.get("secretPath") as string;
			return list(byPath[path] ?? {});
		});

		const result = await infisicalClient.getSecrets(config, [
			"A",
			"B",
			"other:C",
		]);

		expect(result).toEqual({ A: "a", B: "b", "other:C": "c" });

		const urls = mockFetch.mock.calls.map(([url]) => url as string);
		expect(urls.filter((u) => u.includes("/login"))).toHaveLength(1);
		expect(
			urls
				.filter((u) => u.includes("/secrets/raw?"))
				.map((u) => new URL(u).searchParams.get("secretPath"))
				.sort(),
		).toEqual(["/frontend", "/frontend/other"]);
	});

	it("names the path when a secret is missing from an explicit one", async () => {
		mockFetch
			.mockResolvedValueOnce(loginResponse())
			.mockResolvedValueOnce(list({}));

		await expect(
			infisicalClient.getSecrets(config, ["external/sentry:ABSENT"]),
		).rejects.toThrow(
			'secret "ABSENT" not found at "/frontend/external/sentry"',
		);
	});

	it("rejects a ref with an empty path or key", async () => {
		await expect(infisicalClient.getSecrets(config, [":KEY"])).rejects.toThrow(
			"expected format <path>:<KEY>",
		);
		await expect(
			infisicalClient.getSecrets(config, ["external/sentry:"]),
		).rejects.toThrow("expected format <path>:<KEY>");
	});
});

describe("doppler client", () => {
	it("propagates auth errors with the status code", async () => {
		mockFetch.mockResolvedValue(jsonResponse({}, false, 401));
		await expect(
			dopplerClient.getSecrets(
				{ providerType: "doppler", serviceToken: "bad" },
				["FOO"],
			),
		).rejects.toThrow("status 401");
	});
});

describe("scaleway client", () => {
	const config = {
		providerType: "scaleway" as const,
		region: "fr-par",
		projectId: "project-1",
		secretKey: "scw-secret-key",
		apiUrl: "https://api.scaleway.com",
	};

	const accessResponse = (value: string) =>
		jsonResponse({
			secret_id: "secret-1",
			revision: 1,
			data: Buffer.from(value).toString("base64"),
		});

	it("reads a secret by name from the root path and decodes the payload", async () => {
		mockFetch.mockResolvedValue(accessResponse("postgres://real"));

		const result = await scalewayClient.getSecrets(config, ["db-url"]);

		expect(result).toEqual({ "db-url": "postgres://real" });
		expect(mockFetch).toHaveBeenCalledTimes(1);
		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(
			"https://api.scaleway.com/secret-manager/v1beta1/regions/fr-par/secrets-by-path/versions/latest_enabled/access?project_id=project-1&secret_name=db-url&secret_path=%2F",
		);
		expect((init.headers as Record<string, string>)["X-Auth-Token"]).toBe(
			"scw-secret-key",
		);
	});

	it("sends the folder of a path-qualified ref as secret_path", async () => {
		mockFetch.mockResolvedValue(accessResponse("value"));

		await scalewayClient.getSecrets(config, ["prod/db/password"]);

		expect(mockFetch.mock.calls[0]?.[0]).toContain(
			"secret_name=password&secret_path=%2Fprod%2Fdb",
		);
	});

	it("extracts a field from a JSON secret and fetches the secret once", async () => {
		mockFetch.mockResolvedValue(
			accessResponse(JSON.stringify({ user: "admin", port: 5432 })),
		);

		const result = await scalewayClient.getSecrets(config, [
			"db-creds:user",
			"db-creds:port",
		]);

		expect(result).toEqual({
			"db-creds:user": "admin",
			"db-creds:port": "5432",
		});
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});

	it("throws when the secret is not JSON but a field is requested", async () => {
		mockFetch.mockResolvedValue(accessResponse("plain-value"));

		await expect(
			scalewayClient.getSecrets(config, ["db-creds:user"]),
		).rejects.toThrow("is not JSON");
	});

	it("throws when the requested field is missing", async () => {
		mockFetch.mockResolvedValue(accessResponse(JSON.stringify({ user: "a" })));

		await expect(
			scalewayClient.getSecrets(config, ["db-creds:password"]),
		).rejects.toThrow('field "password" not found');
	});

	it("throws a clear error for a missing secret", async () => {
		mockFetch.mockResolvedValue(
			jsonResponse({ message: "not found" }, false, 404),
		);

		await expect(scalewayClient.getSecrets(config, ["nope"])).rejects.toThrow(
			'secret "nope" not found in path "/"',
		);
	});

	it("reports authentication failures with the API message", async () => {
		mockFetch.mockResolvedValue(
			jsonResponse({ message: "denied authentication" }, false, 403),
		);

		await expect(scalewayClient.getSecrets(config, ["db-url"])).rejects.toThrow(
			"authentication failed (status 403: denied authentication)",
		);
	});

	it("throws when the secret has no enabled version", async () => {
		mockFetch.mockResolvedValue(jsonResponse({ secret_id: "secret-1" }));

		await expect(scalewayClient.getSecrets(config, ["db-url"])).rejects.toThrow(
			"has no enabled version",
		);
	});

	it("rejects a ref without a secret name", async () => {
		await expect(scalewayClient.getSecrets(config, ["prod/"])).rejects.toThrow(
			"expected format <name> or <folder>/<name>[:field]",
		);
	});

	it("tests the connection against the secrets listing", async () => {
		mockFetch.mockResolvedValue(jsonResponse({ secrets: [], total_count: 0 }));

		await scalewayClient.testConnection(config);

		expect(mockFetch.mock.calls[0]?.[0]).toBe(
			"https://api.scaleway.com/secret-manager/v1beta1/regions/fr-par/secrets?project_id=project-1&page_size=1",
		);
	});

	it("lists secret names with their folder prefix", async () => {
		mockFetch.mockResolvedValue(
			jsonResponse({
				secrets: [
					{ id: "1", name: "db-url", path: "/" },
					{ id: "2", name: "password", path: "/prod/db" },
				],
				total_count: 2,
			}),
		);

		const names = await scalewayClient.listSecretNames?.(config);

		expect(names).toEqual(["db-url", "prod/db/password"]);
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});

	it("follows pagination until a short page is returned", async () => {
		const page = (start: number, size: number) =>
			jsonResponse({
				secrets: Array.from({ length: size }, (_, index) => ({
					id: String(start + index),
					name: `secret-${start + index}`,
					path: "/",
				})),
			});
		mockFetch.mockImplementation(async (url: string) =>
			url.includes("page=2") ? page(101, 2) : page(1, 100),
		);

		const names = await scalewayClient.listSecretNames?.(config);

		expect(names).toHaveLength(102);
		expect(mockFetch).toHaveBeenCalledTimes(2);
	});

	it("resolves env refs end to end through a scaleway provider", async () => {
		findMany.mockResolvedValue([
			{
				name: "scw-prod",
				providerType: "scaleway",
				config,
				assignments: assignedEverywhere,
			},
		]);
		mockFetch.mockResolvedValue(accessResponse("s3cret"));

		const result = await resolveVaultReferences(
			"DB_PASSWORD=${{vault.scw-prod.prod/db-password}}",
			scope,
		);

		expect(result).toBe("DB_PASSWORD=s3cret");
	});
});

describe("phase client", () => {
	const config = {
		providerType: "phase" as const,
		token: "phase-rest-token",
		appId: "app-123",
		env: "Production",
		path: "/",
		apiUrl: "https://api.phase.dev",
	};

	it("fetches secrets by key and sends ServiceAccount auth", async () => {
		mockFetch.mockResolvedValue(
			jsonResponse([
				{ key: "DB_URL", value: "postgres://real", path: "/" },
				{ key: "API_KEY", value: "key-123", path: "/" },
			]),
		);

		const result = await phaseClient.getSecrets(config, ["DB_URL", "API_KEY"]);

		expect(result).toEqual({ DB_URL: "postgres://real", API_KEY: "key-123" });
		expect(mockFetch).toHaveBeenCalledTimes(1);
		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(
			"https://api.phase.dev/v1/secrets/?app_id=app-123&env=Production&path=%2F",
		);
		expect((init.headers as Record<string, string>).Authorization).toBe(
			"Bearer ServiceAccount phase-rest-token",
		);
	});

	it.each([
		"ServiceAccount phase-rest-token",
		"Bearer ServiceAccount phase-rest-token",
		"  phase-rest-token\n",
	])("strips pasted auth prefixes from the token (%j)", async (token) => {
		mockFetch.mockResolvedValue(jsonResponse([]));

		await phaseClient.listSecretNames?.({ ...config, token });

		const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect((init.headers as Record<string, string>).Authorization).toBe(
			"Bearer ServiceAccount phase-rest-token",
		);
	});

	it("throws when a requested secret is missing", async () => {
		mockFetch.mockResolvedValue(
			jsonResponse([{ key: "DB_URL", value: "postgres://real", path: "/" }]),
		);

		await expect(phaseClient.getSecrets(config, ["MISSING"])).rejects.toThrow(
			'secret "MISSING" not found in environment "Production"',
		);
	});

	it("reports authentication failures with the status code", async () => {
		mockFetch.mockResolvedValue(
			jsonResponse({ error: "unauthorized" }, false, 401),
		);

		await expect(phaseClient.getSecrets(config, ["DB_URL"])).rejects.toThrow(
			"authentication failed (status 401: unauthorized)",
		);
	});

	it("rejects apps without SSE enabled during testConnection", async () => {
		mockFetch.mockResolvedValueOnce(
			jsonResponse({
				id: "app-123",
				name: "My App",
				sseEnabled: false,
			}),
		);

		await expect(phaseClient.testConnection(config)).rejects.toThrow(
			"enable Server-side Encryption (SSE)",
		);
		expect(mockFetch).toHaveBeenCalledTimes(1);
		expect(mockFetch.mock.calls[0]?.[0]).toBe(
			"https://api.phase.dev/v1/apps/app-123/",
		);
	});

	it("tests connection against the app then secrets listing", async () => {
		mockFetch
			.mockResolvedValueOnce(
				jsonResponse({
					id: "app-123",
					name: "My App",
					sseEnabled: true,
				}),
			)
			.mockResolvedValueOnce(jsonResponse([]));

		await phaseClient.testConnection(config);

		expect(mockFetch).toHaveBeenCalledTimes(2);
		expect(mockFetch.mock.calls[0]?.[0]).toBe(
			"https://api.phase.dev/v1/apps/app-123/",
		);
		expect(mockFetch.mock.calls[1]?.[0]).toBe(
			"https://api.phase.dev/v1/secrets/?app_id=app-123&env=Production&path=%2F",
		);
	});

	it("lists secret names from the configured path", async () => {
		mockFetch.mockResolvedValue(
			jsonResponse([
				{ key: "DB_URL", value: "x", path: "/" },
				{ key: "API_KEY", value: "y", path: "/" },
			]),
		);

		const names = await phaseClient.listSecretNames?.(config);

		expect(names).toEqual(["DB_URL", "API_KEY"]);
	});

	it("resolves env refs end to end through a phase provider", async () => {
		findMany.mockResolvedValue([
			{
				name: "phase-prod",
				providerType: "phase",
				config,
				assignments: assignedEverywhere,
			},
		]);
		mockFetch.mockResolvedValue(
			jsonResponse([{ key: "DB_PASSWORD", value: "s3cret", path: "/" }]),
		);

		const result = await resolveVaultReferences(
			"DB_PASSWORD=${{vault.phase-prod.DB_PASSWORD}}",
			scope,
		);

		expect(result).toBe("DB_PASSWORD=s3cret");
	});
});

describe("vault resolution failures (T-11775)", () => {
	const hashicorp = {
		name: "prov",
		providerType: "hashicorp",
		config: {
			providerType: "hashicorp",
			url: "https://vault.example.com",
			token: "hvs.token",
			mount: "secret",
		},
		assignments: assignedEverywhere,
	};
	const missingField =
		'HashiCorp Vault: field "NOPE" not found in secret "app"';

	it("raises a VaultResolutionError with the provider's own message", async () => {
		findMany.mockResolvedValue([hashicorp]);
		mockFetch.mockResolvedValue(
			jsonResponse({ data: { data: { OTHER: "v" } } }),
		);

		const error = await resolveVaultReferences(
			"APP_FOO=${{vault.prov.app:NOPE}}",
			scope,
		).catch((caught) => caught);

		expect(error).toBeInstanceOf(VaultResolutionError);
		expect(error.message).toBe(missingField);
		expect(error.message).not.toContain("hvs.token");
		expect(getVaultResolutionMessage(error)).toBe(missingField);
	});

	it.each([
		["an unknown provider", [], "FOO=${{vault.nope.SECRET}}"],
		[
			"a provider assigned to another project",
			[{ ...hashicorp, assignments: [{ projectId: "x", environmentIds: [] }] }],
			"FOO=${{vault.prov.app:A}}",
		],
	])("raises a VaultResolutionError for %s", async (_what, providers, env) => {
		findMany.mockResolvedValue(providers);

		const error = await resolveVaultReferences(env, scope).catch(
			(caught) => caught,
		);

		expect(error).toBeInstanceOf(VaultResolutionError);
		expect(getVaultResolutionMessage(error)).toBe(error.message);
	});

	it("finds the failure behind a wrapper, and ignores other errors", () => {
		const inner = new VaultResolutionError("Secret x not found");

		expect(
			getVaultResolutionMessage(new Error("wrapped", { cause: inner })),
		).toBe("Secret x not found");
		expect(getVaultResolutionMessage(new Error("boom"))).toBeNull();
		expect(getVaultResolutionMessage("boom")).toBeNull();
		expect(getVaultResolutionMessage(undefined)).toBeNull();
	});
});

describe("vault values that dotenv cannot read unquoted", () => {
	// Five lines: BEGIN, three body lines, END. Unquoted, dotenv keeps only the first.
	const PEM = [
		"-----BEGIN PRIVATE KEY-----",
		"MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7",
		"Vq8fQ3ZrXg5mJp0sT1uYkL2wN4bD6eH8iK0oP2qR4sU6tW8xY0z",
		"aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2yZ3aB4cD5eF6g==",
		"-----END PRIVATE KEY-----",
	].join("\n");

	const withSecrets = (secrets: Record<string, string>) => {
		findMany.mockResolvedValue([
			{
				name: "prod",
				providerType: "doppler",
				config: { providerType: "doppler", serviceToken: "dp.st.token" },
				assignments: assignedEverywhere,
			},
		]);
		mockFetch.mockResolvedValue(jsonResponse(secrets));
	};

	const application = (
		env: Partial<Record<"env" | "buildArgs" | "buildSecrets", string>>,
	) => ({
		env: env.env ?? null,
		buildArgs: env.buildArgs ?? null,
		buildSecrets: env.buildSecrets ?? null,
		environment: {
			environmentId: "env-1",
			env: "",
			project: { projectId: "proj-1", env: "", organizationId: "org-1" },
		},
	});

	it("keeps a whole PEM key in the compose .env", async () => {
		withSecrets({ PRIVATE_KEY: PEM });

		const resolved = await withResolvedVaultRefs(
			application({ env: "PRIVATE_KEY=${{vault.prod.PRIVATE_KEY}}\nAFTER=1" }),
		);
		const lines = prepareEnvironmentVariablesForFile(resolved.env, "", "");

		expect(lines).toEqual([`PRIVATE_KEY="${PEM}"`, 'AFTER="1"']);
	});

	it("keeps a whole PEM key in the application container Env", async () => {
		withSecrets({ PRIVATE_KEY: PEM });

		const resolved = await withResolvedVaultRefs(
			application({ env: "PRIVATE_KEY=${{vault.prod.PRIVATE_KEY}}\nAFTER=1" }),
		);
		const Env = prepareEnvironmentVariables(
			mergePredefinedEnvVariables({ DOKPLOY_APP_NAME: "app" }, resolved.env),
			resolved.environment.project.env,
			resolved.environment.env,
		);

		expect(Env).toEqual([
			"DOKPLOY_APP_NAME=app",
			`PRIVATE_KEY=${PEM}`,
			"AFTER=1",
		]);
	});

	it("keeps a whole PEM key in build args and build secrets", async () => {
		withSecrets({ PRIVATE_KEY: PEM });

		const resolved = await withResolvedVaultRefs(
			application({
				buildArgs: "SIGNING_KEY=${{vault.prod.PRIVATE_KEY}}\nAFTER=1",
				buildSecrets: "NPM_KEY=${{vault.prod.PRIVATE_KEY}}",
			}),
		);
		const args = prepareEnvironmentVariables(
			resolved.buildArgs ?? null,
			"",
			"",
		);
		const secrets = getEnvironmentVariablesObject(
			resolved.buildSecrets ?? null,
			"",
			"",
		);

		expect(args).toEqual([`SIGNING_KEY=${PEM}`, "AFTER=1"]);
		expect(secrets).toEqual({ NPM_KEY: PEM });
		expect(buildEnvFileContent([["SIGNING_KEY", PEM]])).toBe(
			`SIGNING_KEY='${PEM}'\n`,
		);
	});

	it("keeps a whole PEM key in the application's own .env, read back by dotenv", async () => {
		withSecrets({ PRIVATE_KEY: PEM });

		const resolved = await withResolvedVaultRefs(
			application({ env: "PRIVATE_KEY=${{vault.prod.PRIVATE_KEY}}\nAFTER=1" }),
		);
		const content = getAppEnvFileContent(resolved.env, "", "");

		expect(content).toBe(`PRIVATE_KEY='${PEM}'\nAFTER=1`);
		expect(parse(content)).toEqual({ PRIVATE_KEY: PEM, AFTER: "1" });
	});

	it.each([
		["a #", "pa#ss"],
		["a quote at both ends", '"wrapped"'],
		["surrounding spaces", "  padded  "],
		["a single quote and a newline", "it's\nmulti-line"],
	])("keeps a value with %s whole", async (_what, value) => {
		withSecrets({ VALUE: value });

		const resolved = await resolveVaultReferences(
			"VALUE=${{vault.prod.VALUE}}\nAFTER=1",
			scope,
		);

		expect(parse(resolved ?? "")).toEqual({ VALUE: value, AFTER: "1" });
		expect(prepareEnvironmentVariables(resolved, "", "")).toEqual([
			`VALUE=${value}`,
			"AFTER=1",
		]);
	});

	it("quotes a value holding a single quote with backticks", async () => {
		withSecrets({ VALUE: "it's\nsecret" });

		expect(
			await resolveVaultReferences("VALUE=${{vault.prod.VALUE}}", scope),
		).toBe("VALUE=`it's\nsecret`");
	});

	it("quotes a value holding both a single quote and a backtick with double quotes", async () => {
		withSecrets({ VALUE: "it's `both`\nhunter2" });

		const resolved = await resolveVaultReferences(
			"VALUE=${{vault.prod.VALUE}}\nAFTER=1",
			scope,
		);

		expect(resolved).toBe('VALUE="it\'s `both`\nhunter2"\nAFTER=1');
		expect(parse(resolved ?? "")).toEqual({
			VALUE: "it's `both`\nhunter2",
			AFTER: "1",
		});
	});

	it("refuses a value no dotenv quoting can carry, without echoing it", async () => {
		withSecrets({ VALUE: 'it\'s `all` "three"\nhunter2' });

		const error = await resolveVaultReferences(
			"VALUE=${{vault.prod.VALUE}}",
			scope,
		).catch((caught) => caught);

		expect(error).toBeInstanceOf(VaultResolutionError);
		expect(error.message).toContain('"VALUE"');
		expect(error.message).toContain('"prod"');
		expect(error.message).not.toContain("hunter2");
	});

	it("leaves a value that needs no quotes byte for byte as before", async () => {
		withSecrets({ VALUE: "postgres://user:p@ss$word=1@db:5432/app?x='y'" });

		expect(
			await resolveVaultReferences(
				"VALUE=${{vault.prod.VALUE}}\n  SPACED = ${{vault.prod.VALUE}}  ",
				scope,
			),
		).toBe(
			"VALUE=postgres://user:p@ss$word=1@db:5432/app?x='y'\n  SPACED = postgres://user:p@ss$word=1@db:5432/app?x='y'  ",
		);
	});

	it("leaves a reference the panel already quotes as it was", async () => {
		withSecrets({ VALUE: "a#b\nc" });

		expect(
			await resolveVaultReferences(
				"SINGLE='${{vault.prod.VALUE}}'\nDOUBLE=\"${{vault.prod.VALUE}}\"",
				scope,
			),
		).toBe("SINGLE='a#b\nc'\nDOUBLE=\"a#b\nc\"");
	});

	it("leaves a reference embedded in a longer value as it was when dotenv keeps the secret whole", async () => {
		withSecrets({ VALUE: "abc'def\"g`h=i j" });

		const resolved = await resolveVaultReferences(
			"URL=prefix-${{vault.prod.VALUE}}\nTAIL=${{vault.prod.VALUE}}-suffix\nTOKEN=Bearer ${{vault.prod.VALUE}}",
			scope,
		);

		expect(resolved).toBe(
			"URL=prefix-abc'def\"g`h=i j\nTAIL=abc'def\"g`h=i j-suffix\nTOKEN=Bearer abc'def\"g`h=i j",
		);
		expect(parse(resolved ?? "")).toEqual({
			URL: "prefix-abc'def\"g`h=i j",
			TAIL: "abc'def\"g`h=i j-suffix",
			TOKEN: "Bearer abc'def\"g`h=i j",
		});
	});

	it.each([
		["a #", "abc#def"],
		["a line break", "abc\ndef"],
		["a CRLF", "abc\r\ndef"],
		["a lone CR", "abc\rdef"],
	])(
		"refuses a reference inside a longer unquoted value when the secret holds %s, without echoing it",
		async (_what, secret) => {
			withSecrets({ TOKEN: secret });

			const error = await resolveVaultReferences(
				"TOKEN=Bearer ${{vault.prod.TOKEN}}",
				scope,
			).catch((caught) => caught);

			expect(error).toBeInstanceOf(VaultResolutionError);
			expect(error.message).toContain('"TOKEN"');
			expect(error.message).toContain('"prod"');
			expect(error.message).toContain("quotes in the environment settings");
			expect(error.message).not.toContain("def");
		},
	);

	it("refuses an embedded reference after a whole-value one on another line", async () => {
		withSecrets({ PEM: "line1\nline2", TOKEN: "abc#def" });

		await expect(
			resolveVaultReferences(
				"PEM=${{vault.prod.PEM}}\nURL=https://x/?t=${{vault.prod.TOKEN}}&v=1",
				scope,
			),
		).rejects.toBeInstanceOf(VaultResolutionError);
	});

	it("keeps the whole secret when the panel quotes the longer value", async () => {
		withSecrets({ TOKEN: "abc#def\nghi" });

		const resolved = await resolveVaultReferences(
			"TOKEN='Bearer ${{vault.prod.TOKEN}}'\nAFTER=1",
			scope,
		);

		expect(resolved).toBe("TOKEN='Bearer abc#def\nghi'\nAFTER=1");
		expect(parse(resolved ?? "")).toEqual({
			TOKEN: "Bearer abc#def\nghi",
			AFTER: "1",
		});
	});

	it("leaves a reference in a comment as plain text", async () => {
		withSecrets({ TOKEN: "abc#def" });

		expect(
			await resolveVaultReferences(
				"# TOKEN=Bearer ${{vault.prod.TOKEN}}\nAFTER=1",
				scope,
			),
		).toBe("# TOKEN=Bearer abc#def\nAFTER=1");
	});

	it("leaves a reference inside an earlier multi-line quoted value as it was", async () => {
		withSecrets({ VALUE: "a#b" });

		expect(
			await resolveVaultReferences(
				'BLOCK="first\nNESTED=${{vault.prod.VALUE}}\nlast"',
				scope,
			),
		).toBe('BLOCK="first\nNESTED=a#b\nlast"');
	});
});

describe("quoteDotenvValue reads back through dotenv", () => {
	/** What dotenv returns for a value: it turns CR and CRLF into LF first. */
	const asRead = (value: string) => value.replace(/\r\n?/g, "\n");

	/** The written line between two neighbours, as a whole .env file. */
	const inFile = (written: string) => `BEFORE=1\nK=${written}\nAFTER=2`;

	const PEM_LIKE = [
		"-----BEGIN EC PRIVATE KEY-----",
		"MHcCAQEEIOa+b/c=dEfGh0123456789abcdefABCDEF/+==",
		"-----END EC PRIVATE KEY-----",
	].join("\n");

	it("double-quotes a value holding both ' and ` that dotenv reads back whole", () => {
		const value = "it's `both`#42";

		expect(parse('VALUE="it\'s `both`#42"').VALUE).toBe(value);
		expect(quoteDotenvValue(value)).toBe('"it\'s `both`#42"');
	});

	it("keeps deploying an app whose panel already double-quotes such a value", () => {
		const content = getAppEnvFileContent(
			'VALUE="it\'s `both`#42"\nAFTER=1',
			"",
			"",
		);

		expect(content).toBe('VALUE="it\'s `both`#42"\nAFTER=1');
		expect(parse(content)).toEqual({ VALUE: "it's `both`#42", AFTER: "1" });
	});

	it.each<[string, string, string | null]>([
		["empty", "", ""],
		["a single quote inside", "it's", "it's"],
		["double quotes inside", 'say "hi"', 'say "hi"'],
		["a backtick inside", "back`tick", "back`tick"],
		["equals signs", "a=b==c", "a=b==c"],
		["inner spaces", "two words here", "two words here"],
		["a trailing backslash", "C:\\dir\\", "C:\\dir\\"],
		["a literal \\n escape", "a\\nb", "a\\nb"],
		["unicode", "ünïcødé 🔑 日本語", "ünïcødé 🔑 日本語"],
		["a #", "pa#ss", "'pa#ss'"],
		["only a #", "#", "'#'"],
		["leading and trailing spaces", "  padded  ", "'  padded  '"],
		["a leading space", " lead", "' lead'"],
		["a trailing space", "trail ", "'trail '"],
		["a line break", "one\ntwo", "'one\ntwo'"],
		["a PEM-like block", PEM_LIKE, `'${PEM_LIKE}'`],
		["a value already single-quoted", "'quoted'", "`'quoted'`"],
		["a value already double-quoted", '"quoted"', "'\"quoted\"'"],
		["a value already backticked", "`quoted`", "'`quoted`'"],
		["a ' and a line break", "it's\nmulti", "`it's\nmulti`"],
		["a ', a ` and a #", "it's `both`#42", '"it\'s `both`#42"'],
		["a #, a \\n escape and a '", "a\\nb#c'", "`a\\nb#c'`"],
		["a CRLF line end", "one\r\ntwo", "'one\r\ntwo'"],
		["all three quotes and a #", 'it\'s `all` "three"#', null],
		["' and ` with a \\n escape and a #", "it's `x`\\n#", null],
		["a # and a trailing backslash", "a#b\\", null],
	])("value with %s", (_what, value, expected) => {
		const written = quoteDotenvValue(value);

		expect(written).toBe(expected);
		if (written !== null) {
			expect(parse(`K=${written}`).K).toBe(asRead(value));
			expect(parse(inFile(written))).toEqual({
				BEFORE: "1",
				K: asRead(value),
				AFTER: "2",
			});
		}
	});

	it("writes every value that needs no quotes byte for byte, as before the quoting", () => {
		const plain = [
			"",
			"1",
			"postgres://user:p@ss$word=1@db:5432/app?x='y'",
			'{"json":true,"list":[1,2]}',
			"it's ok",
			"a`b",
			"x\\",
			"ünïcødé 🔑",
			"tab\tinside",
		];
		const env = plain.map((value, index) => `V${index}=${value}`).join("\n");

		for (const value of plain) {
			expect(dotenvValueNeedsQuotes(value)).toBe(false);
			expect(quoteDotenvValue(value)).toBe(value);
		}
		// Before the quoting, the app's .env was prepareEnvironmentVariables joined.
		expect(getAppEnvFileContent(env, "", "")).toBe(
			prepareEnvironmentVariables(env, "", "").join("\n"),
		);
	});

	it("round-trips a seeded spread of awkward values, or refuses them", () => {
		// mulberry32: a fixed seed, so a failure is the same on every run.
		let seed = 0x5eed660;
		const random = () => {
			seed = (seed + 0x6d2b79f5) | 0;
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
		const alphabet = [..."ab=#'\"` \\\n\r$", "é", "🔑", "\\n", "\\r", "\r\n"];
		let refused = 0;
		for (let round = 0; round < 3000; round++) {
			const length = Math.floor(random() * 10);
			let value = "";
			for (let i = 0; i < length; i++) {
				value += alphabet[Math.floor(random() * alphabet.length)];
			}
			const written = quoteDotenvValue(value);
			if (!dotenvValueNeedsQuotes(value)) expect(written).toBe(value);
			if (written === null) {
				refused++;
				continue;
			}
			expect(parse(inFile(written))).toEqual({
				BEFORE: "1",
				K: asRead(value),
				AFTER: "2",
			});
		}
		// Most awkward values have a form; only the truly unquotable ones are refused.
		expect(refused).toBeLessThan(3000 / 4);
	});
});
