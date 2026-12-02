import { apiCreateDomain, apiUpdateDomain } from "@dokploy/server/db/schema";
import { describe, expect, it } from "vitest";

const base = {
	host: "app.example.com",
	customCertResolver: "",
	applicationId: "app-1",
};

describe("domain token charset (T-23087)", () => {
	it("accepts plain entrypoint, resolver and middleware names", () => {
		const result = apiCreateDomain.safeParse({
			...base,
			customEntrypoint: "websecure-2_x",
			customCertResolver: "my-resolver_1",
			middlewares: ["auth", "rate-limit@file", "uptimely-web-retry@docker"],
		});
		expect(result.success).toBe(true);
	});

	it("keeps the empty and null values the forms send", () => {
		expect(
			apiCreateDomain.safeParse({ ...base, customEntrypoint: null }).success,
		).toBe(true);
		expect(
			apiCreateDomain.safeParse({ ...base, customEntrypoint: "" }).success,
		).toBe(true);
		expect(apiCreateDomain.safeParse(base).success).toBe(true);
	});

	it.each([
		"web.rule=Host(`x`)",
		"a=b",
		"a/b",
		"a b",
		"a`b",
		'a"b',
		"a'b",
		"a\nb",
		"-leading",
		"a.b",
		"x".repeat(65),
	])("rejects customEntrypoint %j", (customEntrypoint) => {
		expect(
			apiCreateDomain.safeParse({ ...base, customEntrypoint }).success,
		).toBe(false);
	});

	it.each(["le.x", "a=b", "a b", "a\nb", "a`b", "a,b"])(
		"rejects customCertResolver %j",
		(customCertResolver) => {
			expect(
				apiCreateDomain.safeParse({
					...base,
					certificateType: "custom",
					customCertResolver,
				}).success,
			).toBe(false);
		},
	);

	it.each([
		"a b",
		"a,b",
		"a=b",
		"a`b",
		"a@",
		"a@b@c",
		"@file",
		"a@fi le",
		"a\nb",
		"",
	])("rejects the middleware %j", (middleware) => {
		expect(
			apiCreateDomain.safeParse({ ...base, middlewares: [middleware] }).success,
		).toBe(false);
	});

	it("applies to updates too", () => {
		const update = (patch: Record<string, unknown>) =>
			apiUpdateDomain.safeParse({
				domainId: "d1",
				...base,
				...patch,
			}).success;
		expect(update({ customEntrypoint: "web" })).toBe(true);
		expect(update({ customEntrypoint: "web.x=y" })).toBe(false);
		expect(update({ middlewares: ["auth@file"] })).toBe(true);
		expect(update({ middlewares: ["auth file"] })).toBe(false);
	});
});
