import type { resyncVaultConfigSchema } from "@dokploy/server/db/schema";
import { decryptValue } from "@dokploy/server/lib/encryption";
import { trimTrailingSlashes } from "@dokploy/server/utils/integrations/base-url";
import type { z } from "zod";
import { hashicorpClient } from "./hashicorp";
import { createOutageFetch } from "./resync-outage";
import {
	parseResyncReference,
	resyncMount,
	resyncNamespace,
} from "./resync-reference";
import {
	type VaultClient,
	type VaultCredentialInfo,
	type VaultFetch,
	vaultFetch,
} from "./types";

type ResyncConfig = z.infer<typeof resyncVaultConfigSchema>;

// The fork stores the server token encrypted (services/vault-provider.ts,
// sealVaultProviderConfig). It is decrypted here, right before a request, and
// nowhere else; a plaintext token (typed in the form, not saved yet) passes
// through decryptValue unchanged.
const plainToken = (config: ResyncConfig) => {
	try {
		return decryptValue(config.token);
	} catch {
		throw new Error(
			"Resync: the stored server token cannot be decrypted (ENCRYPTION_KEY or BETTER_AUTH_SECRET changed since it was saved). Enter the token again.",
		);
	}
};

// No Resync request follows a redirect: fetch would send X-Vault-Token and
// X-Vault-Namespace on to whatever host a 3xx names (only Authorization and
// Cookie are dropped across origins). "manual" hands the 3xx back as the
// answer, so it fails like any other error status.
const NO_REDIRECTS = "manual" as const;

// Resync runs OpenBao, so the HashiCorp client makes the reads (same KV v2
// reads and listing); this client derives the namespace and mount from
// Resync's ids, checks that the token is a Resync server token, and rewrites
// the errors so they name Resync.
const toOpenBaoConfig = (config: ResyncConfig, fetch?: VaultFetch) => ({
	providerType: "hashicorp" as const,
	url: config.url,
	token: plainToken(config),
	namespace: resyncNamespace(config.organizationId),
	mount: resyncMount(config.projectId),
	redirect: NO_REDIRECTS,
	fetch,
});

const HASHICORP_PREFIX = "HashiCorp Vault: ";

type Hints = Partial<Record<number, string>>;

const REDIRECT_HINT =
	"the engine answered with a redirect, and Dokploy never follows one with the token. Set the Engine URL to the address the engine itself serves";
const redirectHints: Hints = {
	301: REDIRECT_HINT,
	302: REDIRECT_HINT,
	303: REDIRECT_HINT,
	307: REDIRECT_HINT,
	308: REDIRECT_HINT,
};

const readHints: Hints = {
	...redirectHints,
	403: "the token cannot read it. A Resync server token reads only the environment (or the one entry) it was created for",
	404: "nothing is stored there. Check the environment and entry names",
};

const tokenHints = (config: ResyncConfig): Hints => ({
	...redirectHints,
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

// What a failed request reports: the error's name and its cause's code
// (TypeError: ECONNREFUSED, TimeoutError), never a message. fetch puts the
// whole header value in some (an invalid X-Vault-Token is quoted in full) and
// the whole URL, userinfo included, in others.
const describeFailure = (error: unknown) => {
	if (!(error instanceof Error)) {
		return "unknown error";
	}
	const name = /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "Error";
	const code = (error.cause as { code?: unknown } | undefined)?.code;
	return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)
		? `${name}: ${code}`
		: name;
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
		`Resync: request to ${engineHost(config.url)} failed (${describeFailure(error)})`,
		{ cause: error },
	);
};

/** What a Resync server token is allowed to read, taken from its one policy. */
export type ResyncServerToken = VaultCredentialInfo & {
	expiresAt: Date;
	policy: string;
	environment: string;
	/** Set for a server limited to one entry: Resync's server id. */
	server?: string;
};

type LookupSelf = {
	data?: {
		policies?: unknown;
		identity_policies?: unknown;
		namespace_path?: unknown;
		expire_time?: unknown;
	};
};

const stringList = (value: unknown): string[] | null =>
	value === undefined || value === null
		? []
		: Array.isArray(value) && value.every((v) => typeof v === "string")
			? (value as string[])
			: null;

const describePolicies = (policies: string[]) => {
	if (policies.length === 0) {
		return "no policy";
	}
	const shown = policies.slice(0, 5).map((p) => `"${p}"`);
	const more = policies.length > 5 ? ` and ${policies.length - 5} more` : "";
	return `${policies.length === 1 ? "the policy" : `${policies.length} policies:`} ${shown.join(", ")}${more}`;
};

/**
 * Checks the answer of lookup-self against the shape of a Resync server
 * token, and nothing looser: control mints it from the role m-<server> with
 * exactly one policy (reconcile.MachinePolicyName), p-<project>-<env>-m for a
 * server of a whole environment, p-<project>-<env>-m-<server> for a server
 * limited to one entry, no default policy, no identity policies, in the
 * organization's namespace, and always with an expiry (720 h at most). A
 * member's or an operator's token, a token of another project or another
 * organization, or one that never expires is refused.
 */
