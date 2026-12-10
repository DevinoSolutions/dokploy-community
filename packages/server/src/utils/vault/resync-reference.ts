// Resync (https://resyncsecrets.com) stores secrets in OpenBao: one namespace
// per organization ("o-<id>"), one KV v2 mount per project ("p-<id>") and one
// path per environment entry ("<env>/<entry>"). Every id and entry is lowercase
// letters and digits, which is what keeps them out of OpenBao path and policy
// syntax. This module has no runtime dependencies so the UI can import it.

export const RESYNC_DEFAULT_ENGINE_URL = "https://engine.resyncsecrets.com";

export const RESYNC_ID_REGEX = /^[a-z0-9]{3,32}$/;

// A server token is printable ASCII with no space: anything else (a pasted
// line break, a NUL) makes fetch refuse the header and quote it whole in the
// error.
export const RESYNC_TOKEN_REGEX = /^[\x21-\x7e]+$/;

const PLAIN_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Why an Engine URL is refused, or null when it is accepted: https, or plain
 * http only to loopback or to a single-label host (a docker service name such
 * as rsp-openbao, on the server's own network); never a user or password in
 * the URL.
 */
export const resyncEngineUrlProblem = (value: string): string | null => {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return "Enter a valid URL";
	}
	if (url.username || url.password) {
		return "Leave the user and password out of the Engine URL";
	}
	if (url.protocol === "https:") {
		return null;
	}
	if (
		url.protocol === "http:" &&
		(PLAIN_HTTP_HOSTS.has(url.hostname) || /^[a-z0-9_-]+$/.test(url.hostname))
	) {
		return null;
	}
	return "The Engine URL must use https (plain http only to localhost or a docker service name)";
};

// Same as the keys Resync accepts in a dotenv file.
export const RESYNC_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

// The entry Resync's web editor and CLI write to when none is given.
export const RESYNC_DEFAULT_ENTRY = "app";

// Resync shows the organization as its namespace and the project as its mount,
// so a pasted "o-<id>" / "p-<id>" is accepted as the bare id.
export const normalizeResyncId = (value: string, prefix: "o-" | "p-") => {
	const trimmed = value.trim();
	return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
};

export const resyncNamespace = (organizationId: string) =>
	`o-${organizationId}`;

export const resyncMount = (projectId: string) => `p-${projectId}`;

export type ResyncReference = {
	env: string;
	entry: string;
	key: string;
	path: string;
};

export const parseResyncReference = (ref: string): ResyncReference => {
	const invalid = (why: string) =>
		new Error(
			`Resync: invalid reference "${ref}": ${why}. Expected <env>:KEY or <env>/<entry>:KEY (e.g. prod:DATABASE_URL or prod/api:DATABASE_URL)`,
		);

	const separatorIndex = ref.lastIndexOf(":");
	if (separatorIndex <= 0) {
		throw invalid("missing the :KEY part");
	}
	const location = ref.slice(0, separatorIndex);
	const key = ref.slice(separatorIndex + 1);
	if (!RESYNC_KEY_REGEX.test(key)) {
		throw invalid(
			`"${key}" is not a valid key (letters, digits, _ . -, not starting with a digit)`,
		);
	}

	const segments = location.split("/");
	if (segments.length > 2) {
		throw invalid("too many path segments");
	}
	const [env = "", entry = RESYNC_DEFAULT_ENTRY] = segments;
	if (!RESYNC_ID_REGEX.test(env)) {
		throw invalid(
			`"${env}" is not a valid environment (3-32 lowercase letters and digits)`,
		);
	}
	if (!RESYNC_ID_REGEX.test(entry)) {
		throw invalid(
			`"${entry}" is not a valid entry (3-32 lowercase letters and digits)`,
		);
	}
	return { env, entry, key, path: `${env}/${entry}` };
};
