---
title: "Dokploy Cloudflare Tunnel"
description: "Publish Dokploy apps through a Cloudflare Tunnel with no inbound ports for them and protect them with Cloudflare Access in the Community Edition."
permalink: /cloudflare-tunnel/
---

# Dokploy Cloudflare Tunnel and Access

[Dokploy Community Edition](https://dokploy-community.devino.ca/) can publish an application or Compose domain through a Cloudflare Tunnel and put Cloudflare Access in front of it. The server makes an outbound connection to Cloudflare, so the domain does not need inbound ports, and Cloudflare ends TLS at its edge. Dokploy does not close the server's own ports, though, and that matters for Access (see the limits). Official Dokploy, up to v0.31.11, does not have this feature. This page covers what you need, how to connect Cloudflare, how to publish and protect a domain, what Dokploy creates on the Cloudflare side, and the limits.

## What you need

- A Cloudflare account that holds the DNS zone of the domain you publish.
- An API token and the Account ID. The token form asks for these permissions: Account, Cloudflare Tunnel; Zone, DNS; Account, Access; and Account, Account Settings (Read). The last one is named in the form's help text, but the connection test itself only verifies the token and lists the tunnels of the account.
- An owner or admin account in Dokploy. Managing integrations and explicitly publishing a domain are admin actions. When your organization requires protected domains, a member who adds a domain can also cause it to be published, as described below.

## Connect your Cloudflare account

1. Open **Settings, Cloudflare Tunnel & Access** and click **Add Cloudflare Integration**.
2. Enter a **Name**, the **API Token**, the **Account ID** and, optionally, a **Default Tunnel ID**.
3. Save, then use **Test connection**. It checks that the token is active and lists the tunnels of the account.

The token is write-only: after saving it is never shown again, and leaving the field blank when you edit keeps the stored one. An integration belongs to your organization. You cannot delete one, or change its Account ID, while domains are published through it. Other fields stay editable.

## Publish a domain

1. Open the application or Compose service, go to its domains and add or edit a domain.
2. Turn on **Publish via Cloudflare Tunnel**.
3. Choose the **Cloudflare Integration**.
4. Pick the **Tunnel Mode**: **Shared (Dokploy-managed connector)** or **Existing tunnel**.
5. Save the domain, and set your Cloudflare SSL/TLS mode to **Full**.

In shared mode Dokploy creates the tunnel and runs the connector itself. With an existing tunnel you choose one from the list. It must be a remotely managed tunnel, and Dokploy only adds the route and the DNS record: it does not start a connector for it, so one must already be running. A locally managed tunnel is refused. The domain list marks the domain **Cloudflare Tunnel**, or **Cloudflare Tunnel (pending)** until provisioning finishes. Preview domains are not published.

## What Dokploy creates

On the Cloudflare side, for each published host:

- a tunnel route that sends the host to Dokploy's Traefik at `http://dokploy-traefik:80`
- a proxied `CNAME` record from the host to `<tunnel-id>.cfargotunnel.com`, with the comment "Managed by Dokploy"

In shared mode there is also the tunnel itself, named `dokploy-<integration-id>-<server-id>` (or `local` for the Dokploy server). On the server that runs the service Dokploy starts a `cloudflared` container named `dokploy-cloudflared-<tunnel-id>` from the `cloudflare/cloudflared:latest` image. It restarts always, joins the `dokploy-network` network, publishes no host port and reads its token from a root-only file mounted read-only. Each server gets its own tunnel and connector.

Traffic still goes through Traefik, so your routing, middlewares and redirects keep working. Because Cloudflare reaches Traefik over plain HTTP, Dokploy skips the HTTP to HTTPS redirect for published domains.

When you delete the domain or turn publishing off, Dokploy removes the Access application, the route and the `CNAME` (only if it carries the Dokploy comment), and removes the connector, token file and tunnel once no other domain uses them.

## Protect a domain with Cloudflare Access

Cloudflare Access asks visitors to sign in before they reach the domain.

1. In the domain list, click the shield button of a published domain. The dialog is titled **Cloudflare Access**.
2. Choose a **Session Duration**: 30 minutes, 1 hour, 6 hours, 12 hours, 1 day, 1 week or 1 month.
3. Add **Allowed Emails**, **Allowed Email Domains**, or both. At least one is required.
4. Click **Enable Access**. To remove it, click **Disable Access**.

Dokploy creates a self-hosted Access application named `Dokploy - <host>` with one allow policy that includes those emails and email domains. The domain list then shows **Protected by Cloudflare Access**. The dialog notes that the free Zero Trust plan includes 50 users.

To protect domains by default, edit the integration and open **Access defaults & policy**. You can set a default session duration, default allowed emails and email domains, **Protect new domains by default** and **Require all domains to be protected**. Either switch needs at least one default email or email domain. With protection by default, a domain that you create in the domain form is published through the tunnel and gets Access with those defaults, when the integration manages the zone of its host. **Require all domains to be protected** forces this for members only: an owner or admin can still create an unprotected domain. Neither setting changes domains that already exist, nor domains that Dokploy creates for you, such as preview deployments and project imports.

## Limits

- The host must be inside a zone of the connected Cloudflare account. Otherwise Dokploy answers that no zone matches and asks you to add the domain to Cloudflare first.
- Dokploy refuses to overwrite a DNS record or a tunnel route it does not manage.
- The switch is in the domain form of applications and Compose services. The panel's own Server Domain card has no tunnel option.
- A published domain is reachable from the internet through Cloudflare. If it must stay private, use Access, or see the [private network guide](https://dokploy-community.devino.ca/tailscale/).
- Access protects the Cloudflare hostname, not the server. Traefik keeps its router for the host, and for a published domain it adds no redirect from HTTP to HTTPS. A request that reaches ports 80 or 443 of the server directly, with that host name, is answered without going through Cloudflare or Access. If the server has a public address, close those ports in your firewall for everything except what you want public.
- The server needs outbound access to Cloudflare and to pull the `cloudflared` image.

## Common questions

**Do I need to open ports 80 and 443?** Not for a published domain. The connector dials out to Cloudflare. Dokploy does not close them either, so block them in your firewall if the domain must be reachable only through Cloudflare.

**Which certificate does the visitor see?** Cloudflare's. Dokploy does not issue a certificate for a published domain.

**Can I use my own tunnel?** Yes, choose Existing tunnel. It must be remotely managed and its connector must already run.

See also the [FAQ](https://dokploy-community.devino.ca/faq/), the [documentation index](https://dokploy-community.devino.ca/docs/) and the [home page](https://dokploy-community.devino.ca/).