export const checkResyncServerToken = (
	config: Pick<ResyncConfig, "organizationId" | "projectId">,
	body: LookupSelf,
): ResyncServerToken => {
	const data = body.data ?? {};
	const namespace = resyncNamespace(config.organizationId);
	const expected = `p-${config.projectId}-<env>-m (or p-${config.projectId}-<env>-m-<server> for one entry)`;
	const refuse = (why: string): never => {
		throw new Error(
			`Resync: this is not a Resync server token for project p-${config.projectId}: ${why}. Use the read-only token Resync shows when you connect a server; it holds exactly one policy, ${expected}`,
		);
	};

	if (data.namespace_path !== `${namespace}/`) {
		refuse(
			typeof data.namespace_path === "string"
				? `it belongs to namespace "${data.namespace_path.replace(/\/$/, "") || "(root)"}", not ${namespace}`
				: "the engine did not say which namespace it belongs to",
		);
	}
	const policies = stringList(data.policies);
	const identityPolicies = stringList(data.identity_policies);
	if (policies === null || identityPolicies === null) {
		return refuse("the engine's answer about its policies is malformed");
	}
	if (identityPolicies.length > 0) {
		refuse(
			`it also holds identity policies (${describePolicies(identityPolicies)})`,
		);
	}
	const policy = policies.length === 1 ? policies[0] : undefined;
	// projectId matched ^[a-z0-9]{3,32}$ in the config schema, so it is safe
	// inside a pattern.
	const match = policy
		? new RegExp(
				`^p-${config.projectId}-([a-z0-9]{3,32})-m(?:-([a-z0-9]{3,32}))?$`,
			).exec(policy)
		: null;
	if (!policy || !match) {
		return refuse(`it holds ${describePolicies(policies)}`);
	}
	if (typeof data.expire_time !== "string" || data.expire_time === "") {
		return refuse("it never expires, and a Resync server token always does");
	}
	const expiresAt = new Date(data.expire_time);
	if (Number.isNaN(expiresAt.getTime())) {
		return refuse("the engine's expiry time for it is malformed");
	}
	return {
		expiresAt,
		policy,
		environment: match[1] as string,
		...(match[2] ? { server: match[2] } : {}),
	};
};

/** lookup-self in the organization's namespace, then the server-token check. */
export const inspectResyncToken = async (
	config: ResyncConfig,
	fetch: VaultFetch = vaultFetch,
): Promise<ResyncServerToken> => {
	const openBao = toOpenBaoConfig(config);
	let response: Response;
	try {
		response = await fetch(
			`${trimTrailingSlashes(config.url)}/v1/auth/token/lookup-self`,
			{
				headers: {
					"X-Vault-Token": openBao.token,
					"X-Vault-Namespace": openBao.namespace,
				},
				redirect: openBao.redirect,
			},
		);
	} catch (error) {
		throw asResyncError(error, config, {});
	}
	if (!response.ok) {
		const hint = tokenHints(config)[response.status];
		throw new Error(
			`Resync: token validation failed (status ${response.status})${hint ? `: ${hint}` : ""}`,
		);
	}
	let body: LookupSelf;
	try {
		body = (await response.json()) as LookupSelf;
	} catch {
		throw new Error(
			`Resync: ${engineHost(config.url)} answered token validation with something that is not JSON`,
		);
	}
	return checkResyncServerToken(config, body);
};

export const resyncClient: VaultClient<ResyncConfig> = {
	async getSecrets(config, refs, observer) {
		// Every reference is checked before the first request is made.
		const parsed = refs.map((ref) => {
			const { env, path, key } = parseResyncReference(ref);
			return { ref, env, openBaoRef: `${path}:${key}` };
		});

		// Each read starts with lookup-self: the token must still be a server
		// token, and its expiry is reported back so Dokploy can show it.
		// Only this path waits out an outage: it is the deploy. A person who saves
		// or tests the provider, or opens the picker, gets the answer at once.
		const fetch =
			observer?.waitForOutage === false
				? vaultFetch
				: createOutageFetch(engineHost(config.url));
		const token = await inspectResyncToken(config, fetch);
		observer?.onCredential?.(token);
		const elsewhere = parsed.find((p) => p.env !== token.environment);
		if (elsewhere) {
			throw new Error(
				`Resync: the reference "${elsewhere.ref}" reads environment "${elsewhere.env}", but this provider's server token reads only "${token.environment}". Use a provider whose token Resync created for "${elsewhere.env}"`,
			);
		}

		let values: Record<string, string>;
		try {
			values = await hashicorpClient.getSecrets(
				toOpenBaoConfig(config, fetch),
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
		await inspectResyncToken(config);
	},

	async inspectCredential(config) {
		return await inspectResyncToken(config);
	},

	async listSecretNames(config) {
		// The same server-token check as a read and Test connection: the picker
		// lists nothing for a token that is not one.
		await inspectResyncToken(config);
		try {
			return (
				(await hashicorpClient.listSecretNames?.(toOpenBaoConfig(config))) ?? []
			);
		} catch (error) {
			throw asResyncError(error, config, readHints);
		}
	},
};
