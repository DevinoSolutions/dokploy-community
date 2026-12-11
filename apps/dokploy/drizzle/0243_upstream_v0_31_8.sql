-- Upstream Dokploy v0.31.6 -> v0.31.8 sync: schema deltas after the fork chain, one migration for the whole range.
-- Upstream's own 0208 / 0209 / 0210 / 0211 are NOT applied: the fork already has released migrations at those numbers,
-- so this migration carries their schema effect, regenerated after the fork chain. Every statement is guarded so a
-- re-run, or a database that already has the object (an instance that ran upstream v0.31.6-v0.31.8 first), is a no-op.
-- Nothing is dropped, renamed or rewritten; every new column is nullable and every existing row keeps its behaviour.
--   * cloudServerStatus enum and the cloud_server table with its foreign keys (upstream 0209, Cloud Servers #6131). The
--     feature only runs on Dokploy Cloud; on a self-hosted instance the table stays empty.
--   * logDriverSwarm on application, libsql, mariadb, mongo, mysql, postgres and redis (upstream 0210, swarm log driver
--     #6153). NULL keeps Docker's default log driver; it is only set on a service spec once a user configures it.
--   * upstream 0208 (shmSize on six tables) is already created by the fork's 0242.
--   * upstream 0211 (destination.encryptionEnabled / encryptionKey, backup encryption #6211) is already created, with the
--     same types, by the fork's 0180 destination encryption migration.
DO $$ BEGIN
	CREATE TYPE "public"."cloudServerStatus" AS ENUM('provisioning', 'configuring', 'ready', 'upgrading', 'error', 'suspended', 'terminating');
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_server" (
	"cloudServerId" text PRIMARY KEY NOT NULL,
	"organizationId" text NOT NULL,
	"serverId" text,
	"plan" text NOT NULL,
	"status" "cloudServerStatus" NOT NULL,
	"providerVmId" text,
	"providerVpcId" text,
	"providerFirewallId" text,
	"zone" text NOT NULL,
	"sshKeyId" text,
	"ipAddress" text,
	"hostname" text,
	"stripeSubscriptionId" text,
	"stripeCheckoutSessionId" text,
	"suspendedAt" text,
	"paymentReminderAt" text,
	"bandwidthBytes" bigint DEFAULT 0 NOT NULL,
	"bandwidthMeasuredAt" text,
	"errorMessage" text,
	"createdAt" text NOT NULL,
	"updatedAt" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN IF NOT EXISTS "logDriverSwarm" json;--> statement-breakpoint
ALTER TABLE "libsql" ADD COLUMN IF NOT EXISTS "logDriverSwarm" json;--> statement-breakpoint
ALTER TABLE "mariadb" ADD COLUMN IF NOT EXISTS "logDriverSwarm" json;--> statement-breakpoint
ALTER TABLE "mongo" ADD COLUMN IF NOT EXISTS "logDriverSwarm" json;--> statement-breakpoint
ALTER TABLE "mysql" ADD COLUMN IF NOT EXISTS "logDriverSwarm" json;--> statement-breakpoint
ALTER TABLE "postgres" ADD COLUMN IF NOT EXISTS "logDriverSwarm" json;--> statement-breakpoint
ALTER TABLE "redis" ADD COLUMN IF NOT EXISTS "logDriverSwarm" json;--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "cloud_server" ADD CONSTRAINT "cloud_server_organizationId_organization_id_fk" FOREIGN KEY ("organizationId") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "cloud_server" ADD CONSTRAINT "cloud_server_serverId_server_serverId_fk" FOREIGN KEY ("serverId") REFERENCES "public"."server"("serverId") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "cloud_server" ADD CONSTRAINT "cloud_server_sshKeyId_ssh-key_sshKeyId_fk" FOREIGN KEY ("sshKeyId") REFERENCES "public"."ssh-key"("sshKeyId") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;
