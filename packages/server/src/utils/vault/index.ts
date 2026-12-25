import { db } from "@dokploy/server/db";
import {
	type VaultProviderConfig,
	vaultProvider,
} from "@dokploy/server/db/schema";
import { eq } from "drizzle-orm";
import {
	quoteDotenvValue,
	UNQUOTABLE_DOTENV_VALUE,
} from "../docker/dotenv-quote";
import { awsClient } from "./aws";
import { awsParameterStoreClient } from "./aws-parameter-store";
import { azureClient } from "./azure";
import { dopplerClient } from "./doppler";
import { VaultResolutionError } from "./errors";
import { hashicorpClient } from "./hashicorp";
import { infisicalClient } from "./infisical";
import { phaseClient } from "./phase";
import { resyncClient } from "./resync";
import { scalewayClient } from "./scaleway";
import type {
	VaultClient,
	VaultCredentialInfo,
	VaultReadObserver,
} from "./types";

export { getVaultResolutionMessage, VaultResolutionError } from "./errors";

export const VAULT_REF_REGEX = /\$\{\{vault\.([a-zA-Z0-9_-]+)\.([^}]+)\}\}/g;

const clients: Record<VaultProviderConfig["providerType"], VaultClient> = {
	hashicorp: hashicorpClient as VaultClient,
	infisical: infisicalClient as VaultClient,
	aws: awsClient as VaultClient,
	"aws-parameter-store": awsParameterStoreClient as VaultClient,
	doppler: dopplerClient as VaultClient,
	azure: azureClient as VaultClient,
	scaleway: scalewayClient as VaultClient,
	phase: phaseClient as VaultClient,
	resync: resyncClient as VaultClient,
};

export const getVaultClient = (
	providerType: VaultProviderConfig["providerType"],
) => clients[providerType];

const refKey = (providerName: string, ref: string) =>
	`${providerName}\u0000${ref}`;

export type VaultResolutionScope = {
	organizationId: string;
	projectId: string;
	environmentId?: string;
};

export const isVaultProviderAssigned = (
	assignments: { projectId: string; environmentIds: string[] }[],
	projectId: string,
	environmentId?: string,
) =>
	assignments.some(
		(assignment) =>
			assignment.projectId === projectId &&
			(assignment.environmentIds.length === 0 ||
				!environmentId ||
				assignment.environmentIds.includes(environmentId)),
	);

