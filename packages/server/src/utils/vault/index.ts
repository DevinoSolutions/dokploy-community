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
import type { VaultClient, VaultCredentialInfo } from "./types";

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

	const refsByProvider = new Map<string, Set<string>>();
	for (const match of matches) {
		const providerName = match[1] as string;
		const ref = match[2] as string;
		const refs = refsByProvider.get(providerName) ?? new Set<string>();
		refs.add(ref);
		refsByProvider.set(providerName, refs);
	}

	const providers = await db.query.vaultProvider.findMany({
		where: eq(vaultProvider.organizationId, scope.organizationId),
	});

	const resolved = new Map<string, string>();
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

	const wholeValueRefs = findWholeValueRefOffsets(rawEnv);

	return rawEnv.replace(
		VAULT_REF_REGEX,
		(_, providerName: string, ref: string, offset: number) => {
			const value = resolved.get(refKey(providerName, ref)) ?? "";
			if (!wholeValueRefs.has(offset)) return value;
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

/**
 * dotenv's own line rule (16.4.5 `LINE`), with `d` for the value's offsets.
 * Kept identical so the panel text is split exactly as `parse` splits it.
 */
const DOTENV_LINE =
	/(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/dgm;

/**
 * Offsets of the `${{vault.*}}` references that are the whole, unquoted value
 * of their line (`KEY=${{vault.p.ref}}`, spaces around allowed). Only those are
 * quoted when the secret needs it; a reference the panel already quotes, one
 * inside a longer value, or one inside another key's quoted block keeps the
 * plain text substitution it always had. Each reference is masked first so a
 * `#` or quote inside its path does not change how the line splits.
 */
const findWholeValueRefOffsets = (rawEnv: string) => {
	const refStarts = new Map<number, number>();
	const masked = rawEnv.replace(VAULT_REF_REGEX, (match, ...args) => {
		const offset = args[2] as number;
		refStarts.set(offset, offset + match.length);
		return "v".repeat(match.length);
	});

	const offsets = new Set<number>();
	for (const line of masked.matchAll(DOTENV_LINE)) {
		const span = line.indices?.[2];
		if (!span) continue;
		const text = masked.slice(span[0], span[1]);
		const start = span[0] + (text.length - text.trimStart().length);
		const end = span[1] - (text.length - text.trimEnd().length);
		if (refStarts.get(start) === end) offsets.add(start);
	}
	return offsets;
};

type EnvBearingEntity = {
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

export const withResolvedVaultRefs = async <T extends EnvBearingEntity>(
	entity: T,
): Promise<T> => {
	const scope: VaultResolutionScope = {
		organizationId: entity.environment.project.organizationId,
		projectId: entity.environment.project.projectId,
		environmentId: entity.environment.environmentId,
	};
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
