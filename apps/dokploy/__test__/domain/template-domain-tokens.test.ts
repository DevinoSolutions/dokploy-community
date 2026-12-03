import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	insert: vi.fn(),
	update: vi.fn(),
	validateDomainRestriction: vi.fn(async () => ({ valid: true })),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		transaction: async (fn: (tx: unknown) => unknown) =>
			fn({ insert: mocks.insert }),
		update: mocks.update,
	},
}));
vi.mock("@dokploy/server/utils/wildcard-restriction", () => ({
	validateDomainRestriction: mocks.validateDomainRestriction,
}));
vi.mock("@dokploy/server/utils/traefik/domain", () => ({
	manageDomain: vi.fn(async () => {}),
}));
vi.mock("@dokploy/server/services/application", () => ({
	findApplicationById: vi.fn(),
}));

import {
	createDomain,
	updateDomainById,
} from "@dokploy/server/services/domain";
import type { CompleteTemplate } from "@dokploy/server/templates/processors";
import { processTemplate } from "@dokploy/server/templates/processors";

const schema = { projectName: "t", serverIp: "127.0.0.1" };

beforeEach(() => vi.clearAllMocks());

// T-23087: a compose template (TOML) can carry any key on a domain table, and
// compose.import / deployTemplate / apply-template hand them to createDomain
// without any zod schema in between.
describe("template domains cannot smuggle Traefik label fields", () => {
	const hostile = {
		serviceName: "web",
		port: 80,
		host: "x.example.com",
		customEntrypoint: "web.rule=Host(`x`)",
		customCertResolver: "a b",
		middlewares: ["a,b"],
	};

	it("processDomains copies only the template fields", () => {
		const template = {
			metadata: {} as never,
			variables: {},
			config: { domains: [hostile], env: {} },
		} as unknown as CompleteTemplate;
		const [domain] = processTemplate(template, schema).domains;
		expect(domain).toEqual({
			serviceName: "web",
			port: 80,
			host: "x.example.com",
		});
		expect(domain).not.toHaveProperty("customEntrypoint");
		expect(domain).not.toHaveProperty("middlewares");
	});

	it("createDomain refuses a domain with a label-injecting entrypoint", async () => {
		await expect(
			createDomain({ ...hostile, composeId: "c1" } as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.insert).not.toHaveBeenCalled();
	});

	it("createDomain refuses a bad resolver or middleware on their own", async () => {
		for (const patch of [
			{ customCertResolver: "a=b" },
			{ middlewares: ["auth file"] },
		]) {
			await expect(
				createDomain({
					host: "x.example.com",
					composeId: "c1",
					...patch,
				} as never),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		expect(mocks.insert).not.toHaveBeenCalled();
	});

	it("updateDomainById refuses them too, and passes updates without those fields", async () => {
		await expect(
			updateDomainById("d1", { customEntrypoint: "a.b=c" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.update).not.toHaveBeenCalled();

		mocks.update.mockReturnValue({
			set: () => ({
				where: () => ({ returning: async () => [{ domainId: "d1" }] }),
			}),
		});
		await expect(updateDomainById("d1", { enabled: false })).resolves.toEqual({
			domainId: "d1",
		});
	});
});

describe("template domain paths", () => {
	const withPath = (domainPath: unknown) =>
		processTemplate(
			{
				metadata: {} as never,
				variables: {},
				config: {
					domains: [
						{
							serviceName: "web",
							port: 80,
							host: "x.example.com",
							path: domainPath,
						},
					],
					env: {},
				},
			} as unknown as CompleteTemplate,
			schema,
		).domains[0];

	it("keeps a valid path", () => {
		expect(withPath("/api")?.path).toBe("/api");
	});

	it.each(["/a b", "/x`y", "/$(id)", "api", "", 5, {}, null])(
		"drops the path %j",
		(domainPath) => {
			const domain = withPath(domainPath);
			expect(domain).not.toHaveProperty("path");
			expect(domain?.host).toBe("x.example.com");
		},
	);
});
