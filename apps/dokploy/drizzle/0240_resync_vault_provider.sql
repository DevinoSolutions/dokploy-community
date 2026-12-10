-- The Resync secrets provider (upstream 0213_resync_vault_provider). Numbered 0240 here, after the fork's own
-- migrations and the 0239 of #661; guarded, so a database that already has the value (an upstream database that
-- ran 0213, or a re-run) is a no-op.
ALTER TYPE "public"."VaultProviderType" ADD VALUE IF NOT EXISTS 'resync';
