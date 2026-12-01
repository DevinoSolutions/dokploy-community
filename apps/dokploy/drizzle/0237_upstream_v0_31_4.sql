-- Upstream Dokploy v0.31.4 sync: schema deltas after the fork chain. Upstream's own 0199 / 0200 / 0201 /
-- 0202 (whitelabeling default, onboarding and server-connect columns on "user", application.previewForwardAuthEnabled,
-- the sandbox table) are NOT applied: the fork already has migrations at those numbers, so this migration carries their
-- schema effect, regenerated after the fork chain. Every statement is guarded so a re-run, or a database that already
-- has the object (an instance that ran upstream v0.31.4 first), is a no-op. Nothing is dropped, renamed or rewritten.
--   * "user": onboardingStep, onboardingReturnEmails, trialPlanPromptSubscriptionId, serverSetupFailedEmailAt and
--     serverConnectFailure (upstream 0200, cloud onboarding and connect-a-server-by-command).
--   * application.previewForwardAuthEnabled (upstream 0201, preview deployments behind forward auth).
--   * Sandboxes (upstream 0202): enums sandboxNetworkMode and sandboxStatus, table "sandbox" and its two foreign keys.
--   * Upstream 0199 (webServerSettings.whitelabelingConfig default) is not repeated: 0234 already carries the same
--     default, and a second SET DEFAULT of the same value would change nothing.
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "onboardingStep" text;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "onboardingReturnEmails" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "trialPlanPromptSubscriptionId" text;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "serverSetupFailedEmailAt" timestamp;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "serverConnectFailure" text;--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN IF NOT EXISTS "previewForwardAuthEnabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
DO $$ BEGIN
	CREATE TYPE "public"."sandboxNetworkMode" AS ENUM('isolated', 'internet');
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
	CREATE TYPE "public"."sandboxStatus" AS ENUM('creating', 'running', 'killed', 'error');
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sandbox" (
	"sandboxId" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"organizationId" text NOT NULL,
	"serverId" text,
	"image" text NOT NULL,
	"template" text,
	"containerId" text,
	"status" "sandboxStatus" DEFAULT 'creating' NOT NULL,
	"cpu" real DEFAULT 1 NOT NULL,
	"memoryMb" integer DEFAULT 512 NOT NULL,
	"pidsLimit" integer DEFAULT 256 NOT NULL,
	"timeoutMs" integer DEFAULT 300000 NOT NULL,
	"expiresAt" timestamp with time zone,
	"deadlineAt" timestamp with time zone NOT NULL,
	"lastActivityAt" timestamp with time zone,
	"networkMode" "sandboxNetworkMode" DEFAULT 'isolated' NOT NULL,
	"envVars" text,
	"workdir" text DEFAULT '/home/user' NOT NULL,
	"user" text,
	"runtime" text,
	"createdAt" text NOT NULL,
	"killedAt" timestamp with time zone
);
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "sandbox" ADD CONSTRAINT "sandbox_organizationId_organization_id_fk" FOREIGN KEY ("organizationId") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "sandbox" ADD CONSTRAINT "sandbox_serverId_server_serverId_fk" FOREIGN KEY ("serverId") REFERENCES "public"."server"("serverId") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
