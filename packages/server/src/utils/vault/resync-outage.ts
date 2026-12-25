import { VAULT_REQUEST_TIMEOUT_MS, type VaultFetch, vaultFetch } from "./types";

// A deploy waits out a short outage of Resync. While Resync is being updated
// its address refuses connections, or the proxy in front of it answers, for
// some seconds; a read is then sent again for about a minute instead of
// failing the deploy.
//
// Only a read is sent again, and only when Resync itself was not there to
// answer. 401, 403, the engine's own 404, every other status, a redirect, a
// certificate that does not check out and a name DNS does not know stand at
// once.

/** Changed by the tests only. */
export const outageTiming = {
	/** All reads of one deploy together, from the first one that failed. */
	waitMs: 60_000,
	/** Between tries; the last one repeats. */
	pausesMs: [1_000, 2_000, 4_000, 8_000],
};

const UNREACHABLE_CODES: Record<string, string> = {
	ECONNREFUSED: "connection refused",
	EHOSTUNREACH: "could not connect",
	ENETUNREACH: "could not connect",
	ECONNRESET: "the connection was dropped",
	EPIPE: "the connection was dropped",
	UND_ERR_SOCKET: "the connection was dropped",
	ETIMEDOUT: "no answer in time",
	UND_ERR_CONNECT_TIMEOUT: "no answer in time",
	UND_ERR_HEADERS_TIMEOUT: "no answer in time",
	UND_ERR_BODY_TIMEOUT: "no answer in time",
};

/** Why a request got no answer from Resync, or null for any other failure. */
const unreachableError = (error: unknown): string | null => {
	if (!(error instanceof Error)) {
		return null;
	}
	if (error.name === "TimeoutError") {
		return "no answer in time";
	}
	const code = (error.cause as { code?: unknown } | undefined)?.code;
	return typeof code === "string" ? (UNREACHABLE_CODES[code] ?? null) : null;
};

const engineErrors = (body: string): string => {
	try {
		const errors = (JSON.parse(body) as { errors?: unknown } | null)?.errors;
		return Array.isArray(errors) ? errors.join(" ").toLowerCase() : "";
	} catch {
		return "";
	}
};

/** Why this answer did not come from a working Resync, or null when it did. */
const unreachableStatus = (status: number, body: string): string | null => {
	switch (status) {
		case 421:
		case 502:
		case 504:
		// Cloudflare cannot reach the server behind it. Not 525 and 526: those are
		// about its certificate, which no wait changes.
		case 520:
		case 521:
		case 522:
		case 523:
		case 524:
		case 530:
			return `status ${status}`;
		case 503: {
			// The engine itself says 503 twice. Sealed: it has just started and
			// unseals itself within seconds, so it is waited for. Locked: the
			// organization is being deleted, which no wait changes.
			const errors = engineErrors(body);
			if (errors.includes("locked")) {
				return null;
			}
			return errors.includes("sealed")
				? "status 503, the engine is sealed"
				: "status 503";
		}
		case 404:
			// The proxy without a route to a container that is being replaced
			// (Traefik's default answer). Every 404 of the engine is JSON.
			return body.trim() === "404 page not found"
				? "status 404 from the proxy in front of it"
				: null;
		default:
			return null;
	}
};

const pause = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * vaultFetch for the reads of one deploy. The answer is read whole before it
 * is handed on, so one that breaks off halfway counts as dropped. `host` is
 * what the error names; it never holds the URL's user or password.
 */
export const createOutageFetch = (host: string): VaultFetch => {
	const { waitMs, pausesMs } = outageTiming;
	// Shared: many entries read at once still wait one minute, not one each.
	let deadline: number | null = null;

	return async (url, init = {}) => {
		for (let attempt = 0; ; attempt++) {
			const startedAt = Date.now();
			let why: string | null;
			try {
				const response = await vaultFetch(
					url,
					init,
					deadline === null
						? VAULT_REQUEST_TIMEOUT_MS
						: Math.min(
								VAULT_REQUEST_TIMEOUT_MS,
								Math.max(1_000, deadline - startedAt),
							),
				);
				const body = await response.text();
				why = unreachableStatus(response.status, body);
				if (why === null) {
					return new Response(
						response.status === 204 || response.status === 304 ? null : body,
						{ status: response.status, headers: response.headers },
					);
				}
			} catch (error) {
				why = unreachableError(error);
				if (why === null) {
					throw error;
				}
			}
			deadline ??= startedAt + waitMs;
			const wait = pausesMs[Math.min(attempt, pausesMs.length - 1)] ?? 0;
			if (Date.now() + wait >= deadline) {
				throw new Error(
					`Resync: ${host} did not answer for about a minute (last try: ${why}). Deploy again in a few minutes`,
				);
			}
			await pause(wait);
		}
	};
};
