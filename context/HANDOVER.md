# Handover: local-only work in this checkout (written 2026-12-12)

Nothing was deleted. Every commit that existed only on this disk is now on origin under `backup/local-2026-12-12/`. No PRs were opened, and these branch names trigger no CI (workflows run on `canary`/`main` pushes and on pull requests only).

Restore any of them with: `git fetch origin backup/local-2026-12-12/<name>` then `git switch -c <name> FETCH_HEAD`.

## 1. Local branches with commits on no remote (75)

Backup branch = `backup/local-2026-12-12/<local branch>`. "Ahead" = commits not on any origin branch. "origin has same name" means origin also has a branch of that name, but the local one has extra or different commits; the backup holds the local version.

| Local branch | Ahead | origin has same name | Last commit | What it is | Tip |
|---|---|---|---|---|---|
| `docs/t2689-build-server-registry-mirror` | 4 | no | 2026-10-16 | fork work: docs(design): fix rollback (explicit empty mirror list), close BuildKit reload question, p | `d55b7a5e8` |
| `feat/codeberg-provider` | 1 | yes | 2026-07-12 | fork work: feat(gitea): Codeberg preset in Gitea provider creation dialog | `b0558b14d` |
| `feat/container-health-ui` | 1 | yes | 2026-07-12 | fork work: feat(docker): surface container healthcheck status in the UI | `76ef4f1d6` |
| `feat/deploy-hooks` | 2 | yes | 2026-07-12 | fork work: test(deploy): mock deploy-hooks table in existing deploy suites | `b502f58b9` |
| `feat/docker-deploy-image-tag` | 1 | yes | 2026-07-12 | fork work: feat(application): allow overriding Docker image/tag at deploy time | `b7717d365` |
| `feat/org-bulk-invites` | 2 | yes | 2026-07-02 | fork work: fix(org): scope updateDescription to active org (cross-tenant IDOR) | `9448f2471` |
| `feat/predefined-env-vars` | 2 | yes | 2026-07-12 | fork work: test: add domains namespace to partial db mocks in deploy tests | `7e73cb895` |
| `feat/preview-deploy-api` | 1 | yes | 2026-07-12 | fork work: feat(preview-deployments): create/trigger preview deployments via API | `de095a42f` |
| `feat/project-export` | 1 | yes | 2026-07-12 | fork work: feat(project): export a project to a portable JSON file | `f8f7e8a9d` |
| `feat/traefik-compression` | 1 | yes | 2026-07-12 | fork work: feat(traefik): global response compression toggle via compress middleware | `609d64444` |
| `fix/mongodb-advisory` | 1 | no | 2026-12-10 | fork work: fix(deps): mongodb patched version (GHSA-qmhq-mh7j-xr7c, GHSA-77w5-j825-v4qm) | `aeaae6d94` |
| `fix/relational-100-args-ports-rollbacks` | 1 | yes | 2026-07-12 | fork work: fix(server): avoid Postgres 100-arg limit in port and rollback relational queries | `5cdf0d7fa` |
| `fix/t2563-rolling-cancel-followups` | 1 | no | 2026-10-16 | fork work: wip(compose): skip the serving-host release kill when no release step is registered; more  | `0fddfaf22` |
| `fix/volume-backups-100-args` | 1 | yes | 2026-07-12 | fork work: fix(volume-backups): avoid Postgres 100-arg json_build_array limit in relational queries | `98ab71959` |
| `port/upr-3302` | 1 | yes | 2026-07-12 | fork work: fix(button-group): adapt to fork's radix-ui + biome conventions | `3dfa8029a` |
| `port/upr-3863` | 1 | yes | 2026-07-12 | fork work: fix: expose buildServerId in findPreviewDeploymentById relation columns | `12f1121ed` |
| `port/upr-3916` | 1 | yes | 2026-07-12 | fork work: fix(server): harden MongoDB compose restore archive detection | `8363adc54` |
| `port/upr-4357` | 1 | yes | 2026-07-12 | fork work: test: adapt deploy tests for post-deploy stability window | `e10c24e8f` |
| `port/upr-4443` | 1 | yes | 2026-07-12 | fork work: fix(server): expose ./setup/* subpath in production exports for external Redis port | `343b1de61` |
| `pr-195` | 2 | no | 2026-08-23 | upstream PR head (fetched for porting/review): refactor(preview-deployments): clean up manual build dialog and providers | `56716e291` |
| `pr-218` | 15 | no | 2026-09-20 | upstream PR head (fetched for porting/review): chore: type errors | `7d6aaf7aa` |
| `pr-222` | 2 | no | 2026-09-20 | upstream PR head (fetched for porting/review): fix: type error | `610ab841e` |
| `pr-4783` | 1 | no | 2026-07-09 | upstream PR head (fetched for porting/review): fix(ui): add padding to select component for improved interface | `3a10423c2` |
| `pr12-rebase` | 1 | no | 2026-07-12 | fork work: db(migrations): regenerate compose pull-images migration as 0176 | `afc955cd3` |
| `pr184` | 2 | no | 2026-08-16 | upstream PR head (fetched for porting/review): Merge branch 'canary' into fix/stability-check-desired-state | `89af5cf07` |
| `pr188` | 1 | no | 2026-08-17 | upstream PR head (fetched for porting/review): fix(swarm): exclude pre-existing tasks from stability counts to fix rolling-update false p | `b186dfeb4` |
| `pr195` | 2 | no | 2026-08-23 | upstream PR head (fetched for porting/review): refactor(preview-deployments): clean up manual build dialog and providers | `56716e291` |
| `pr4089head` | 6 | no | 2026-03-29 | upstream PR head (fetched for porting/review): fix: address second-round PR review issues | `6dcaafbfe` |
| `test-merge-181` | 1 | no | 2026-08-06 | merge rehearsal: Merge branch 'pr-181' into test-merge-181 | `c7c3c7c09` |
| `tmp-upr-2517` | 4 | no | 2026-03-25 | upstream PR head (fetched for porting/review): feat(schema): enforce octal format for mode in mount schema | `99fed39e6` |
| `tmp-upr-3074` | 9 | no | 2026-05-04 | upstream PR head (fetched for porting/review): Merge branch 'canary' into feat/custom-template.toml-in-repository | `079c5ddf0` |
| `tmp-upr-3194` | 19 | no | 2026-01-15 | upstream PR head (fetched for porting/review): Merge branch 'claude/add-s3-backup-encryption-018RrZGgmyuupd7qWBRNYgCg' of github.com:amir | `fa27eada8` |
| `tmp-upr-3678` | 3 | no | 2026-04-07 | upstream PR head (fetched for porting/review): feat(docker): improve registry dropdown with clearer labeling | `772719ab3` |
| `tmp-upr-4070` | 8 | no | 2026-07-06 | upstream PR head (fetched for porting/review): fix: cache railpack versions | `b092ea0d6` |
| `tmp-upr-4071` | 2 | no | 2026-04-09 | upstream PR head (fetched for porting/review): fix(compose): add trailing newline to migration and MTU mismatch check | `2ab3bd3d7` |
| `tmp-upr-4141` | 10 | no | 2026-04-04 | upstream PR head (fetched for porting/review): re add my drizzle | `c06537cbf` |
| `tmp-upr-4187` | 2 | no | 2026-04-10 | upstream PR head (fetched for porting/review): fix: add server-side databaseType validation and clean up mongodump command | `8e8cd8f01` |
| `tmp-upr-4259` | 4 | no | 2026-04-19 | upstream PR head (fetched for porting/review): Update apps/dokploy/components/dashboard/application/domains/handle-domain.tsx | `84440598b` |
| `tmp-upr-4346` | 6 | no | 2026-06-08 | upstream PR head (fetched for porting/review): chore: simplification | `c1c0cdb94` |
| `tmp-upr-4405` | 1 | no | 2026-05-14 | upstream PR head (fetched for porting/review): fix(backups): honor user-defined S3 prefix in backup paths | `37e70503c` |
| `tmp-upr-4460` | 2 | no | 2026-05-22 | upstream PR head (fetched for porting/review): [autofix.ci] apply automated fixes | `c3339243f` |
| `tmp-upr-4467` | 1 | no | 2026-05-22 | upstream PR head (fetched for porting/review): fix(monitoring): disable animation and use linear interpolation in charts | `439ce7846` |
| `tmp-upr-4528` | 1 | no | 2026-05-30 | upstream PR head (fetched for porting/review): feat(cloudflare): add Cloudflare integration credentials and settings | `6b155910d` |
| `tmp-upr-4531` | 2 | no | 2026-05-30 | upstream PR head (fetched for porting/review): feat(cloudflare): native Cloudflare Tunnel domain publishing | `817d66b19` |
| `tmp-upr-4532` | 3 | no | 2026-05-30 | upstream PR head (fetched for porting/review): feat(cloudflare): Cloudflare Access (zero-trust) for published domains | `698c3a6c7` |
| `tmp-upr-4563` | 26 | no | 2026-06-06 | upstream PR head (fetched for porting/review): Bounty submission: Add generic rclone remote support for backup destinations | `e3180db12` |
| `tmp-upr-4592` | 1 | no | 2026-06-09 | upstream PR head (fetched for porting/review): fix: only add compose default network when service had no explicit networks | `b38e1acc5` |
| `train-sim` | 118 | no | 2026-07-15 | merge rehearsal: sim: PR #103 | `40dee0b6c` |
| `upr-3302` | 3 | no | 2025-12-18 | upstream PR head (fetched for porting/review): fix: disable command input when paused | `dc9bb4fcd` |
| `upr-3863-head` | 2 | no | 2026-03-03 | upstream PR head (fetched for porting/review): test: update createService mock to match new two-argument signature | `6977b7732` |
| `upr-3950-head` | 7 | no | 2026-03-09 | upstream PR head (fetched for porting/review): fix: add dev-mode guard in domain.ts serverId branch and warn on silent IP validation fail | `1e259df88` |
| `upr-4007` | 7 | no | 2026-03-15 | upstream PR head (fetched for porting/review): [autofix.ci] apply automated fixes | `db42b4ca8` |
| `upr-4240-head` | 3 | no | 2026-04-17 | upstream PR head (fetched for porting/review): fix: address PR review — target deploy host for hooks, return container id from swarm wa | `7d23bd7ef` |
| `upr-4288` | 4 | no | 2026-04-23 | upstream PR head (fetched for porting/review): fix: use application document invalidate instead | `d9039c822` |
| `upr-4344` | 1 | no | 2026-05-02 | upstream PR head (fetched for porting/review): fix: restore button visibility and unzip path validation for backups | `37c77080f` |
| `upr-4357` | 1 | no | 2026-05-06 | upstream PR head (fetched for porting/review): fix(deploy): notify on container crash loop after deployment | `e1a1f4472` |
| `upr-4388-head` | 1 | no | 2026-05-12 | upstream PR head (fetched for porting/review): feat: sort services in breadcrumb dropdown using servicesSort preference | `de102b06f` |
| `upr-4443` | 10 | no | 2026-06-06 | upstream PR head (fetched for porting/review): Merge branch 'canary' into feat/add-external-redis-feature | `5c66d8246` |
| `upr-4506-head` | 1 | no | 2026-06-02 | upstream PR head (fetched for porting/review): feat: display a masked webhook url by default with optional toggle | `b17477818` |
| `upr-4539` | 1 | no | 2026-06-02 | upstream PR head (fetched for porting/review): fix(logs): avoid false-positive error level for no-error values (#4538) | `c0f69ec0d` |
| `upr-4542` | 1 | no | 2026-06-03 | upstream PR head (fetched for porting/review): fix: refresh server IP after web server restore | `d75de7783` |
| `upr-4554-head` | 3 | no | 2026-06-07 | upstream PR head (fetched for porting/review): refactor: remove manual log deletion from clearOldDeployments | `18d288446` |
| `upr-4565-head` | 1 | no | 2026-06-06 | upstream PR head (fetched for porting/review): fix(server): save serverId when creating deployments | `6257a0043` |
| `upr-4574` | 1 | no | 2026-06-08 | upstream PR head (fetched for porting/review): feat: show swap usage in monitoring | `2b5a669fa` |
| `upr-4587` | 1 | no | 2026-06-09 | upstream PR head (fetched for porting/review): fix: restart service after a failed volume backup with "Turn Off Container" enabled | `dfa29b2d3` |
| `upr-4594` | 2 | no | 2026-06-09 | upstream PR head (fetched for porting/review): fix: only clear error logs when the no-error value is complete, not a prefix | `07cecdce3` |
| `upr-4601` | 1 | no | 2026-06-09 | upstream PR head (fetched for porting/review): fix: exit cleanly on fatal startup errors instead of crash-looping (#4253) | `9e122de28` |
| `upr-4613` | 3 | no | 2026-06-20 | upstream PR head (fetched for porting/review): Merge branch 'Dokploy:canary' into canary | `252eceddf` |
| `upr-4629` | 2 | no | 2026-06-13 | upstream PR head (fetched for porting/review): fix: show api key creation errors | `f0561999c` |
| `upr-4630` | 3 | no | 2026-06-13 | upstream PR head (fetched for porting/review): fix: truncate build-error notifications from the end, not the start | `afb128bc0` |
| `upr-4676` | 1 | no | 2026-06-21 | upstream PR head (fetched for porting/review): fix: validate customGitUrl to prevent command injection via $(...) substitution | `5a3c1b1f9` |
| `upr-4766` | 2 | no | 2026-07-08 | upstream PR head (fetched for porting/review): feat(preview): resolve ${{preview.prNumber}} in preview env and build args | `b258e6474` |
| `upr-5149-head` | 2 | no | 2026-08-21 | upstream PR head (fetched for porting/review): test(preview): verify gitea preview webhooks against a real instance | `d611b0ee9` |
| `upr-5182-head` | 14 | no | 2026-08-25 | upstream PR head (fetched for porting/review): fix(compose): drop stale last-good snapshot when persisting fails | `390d5f926` |
| `worktree-agent-a697c6d58bb0ba494` | 1 | no | 2026-07-12 | fork work: refactor(org): drop fork-specific description editing in favor of upstream approach (#21) | `6bf7920d0` |

Notes:
- `feat/*`, `fix/*`, `port/upr-*` dated 2026-07-12 with "origin has same name = yes" are the easy-port batch: the local branch carries one or two follow-up commits (test mocks, adaptations) that were never pushed to the same-named origin branch. Whether canary already has the equivalent change through a squash merge was not checked.
- `upr-*`, `tmp-upr-*`, `pr-*`, `pr184`, `pr188`, `pr195`, `pr4089head` are other people's pull-request heads fetched for review or porting. They also exist on the upstream repo or in the fork's PRs; they are backed up anyway because they were on no origin branch.
- `pr-195` and `pr195` point at the same commit.
- `train-sim` (118 commits) is a merge-train simulation, not a deliverable.
- `fix/mongodb-advisory` is the closed attempt behind PR #674. `fix/t2563-rolling-cancel-followups` ends in a WIP commit. `docs/t2689-build-server-registry-mirror` is a design doc branch.

## 2. Stashes (2), kept in place and also pushed

| Stash | Backup branch | What it is |
|---|---|---|
| `stash@{0}` scopes snapshot CRLF-only local change | `backup/local-2026-12-12/stash-0-scopes-snapshot-crlf` (`483577e9e`) | Line-ending-only change to the MCP scopes snapshot; no real content. |
| `stash@{1}` rescue: impl-small traefik-compression WIP | `backup/local-2026-12-12/stash-1-traefik-compression-wip` (`e6df0b1ed`) | Unfinished work on the Traefik compression toggle (see `feat/traefik-compression`). |

A stash commit is a merge commit: its first parent is the base, and the diff against that parent is the stashed change (`git diff <tip>^1 <tip>`).

## 3. Detached worktree commit (1)

- `C:/wt/pr609-review` sits on `413795f72` ("fix(preview): keep the ${branchName} label within the 63-character DNS limit"), which was on no branch. Backup: `backup/local-2026-12-12/detached-wt-pr609-review`.

## 4. Untracked files in the main checkout

- `context/builds-concurrency-2026-10-16.md`, `context/host-network-2026-10-16.md` and this file were untracked. They are committed on the backup branch `backup/local-2026-12-12/context-docs` (canary plus one commit; the working tree was not touched).
- `nul`, `apps/dokploy/__test__/compose/nul`, `packages/server/src/lib/nul`, `context/nul`: stray files with a reserved Windows name, left by redirects to `nul`. Junk; not backed up. They need a `\\?\`-prefixed path to delete.

## 5. Worktrees left for you to delete (54)

All are still on disk. "Dirty" lists tracked files with uncommitted changes; "Untracked" counts files git does not track (node_modules junctions excluded). None of the uncommitted changes was backed up; what they are is listed under the table.

**Before removing any worktree:** unlink its `node_modules` junctions first (`cmd /c rmdir <worktree>\node_modules`, and the same for `apps\dokploy\node_modules` and `packages\server\node_modules` when present), then `git worktree remove <path>`. Removing a worktree with a live junction can delete the main checkout's `node_modules`.

| Worktree | Branch | Unpushed commits | Dirty | Untracked |
|---|---|---|---|---|
| `.claude/worktrees/agent-a08c5299150351f45` | `detached ee75b0ba6` | 0 | 0 | 1 |
| `.claude/worktrees/agent-a3fd9b53c9f9973ea` | `detached 6d00b7200` | 0 | 0 | 0 |
| `.claude/worktrees/agent-a4c4c5401660108b9` | `test-merge-181` | 0 | 0 | 0 |
| `.claude/worktrees/agent-a67fda73fe68b5bdb` | `feat/compose-build-server` | 0 | 0 | 0 |
| `.claude/worktrees/agent-a8c65a1d41c0232a3` | `feat/docker-image-previews` | 0 | 0 | 0 |
| `.claude/worktrees/agent-a8cf8f0d39644cfa5` | `sync/upstream-v0.30.3` | 0 | 0 | 5 |
| `.claude/worktrees/agent-ac9419699227b69f6` | `pr188` | 0 | 0 | 0 |
| `.claude/worktrees/agent-ae1b5a065fb05bc95` | `fix/dodomain-webhook-row-a11y` | 0 | 0 | 1 |
| `.claude/worktrees/agent-afd6642dd15b86022` | `feat/build-server-dpl-retention` | 0 | 0 | 2 |
| `C:/wt/audit-c2` | `fix/audit-advisories-2026-12` | 0 | 0 | 0 |
| `C:/wt/build-origin-t12149` | `feat/build-origin-badges-t12149` | 0 | 0 | 0 |
| `C:/wt/bump-v0314c2` | `release/bump-v0.31.4-community.2` | 0 | 0 | 0 |
| `C:/wt/bump-v0314c4` | `chore/release-v0.31.4-community.4` | 0 | 0 | 0 |
| `C:/wt/bump-v0314c5` | `chore/bump-v0.31.4-community.5` | 0 | 0 | 0 |
| `C:/wt/c32-1-release` | `release/v0.30.8-community.32.1` | 0 | 0 | 0 |
| `C:/wt/c49-pill-polish` | `fix/c49-pill-polish` | 0 | 0 | 0 |
| `C:/wt/community3-bump` | `release/v0.31.4-community.3` | 0 | 0 | 0 |
| `C:/wt/deps-c6` | `chore/deps-security-2026-11-17` | 0 | 0 | 0 |
| `C:/wt/dompurify-350` | `fix/dompurify-3-5-0` | 0 | 0 | 0 |
| `C:/wt/gh-deploy-pull-t12166` | `feat/github-deployments-pull-t12166` | 0 | 0 | 0 |
| `C:/wt/gha-failed-row` | `fix/gha-failed-run-closes-row` | 0 | 0 | 0 |
| `C:/wt/hotfix-labels` | `chore/release-v0.31.0-community.2` | 0 | 0 | 0 |
| `C:/wt/land-577` | `land-577` | 0 | 0 | 0 |
| `C:/wt/notif-followups` | `fix/notification-followups` | 0 | 0 | 0 |
| `C:/wt/notif-senders` | `fix/notification-sender-errors` | 0 | 0 | 0 |
| `C:/wt/pr10-deploy-gate` | `feat/gha-deploy-gate-t13720` | 0 | 0 | 0 |
| `C:/wt/pr2-gha-connection` | `feat/gha-connection-t13719` | 0 | 0 | 0 |
| `C:/wt/pr3-acceptance` | `feat/gha-acceptance-t13719` | 0 | 0 | 1 |
| `C:/wt/pr4-poller` | `feat/gha-poller-t13719` | 0 | 1 | 0 |
| `C:/wt/pr5-gha-provider` | `feat/gha-provider-t13879` | 0 | 0 | 0 |
| `C:/wt/pr609-review` | `detached 413795f72` | 0 | 0 | 0 |
| `C:/wt/release-c310` | `release/v0.31.0-community.1` | 0 | 0 | 0 |
| `C:/wt/restart-safety` | `fix/t14624-t12684-restart-safety` | 0 | 0 | 1 |
| `C:/wt/review422` | `detached 2665f9e1e` | 0 | 1 | 0 |
| `C:/wt/review423` | `detached d844d73fb` | 0 | 0 | 0 |
| `C:/wt/sync-canary-968034f` | `sync/upstream-canary-968034f` | 0 | 0 | 0 |
| `C:/wt/sync-v0310` | `sync/upstream-v0.31.0` | 0 | 0 | 0 |
| `C:/wt/sync-v0310-base` | `detached 72e0ac11a` | 0 | 1 | 0 |
| `C:/wt/t10526-update-visibility` | `fix/t10526-update-visibility` | 0 | 0 | 0 |
| `C:/wt/t12149` | `detached b2b85c4d0` | 0 | 0 | 0 |
| `C:/wt/t12497-design` | `detached 7f63aed83` | 0 | 0 | 0 |
| `C:/wt/t13796-unshare` | `fix/t13796-unshare-watches` | 0 | 0 | 1 |
| `C:/wt/t13981-columns` | `fix/t13981-deploy-columns` | 0 | 0 | 0 |
| `C:/wt/t16187` | `fix/t16187-localhost-and-backups-projection` | 0 | 0 | 0 |
| `C:/wt/t19564-redaction` | `fix/t19564-registry-secret-redaction` | 0 | 0 | 3 |
| `C:/wt/t19588-authpw` | `fix/t19588-basic-auth-password` | 0 | 0 | 2 |
| `C:/wt/t1992-legacy-oauth-cleanup` | `chore/drop-legacy-oauth-tables` | 0 | 1 | 0 |
| `C:/wt/t23087` | `fix/t23087-sync-review-followups` | 0 | 0 | 0 |
| `C:/wt/t25329-buildserver` | `fix/t25329-docker-deploy-serving-host` | 0 | 0 | 0 |
| `C:/wt/t25543-killpull` | `fix/t25543-kill-serving-pull` | 0 | 0 | 0 |
| `C:/wt/t26187-vault-volcheck` | `fix/t26187-vault-volume-check` | 0 | 0 | 0 |
| `C:/wt/t6771-flake` | `fix/t6771-confinement-symlinked-root` | 0 | 0 | 1 |
| `C:/wt/t6771-traefik` | `fix/t6771-traefik-symlink-confinement` | 0 | 0 | 2 |
| `C:/wt/t8806-mounts` | `fix/t8806-bind-mount-policy` | 0 | 0 | 1 |

"Unpushed commits" was measured after the backup push, so 0 means every commit of that worktree is on origin (on its own branch or under `backup/local-2026-12-12/`).

What the uncommitted files are:
- Dirty (4 worktrees: `C:/wt/pr4-poller`, `C:/wt/review422`, `C:/wt/sync-v0310-base`, `C:/wt/t1992-legacy-oauth-cleanup`): only `apps/dokploy/__test__/mcp/__snapshots__/scopes-snapshot.test.ts.snap`, the same line-ending-only change as `stash@{0}`.
- Untracked: local test scaffolding (`vitest.local.config.ts`, `tsconfig.local.json`, `__test__/.local-stubs/`), PR body drafts (`pr-body.md`, `pr-body-wait-for-pull.md`), `.scratch/`, `packages/server/links.txt`, and in `.claude/worktrees/agent-a8cf8f0d39644cfa5` an old `CLAUDE.md`, `.claude/settings.json`, `.claude/skills/fix-issue/`, `.worktreeinclude` and `scripts/`. `.claude/worktrees/agent-afd6642dd15b86022` has two files under `apps/dokploy/` whose names are a mangled Windows path.
- `C:/wt/t1992-legacy-oauth-cleanup` is the worktree of open PR #427 (destructive migration; your call).

## 6. Not touched

- No local branch, stash, worktree or file was deleted or modified. The main checkout is still on `canary` at `22228aad2` (behind origin/canary).
- About 525 other local branches have no commits missing from origin and need no backup.
- Temp refs `refs/tmp/upstream-v0.31.8` to `refs/tmp/upstream-v0.31.11` (upstream tags fetched for the security review) are still in the local repo.
