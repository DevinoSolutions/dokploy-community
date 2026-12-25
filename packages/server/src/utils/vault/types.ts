import type { VaultProviderConfig } from "@dokploy/server/db/schema";

/** What a provider can tell about its own credential, without the credential. */
export type VaultCredentialInfo = {
	/** When the credential stops working; null when the provider cannot tell. */
	expiresAt: Date | null;
};

export type VaultReadObserver = {
	/** Called once per read with what the provider learned about its credential. */
	onCredential?(info: VaultCredentialInfo): void;
	/**
	 * false: fail at once when the provider cannot be reached. For a check that
	 * runs again by itself; a deploy leaves it out (only Resync waits).
	 */
	waitForOutage?: boolean;
};

export interface VaultClient<
	C extends VaultProviderConfig = VaultProviderConfig,
> {
	getSecrets(
		config: C,
		refs: string[],
		observer?: VaultReadObserver,
	): Promise<Record<string, string>>;
	testConnection(config: C): Promise<void>;
	listSecretNames?(config: C): Promise<string[]>;
	/**
	 * Checks the credential is one this provider accepts and reports its
	 * expiry. Called when the provider is saved; throws when it is refused.
	 */
	inspectCredential?(config: C): Promise<VaultCredentialInfo>;
}

export const VAULT_REQUEST_TIMEOUT_MS = 15_000;

export type VaultFetch = (url: string, init?: RequestInit) => Promise<Response>;

export const vaultFetch = async (
	url: string,
	init: RequestInit = {},
	timeoutMs = VAULT_REQUEST_TIMEOUT_MS,
) => {
	return await fetch(url, {
		...init,
		signal: AbortSignal.timeout(timeoutMs),
	});
};
