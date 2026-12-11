-- Upstream Dokploy v0.31.5 sync: schema deltas after the fork chain. Upstream's own 0203 / 0204 / 0205 / 0206 / 0207
-- are NOT applied: the fork already has released migrations at those numbers, so this migration carries their schema
-- effect, regenerated after the fork chain, plus the lastSessionAt backfill. Every statement is guarded so a re-run, or a
-- database that already has the object (an instance that ran upstream v0.31.5/v0.31.6 first), is a no-op. Nothing is
-- dropped, renamed or rewritten.
--   * application.ssoAllowedEmails / ssoAllowedGroups / ssoAllowedEmailDomains (upstream 0203, SSO restriction #6072).
--   * user.lastSessionAt / deactivatedAt (upstream 0204, inactive accounts; the job only runs on Dokploy Cloud) and its
--     backfill, made conditional: only rows that have no lastSessionAt yet get one.
--   * organization_role.allowed_domains / require_https (upstream 0205, custom-role domain restriction).
--   * webServerSettings.instanceOwnerId / pendingOwnerId / pendingOwnerExpiresAt and their foreign keys (upstream 0206,
--     single instance owner #5855), WITHOUT upstream's owner backfill (which stores the oldest owner account across every
--     organization). The fork already treats the owner of the root organization as the owner of the instance, and the root
--     organization can be pinned with DOKPLOY_ROOT_ORGANIZATION_ID, which SQL cannot see: a stored value would win over
--     that pin. Left NULL, the owner is resolved at run time by services/admin.ts findFirstOwnerId (root organization's
--     oldest owner member, else upstream's oldest owner account) until an ownership transfer stores one.
--   * organization.require_sensitive_action_verification and session.sensitive_verified_at (upstream 0207, identity
--     verification for sensitive actions #6110; off by default).
--   * shmSize on application, mariadb, mongo, mysql, postgres and redis (#3978). Upstream v0.31.5 ships the schema column
--     without a migration (upstream adds it in v0.31.6 as 0208_black_johnny_storm); it is created here.
ALTER TABLE "organization" ADD COLUMN IF NOT EXISTS "require_sensitive_action_verification" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_role" ADD COLUMN IF NOT EXISTS "allowed_domains" text[];--> statement-breakpoint
ALTER TABLE "organization_role" ADD COLUMN IF NOT EXISTS "require_https" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN IF NOT EXISTS "ssoAllowedEmails" text[];--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN IF NOT EXISTS "ssoAllowedGroups" text[];--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN IF NOT EXISTS "ssoAllowedEmailDomains" text[];--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN IF NOT EXISTS "shmSize" text;--> statement-breakpoint
ALTER TABLE "mariadb" ADD COLUMN IF NOT EXISTS "shmSize" text;--> statement-breakpoint
ALTER TABLE "mongo" ADD COLUMN IF NOT EXISTS "shmSize" text;--> statement-breakpoint
ALTER TABLE "mysql" ADD COLUMN IF NOT EXISTS "shmSize" text;--> statement-breakpoint
ALTER TABLE "postgres" ADD COLUMN IF NOT EXISTS "shmSize" text;--> statement-breakpoint
ALTER TABLE "redis" ADD COLUMN IF NOT EXISTS "shmSize" text;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN IF NOT EXISTS "sensitive_verified_at" timestamp;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "lastSessionAt" timestamp;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "deactivatedAt" timestamp;--> statement-breakpoint
ALTER TABLE "webServerSettings" ADD COLUMN IF NOT EXISTS "instanceOwnerId" text;--> statement-breakpoint
ALTER TABLE "webServerSettings" ADD COLUMN IF NOT EXISTS "pendingOwnerId" text;--> statement-breakpoint
ALTER TABLE "webServerSettings" ADD COLUMN IF NOT EXISTS "pendingOwnerExpiresAt" timestamp;--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "webServerSettings" ADD CONSTRAINT "webServerSettings_instanceOwnerId_user_id_fk" FOREIGN KEY ("instanceOwnerId") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "webServerSettings" ADD CONSTRAINT "webServerSettings_pendingOwnerId_user_id_fk" FOREIGN KEY ("pendingOwnerId") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
UPDATE "user" SET "lastSessionAt" = now() at time zone 'utc' WHERE "lastSessionAt" IS NULL;
