import type { resyncVaultConfigSchema } from "@dokploy/server/db/schema";
import type { z } from "zod";
import { hashicorpClient } from "./hashicorp";
import {
	parseResyncReference,
	resyncMount,
	resyncNamespace,
} from "./resync-reference";
import type { VaultClient } from "./types";

type ResyncConfig = z.infer<typeof resyncVaultConfigSchema>;

// Resync runs OpenBao, so the HashiCorp client makes the requests (same KV v2
// reads, lookup-self and listing); this client only derives the namespace and
// mount from Resync's ids and rewrites the errors so they name Resync.
const toOpenBaoConfig = (config: ResyncConfig) => ({
	providerType: "hashicorp" as const,
	url: config.url,
	token: config.token,
	namespace: resyncNamespace(config.organizationId),
	mount: resyncMount(config.projectId),
});

const HASHICORP_PREFIX = "HashiCorp Vault: ";

type Hints = Partial<Record<number, string>>;

const readHints: Hints = {
	403: "the token cannot read it. A Resync server token reads only the environment (or the one entry) it was created for",
	404: "nothing is stored there. Check the environment and entry names",
};

const tokenHints = (config: ResyncConfig): Hints => ({
	403: `the engine refused the token in namespace ${resyncNamespace(config.organizationId)}. Check the Organization ID, and that the token is not revoked or expired`,
	404: `the engine has no namespace ${resyncNamespace(config.organizationId)}. Check the Organization ID`,
});

const engineHost = (url: string) => {
	try {
		return new URL(url).host;
	} catch {
		return "the Resync engine";
	}
};

const asResyncError = (error: unknown, config: ResyncConfig, hints: Hints) => {
	const message = error instanceof Error ? error.message : String(error);
	if (message.startsWith("Resync: ")) {
		return error;
	}
	if (message.startsWith(HASHICORP_PREFIX)) {
		const status = Number(/\(status (\d{3})\)$/.exec(message)?.[1]);
		const hint = hints[status];
		return new Error(
			`Resync: ${message.slice(HASHICORP_PREFIX.length)}${hint ? `: ${hint}` : ""}`,
			{ cause: error },
		);
	}
	return new Error(
		`Resync: request to ${engineHost(config.url)} failed (${message})`,
		{ cause: error },
	);
};

export const resyncClient: VaultClient<ResyncConfig> = {
	async getSecrets(config, refs) {
		// Every reference is checked before the first request is made.
		const parsed = refs.map((ref) => {
			const { path, key } = parseResyncReference(ref);
			return { ref, openBaoRef: `${path}:${key}` };
		});

		let values: Record<string, string>;
		try {
			values = await hashicorpClient.getSecrets(
				toOpenBaoConfig(config),
				parsed.map((p) => p.openBaoRef),
			);
		} catch (error) {
			throw asResyncError(error, config, readHints);
		}

		const result: Record<string, string> = {};
		for (const { ref, openBaoRef } of parsed) {
			const value = values[openBaoRef];
			if (value !== undefined) {
				result[ref] = value;
			}
		}
		return result;
	},

	async testConnection(config) {
		try {
			await hashicorpClient.testConnection(toOpenBaoConfig(config));
		} catch (error) {
			throw asResyncError(error, config, tokenHints(config));
		}
	},

	async listSecretNames(config) {
		return (
			(await hashicorpClient.listSecretNames?.(toOpenBaoConfig(config))) ?? []
		);
	},
};
