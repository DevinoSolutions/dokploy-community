---
title: "Dokploy vs Community Edition"
description: "Dokploy Community Edition compared with official Dokploy: what is the same, what the fork adds, licence notes, and how to switch in both directions."
permalink: /dokploy-vs-community-edition/
---

# Dokploy vs Dokploy Community Edition

[Dokploy Community Edition](https://dokploy-community.devino.ca/) is a community fork of [Dokploy](https://dokploy.com), the self-hosted platform for deploying applications, databases and Docker Compose stacks. It is not affiliated with the Dokploy project, and it exists to make some features available sooner, not to replace the original. This page lists what is the same, what the fork adds, what it leaves to official Dokploy, and how to move between the two.

## In short

The fork is currently based on upstream Dokploy v0.31.5 and includes everything in that release. Official Dokploy is ahead: its latest release when this page was checked is v0.31.11, and the fork has not merged v0.31.6 to v0.31.11 yet. On top of its base the fork has fork-original features, fixes ported from open upstream pull requests, and extra security hardening. You can switch to the fork with one command and back to the official v0.31.5 with one command, and your applications, databases, domains and settings stay in place both ways.

## What is the same

- **The product.** Projects, applications, Docker Compose stacks, databases, domains, Traefik, servers and the dashboard are Dokploy's. The fork does not replace them.
- **Your data.** The fork's extra database migrations are additive. Official Dokploy v0.31.5 ignores the extra tables and columns if you go back to it.
- **Where it runs.** You install it on your own Linux server, with the same requirements as Dokploy.
- **The licence for most of the code.** The fork keeps upstream's licence: Apache 2.0, with the exception described below.
- **Credit.** Every port of an upstream change is made 1:1 and credits its original author. When a port later lands upstream, you lose nothing by switching back.

## What the fork adds

These are the features that official Dokploy does not ship in v0.31.11, the latest official release when this page was checked. They come from the project README and were compared with that release. Official Dokploy keeps adding features, so check its release notes before you rely on a gap. Several have their own guide.

- A built-in remote [MCP server](https://dokploy-community.devino.ca/mcp-server/) with OAuth sign-in and per-grant scopes.
- [Enforced remote builds](https://dokploy-community.devino.ca/build-policy/): build once on a build server, deploy by digest, required CI checks and rollback by digest.
- [Deploy queue controls](https://dokploy-community.devino.ca/deploy-queue/) and opt-in [Compose rolling replace](https://dokploy-community.devino.ca/compose-rolling-replace/).
- Preview deployments for Docker Compose stacks, plus GitLab merge request and Gitea pull request previews, driven by [deploy webhooks](https://dokploy-community.devino.ca/webhooks/).
- [Cloudflare Tunnel and Access](https://dokploy-community.devino.ca/cloudflare-tunnel/) publishing, wildcard domains and a per-server default domain.
- A Backup Center with policies, verification, restore and an activity feed, and SFTP, FTP and generic rclone destinations. See [backups](https://dokploy-community.devino.ca/backups/).
- [Integrations](https://dokploy-community.devino.ca/integrations/) with Uptimely, Snapvisor, DoDomain, Sendly and Notifly.
- Extra security hardening, as listed in the README: write-only notification secrets, organization scoping checks, permission gates and shell-injection fixes. Official Dokploy fixes security issues too, so this is a list of what the fork changed, not a claim that official Dokploy lacks protection.

Some features started in the fork and later shipped upstream. Concurrent deployments and Docker network management are examples, and the fork now uses the official implementations. Encryption of backups at rest with rclone crypt is another overlap: the fork ported it before official Dokploy released it in v0.31.8, so both have it today. Official Dokploy has also raised its deploy webhook body limit to 25 MB in v0.31.0, so that is the same on both sides.

## What official Dokploy has that the fork does not

- **Newer releases.** The fork follows upstream releases but is not always on the newest one, and today it is behind: official Dokploy is at v0.31.11 and the fork is based on v0.31.5. Its version tells you which release it is built on: `v0.31.5-community.1` is the first fork release on top of Dokploy v0.31.5. If you need something from a newer official release, check the base version in the [README](https://github.com/DevinoSolutions/dokploy-community#readme) first.
- **Dokploy Cloud.** Upstream also runs a hosted service. The code carries its cloud-mode switches and billing pages, but the fork is built and released for self-hosting only and offers no hosted service.
- **Enterprise features.** Single sign-on, audit logs, custom roles and whitelabeling live in folders named `proprietary`, which have a separate source-available licence, the Dokploy Source Available License. It says that software may only be used in production under a commercial agreement with Dokploy. The fork keeps the same licence gate: those pages stay locked until a valid licence is added under Settings, License. Read [LICENSE_PROPRIETARY.md](https://github.com/DevinoSolutions/dokploy-community/blob/canary/LICENSE_PROPRIETARY.md) and ask Dokploy if you need them in production.
- **The original project's own channels.** The fork is supported through its [GitHub issues](https://github.com/DevinoSolutions/dokploy-community/issues). Issues about stock Dokploy behaviour that the fork does not change may be best raised upstream as well.

## What the fork does differently

- **Error reporting is on by default.** The fork sends unhandled backend errors (stack trace, error message and fork version, no environment variables, secrets, logs or request data) to a Sentry instance run by Devino. Set `DOKPLOY_DISABLE_SENTRY=true` on the `dokploy` service, or `DO_NOT_TRACK=1`, to turn it off. Browser session replay is off unless you enable it.
- **Image and tags.** The image is `ghcr.io/devinosolutions/dokploy-community`, not `dokploy/dokploy`, and tags follow `v<upstream-version>-community.<n>`.

## Switch in both directions

Moving to the fork is one `docker service update` of the `dokploy` service to the fork image, and going back is the same command with the official image at the version the fork is based on, v0.31.5. Do not go back to a newer official release in one step. Dokploy applies database migrations in timestamp order, and the fork's latest migrations are newer than those of official v0.31.6 to v0.31.11, so a database that ran the fork's migrations would skip the official ones. Wait for a fork release that is based on that version instead. The exact commands are in the README under [Switching from official Dokploy](https://dokploy-community.devino.ca/#switching-from-official-dokploy) and in the [FAQ](https://dokploy-community.devino.ca/faq/#can-i-go-back-to-official-dokploy-after-switching). For a clean server there is a [fresh install](https://dokploy-community.devino.ca/#fresh-install) script. Take a backup first, as you would before any upgrade.

## Common questions

**Is Dokploy Community Edition official?** No. It is a community fork stewarded by Devino Solutions and not affiliated with Dokploy.

**Is it free?** The code outside the `proprietary` folders is under Apache 2.0, the same as upstream. See the licence note above for the enterprise features.

**Can I contribute a change to both?** Yes. Open the pull request on the fork, and for features that should go upstream open one on the official repository too.

**Where do I start?** Read the [FAQ](https://dokploy-community.devino.ca/faq/), the [documentation index](https://dokploy-community.devino.ca/docs/) or the [home page](https://dokploy-community.devino.ca/).
