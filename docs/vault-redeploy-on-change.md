# Redeploy when a vault secret changes

Dokploy resolves `${{vault.<provider>.<ref>}}` references only when it deploys a service. A secret rotated in the vault (HashiCorp Vault/OpenBao, Infisical, AWS, Doppler, Azure, Scaleway, Phase) therefore reaches a running service only on its next deploy. With this setting on, Dokploy checks the values on a schedule and redeploys the service on its own when one of them changed, so a rotation done once in the vault reaches every service that uses it.

It is off by default and set per service: **Redeploy on vault change** on the General tab of an application or a Compose service, or `vaultRedeployOnChange: true` through `application.update` / `compose.update` (the MCP tools `application-update` / `compose-update` take the same field).

## What a check does

Every 5 minutes by default, for every application and Compose service with the setting on:

1. It skips a service that is not deployed or was stopped (status `idle`), and a service with a deploy waiting in the queue or running (that deploy records what it resolved).
2. It resolves every `${{vault.*}}` reference a deploy of the service would resolve: its env, build args and build secrets, plus the environment and project shared env, with the same provider lookup and project/environment assignment rules as a deploy, one request batch per provider.
3. It computes ONE fingerprint of the references that reach the service: its own env, build args and build secrets, and the shared env lines it uses through `${{environment.KEY}}` / `${{project.KEY}}`. The fingerprint is sha256 over the sorted list of (provider, reference, sha256(value)).
4. It compares that fingerprint with the one recorded for the running deployment and queues a normal deploy (the same queue and job as the Deploy button) titled **Vault secret changed** when they differ.

The running fingerprint is recorded by the deploys themselves. It is taken when the deployment row is created, before the build resolves the values, and becomes the running one when that deployment ends `done`. Taking it before the build means a secret that changes during a build can only cause one extra redeploy, never a missed one. When nothing is recorded yet (the setting was just turned on, or the service was last deployed before it existed), the first check records the current values as running and does not deploy. Switching the setting forgets what was recorded, so turning it on again starts from a fresh baseline.

## Safety rules

- **Never on an error.** If a reference cannot be resolved (the provider is down, its token was revoked, the secret or field is gone, the provider is no longer assigned to the project), the check does not deploy and the running service keeps its values. The error is logged by the Dokploy server (`[vault-redeploy] ...`) and shown, redacted, under the switch until a check succeeds.
- **Once per change.** At most one redeploy is queued per fingerprint. If that redeploy fails, it is not queued again on the next checks; the next change of the values (or a deploy that succeeds) starts over. A service whose deploys keep failing is never redeployed in a loop.
- **Only rotations.** If the env now names other vault references than the running deployment (an env edit that was saved but not deployed yet), the check does not deploy it; deploy the service yourself to apply the edit. Changing env text that is not a vault reference changes nothing. A deploy that resolves no reference is recorded too (as "no vault values"), so a reference removed, deployed and then added back counts as an edit, not as a rotation.
- **Never starts a stopped service.** A service that was never deployed, is stopped (idle), is deploying, or has the setting off is skipped. A check waits on the provider, so right before it queues a redeploy it reads the service's status and setting again and skips it if any of these changed during the pass.
- **No values anywhere.** Values are never logged or stored. Only the combined fingerprints are stored, encrypted at rest like env (`vault_redeploy_state`), never a value and never a per-value hash, so a database dump alone cannot be used to guess short values. The browser gets only "changed yes/no", the outcome of the last check and times (`application.vaultRedeployStatus`, `compose.vaultRedeployStatus`).

## Schedule

The server-level setting is the environment variable `DOKPLOY_VAULT_REDEPLOY_CRON` of the Dokploy service: a cron expression, `*/5 * * * *` (every 5 minutes) when unset, `off` to turn every check off. An invalid expression falls back to the default with an error in the log. A check that is still running when the next one is due is skipped. Checks run one service after the other, so a slow provider slows the check, not the server.

Self-hosted only, like the deploy queue. The check runs where the deploy queue runs; services on remote servers are deployed there as usual.

## Multi-line values

A value is fingerprinted exactly as the provider returns it, so a change anywhere in a multi-line value (a PEM key) is seen. Whether the value reaches the container whole is up to the env file it is written into; see the separate fix for multi-line vault values (branch `fix/vault-multiline-values`).

## Code

- `packages/server/src/utils/vault/fingerprint.ts`: which references reach a service, the fingerprint and the decision (pure).
- `packages/server/src/services/vault-redeploy.ts`: the check, the deploy hooks (`noteDeployVaultFingerprint` in `createDeployment*`, `promoteVaultFingerprint` when a deployment ends `done`) and the status.
- `apps/dokploy/server/queues/vault-redeploy-poller.ts`: the schedule and the deploy queue.
- Tests: `apps/dokploy/__test__/env/vault-redeploy.test.ts`, `vault-redeploy-poller.test.ts`.
