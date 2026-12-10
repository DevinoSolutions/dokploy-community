// Pure (no runtime imports): the providers list in the browser uses it too.

/** Under this many days left, the provider card shows the expiry as a warning. */
export const CREDENTIAL_EXPIRY_WARNING_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

export type CredentialExpiry = {
	label: string;
	/** "expired" once it has passed, "warning" under CREDENTIAL_EXPIRY_WARNING_DAYS. */
	level: "ok" | "warning" | "expired";
};

/** "Expires in 23 days" for a provider whose credential expires; null when it cannot tell. */
export const describeCredentialExpiry = (
	expiresAt: string | null | undefined,
	now: Date = new Date(),
): CredentialExpiry | null => {
	if (!expiresAt) {
		return null;
	}
	const expires = new Date(expiresAt).getTime();
	if (Number.isNaN(expires)) {
		return null;
	}
	const left = expires - now.getTime();
	if (left <= 0) {
		return { label: "Token expired", level: "expired" };
	}
	const days = Math.floor(left / DAY_MS);
	const label =
		days === 0
			? "Token expires today"
			: `Token expires in ${days} ${days === 1 ? "day" : "days"}`;
	return {
		label,
		level: days < CREDENTIAL_EXPIRY_WARNING_DAYS ? "warning" : "ok",
	};
};
