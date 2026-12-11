---
title: "Dokploy API Key and REST API"
description: "Create a Dokploy API key, call the REST API with the x-api-key header, find the OpenAPI document and handle expiry and rate limits in Community Edition."
permalink: /api/
---

# Dokploy API key and REST API

[Dokploy Community Edition](https://dokploy-community.devino.ca/) serves the Dokploy REST API at `https://<your-dokploy-host>/api`. Every dashboard action is an endpoint named `/api/<router>.<procedure>`, for example `/api/project.all` or `/api/application.deploy`. You authenticate with a Dokploy API key sent in the `x-api-key` header. This page shows how to create the key, call the API, find the endpoint list and handle expiry and rate limits.

## Create an API key

1. Open **Settings, Profile** and find the **API/CLI Keys** card. It is only shown to users who have API access.
2. Click **Generate New Key**.
3. Fill in the **Name** (up to 32 characters). Optionally add a **Prefix** (letters, numbers, underscores and hyphens) and pick an **Expiration**: Never, 1 day, 7 days, 30 days, 90 days or 1 year.
4. Choose the **Organization** the key belongs to. You must be a member of it.
5. Optionally set **Rate Limiting** and **Request Limiting** (see below), then click **Generate**.
6. Copy the key. It is shown once and cannot be read again.

To revoke a key, delete it from the same card. You can only delete your own keys.

## Call the API

Send the key in the `x-api-key` header. Read operations are `GET` requests with the input in the query string. Write operations are `POST` requests with a JSON body.

```bash
# list your projects
curl -H "x-api-key: $DOKPLOY_API_KEY" "https://<your-dokploy-host>/api/project.all"

# deploy an application
curl -X POST "https://<your-dokploy-host>/api/application.deploy" \
  -H "x-api-key: $DOKPLOY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"applicationId": "<application-id>"}'
```

A missing, unknown or expired key gets `401 Unauthorized`. JSON bodies larger than 10 MB and file uploads larger than 1 GB are refused with `413`. The environment variables `OPENAPI_MAX_JSON_BODY_SIZE` and `OPENAPI_MAX_UPLOAD_SIZE` change those limits.

## Find the endpoints

- Your own instance documents the exact API it runs: on the API/CLI Keys card, **Swagger API: View** opens `/swagger` on your panel. Use **Authorize** there to try calls with your key.
- This site serves an OpenAPI file at [/openapi.json](https://dokploy-community.devino.ca/openapi.json). It is generated from the fork's routers when the repository regenerates it, so a very new procedure can be missing. The Swagger page of your instance is always the current one.

## Organization and permissions

A key belongs to one organization, the one you picked when you created it. It acts as the member who created it in that organization, so that member's role decides what the key can do. A key from a member with a restricted role is a restricted key, and a key from an owner or admin can do everything that role can, including deleting services and reading stored credentials. If the member leaves the organization, the key stops working. Delete the key to cut it off sooner.

## Expiry, rate limits and usage quotas

- **Expiration** ends the key on its date. Choose Never only for keys you rotate yourself.
- **Rate Limiting** (the form leaves it off until you switch it on) sets a **Time Window** from 1 minute to 1 day and the **Maximum Requests** allowed in it. The window is measured from the key's last request, so a client that polls steadily can still reach the maximum. Poll less often or raise the maximum.
- **Request Limiting** sets a **Total Request Limit** with an optional **Refill Amount** and **Refill Interval**. A key that spends its quota and has no refill schedule is removed.

A key that is over its rate limit, or whose quota is spent but refills, is still a good key. The API answers `429` with a `Retry-After` header (in seconds) and a body such as `{"code": "RATE_LIMITED", "message": "Rate limit exceeded for this API key. Retry in 30s."}`. Wait that long and retry instead of treating it as a lost login.

## API keys and the MCP server

The same key works for the built-in [MCP server](https://dokploy-community.devino.ca/mcp-server/) when a client cannot do the browser sign-in: send it in the `x-api-key` header of the `/api/mcp` connection. An API-key connection to MCP is not scoped, so see that page before you give such a key to an agent.

## Common questions

**Which header carries the key?** `x-api-key`.

**Can I limit a key to one project?** The key form has no project field. A key is tied to an organization and to the member who created it. Create the key as a member whose role only reaches what the automation needs.

**Where are deploy webhooks?** They use a separate per-service URL and no API key. See the [webhooks guide](https://dokploy-community.devino.ca/webhooks/).

See also the [FAQ](https://dokploy-community.devino.ca/faq/), the [documentation index](https://dokploy-community.devino.ca/docs/) and the [home page](https://dokploy-community.devino.ca/).
