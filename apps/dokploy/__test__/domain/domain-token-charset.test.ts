import {
	apiCreateDomain,
	apiSetForwardAuthSettings,
	apiUpdateDomain,
} from "@dokploy/server/db/schema";
import { apiUpdateCompose } from "@dokploy/server/db/schema/compose";
import { getDomainTokenError } from "@dokploy/server/db/validations/domain";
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

	it("allows dots in a cert resolver and in a middleware name, not in an entrypoint", () => {
		expect(
			apiCreateDomain.safeParse({
				...base,
				customCertResolver: "le.eu-west",
				middlewares: [
					`stripprefix-${"app".repeat(30)}.x-12@docker`,
					"my.mw@file",
				],
			}).success,
		).toBe(true);
		expect(
			apiCreateDomain.safeParse({ ...base, customEntrypoint: "web.secure" })
				.success,
		).toBe(false);
		// A resolver stays at 64 characters, a middleware name may reach 128.
		expect(
			apiCreateDomain.safeParse({ ...base, customCertResolver: "x".repeat(65) })
				.success,
		).toBe(false);
		expect(
			apiCreateDomain.safeParse({ ...base, middlewares: ["m".repeat(128)] })
				.success,
		).toBe(true);
		expect(
			apiCreateDomain.safeParse({ ...base, middlewares: ["m".repeat(129)] })
				.success,
		).toBe(false);
	});

	it.each(["a=b", "a b", "a\nb", "a`b", "a,b", "a/b", ".lead"])(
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

	it("validates the preview and forward-auth cert resolvers too", () => {
		expect(
			apiUpdateCompose.safeParse({
				composeId: "c1",
				previewCustomCertResolver: "le.x=1",
			}).success,
		).toBe(false);
		expect(
			apiUpdateCompose.safeParse({
				composeId: "c1",
				previewCustomCertResolver: "my-resolver",
			}).success,
		).toBe(true);
		const forwardAuth = { serverId: null, authDomain: "auth.example.com" };
		expect(
			apiSetForwardAuthSettings.safeParse({
				...forwardAuth,
				customCertResolver: "le\nx",
			}).success,
		).toBe(false);
		expect(
			apiSetForwardAuthSettings.safeParse({
				...forwardAuth,
				customCertResolver: "letsencrypt",
			}).success,
		).toBe(true);
	});

	it("getDomainTokenError, used at the createDomain / updateDomainById sink, checks only the fields present", () => {
		expect(getDomainTokenError({})).toBeNull();
		expect(getDomainTokenError({ customEntrypoint: null })).toBeNull();
		expect(getDomainTokenError({ customEntrypoint: "websecure" })).toBeNull();
		expect(
			getDomainTokenError({ customEntrypoint: "web.rule=Host(`x`)" }),
		).toMatch(/Entrypoint/);
		expect(getDomainTokenError({ customCertResolver: "a b" })).toMatch(
			/resolver/i,
		);
		expect(getDomainTokenError({ middlewares: ["a,b"] })).toMatch(/Middleware/);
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
