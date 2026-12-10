-- When a secrets provider's credential stops working (Resync: the server token's expire_time), read on save and on
-- every deploy, so the provider card can say how many days are left. Guarded, so a re-run is a no-op.
ALTER TABLE "vault_provider" ADD COLUMN IF NOT EXISTS "credentialExpiresAt" text;