export const resolveVaultReferences = async (
	rawEnv: string | null | undefined,
	scope?: VaultResolutionScope,
): Promise<string | null> => {
	if (!rawEnv) {
		return rawEnv ?? null;
	}

	const matches = [...rawEnv.matchAll(VAULT_REF_REGEX)];
	if (matches.length === 0) {
		return rawEnv;
	}

	if (!scope) {
		throw new VaultResolutionError(
			"Vault references (${{vault.*}}) are not supported in this context",
		);
	}

	const resolved = await resolveVaultRefValues(
		matches.map((match) => ({
			provider: match[1] as string,
			ref: match[2] as string,
		})),
		scope,
	);

	const placements = findRefPlacements(rawEnv);

	return rawEnv.replace(
		VAULT_REF_REGEX,
		(_, providerName: string, ref: string, offset: number) => {
			const value = resolved.get(refKey(providerName, ref)) ?? "";
			const placement = placements.get(offset);
			if (placement === undefined) return value;
			if (placement === "inside-unquoted") {
				// Unquoted, dotenv ends the value at the first # or line break, so
				// the rest of the secret (and of the value) would be dropped silently.
				if (/[#\r\n]/.test(value)) {
					throw new VaultResolutionError(
						`Secret "${ref}" from vault provider "${providerName}" holds a # or a line break, and its reference sits inside a longer unquoted value, where dotenv would cut the value there. Put the whole value in quotes in the environment settings (for example KEY='prefix-\${{vault.${providerName}.${ref}}}').`,
					);
				}
				return value;
			}
			const written = quoteDotenvValue(value);
			if (written === null) {
				throw new VaultResolutionError(
					`Secret "${ref}" from vault provider "${providerName}" ${UNQUOTABLE_DOTENV_VALUE}. Change the secret, or put the reference inside quotes in the environment settings.`,
				);
			}
			return written;
		},
	);
};

/** One `${{vault.<provider>.<ref>}}` reference, without its value. */
export type VaultRef = { provider: string; ref: string };

/** Every vault reference in `text`, in order of appearance (duplicates kept). */
export const findVaultRefs = (text: string | null | undefined): VaultRef[] =>
	text
		? [...text.matchAll(VAULT_REF_REGEX)].map((match) => ({
				provider: match[1] as string,
				ref: match[2] as string,
			}))
		: [];

/** Key of a resolved value in the map `resolveVaultRefValues` returns. */
export const vaultRefKey = (ref: VaultRef) => refKey(ref.provider, ref.ref);

/**
 * Resolves `refs` with the rules every deploy uses: the provider must exist in
 * the organization and be assigned to the project/environment, each provider is
 * asked once for all of its refs, and a missing value is an error. Returns the
 * values keyed by `vaultRefKey`. Throws VaultResolutionError on any failure.
 */
export const resolveVaultRefValues = async (
	refs: VaultRef[],
	scope: VaultResolutionScope,
	options: Pick<VaultReadObserver, "waitForOutage"> = {},
): Promise<Map<string, string>> => {
	const refsByProvider = new Map<string, Set<string>>();
	for (const { provider: providerName, ref } of refs) {
		const providerRefs = refsByProvider.get(providerName) ?? new Set<string>();
		providerRefs.add(ref);
		refsByProvider.set(providerName, providerRefs);
	}
	const resolved = new Map<string, string>();
	if (refsByProvider.size === 0) {
		return resolved;
	}

	const providers = await db.query.vaultProvider.findMany({
		where: eq(vaultProvider.organizationId, scope.organizationId),
	});

	await Promise.all(
		[...refsByProvider.entries()].map(async ([providerName, refs]) => {
			const provider = providers.find((p) => p.name === providerName);
			if (!provider) {
				throw new VaultResolutionError(
					`Vault provider "${providerName}" not found. Configure it in Settings -> Secrets Providers.`,
				);
			}
			if (
				!isVaultProviderAssigned(
					provider.assignments,
					scope.projectId,
					scope.environmentId,
				)
			) {
				throw new VaultResolutionError(
					`Vault provider "${providerName}" is not enabled for this project/environment. Assign it in Settings -> Secrets Providers.`,
				);
			}
			const client = clients[provider.providerType];
			let values: Record<string, string>;
			let credential: VaultCredentialInfo | undefined;
			try {
				values = await client.getSecrets(provider.config, [...refs], {
					...options,
					onCredential: (info) => {
						credential = info;
					},
				});
			} catch (error) {
				// The provider's own message ("field X not found in secret Y") is
				// what the deploy log shows, and what the deployment must show.
				throw new VaultResolutionError(
					error instanceof Error ? error.message : String(error),
					{ cause: error },
				);
			}
			for (const ref of refs) {
				const value = values[ref];
				if (value === undefined) {
					throw new VaultResolutionError(
						`Secret "${ref}" not found in vault provider "${providerName}"`,
					);
				}
				resolved.set(refKey(providerName, ref), value);
			}
			if (credential) {
				// The expiry the provider card shows, refreshed by every deploy.
				const expiresAt = credential.expiresAt?.toISOString() ?? null;
				if (expiresAt !== provider.credentialExpiresAt) {
					await db
						.update(vaultProvider)
						.set({ credentialExpiresAt: expiresAt })
						.where(eq(vaultProvider.vaultProviderId, provider.vaultProviderId));
				}
			}
		}),
	);

	return resolved;
};

/**
 * dotenv's own line rule (16.4.5 `LINE`), with `d` for the value's offsets.
 * Kept identical so the panel text is split exactly as `parse` splits it.
 */
const DOTENV_LINE =
	/(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/dgm;

/** One of dotenv's quoted value forms, the whole of the (masked) value text. */
const DOTENV_QUOTED_VALUE =
	/^\s*(?:'(?:\\'|[^'])*'|"(?:\\"|[^"])*"|`(?:\\`|[^`])*`)\s*$/;

/**
 * Where each `${{vault.*}}` reference sits, by its offset:
 * - `whole`: the whole, unquoted value of its line (`KEY=${{vault.p.ref}}`,
 *   spaces around allowed). Quoted when the secret needs it.
 * - `inside-unquoted`: part of a longer unquoted value
 *   (`KEY=Bearer ${{vault.p.ref}}`). Substituted as plain text, and refused
 *   when the secret holds a `#` or a line break, which dotenv would cut at.
 * A reference that is not in the map (inside a value the panel quotes, inside
 * another key's quoted block, or in a comment) keeps the plain text
 * substitution it always had. Each reference is masked first so a `#` or quote
 * inside its path does not change how the line splits.
 */
const findRefPlacements = (rawEnv: string) => {
	const refEnds = new Map<number, number>();
	const masked = rawEnv.replace(VAULT_REF_REGEX, (match, ...args) => {
		const offset = args[2] as number;
		refEnds.set(offset, offset + match.length);
		return "v".repeat(match.length);
	});

	const placements = new Map<number, "whole" | "inside-unquoted">();
	for (const line of masked.matchAll(DOTENV_LINE)) {
		const span = line.indices?.[2];
		if (!span) continue;
		const text = masked.slice(span[0], span[1]);
		if (DOTENV_QUOTED_VALUE.test(text)) continue;
		const start = span[0] + (text.length - text.trimStart().length);
		const end = span[1] - (text.length - text.trimEnd().length);
		for (const [refStart, refEnd] of refEnds) {
			if (refStart < start || refEnd > end) continue;
			placements.set(
				refStart,
				refStart === start && refEnd === end ? "whole" : "inside-unquoted",
			);
		}
	}
	return placements;
};

export type EnvBearingEntity = {
	env: string | null;
	buildArgs?: string | null;
	buildSecrets?: string | null;
	environment: {
		environmentId: string;
		env: string | null;
		project: {
			projectId: string;
			env: string | null;
			organizationId: string;
		};
	};
};

/** The scope a deploy of `entity` resolves its vault references in. */
export const vaultScopeOf = (
	entity: EnvBearingEntity,
): VaultResolutionScope => ({
	organizationId: entity.environment.project.organizationId,
	projectId: entity.environment.project.projectId,
	environmentId: entity.environment.environmentId,
});

export const withResolvedVaultRefs = async <T extends EnvBearingEntity>(
	entity: T,
): Promise<T> => {
	const scope = vaultScopeOf(entity);
	const resolve = (value: string | null | undefined) =>
		resolveVaultReferences(value ?? null, scope);

	const resolved: T = {
		...entity,
		env: await resolve(entity.env),
		environment: {
			...entity.environment,
			env: await resolve(entity.environment.env),
			project: {
				...entity.environment.project,
				env: await resolve(entity.environment.project.env),
			},
		},
	};

	if (entity.buildArgs !== undefined) {
		resolved.buildArgs = await resolve(entity.buildArgs);
	}
	if (entity.buildSecrets !== undefined) {
		resolved.buildSecrets = await resolve(entity.buildSecrets);
	}

	return resolved;
};
