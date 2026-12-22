import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { nanoid } from "nanoid";
import { applications } from "./application";
import { compose } from "./compose";
import { encryptedText } from "./utils";

/**
 * Bookkeeping of "Redeploy when a vault secret changes" (the
 * `vaultRedeployOnChange` setting of applications and compose services), one
 * row per service. See docs/vault-redeploy-on-change.md.
 *
 * It never holds a secret value or a per-value hash. Each `*Fingerprint` is
 * ONE sha256 over the sorted (provider, ref, sha256(value)) list of every
 * reference that reaches the service, and it is encrypted at rest like the env
 * it comes from, so a database dump alone cannot be used to guess short
 * values. `*RefsDigest` hashes the reference names only. Kept out of
 * `application.one` / `compose.one`: the browser only gets the status the
 * `vaultRedeployStatus` procedures derive from it.
 */
export const vaultRedeployState = pgTable("vault_redeploy_state", {
	vaultRedeployStateId: text("vaultRedeployStateId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	applicationId: text("applicationId")
		.unique("vault_redeploy_state_applicationId_unique")
		.references(() => applications.applicationId, { onDelete: "cascade" }),
	composeId: text("composeId")
		.unique("vault_redeploy_state_composeId_unique")
		.references(() => compose.composeId, { onDelete: "cascade" }),
	/** What the running deployment resolved; written when that deploy finished `done`. */
	appliedFingerprint: encryptedText("appliedFingerprint"),
	appliedRefsDigest: text("appliedRefsDigest"),
	appliedAt: timestamp("appliedAt"),
	/** Taken when a deployment row is created, before the build resolves the values; promoted to applied when that deployment ends `done`. */
	pendingFingerprint: encryptedText("pendingFingerprint"),
	pendingRefsDigest: text("pendingRefsDigest"),
	pendingDeploymentId: text("pendingDeploymentId"),
	/** The values a redeploy was last queued for: at most one queued redeploy per fingerprint. */
	queuedFingerprint: encryptedText("queuedFingerprint"),
	queuedAt: timestamp("queuedAt"),
	/** Last periodic check, and its outcome. */
	lastCheckAt: timestamp("lastCheckAt"),
	lastCheckOutcome: text("lastCheckOutcome"),
	/** Redacted VaultResolutionError of the last failed check (never a value); cleared by the next good check. */
	lastCheckError: text("lastCheckError"),
	lastCheckErrorAt: timestamp("lastCheckErrorAt"),
});

export type VaultRedeployStateRow = typeof vaultRedeployState.$inferSelect;
