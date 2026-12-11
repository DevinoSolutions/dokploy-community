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

## Deploying

- [Enforced remote builds](https://dokploy-community.devino.ca/build-policy/): An organization build policy: build once on your build server, push to your registry and deploy by digest, with exclusions, required CI checks and rollback by digest.
- [Deploy queue controls](https://dokploy-community.devino.ca/deploy-queue/): Deploy ahead of waiting jobs with a priority lane, remove one waiting deploy and clean only duplicate queued deploys.
- [Compose rolling replace](https://dokploy-community.devino.ca/compose-rolling-replace/): An opt-in setting that starts the new replica of a Compose service and waits for its healthcheck before the old container is stopped.

## Integrations

- [Integrations guide](https://dokploy-community.devino.ca/integrations/): Connect Uptimely monitoring, Snapvisor visual testing, DoDomain domain DNS verification, and Sendly and Notifly notifications from Settings → Integrations.
- [MCP server](https://dokploy-community.devino.ca/mcp-server/): The remote MCP server built into Dokploy at /api/mcp, with browser OAuth sign-in, scopes you grant per connection, token lifetimes and an API-key alternative.

## Reference

- [FAQ](https://dokploy-community.devino.ca/faq/): Short answers on migrating from Dokploy, the MCP server for Claude Code, large deploy webhooks, DoDomain, uptime monitoring and telemetry.
- [Changelog](https://dokploy-community.devino.ca/changelog/): Release notes for the newest versions of Dokploy Community Edition, latest first.
- [GitHub releases](https://github.com/DevinoSolutions/dokploy-community/releases): The release notes with the full credited change list for every version.
- [OpenAPI document](https://dokploy-community.devino.ca/openapi.json): The OpenAPI description of the Dokploy API as a JSON file.
- [llms.txt](https://dokploy-community.devino.ca/llms.txt): A plain-text summary of the project and its pages for language models and other tools.
