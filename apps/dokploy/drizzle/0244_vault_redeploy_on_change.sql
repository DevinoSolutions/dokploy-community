-- "Redeploy when a vault secret changes" (docs/vault-redeploy-on-change.md): the per-service setting on application and
-- compose, and one bookkeeping row per service. The row never holds a secret value or a per-value hash: the
-- fingerprints are one combined sha256 each, stored encrypted like env. Additive and guarded, so a re-run is a no-op.
CREATE TABLE IF NOT EXISTS "vault_redeploy_state" (
	"vaultRedeployStateId" text PRIMARY KEY NOT NULL,
	"applicationId" text,
	"composeId" text,
	"appliedFingerprint" text,
	"appliedRefsDigest" text,
	"appliedAt" timestamp,
	"pendingFingerprint" text,
	"pendingRefsDigest" text,
	"pendingDeploymentId" text,
	"queuedFingerprint" text,
	"queuedAt" timestamp,
	"lastCheckAt" timestamp,
	"lastCheckOutcome" text,
	"lastCheckError" text,
	"lastCheckErrorAt" timestamp,
	CONSTRAINT "vault_redeploy_state_applicationId_unique" UNIQUE("applicationId"),
	CONSTRAINT "vault_redeploy_state_composeId_unique" UNIQUE("composeId")
);
--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN IF NOT EXISTS "vaultRedeployOnChange" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "compose" ADD COLUMN IF NOT EXISTS "vaultRedeployOnChange" boolean DEFAULT false NOT NULL;--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "vault_redeploy_state" ADD CONSTRAINT "vault_redeploy_state_applicationId_application_applicationId_fk" FOREIGN KEY ("applicationId") REFERENCES "public"."application"("applicationId") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "vault_redeploy_state" ADD CONSTRAINT "vault_redeploy_state_composeId_compose_composeId_fk" FOREIGN KEY ("composeId") REFERENCES "public"."compose"("composeId") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
