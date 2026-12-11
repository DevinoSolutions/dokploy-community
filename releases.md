---
title: "Dokploy Changelog and Releases"
description: "Dokploy Community Edition changelog and release notes: the latest version first, with fixes, new features and upgrade notes for recent versions."
permalink: /changelog/
generated_by: "node scripts/generate-changelog-page.mjs"
---

# Dokploy Community Edition changelog and releases

Release notes for Dokploy Community Edition, newest first. The same notes, with the full credited change lists, are on [GitHub Releases](https://github.com/DevinoSolutions/dokploy-community/releases).

Latest version: **v0.31.8-community.1**. To move an existing Dokploy over, see [Switching from official Dokploy](https://dokploy-community.devino.ca/#switching-from-official-dokploy). The install and update commands are under [Fresh install](https://dokploy-community.devino.ca/#fresh-install). All pages are listed in the [documentation](https://dokploy-community.devino.ca/docs/).

## New in v0.31.8-community.1

Upgrade notes, please read before updating:

- **One new database migration, `0243_upstream_v0_31_8`.** It is additive and guarded, so it is safe to re-run.
- **Compose deploys now run `docker login` for each saved registry on the deploy host first.** It is skipped for stacks that have their own registry configuration, and for a registry host that two saved registries share. Each login is capped at 60 seconds, and a failed login never fails the deploy.
- **Backup destination encryption keys that you save or change after the upgrade are stored encrypted.** Existing keys are not touched and existing backups stay restorable. If you roll back to v0.31.5-community.1, re-enter any key that was saved after the upgrade. A stored key cannot be changed, only kept.
- **New database dump file names start with the backup's app name.** Retention only removes that backup's own files.
- **Redeploys wait for the swarm rollout to finish**, so they take a little longer.
- **The fork keeps its own backup folder layout.** Upstream's prefix-first folders are not taken. The default Traefik version stays 3.7.16.
- **Upstream's Cloud Servers code is present but inactive** on self-hosted installs.

This release moves the base from upstream Dokploy v0.31.5 to **v0.31.8** (upstream v0.31.6, v0.31.7 and v0.31.8) and includes everything in v0.31.5-community.1.

**Upstream highlights.**

- Registries: compose deploys log in to the organization's saved registries before deploying (#6134).
- Backups: S3 backup destinations can be encrypted, with a key per destination (#6211). Retention is scoped to each backup's own files (#6163).
- Swarm: failed service rollouts are now reported (#5776). Services can use a configurable log driver (#6153).
- Applications: an opt-in high availability mode for stateless apps (#6199).
- Fixes: container log streams stop when the browser leaves early (#6165), cleaning up old deployment logs no longer leaves a service stuck on running (#6167), the server exits with an error when Next.js fails to start (#6168), global search results are ranked by relevance (#6194), and the monitoring metrics query reports an error when reading rows fails (#6058).
- Interface: the app shell, service pages, docker, monitoring, overview and settings pages are usable on phones (#6054 to #6057), the sidebar no longer shifts the layout when it collapses (#5810), and the request log sheet scrolls (#5520).
- Dependencies: Dependabot alerts patched (cross-spawn, ws, engine.io, glob, minimatch, fast-xml-parser) (#6195).

**Decisions in the fork's sync.**

- The fork's registry login keeps the password on stdin and out of logs. Upstream's login code was rebuilt on it, and the saved credentials are read with the password included.
- The fork's backup encryption is kept. Its settings are passed as environment variables, and it supports a second password and filename modes. From upstream it takes encrypted storage of the key, the immutable stored key, a 16 character minimum for new keys, and a refusal to back up with a key that cannot be decrypted.
- Upstream's prefix-first backup folders (#6164) are not taken. The fork keeps its folder layout, and its restore checks stay.
- The one migration `0243_upstream_v0_31_8` covers upstream's Cloud Servers table and the swarm log driver column. Upstream's `shm_size` and backup encryption columns already exist from fork migrations 0242 and 0180.

**Not included yet.** Upstream v0.31.9 to v0.31.11. v0.31.9 moves the dashboard to TanStack Start, so it is planned as separate work.

## New in v0.31.5-community.1

Upgrade notes, please read before updating:

- **Rollback and SSH keys.** SSH keys that you create or change after this update are stored encrypted, and the previous release (v0.31.4-community.6) cannot read them. Keys that already existed are not touched. If you roll back to v0.31.4-community.6, re-enter any SSH key that was saved after the update. SSH to servers and git clones that use such a key fail until you do.
- **One new database migration, `0242_upstream_v0_31_5`.** It is guarded and safe to re-run. It replaces upstream's migrations 0203 to 0207 and the `shm_size` columns in a single step.
- **Only the instance owner can create organizations** on a self-hosted install. Owners and admins of other organizations lose that ability.
- **A schedule's target can no longer be changed after it is created.** Create a new schedule instead.
- **Saving a vault assignment now drops references to projects or environments that no longer exist**, instead of refusing the save.

This release moves the base from upstream Dokploy v0.31.4 to **v0.31.5** (138 upstream commits) and includes everything in v0.31.4-community.6.

**Upstream highlights.**

- Security: SSH keys are encrypted at rest (#6052). Admin account-takeover paths are closed and registry passwords are hidden from the registry list (#6120). Sensitive actions can require identity verification again, switched on per organization and off by default (#6110). Weak passwords are refused when a password is set or changed (#6049).
- A single instance owner, with ownership transfer (#5855).
- SSO-protected apps can be restricted by email, group or email domain (#6072).
- `shm_size` for applications and databases (#3978).
- Remote servers get a boot-start unit for Traefik when you run Setup Server (#6147).
- Smaller fixes: certificates reload Traefik, preview deployments no longer race and filter by label before the collaborator check, the monitoring poll no longer overlaps itself, vault assignments to deleted projects are dropped, and several crashes under browser translation are fixed.

**Decisions in the fork's sync.**

- The default Traefik version stays 3.7.16. Upstream's move to 3.8.0 is not taken yet, because a Traefik bump is a separate decision. Updating does not change the Traefik container on the main server.
- The fork's migration `0242_upstream_v0_31_5` replaces upstream's 0203 to 0207 plus `shm_size`. Existing data is not rewritten.
- The instance owner is the oldest owner of the root organization, the same person the fork already treated as the owner, so nobody gains or loses ownership on update. A stored owner appears only after an ownership transfer.
- The identity check also covers the fork's own connection settings: Cloudflare, DoDomain, Snapvisor, Uptimely, GitHub Deployments and GitHub Actions. API keys, including the deploy keys that GitHub Actions uses, always pass it.
- Callers of the remote MCP server (OAuth) pass the identity check unless the organization turns verification on.

**Site.**

- A documentation hub at `/docs/`, a changelog page at `/changelog/`, and six new pages: guides for API keys and the REST API, deploy webhooks, Dokploy on Tailscale or private networks, Cloudflare Tunnel and backups, plus a comparison with official Dokploy (#678, #680).

**Not included yet.** Upstream v0.31.6 to v0.31.11. v0.31.9 moves the dashboard to TanStack Start, so it is planned as separate work.

## New in v0.31.4-community.6

Upgrade notes: two additive database migrations (0240 adds the `resync` secret provider type, 0241 adds a nullable `credentialExpiresAt` column on `vault_provider`; both are guarded and safe to re-run) and nothing to configure. This release includes everything in v0.31.4-community.5. An image-only rollback to v0.31.4-community.5 keeps working, because both migrations only add.

**Added.**

- Resync (resyncsecrets.com) is now a named secret provider, next to Infisical, Doppler, Phase and the rest. You enter the engine URL (default `https://engine.resyncsecrets.com`), the organization (`o-...`), the project (`p-...`) and a server token, and reference values with <code>$&#123;{vault.&lt;name&gt;.&lt;env&gt;:KEY}}</code> (the `app` entry) or <code>$&#123;{vault.&lt;name&gt;.&lt;env&gt;/&lt;entry&gt;:KEY}}</code> (another entry). The token is stored encrypted, and only a Resync server token for that project, with an expiry, is accepted at save, on Test connection and at every deploy. The provider card shows how many days the token has left (by BSalaeddin, #669, T-25523).

**Fixed.**

- A compose build context that looks remote (`github.com/...`, `https://...`) but contains a variable whose value comes from the vault, or cannot be followed, is checked as a path again when you save, so it can no longer hide a climb out of the project directory. A plain variable is still read as a URL. The deploy-time check was never affected (#671).
- A deploy that the build policy refuses now writes its log on the serving host. Before, an application that builds on a build server showed an empty log for the refusal, and when the build server was down the refusal and its build-error notification were lost (#672).
- Kill build now also stops a prebuilt-image deploy on its serving host after its image pull has finished, for example during the pre-deploy hook. Before, the button said nothing was running and the deploy went on to replace the container (#675).
- The email preview project's lock file now resolves engine.io 6.6.13, which fixes GHSA-v775-f652-7rv6 (denial of service through an unhandled upgrade error) (#655).

**CI.**

- The pull request test job now runs the real Docker log-viewer and deploy-hook suites and the Postgres race test, which were skipped before; the log-viewer suite had gone stale and was fixed to match (#670).
- The test job's Nixpacks and Railpack installs now fail the step when the download or install fails, instead of passing and failing later (#673).
- The security audit mutes two MongoDB driver advisories (GHSA-qmhq-mh7j-xr7c, GHSA-77w5-j825-v4qm) that reach Dokploy only through better-auth's MongoDB adapter, which this Postgres-only project never loads. The mutes expire on 2027-01-09 and are removed once better-auth depends on mongodb 7.8.0 or later (#676).

## New in v0.31.4-community.5

Upgrade notes: no database migration and nothing to configure. This release includes everything in v0.31.4-community.4. An image-only rollback to v0.31.4-community.4 keeps working.

**Fixed.**

- A stack whose Environment uses a secret-manager (vault) reference could not be switched to a raw compose or deployed by the GitHub Actions workflow: saving the compose file was refused with "Compose volume check failed ... the env file it comes from cannot be read" for any variable in a host path, even a plain one such as `env_file: ${NAME:-.env.compose}`. Saving now treats only values that depend on the vault as unknown. A host path that depends on a vault value is still refused at save time, and the deploy-time check on the resolved values is unchanged as the gate (#667, T-26187).
- The `${VAR:+alt}` and `${VAR+alt}` forms on a variable whose value cannot be resolved (a vault value, a reference to a later line, `${X:?}`) are now refused in host paths and volume names; before, they were accepted on the alternative text. A compose that uses one of those forms on such a variable in a bind source, env_file, build path or volume name is now refused at save and at deploy (#667).

## New in v0.31.4-community.4

Upgrade notes: no database migration and nothing to configure. This release includes everything in v0.31.4-community.3. An image-only rollback to v0.31.4-community.3 keeps working.

**Fixed.**

- Kill build now stops a hung image pull of a prebuilt-image application on its serving host. It signals only that deployment's own pull process. The button is shown for GitHub Actions application services that have a build server, and it now says when nothing was running to stop (#665, T-25543).
- A cancelled or failed pull from GitHub's registry no longer leaves its temporary Docker config directory behind (#665).

## New in v0.31.4-community.3

Upgrade notes: no database migration and nothing to configure. This release includes everything in v0.31.4-community.2. An image-only rollback to v0.31.4-community.2 keeps working.

**Security.**

- `dompurify` is updated to 3.5.1 (GHSA-hrxw-jjj6-2g2j).

**Changed.**

- Applications that deploy a prebuilt image now deploy and log on the server that runs them, not on the build server. The image pull signs in with the application's build registry when that registry matches the image, and the message for a refused deploy no longer depends on the build server. Kill build does not stop the image pull for these applications, the same as for image applications without a build server.
- The telemetry `serverStatus` call is limited to the local host.
- `user.getBackups` returns only the columns it needs.

## New in v0.31.4-community.2

Upgrade notes: no database migration and nothing to configure. This release includes everything in v0.31.4-community.1. An image-only rollback to v0.31.4-community.1 keeps working.

**Security.**

- Domain entrypoint, certificate resolver and middleware names are now validated on every path (create, update, project import and compose template import). This closes a Traefik label injection through crafted templates. Template domains only take service, port, path and host.
- Dependency updates clear one critical and two high advisories (cross-spawn, ws, minimatch), plus moderate ones in glob and fast-xml-parser.
- File mount writes are safe against symlink swaps in parent directories. On servers with busybox tools, a replaced mount file keeps its owner and mode, and the deploy log tells you to recreate the container.

**Changed.**

- Project import now warns when Cloudflare or DoDomain bindings were dropped, and rejects malformed bundles cleanly.
- An API key that used up its quota now gets 429 with `Retry-After`. Keys without a refill still get 401.

## New in v0.31.4-community.1

Upgrade notes: this release includes everything in v0.31.0-community.9 and merges upstream Dokploy v0.31.4. It runs two additive database migrations, 0237 (upstream v0.31.4 schema) and 0238 (fork schema catch-up v4), and needs nothing to configure. Behaviour changes are listed under Changed. Traefik stays on 3.7.16.

**Upstream.**

- Upstream sync to Dokploy v0.31.4 (171 commits since the last sync point): sandboxes, forward auth on preview deployments, connect a server with one command, encrypted project export/import, onboarding, upstream's security batch, and dependency updates (next 16.4.6).

**Security.**

- Fork hardening on top of the sync: sandbox creation on the Dokploy host is limited to organizations with local-host access, and the sandbox exec socket is guarded.
- Project import validates every domain the way the API does, refuses bind mounts without host access, and drops Cloudflare and DoDomain bindings (re-publish after import).
- File-mount writes refuse to follow a symlink out of the files directory.

**Changed.**

- The project page export button now makes upstream's encrypted export (owners and admins). The plain `project.export` API stays.
- Creating an API key from the dashboard now needs the `api:read` permission, so members on the default role need a custom role.
- A static-build repo that commits `Dockerfile`, `.dockerignore` or `nginx.conf` as a symlink pointing outside the repo now fails with "Path escapes its base directory".
- Traefik stays on 3.7.16; upstream's 3.7.19 bump is not taken.
- The picomatch advisory mute was removed because the advisory was withdrawn.

**Added.**

- `deployment.queueStatus` (MCP `deployment-queueStatus`, `GET /api/deployment.queueStatus`) says where one service's deploy is in the deploy queue (T-12497). Pass the application or compose id and the registered GitHub Actions deployment, so the answer is always about that deploy. It answers `queued`, `running` or `none`, with the lane (`pull` or `build`), the place in line, how long the deploy waited and when it started, why a waiting deploy is held while Dokploy updates, and whether the boot restore is still reading waiting deploys back. A deploy that waits has no deployment row, so until now a client could not tell "waiting for a slot" from "running"; the GitHub Actions deploy action can now give the wait its own long limit and start its run limit when the deploy starts (the contract is in docs/deploy-queue-status.md). It needs `deployment:read` on the service and answers for that one service only.

## New in v0.31.0-community.9

Upgrade notes: no database migration and nothing to configure unless you want to change the pull lane. This release includes everything in v0.31.0-community.8. The transfer API gains an optional `overwriteTargets` list and a read-only `transfer.preflight` query; the Transfer dialog now checks first and, when the target already holds data, lists it and asks for a confirmation before writing over it. Pull-only deploys get their own queue slots, 4 per server by default. Set `DOKPLOY_PULL_LANE_CONCURRENCY` (0 to 16) to change that; `0` switches the lane off and the queue behaves exactly as before. An image-only rollback to v0.31.0-community.8 keeps working.

**Security.**

- Service transfer (T-16187) no longer writes over data the target server already holds. Before, a transfer imported each volume into a volume of the same name on the target, merging into or overwriting whatever was there. Now it is refused, before the service is stopped or anything is copied, when the target has a non-empty volume of the same name, or a non-empty directory at the path of a bind mount, unless the caller lists that name in `overwriteTargets`. A volume that is empty or missing on the target is fine.
- Service transfer is refused when the target is the Dokploy server and the instance is set to remote servers only, as creating a service there already was.
- Service transfer checks again that the volumes belong to the service (the check the old transfer had, lost in the v0.31.0 sync): a volume name that is reserved or in use by another organization's service on either server refuses the transfer. A name that is not a valid Docker volume name (for example `/etc`, or one with a space, quote or `;`) is refused and never put in a command.
- Service transfer follows the bind mount rules (T-8806): bind mounts are copied only for owners and admins, a bind mount on the Dokploy host only for the organization that owns the instance, and system directories (such as `/etc` or `/var/lib/docker`), SSH key directories, sockets and paths that are not in canonical form are never copied.

- Dependency advisory: `effect` 3.20.0 to 3.22.1 (GHSA-7589-6fvf-x4pw, a slow regular expression in `Schema.TemplateLiteral`). It is an optional package pulled in through better-auth's Prisma tooling and is not loaded by Dokploy at run time; the bump clears the audit.

**Added.**

- `transfer.preflight` is a read-only query (same permissions as starting a transfer) that lists the volumes and bind mounts a transfer would move, which of them already hold data on the target, the host paths a compose file binds that will not be copied, and the reason the transfer would be refused. Starting a transfer logs the same warning about the compose host paths. Every check fails closed: a host that cannot answer, a docker error or an unreadable directory refuses the transfer instead of counting as empty, and the check is repeated right before each volume or directory is copied.

**Changed.**

- Deploys that only pull a prebuilt image no longer wait behind builds (T-12497). The deploy queue now has a separate pull lane with its own cap (default 4 per server, `DOKPLOY_PULL_LANE_CONCURRENCY`; the build cap is unchanged and never shared). A deploy goes in the pull lane only when it provably builds nothing: a Docker-image application without a build server, a preview of one, a deploy-hook image deployed by digest, or a stored (raw) compose whose every service has an `image` and no `build` or `extends`, no `include` and no custom command, and no build server. Anything else, and any doubt (an unreadable file, a failed lookup), stays in the build lane, which is how every deploy ran before. The lane is read again just before a pull deploy starts, so a service edited while it waited goes back to the build lane. One service still runs one deploy at a time and oldest first across both lanes. Update Server and Reload Server still refuse while a pull deploy runs. The queue list marks pull deploys with a "pull" badge and `deployment.queueList` returns a `lane` field. The priority lane applies to the build lane only.
- Internal cleanup only, with no change you can see (T-19565). The GitHub Actions deployment-row checks and the deployment title format now live in one shared module (#645), and the backups code uses one service-id resolver and one dump runner (#644).

**Fixed.**

- Cancelling a GitHub Actions build row whose deploy is already queued now also removes that queued deploy (T-19913). Before, Cancel closed the row as cancelled while the deploy waiting in the queue still ran later and deployed the service anyway, writing a deployment of its own. If the deploy has already started, Cancel is refused with a message and the row is left untouched; cancel the deployment again once it is running. While Dokploy is still restoring its waiting deploys after a restart, or a deploy was queued a moment ago, Cancel asks you to try again instead of guessing. A row with no deploy asked for is cancelled exactly as before.

## New in v0.31.0-community.8

Upgrade notes: no database migration and nothing to configure. An image-only rollback to v0.31.0-community.7 keeps working. This release includes everything in v0.31.0-community.7. Update Server and Reload Server now refuse while a deploy is running, so finish or cancel running deploys before using them.

**Security.**

- The passwords of an application's HTTP basic-auth users (the Security tab) are no longer returned to everyone who can read the application. Before, `application.one` and `security.one` handed the plain-text password of every basic-auth user to any member with read access to the service. Now the user names still show, and the passwords go only to users who may edit the service, because the edit form reads the stored password back. A blanked password cannot be saved back by mistake: the form refuses an empty password.
- Moving a service to another environment (application, compose stack, Postgres, MySQL, MariaDB, MongoDB, Redis, libSQL) now answers with the service id and its new environment id instead of the whole row. The row held environment variables, build arguments and secrets, the deploy webhook token, the registry password and database passwords, and the permission a move needs (creating services) does not include reading them. The dashboard does not read the result.
- Exporting a project with "Include secrets" is now limited to users who may edit services. Before, any user who could read the project got every environment variable, registry and database password, deploy token and basic-auth password of all its services in the file. A reader who asks for secrets is refused; the export without secrets still works for readers, and the dashboard greys the checkbox out for them.
- Every read and write of a Traefik config file is now confined to the Traefik directory and never follows a symbolic link (T-6771). Before, the application's Traefik config (`application.readTraefikConfig` and `updateTraefikConfig`), the main config (`traefik.yml`), the middlewares file, the web server config, the domain, redirect, security and forward-auth writers, the Let's Encrypt email update and, for the files they name by path, the Traefik files editor (`settings.readTraefikFile`, `updateTraefikFile`: check, then open) opened `<appName>.yml`, `middlewares.yml` and `traefik.yml` as they were. Anything able to put a symlink at one of those names (a bind mount of the directory, an older release, a compose bind) could turn the update routes into an arbitrary file write as root and the read routes into an arbitrary file read, on the host and on remote servers. Now the real path must stay inside the real Traefik directory (also for the `dynamic` directory, which may be a link only if it stays inside the Traefik tree) and the file itself must not be a link; otherwise the request fails with "Invalid path" and a message that names the file. On the host the file is opened with `O_NOFOLLOW` and the opened descriptor is checked against the resolved path (Linux) before anything is read, truncated or written. On a remote server the check, the open and the read or write run in one shell command: the descriptor is compared with `/proc/$$/fd/3` before the content is printed or written, so a link swapped in after the check is refused, not followed. Writes are in place (same inode, mode and owner), because `traefik.yml` is bind-mounted as a single file into the Traefik container. The certificate files of a host-local certificate (`chain.crt`, `privkey.key` and the pointer config) are written through the same guard. A missing file or directory on a fresh install is still allowed.
- Behaviour change (T-6771): a Traefik config file that is a symbolic link is now refused, including when the link stays inside the directory (for example `middlewares.yml` linked from a git checkout). Replace the link with a regular file, or link the whole `dynamic` directory to a place inside `/etc/dokploy/traefik`.

**Fixed.**

- The image build no longer moves an already released version tag (for example `:v0.31.0-community.7`) onto a newer canary build. The tag is now published only when the previous commit's version can be read, the version changed, and the registry does not have that tag yet.
- Update Server and Reload Server no longer interrupt a deploy that starts between the operator checking the queue and the restart, or during the image pull (T-14624). From the moment an update is accepted until Dokploy is replaced, no deploy starts: a deploy that arrives meanwhile (UI, API, webhooks, GitHub Actions) is accepted as before, kept in the journal, and runs after the restart as an ordinary first run, not as an "Interrupted by a Dokploy restart; re-queued" replay that reports a failure to its caller. If a deploy cannot be recorded while the intake is closed, the request fails with a message to retry. The intake reopens on its own if the update or the restart fails, and after 15 minutes if the process is never replaced; the image pull now has a 10 minute limit, and if the intake had expired before the swap it is closed again and the update is abandoned (with a recorded reason) when a deploy is running by then.
- Update Server and Reload Server now refuse while a deployment is running (or a compose Fetch holds a service) and name the services, with what to do next: wait, or cancel them, then try again. Waiting deploys do not block an update: they run after the restart. The queue list says "Intake closed for an update" on a waiting deploy while the intake is closed. `--update-order stop-first` is now passed when Dokploy restarts its own service from the panel, so the old process is gone before the new one restores the parked deploys.
- When Dokploy restarts while a build runs on a build server, that build is now stopped at boot, before the replayed job starts a second one (T-12684). It uses the same stop as Kill Build (the per-deployment pid file, checked against the recorded start time and boot id). A build server that cannot be reached is logged and costs at most 25 seconds in total; the rest of the boot and the restore do not wait for it, only the start of the queue worker does.

## New in v0.31.0-community.7

Upgrade notes: one additive database migration (0236, a nullable column on the GitHub Deployments watch table), nothing to configure. Migration 0236 is additive, so an image-only rollback to v0.31.0-community.6 keeps working. This release includes everything in v0.31.0-community.6. Mounts that are already saved keep deploying as they are.

Behaviour change: members can no longer create or repoint bind mounts, and admins of an organization that does not own the Dokploy instance can no longer bind paths of the Dokploy host. Owners and admins of the instance's organization keep bind mounts, and every organization keeps binding paths on its own remote servers.

Behaviour change: watch paths with extglob, brace or parenthesis patterns (and a few other shapes that can make matching very slow) are refused when you save them. Plain globs such as `src/**`, `*.ts` and `!docs/**` work as before.

**Security.**

- Watch paths are now validated, and extglob and brace matching is turned off when a push is matched against them (picomatch ReDoS, GHSA-fc5q-39xc-vjpf, #633). A member with edit rights on a service could store a pattern such as `+(*)` that blocks the server while it matches a push webhook. A pattern with an extglob opener, a brace, a parenthesis, `]+`, more than 2 `*` runs in one path segment, more than 2 `**` runs, more than 3 `*` runs in total or more than 256 characters is refused when you save a Git source, and a list holds at most 100 patterns. A pattern that is already stored on a service is still accepted when you save that service again, so existing forms keep saving. This limits the exposure; picomatch itself is still not patched upstream.
- A service that uses an AWS ECR registry no longer hands that registry's secret access key to everyone who can read the service. Before, `application.one` returned the secret access key and the access key id of the registry, build registry and rollback registry in plain text to any user with read access to the application (the registry settings page never returned the secret). Now the secret access key is never returned, and the access key id only to users who may edit the service. Deploys are unchanged: they read the keys on the server.
- Deleting a service (application, compose stack, Postgres, MySQL, MariaDB, MongoDB, Redis, libSQL) now answers with the service id and its project and environment ids instead of the whole row. The row held environment variables, the deploy webhook token, database passwords and a compose stack's backup credentials, and the delete permission does not include reading them.
- Reading a backup or volume backup internally no longer loads the destination's encryption keys and rclone flags; the backup and restore jobs load the destination they use themselves, as before.
- GitLab's webhook secret is no longer returned by the application and compose detail views, nor by `gitlab.one` to a user who may not view the provider's secrets (the provider settings page still shows it to those who manage the provider).
- A test now walks every column of the database schema and fails when a column that looks like a secret (password, token, secret, key, credential, webhook, cookie, backup codes, rclone flags) is neither covered by the redaction lists nor reviewed and listed with a reason, and checks on the real application and compose finders that every listed column is either not loaded or blanked, so a column added by an upstream sync cannot ship unreviewed.
- Starting, stopping or setting the status of an application or a database (Postgres, MySQL, MariaDB, MongoDB, Redis, libSQL) now answers with the service id and its new status instead of the whole row, which held environment variables, the deploy webhook token and passwords that the deploy permission does not include reading. Deleting a rollback answers with its id only: the stored rollback snapshot held the application's environment and its registries' credentials.
- A backup destination's raw rclone flags (`additionalFlags`, which can carry a header or a token) are now emptied wherever a service read is redacted.
- Bind mounts are now an owner and admin capability (T-8806). A member can no longer add a bind mount, or change the owner, group or mode of one, to any host path, including the directories Dokploy manages for their own service (a container could plant a symbolic link there and bind it to the whole host). That closes members binding `/`, `/etc` or `/var/run/docker.sock` into a container through the Mounts settings and project duplicate. It does not cover a compose file: a member who can edit a compose service can still declare a host bind in its YAML, which is tracked as a follow-up. Members keep volume and file mounts, and a bind mount an owner or admin saved earlier keeps deploying and stays editable for its other fields. This applies when a mount is created or edited, through the dashboard, the API and the MCP server alike. On a Dokploy host shared by several organizations, only the organization that owns the instance can bind paths of that host (its own service directories included); every organization keeps its remote servers.
- Duplicating a project or service no longer hands a member a copy of an owner's bind mounts: the copy is made without them and the response says how many were left out (`skippedBindMounts`). For an owner or admin the same rules apply to each copied bind mount, and a refusal happens before anything is created, so no half-made copy is left.
- Setting an owner, group or mode on a bind mount no longer runs a recursive `chown`/`chmod` on a system or Dokploy directory (`/`, `/etc`, `/usr`, `/root`, `/home`, `/var/run`, `/var/log`, `/var/lib/docker`, `/var/lib/containerd`, the Dokploy base directories and the like), on any `.ssh` directory, or on a socket, for anyone including owners. The path has to be written in its canonical form (no `//`, `/./`, `/../` or trailing slash) and be absolute, a relative path is refused as a bad request, and the command never follows a symbolic link: it skips a path that is a link or goes through one, and does not traverse links inside it.
- Fixed: editing a mount of a database or compose service through the API without naming its service type was refused as "the service of a mount cannot be changed"; the stored service type is used now. Mounts that were already saved on a path above are not checked again when you edit their other fields.
- Taking back the share of a GitHub connection now stops the watches other members bound to it. Before, those services kept polling GitHub and deploying with the owner's token (which can carry `repo` access to their private repositories) until someone removed the watches by hand. The check now runs on every poll and every private GHCR pull, so it holds however the share was changed. A stopped watch shows "Paused: ..." as its last error and resumes by itself when the connection is shared again or its owner saves the watch; nothing is deleted. The watch now records who saved it (migration 0236, additive): watches on a connection that was never shared are attributed to its owner, and watches on a shared connection have no recorded saver. Unsharing now reports how many watches it pauses, and the connection's owner can serve them again with "Take over watches" (Settings, Git, GitHub Deployments) without disconnecting anything. Check now and Deploy anyway on a paused service refuse with the reason.

**Fixed.**

- A service whose stored watch paths contain a pattern that is no longer allowed deploys on every push, as before, but this is now visible: the warning is logged at most once an hour per list instead of on every webhook delivery, and the server names every affected application and compose stack in its log when it starts.
- The check that refuses new unsafe watch paths when a Git source is saved is one shared helper instead of seven copies.
- A heavily loaded build server no longer fails a deploy with "SSH connection error: Keepalive timeout". The remote command, file write and Docker API connections gave up after 30 seconds of silence (a ping every 10 s, 3 misses), which a busy server can exceed while the build is fine. Every SSH connection now uses one setting, a ping every 15 s and a drop after 8 misses (about two minutes). The setup, validation and audit checks, the terminals, the log viewers and the SFTP upload had no keepalive and now have it too.

## New in v0.31.0-community.6

Upgrade notes: no database migration and nothing to configure. An image-only rollback to v0.31.0-community.5 keeps working. This release includes everything in v0.31.0-community.5.

**Security.**

- Dependency updates for security advisories: hono 4.13.13 to 4.13.19 and @hono/node-server 2.1.5 to 2.1.9 (API and schedules services), next 16.4.2 to 16.4.5 (web app), and fast-xml-parser 5.10.1 to 5.12.0. These close all 10 open Dependabot alerts, which were medium and low severity (#631).
- Known open item: the picomatch ReDoS advisory (GHSA-fc5q-39xc-vjpf, high severity) has no patched release yet, so it is not fixed. It is listed as an accepted exception in the dependency audit configuration and will be re-checked by 2026-12-17.

## New in v0.31.0-community.5

Upgrade notes: no database migration and nothing to configure. An image-only rollback to v0.31.0-community.4 keeps working. This release includes everything in v0.31.0-community.4.

**Security.**

- Backup and service read endpoints no longer hand credentials to read-only users. Before, a user who could only view a service could read its backups' destination encryption keys and rclone flags, and the database credentials stored in a compose backup. Now:
  - backup and volume backup details hide those fields unless the user may update the backup;
  - the restore dialog's backup context returns stored credentials only to users with the restore permission on every service the backup belongs to;
  - the service detail views (compose, Postgres, MySQL, MariaDB, MongoDB, libSQL) and the backup policy detail return a destination's name and location only;
  - removing a backup returns only its id, and the web-server backup list no longer loads API keys (#628).

**Fixed.**

- Two flaky tests (schedule run PID and build-server registry retention) are stabilized, and the OpenAPI document is regenerated with a rewritten generator test (#627).

## New in v0.31.0-community.4

Upgrade notes: no database migration and nothing to configure. An image-only rollback to v0.31.0-community.3 keeps working. This release includes everything in v0.31.0-community.3.

**Fixed.**

- A live GitHub Actions deployment whose run Dokploy cannot read no longer stays "running" for 6 hours after its runner died mid-build. Once a later run (a higher run id) or a re-run (a higher attempt) from the same repository has deployed the same service, and the old row is at least an hour old, the old row ends as cancelled and its log names the run that superseded it. Rows whose deploy is queued, and runs Dokploy can read, are unchanged (#625).

## New in v0.31.0-community.3

Upstream Dokploy's security fixes released after v0.31.0 are merged into the fork (upstream canary 1048bcb, #623).

Upgrade notes: no database migration and nothing to configure. An image-only rollback to v0.31.0-community.2 keeps working. API keys now need their owner to still be a member of the key's organization. Members can restore a database backup only from the backup folders of that service's own backup schedules; owners and admins can restore from any folder of the destination. This release includes everything in v0.31.0-community.2.

**Security.**

- Organization and role checks across routers, webhooks and sign-in: projects, environments and services can no longer be moved into another organization, servers only accept SSH keys from their own organization, and every deployment type is authorized before its logs or processes are reached.
- Registry passwords and webhook tokens are hidden from roles that cannot use them, and deployment lists no longer return rollback contexts. The web server settings no longer return the server's SSH private key.
- `user.update` only changes profile fields.
- Database password changes are shell-quoted, and local file mounts are deleted without a shell.
- A mount can no longer be moved to another service with `mounts.update`.
- Restoring a backup refuses `..` and absolute file paths.

**Fixed.**

- Terminal SSH sessions are closed when the browser's terminal connection closes.
- Scheduled jobs are restored before Dokploy accepts requests.
- Access log cleanup rewrites `access.log` in place, so Traefik keeps writing to it.
- Named compose volumes and backup names with dots can be restored.

## New in v0.31.0-community.2

A compose no longer recreates its containers, databases included, on its first deploy after upgrading to v0.31.

Upgrade notes: no database migration and nothing to configure. If you are on v0.31.0-community.1, update to this release before redeploying composes. Turning on logs and metrics telemetry for an organization adds Dokploy's metadata labels to its composes once, so each of them recreates its containers on its next deploy. This release includes everything in v0.31.0-community.1.

**Fixed.**

- Composes no longer recreate every container (databases included) on their first deploy after upgrading to v0.31: Dokploy's new metadata labels are only added to compose services when the organization uses logs and metrics telemetry.

## New in v0.31.0-community.1

Upstream Dokploy v0.31.0 is merged into the fork: logs and metrics telemetry providers, backup custom names, Fresh Volumes and upstream's service transfer, with everything the fork adds on top kept.

Upgrade notes: two database migrations (0234 and 0235, both safe to re-run). 0234 is additive: it adds `compose.pullImages` and copies it from `pullImagesOnDeploy`, and the old column stays in place, so an image-only rollback to v0.30.8-community.51 keeps working. 0235 is a fork schema catch-up for hosts that switch over from upstream Dokploy v0.31.0, and migration 0226 was made safe for that path. Nothing to configure. This release includes everything in v0.30.8-community.51.

**Upstream Dokploy v0.31.0 merged** (#619).

- Logs and metrics telemetry providers, with a Vector agent that can run on the Dokploy host.
- The compose "Pull images" toggle is now upstream's `pullImages` setting. The fork's `pullImagesOnDeploy` column is kept and mirrored when a compose is saved.
- Backups can be given a custom name.
- Fresh Volumes, with a typed confirmation before anything is replaced.
- Service transfer is now upstream's. The fork's own per-service transfer is replaced: its pre-flight scan and skip-overwrite choices are gone for now.
- Preview deployments now keep the application's registry (upstream #5765).
- Plus the other upstream v0.31.0 fixes.

**Fork features kept on top of upstream.** The backups layer, registry and ECR login, Traefik confinement, wss ownership, the patch pipeline, and the deployments table "Hosted on" and "Built by" columns with the GitHub Actions pill.

**Security.**

- The panel-port toggle and the Vector agent on the Dokploy host now require root-organization access to the local host.

**Fixed.**

- A remote stream no longer hangs when the target command exits first.

## New in v0.30.8-community.51

Swarm deploys send an explicit registry auth and a GitHub Actions pull release is retried when the registry is not ready, API keys are verified once per request with a real 429, preview hostnames are fixed for templated numbers and long branch names, and Traefik file confinement follows symlinks.

Upgrade notes: one additive database migration (0233, three columns on `gha_release`). An image-only rollback to v0.30.8-community.50 keeps working because the columns are unused there. Nothing to configure. This release includes everything in v0.30.8-community.50.

**Swarm no longer replays old registry credentials** (#616, T-15783).

- A service update that has no registry credentials now sends an anonymous registry auth for the image host, so a public ghcr.io image is no longer refused with `denied: denied` by credentials stored on the service for another registry.

**Native pull mode retries a registry that is not ready** (#615, T-15783).

- GHCR can take a while to make a freshly pushed manifest readable without a login, so a host that pulls anonymously could have its swarm task Rejected with `denied: denied` seconds after the push, and the release was settled as failed for good. Only a rejected task or pull error in the registry's own words (`denied: denied`, `pull access denied`, `unauthorized: `, `manifest unknown`, or a refusal right after a `manifests/` or `blobs/` URL) counts; `permission denied` and a bare `not found` do not; every other failure settles as failed as before.
- The release now stays accepted and the connection poll starts it again after 60 s, 120 s, 240 s and 300 s (four retries, 12 minutes), then settles it failed with a note. The retry time is stored on the release (`retryAt`, `retryAttempt`), so a Dokploy restart does not lose it.
- A newer release supersedes a waiting one, as it does any older accepted release. A retry skips the deploy gate, which the release already passed, unless the gate settings changed while it waited.
- While retries are left, a failed attempt still ends its deployment row as `error` but does not mark the service broken (the deployment queue puts back the status the service had when the attempt started) and sends no failure notification; the attempt with no retry left fails and notifies as before.
- The GitHub deployment is answered with a queued status ("Image not readable at the registry yet; retrying in 60 s (1/4)") instead of a failure, and the Provider tab shows a Retrying pill with the same sentence. `ghaConnection.one` reports the release as `retrying`.

**API keys verified once per request, real 429** (#613, T-15019).

- Every REST request verified its API key twice, so each request spent two rate-limit units, and the plugin's sliding window (anchored on the key's last request) never reset for a key polled faster than once per window. A tripped limit was also collapsed into "invalid key", so callers got a plain 401 and took a busy key for a lost login.
- The request is now authenticated once and the tRPC context is built from that result. A tripped key limit answers `429` with a `Retry-After` header and a `RATE_LIMITED` JSON body, and logs one warning line with the key id prefix, never the key. Unknown, expired, disabled and organization-less keys still answer 401.

**GitHub previews with templated hostnames** (#560, credit lmichelin).

- The GitHub webhook handed `pullRequestNumber` to the preview code as a number, so any `previewWildcard` template variable made preview creation fail silently with `prNumber.toLowerCase is not a function`: no preview and no comment. The webhook now converts it to a string, as the GitLab and Gitea handlers already did.

**Preview `${branchName}` label within the DNS limit** (#609, credit lmichelin).

- A template that adds text around `${branchName}` could produce a first label longer than 63 characters, which never resolves and never gets a certificate. The template is now expanded label by label: the other variables are substituted first and the branch slug gets the room its label has left, shared evenly when it appears more than once in a label.
- A shortened slug ends with the first 6 hex characters of the SHA-256 of the full slug, so two long branches with a shared prefix keep distinct hostnames and one branch always gets the same hostname. Labels that already fit are unchanged.

**Traefik file confinement follows symlinks** (#426, T-2406).

- A symlink inside the Traefik config directory that points outside it was still followed by the file read and write calls. The target is now resolved to its real path before the confinement check: locally from the nearest existing parent, on a remote server with a single SSH `realpath` call (`realpath -m` on GNU, plain `realpath` on BusyBox and BSD). Dangling symlinks and the base directory itself are rejected, and an unexpected answer or a host with no usable `realpath` fails closed.

**CI** (#614, T-15522).

- Workflow jobs that had no limit now have a `timeout-minutes` guard. No behavior change.

## New in v0.30.8-community.50

A GitHub Actions pill that opens during the first build, service headers that fit a phone, and a swarm deploy wait that no longer misses slow image pulls.

Upgrade notes: no database migration and no API change, so an image-only rollback to v0.30.8-community.49 keeps working. Nothing to configure. This release includes everything in v0.30.8-community.49.

**GitHub Actions pill and run modal** (#610, T-14012).

- While a service waits for its first release, the pill now reads the same deployment list as the run modal and polls it every 10 s. It becomes clickable as soon as a run exists, including during that first run's build phase, instead of staying inert until the first release.
- The run modal row "Source" is now "Built by", and its value no longer repeats "Built by".

**Service headers at 390 px** (#610, T-14029).

- The application and compose service headers stack below the sm breakpoint, with the title column on top and the badges and actions below, both wrapping. The delete button and the GitHub Actions pill are no longer clipped on a phone.

**Swarm deploy wait** (#611, T-13999).

- A deploy to a remote server could end as an error with "No tasks from this deployment found" although the service had updated fine, whenever the poll started more than 5 s after the task was created (a slow image pull). The wait now identifies the deployment's tasks by the service's `TaskTemplate.ForceUpdate` version instead of a creation window, so a long pull is waited for, and the outgoing task of a rolling update is still excluded.
- The wait also reports a failure on `rollback_started`, `rollback_completed` and `paused` update states. The old creation window remains only as the fallback when the service cannot be inspected.

## New in v0.30.8-community.49

Clearer deployments table and a GitHub Actions pill that fits narrow headers.

Upgrade notes: no database migration and no API change, so an image-only rollback to v0.30.8-community.48 keeps working. Nothing to configure. This release includes everything in v0.30.8-community.48.

**Deployments table: Hosted on and Built by** (#606, T-13981).

- The Server column is now "Hosted on" and always names where the service runs: the server name with its type badge, or "Dokploy" when it runs on the Dokploy host itself, never a dash.
- The build server shows only as a muted "built on &lt;name>" line, and only for Dokploy-built rows whose build server differs from the host. GitHub Actions rows get no build line.
- The Source column is now "Built by", and the filter placeholder reads "Hosted on". Search and sort use the same host name.

**GitHub Actions pill at narrow widths** (#607, T-14008).

- The "GitHub Actions · waiting for the first release" pill truncates with an ellipsis inside narrow service headers (390 px) instead of squeezing the service name, and carries the full text as its title.
- Before the first release the pill is a plain badge: no button, no hover, no click. Once a run exists it opens the run modal as before.

## Older releases

This page shows the newest 20 releases. Every earlier release is in the [full CHANGELOG.md](https://github.com/DevinoSolutions/dokploy-community/blob/canary/CHANGELOG.md) and on [GitHub Releases](https://github.com/DevinoSolutions/dokploy-community/releases).
