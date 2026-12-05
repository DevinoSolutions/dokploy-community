import { createHash } from "node:crypto";
import { parse } from "dotenv";
import { type EnvBearingEntity, findVaultRefs, type VaultRef } from "./index";

/**
 * Pure parts of "Redeploy when a vault secret changes" (see
 * docs/vault-redeploy-on-change.md): which `${{vault.*}}` references a service
 * depends on, the one digest that stands for their values, and what a check
 * does with it. Nothing here reads the database or a provider.
 */

const sha256Hex = (text: string) =>
	createHash("sha256").update(text, "utf8").digest("hex");

const PROJECT_REF_REGEX = /\$\{\{project\.(.*?)\}\}/g;
const ENVIRONMENT_REF_REGEX = /\$\{\{environment\.(.*?)\}\}/g;

const sameRef = (a: VaultRef, b: VaultRef) =>
	a.provider === b.provider && a.ref === b.ref;

const uniqueRefs = (refs: VaultRef[]): VaultRef[] => {
	const unique: VaultRef[] = [];
	for (const ref of refs) {
		if (!unique.some((seen) => sameRef(seen, ref))) unique.push(ref);
	}
	return unique;
};

/** Refs in the values of `sharedEnv` whose keys `serviceTexts` use as `${{<scope>.KEY}}`. */
const sharedRefsUsedBy = (
	serviceTexts: string[],
	sharedEnv: string | null,
	keyRegex: RegExp,
): VaultRef[] => {
	if (!sharedEnv) return [];
	const shared = parse(sharedEnv);
	const refs: VaultRef[] = [];
	for (const text of serviceTexts) {
		for (const match of text.matchAll(keyRegex)) {
			refs.push(...findVaultRefs(shared[match[1] as string]));
		}
	}
	return refs;
};

export type ServiceVaultRefs = {
	/**
	 * Every reference a deploy of the service resolves (service env, build args,
	 * build secrets, and the whole environment and project env). The check
	 * resolves all of them: if one fails, the deploy would fail too.
	 */
	resolved: VaultRef[];
	/**
	 * The references whose values can reach the running service: the ones in
	 * its own env, build args and build secrets, plus the ones in the
	 * environment/project env lines it uses through `${{environment.KEY}}` /
	 * `${{project.KEY}}`. Only these make the fingerprint, so a secret that only
	 * an unused shared line holds never redeploys the service.
	 */
	reaching: VaultRef[];
};

export const collectServiceVaultRefs = (
	entity: EnvBearingEntity,
): ServiceVaultRefs => {
	const serviceTexts = [entity.env, entity.buildArgs, entity.buildSecrets]
		.filter((text): text is string => typeof text === "string")
		.filter(Boolean);
	const environmentEnv = entity.environment.env;
	const projectEnv = entity.environment.project.env;

	const own = serviceTexts.flatMap((text) => findVaultRefs(text));
	const reaching = uniqueRefs([
		...own,
		...sharedRefsUsedBy(serviceTexts, environmentEnv, ENVIRONMENT_REF_REGEX),
		...sharedRefsUsedBy(serviceTexts, projectEnv, PROJECT_REF_REGEX),
	]);
	const resolved = uniqueRefs([
		...own,
		...findVaultRefs(environmentEnv),
		...findVaultRefs(projectEnv),
	]);
	return { resolved, reaching };
};

const compareRefs = (a: VaultRef, b: VaultRef) =>
	a.provider === b.provider
		? a.ref < b.ref
			? -1
			: a.ref > b.ref
				? 1
				: 0
		: a.provider < b.provider
			? -1
			: 1;

/**
 * ONE digest for the values behind `refs`: sha256 over the sorted list of
 * (provider, ref, sha256(value)). Order and duplicates in `refs` do not matter;
 * any value change, and any reference added or removed, changes it. Only this
 * combined digest is ever stored (encrypted at rest), never a per-value hash
 * and never a value. `readValue` must return the value for every ref.
 */
export const vaultFingerprint = (
	refs: VaultRef[],
	readValue: (ref: VaultRef) => string,
): string => {
	const entries = uniqueRefs(refs)
		.sort(compareRefs)
		.map((ref) => [ref.provider, ref.ref, sha256Hex(readValue(ref))]);
	return sha256Hex(JSON.stringify(entries));
};

/**
 * Digest of WHICH references reach the service (names only, no values). Tells
 * a rotated secret (same references, other values) from an env that was edited
 * and saved but not deployed yet (other references).
 */
export const vaultRefsDigest = (refs: VaultRef[]): string =>
	sha256Hex(
		JSON.stringify(
			uniqueRefs(refs)
				.sort(compareRefs)
				.map((ref) => [ref.provider, ref.ref]),
		),
	);

export type VaultRedeployState = {
	/** What the running deployment resolved (recorded when a deploy finished `done`). */
	appliedFingerprint: string | null;
	appliedRefsDigest: string | null;
	/** The fingerprint a redeploy was last queued for (at most one per fingerprint). */
	queuedFingerprint: string | null;
};

export type VaultRedeployDecision =
	/** Nothing recorded yet (setting just turned on, or deployed before it existed): take the current values as running. */
	| "baseline"
	| "unchanged"
	/** The env now names other references than the running deploy: an edit waiting for a deploy, not a rotation. Never deployed by the check. */
	| "refs-changed"
	/** A redeploy was already queued for exactly these values (it may have failed): never queued twice. */
	| "already-queued"
	| "deploy";

export const decideVaultRedeploy = (
	state: VaultRedeployState | null | undefined,
	current: { fingerprint: string; refsDigest: string },
): VaultRedeployDecision => {
	if (!state?.appliedFingerprint) return "baseline";
	if (state.appliedFingerprint === current.fingerprint) return "unchanged";
	if (state.appliedRefsDigest !== current.refsDigest) return "refs-changed";
	if (state.queuedFingerprint === current.fingerprint) return "already-queued";
	return "deploy";
};
