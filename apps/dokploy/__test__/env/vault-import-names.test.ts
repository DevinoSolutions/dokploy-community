import { describe, expect, it } from "vitest";
import { importedVariableNames } from "@/lib/vault-import-names";

describe("the variable names Import from Vault proposes", () => {
	it("uses the key of a Resync secret, not its environment and entry", () => {
		expect(
			importedVariableNames(
				["prod/app:DATABASE_URL", "prod/app:REDIS_URL"],
				"resync",
			),
		).toEqual(["DATABASE_URL", "REDIS_URL"]);
	});

	it("keeps the whole name where two Resync entries hold the same key", () => {
		expect(
			importedVariableNames(
				["prod/app:TOKEN", "prod/worker:TOKEN", "prod/app:PORT"],
				"resync",
			),
		).toEqual(["PROD_APP_TOKEN", "PROD_WORKER_TOKEN", "PORT"]);
	});

	it("leaves the names of every other provider as they are", () => {
		expect(importedVariableNames(["db/main:password"], "hashicorp")).toEqual([
			"DB_MAIN_PASSWORD",
		]);
		expect(importedVariableNames(["API_KEY", "2fa-secret"], "doppler")).toEqual(
			["API_KEY", "_2FA_SECRET"],
		);
		expect(importedVariableNames(["--"], undefined)).toEqual(["SECRET"]);
	});
});
