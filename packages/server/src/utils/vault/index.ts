import { db } from "@dokploy/server/db";
import {
	type VaultProviderConfig,
	vaultProvider,
} from "@dokploy/server/db/schema";
import { eq } from "drizzle-orm";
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

	const resolved = await resolveVaultRefValues(
		matches.map((match) => ({
			provider: match[1] as string,
			ref: match[2] as string,
		})),
		scope,
	);

	return rawEnv.replace(
		VAULT_REF_REGEX,
		(_, providerName, ref) => resolved.get(refKey(providerName, ref)) ?? "",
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
