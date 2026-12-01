-- Fork schema catch-up, fourth edition.
--
-- The drizzle migrator applies a journal entry only when its `when` timestamp
-- is greater than the newest `created_at` recorded in
-- drizzle.__drizzle_migrations. Upstream Dokploy v0.31.4 ships migrations
-- stamped up to 1794894643529, so a database created by upstream v0.31.4 that
-- is switched to this fork silently skips every fork-original migration
-- stamped earlier than that: 0222, 0224..0233 and 0236 (0234 is upstream's
-- own v0.31.0 delta, which an upstream database already has; 0235 is the
-- previous catch-up, which runs at boot by hash).
--
-- This migration re-issues 0222, 0224..0233 and the schema part of 0236
-- idempotently: ADD VALUE / ADD COLUMN / CREATE TABLE / CREATE INDEX IF NOT
-- EXISTS, constraints in DO blocks with an EXCEPTION guard. Nothing is
-- dropped, renamed or rewritten. Two things differ from the originals on
-- purpose:
--   * 0236's backfill UPDATE of github_deployment_watch."createdByUserId" is
--     NOT repeated: for a connection unshared in the meantime it would hand
--     the owner back the watches of other members. Only its ADD COLUMN is.
--   * 0226 adds "deploymentWatchdogMaxMinutes" first (with 0221's original
--     default) as 0226 itself does: this migration can run before the 0235
--     catch-up, which is what creates the column from 0221 on a database that
--     came from upstream.
--
-- It does not depend on any object that only 0203..0221 (0235) creates: on a
-- database that came from upstream, drizzle applies this file before the boot
-- runner applies 0235.
--
-- Upstream v0.31.4's own schema delta (sandboxes, onboarding and connect
-- columns, preview forward auth) is carried by 0237_upstream_v0_31_4, which a
-- fork-first instance also applies.
--
-- Sync rule (docs/UPSTREAM_SYNC.md, "Fork-original migrations vs. an
-- upstream-to-fork switch"): every upstream sync adds a new
-- NNNN_fork_schema_catchup_* migration re-issuing each fork-original migration
-- whose `when` is older than upstream's newest migration. This file is also
-- applied at boot by apps/dokploy/server/db/fork-schema-catchup.ts when its
-- hash is missing from drizzle.__drizzle_migrations. Never edit it once
-- shipped: its hash is its identity.
--> statement-breakpoint
-- 0222_compose_policy_audit
--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN IF NOT EXISTS "restricted_compose_audit" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN IF NOT EXISTS "restricted_compose_audit_exclusions" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "compose_policy_finding" (
	"composePolicyFindingId" text PRIMARY KEY NOT NULL,
	"organizationId" text NOT NULL,
	"composeId" text NOT NULL,
	"deploymentId" text,
	"serviceName" text NOT NULL,
	"ruleId" text NOT NULL,
	"detail" text NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "compose_policy_finding" ADD CONSTRAINT "compose_policy_finding_organizationId_organization_id_fk" FOREIGN KEY ("organizationId") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "composePolicyFinding_organizationId_createdAt_idx" ON "compose_policy_finding" USING btree ("organizationId","createdAt");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "composePolicyFinding_composeId_idx" ON "compose_policy_finding" USING btree ("composeId");
--> statement-breakpoint
-- 0224_deployment_pinned_commit
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN IF NOT EXISTS "pinnedCommit" text;
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN IF NOT EXISTS "pinnedBuildServerId" text;
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN IF NOT EXISTS "pinnedPatchDigest" text;
--> statement-breakpoint
-- 0225_deployment_build_origin
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN IF NOT EXISTS "buildOrigin" text;
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN IF NOT EXISTS "buildRunUrl" text;
--> statement-breakpoint
-- 0226_watchdog_max_minutes_default
--> statement-breakpoint
ALTER TABLE "webServerSettings" ADD COLUMN IF NOT EXISTS "deploymentWatchdogMaxMinutes" integer DEFAULT 90 NOT NULL;
--> statement-breakpoint
ALTER TABLE "webServerSettings" ALTER COLUMN "deploymentWatchdogMaxMinutes" SET DEFAULT 180;
--> statement-breakpoint
-- 0227_deployment_live_github_run
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN IF NOT EXISTS "buildRunId" text;
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN IF NOT EXISTS "buildRepository" text;
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN IF NOT EXISTS "buildCommitSha" text;
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN IF NOT EXISTS "buildRunStatus" text;
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN IF NOT EXISTS "buildRunStep" text;
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN IF NOT EXISTS "externalBuildOnly" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN IF NOT EXISTS "deployQueuedAt" text;
--> statement-breakpoint
ALTER TABLE "deployment" ADD COLUMN IF NOT EXISTS "deployStartedAt" text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "deployment_external_build_run_unique" ON "deployment" (coalesce("applicationId", "composeId"), "buildRunUrl") WHERE "externalBuildOnly" = true;
--> statement-breakpoint
-- 0228_github_deployment_watch
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "github_deployment_connection" (
	"connectionId" text PRIMARY KEY NOT NULL,
	"organizationId" text NOT NULL,
	"createdByUserId" text,
	"sharedWithOrganization" boolean DEFAULT false NOT NULL,
	"githubLogin" text NOT NULL,
	"githubUserId" text NOT NULL,
	"scopes" text DEFAULT '' NOT NULL,
	"accessToken" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"lastError" text,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "github_deployment_watch" (
	"watchId" text PRIMARY KEY NOT NULL,
	"organizationId" text NOT NULL,
	"serviceType" text NOT NULL,
	"serviceId" text NOT NULL,
	"connectionId" text NOT NULL,
	"owner" text NOT NULL,
	"repo" text NOT NULL,
	"environment" text DEFAULT 'production' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"postLogUrl" boolean DEFAULT false NOT NULL,
	"lastSeenDeploymentId" bigint,
	"etag" text,
	"inflightDeploymentId" bigint,
	"inflightStartedAt" timestamp,
	"lastCheckedAt" timestamp,
	"lastError" text,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "github_deployment_watch" ADD COLUMN IF NOT EXISTS "postLogUrl" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "github_deployment_connection" ADD COLUMN IF NOT EXISTS "sharedWithOrganization" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "github_deployment_connection" ADD CONSTRAINT "github_deployment_connection_org_user_unique" UNIQUE("organizationId","githubUserId");
EXCEPTION WHEN duplicate_object OR duplicate_table THEN null; END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "github_deployment_watch" ADD CONSTRAINT "github_deployment_watch_service_unique" UNIQUE("serviceType","serviceId");
EXCEPTION WHEN duplicate_object OR duplicate_table THEN null; END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "github_deployment_connection" ADD CONSTRAINT "github_deployment_connection_organizationId_organization_id_fk" FOREIGN KEY ("organizationId") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "github_deployment_watch" ADD CONSTRAINT "github_deployment_watch_organizationId_organization_id_fk" FOREIGN KEY ("organizationId") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "github_deployment_watch" ADD CONSTRAINT "github_deployment_watch_connectionId_fk" FOREIGN KEY ("connectionId") REFERENCES "public"."github_deployment_connection"("connectionId") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
--> statement-breakpoint
-- 0229_gha_connection
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "gha_connection" (
	"ghaConnectionId" text PRIMARY KEY NOT NULL,
	"organizationId" text NOT NULL,
	"serviceType" text NOT NULL,
	"serviceId" text NOT NULL,
	"githubConnectionId" text NOT NULL,
	"repoId" bigint NOT NULL,
	"repoFullName" text NOT NULL,
	"workflowPath" text DEFAULT '.github/workflows/dokploy.yml' NOT NULL,
	"trackedBranch" text NOT NULL,
	"environment" text NOT NULL,
	"serviceKey" text NOT NULL,
	"protectionMode" text DEFAULT 'environment' NOT NULL,
	"registryPrefix" text,
	"registryId" text,
	"registryProbeHost" text,
	"gateMode" text DEFAULT 'image' NOT NULL,
	"gateStartedAt" timestamp,
	"state" text DEFAULT 'waiting' NOT NULL,
	"stateDetail" text,
	"stateSince" timestamp DEFAULT now() NOT NULL,
	"expectedSha" text,
	"deployedSha" text,
	"deployedRunId" bigint,
	"deployedRunAttempt" integer,
	"deployedDigests" jsonb,
	"deployedAt" timestamp,
	"processed" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"previousSource" jsonb,
	"lastActivityAt" timestamp,
	"lastRunSeenId" bigint,
	"lastError" text,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "gha_release" (
	"releaseId" text PRIMARY KEY NOT NULL,
	"ghaConnectionId" text NOT NULL,
	"manifestReleaseId" text NOT NULL,
	"sha" text NOT NULL,
	"runId" bigint NOT NULL,
	"runAttempt" integer NOT NULL,
	"delivery" text NOT NULL,
	"status" text NOT NULL,
	"githubDeploymentId" bigint,
	"images" jsonb NOT NULL,
	"digests" jsonb NOT NULL,
	"sourceBackup" jsonb,
	"pinned" boolean DEFAULT false NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"settledAt" timestamp
);
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "gha_connection" ADD CONSTRAINT "gha_connection_service_unique" UNIQUE("serviceType","serviceId");
EXCEPTION WHEN duplicate_object OR duplicate_table THEN null; END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "gha_connection" ADD CONSTRAINT "gha_connection_repo_key_unique" UNIQUE("repoId","environment","serviceKey");
EXCEPTION WHEN duplicate_object OR duplicate_table THEN null; END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "gha_release" ADD CONSTRAINT "gha_release_run_unique" UNIQUE("ghaConnectionId","runId","runAttempt");
EXCEPTION WHEN duplicate_object OR duplicate_table THEN null; END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "gha_connection" ADD CONSTRAINT "gha_connection_organizationId_organization_id_fk" FOREIGN KEY ("organizationId") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "gha_connection" ADD CONSTRAINT "gha_connection_github_connection_fk" FOREIGN KEY ("githubConnectionId") REFERENCES "public"."github_deployment_connection"("connectionId") ON DELETE restrict ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "gha_release" ADD CONSTRAINT "gha_release_ghaConnectionId_gha_connection_ghaConnectionId_fk" FOREIGN KEY ("ghaConnectionId") REFERENCES "public"."gha_connection"("ghaConnectionId") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gha_release_connection_created_idx" ON "gha_release" USING btree ("ghaConnectionId","createdAt");
--> statement-breakpoint
-- 0230_gha_deploy_gate
--> statement-breakpoint
ALTER TABLE "gha_connection" ADD COLUMN IF NOT EXISTS "gateWorkflows" text[] DEFAULT '{}' NOT NULL;
--> statement-breakpoint
ALTER TABLE "gha_connection" ADD COLUMN IF NOT EXISTS "gateTimeoutMinutes" integer DEFAULT 60 NOT NULL;
--> statement-breakpoint
ALTER TABLE "gha_connection" ADD COLUMN IF NOT EXISTS "gateVersion" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "gha_connection" ADD COLUMN IF NOT EXISTS "gateBlocked" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "gha_release" ADD COLUMN IF NOT EXISTS "gateState" text;
--> statement-breakpoint
ALTER TABLE "gha_release" ADD COLUMN IF NOT EXISTS "gateReason" text;
--> statement-breakpoint
ALTER TABLE "gha_release" ADD COLUMN IF NOT EXISTS "gateCheckedAt" timestamp;
--> statement-breakpoint
ALTER TABLE "gha_release" ADD COLUMN IF NOT EXISTS "gateExpected" jsonb;
--> statement-breakpoint
ALTER TABLE "gha_release" ADD COLUMN IF NOT EXISTS "gateOverride" jsonb;
--> statement-breakpoint
-- 0231_gha_release_source
--> statement-breakpoint
ALTER TABLE "gha_release" ADD COLUMN IF NOT EXISTS "manifestSource" text DEFAULT 'artifact' NOT NULL;
--> statement-breakpoint
-- 0232_gha_provider_source
--> statement-breakpoint
ALTER TYPE "public"."sourceType" ADD VALUE IF NOT EXISTS 'github-actions';
--> statement-breakpoint
ALTER TYPE "public"."sourceTypeCompose" ADD VALUE IF NOT EXISTS 'github-actions';
--> statement-breakpoint
-- 0233_gha_release_registry_retry
--> statement-breakpoint
ALTER TABLE "gha_release" ADD COLUMN IF NOT EXISTS "retryAt" timestamp;
--> statement-breakpoint
ALTER TABLE "gha_release" ADD COLUMN IF NOT EXISTS "retryAttempt" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "gha_release" ADD COLUMN IF NOT EXISTS "retryGateVersion" integer;
--> statement-breakpoint
-- 0236_gha_watch_creator (ADD COLUMN only, see above)
--> statement-breakpoint
ALTER TABLE "github_deployment_watch" ADD COLUMN IF NOT EXISTS "createdByUserId" text;
