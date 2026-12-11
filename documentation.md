---
title: "Dokploy Community Docs"
description: "Dokploy Community Edition documentation for self-hosted Dokploy: install, switch from Dokploy, builds, deploys, MCP server, integrations, FAQ and changelog."
permalink: /docs/
---

# Dokploy Community Edition documentation

Everything about [Dokploy Community Edition](https://dokploy-community.devino.ca/), a self-hosted fork of Dokploy, in one place. Each entry below links to its page. Looking for something that is not listed? Ask in the [GitHub issues](https://github.com/DevinoSolutions/dokploy-community/issues).

## Getting started

- [Fresh install](https://dokploy-community.devino.ca/#fresh-install): The install command for a clean Linux server, how to install a specific version and how to update an existing installation.
- [Switching from official Dokploy](https://dokploy-community.devino.ca/#switching-from-official-dokploy): One command that keeps every app, database, domain and setting, and the command that goes back to official Dokploy.
- [Dokploy vs Community Edition](https://dokploy-community.devino.ca/dokploy-vs-community-edition/): What is the same as official Dokploy, what the fork adds, what it leaves to upstream, licence notes and how to switch in both directions.

## Deploying

- [Enforced remote builds](https://dokploy-community.devino.ca/build-policy/): An organization build policy: build once on your build server, push to your registry and deploy by digest, with exclusions, required CI checks and rollback by digest.
- [Deploy queue controls](https://dokploy-community.devino.ca/deploy-queue/): Deploy ahead of waiting jobs with a priority lane, remove one waiting deploy and clean only duplicate queued deploys.
- [Compose rolling replace](https://dokploy-community.devino.ca/compose-rolling-replace/): An opt-in setting that starts the new replica of a Compose service and waits for its healthcheck before the old container is stopped.
- [Deploy webhooks](https://dokploy-community.devino.ca/webhooks/): The webhook URL of a service, GitHub, GitLab, Gitea, Bitbucket and registry events, the 25 MB payload limit and why a push is ignored.

## Networking and domains

- [Dokploy with Tailscale](https://dokploy-community.devino.ca/tailscale/): Run Dokploy on Tailscale or private IPs, which HTTPS options work without public access (custom certificates, custom resolvers, Cloudflare Tunnel) and deploying without inbound access.
- [Cloudflare Tunnel and Access](https://dokploy-community.devino.ca/cloudflare-tunnel/): Publish an application or Compose domain through a Cloudflare Tunnel with no open origin ports, and protect it with Cloudflare Access.

## Operations

- [Backups and restore](https://dokploy-community.devino.ca/backups/): Database, volume and Dokploy server backups to S3, SFTP or rclone destinations, with encryption, restore, policies and the Backup Center.

## Integrations

- [Integrations guide](https://dokploy-community.devino.ca/integrations/): Connect Uptimely monitoring, Snapvisor visual testing, DoDomain domain DNS verification, and Sendly and Notifly notifications from Settings → Integrations.
- [API keys and REST API](https://dokploy-community.devino.ca/api/): Create an API key, call the REST API with the x-api-key header, find the OpenAPI document and handle expiry and rate limits.
- [MCP server](https://dokploy-community.devino.ca/mcp-server/): The remote MCP server built into Dokploy at /api/mcp, with browser OAuth sign-in, scopes you grant per connection, token lifetimes and an API-key alternative.

## Reference

- [FAQ](https://dokploy-community.devino.ca/faq/): Short answers on migrating from Dokploy, the MCP server for Claude Code, large deploy webhooks, DoDomain, uptime monitoring and telemetry.
- [Changelog](https://dokploy-community.devino.ca/changelog/): Release notes for the newest versions of Dokploy Community Edition, latest first.
- [GitHub releases](https://github.com/DevinoSolutions/dokploy-community/releases): The release notes with the full credited change list for every version.
- [OpenAPI document](https://dokploy-community.devino.ca/openapi.json): The OpenAPI description of the Dokploy API as a JSON file.
- [llms.txt](https://dokploy-community.devino.ca/llms.txt): A plain-text summary of the project and its pages for language models and other tools.
