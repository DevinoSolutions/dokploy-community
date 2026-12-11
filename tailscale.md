---
title: "Dokploy with Tailscale"
description: "Run Dokploy on Tailscale or private IPs: install on a private address, reach the panel, and get HTTPS with custom certificates, resolvers or Cloudflare Tunnel."
permalink: /tailscale/
---

# Dokploy on Tailscale or private IPs, with HTTPS

[Dokploy Community Edition](https://dokploy-community.devino.ca/) runs fine on a server that is only reachable over a private network such as Tailscale, a VPN or a LAN. There is no Tailscale-specific integration in the code: no Tailscale sign-in and no Tailscale certificates. What matters is HTTPS, because the default certificate setup needs the public internet. This page lists what the fork supports for private servers, for the panel and for your services, and where the limits are.

## Install on a private address

The install script needs ports 80, 443 and 3000 to be free. Docker Swarm needs an address to advertise. The script picks the first IPv4 address in the 192.168, 10 and 172.16 to 172.31 ranges. A Tailscale address (100.x) is not in those ranges, so on a server that only has one, set the address yourself before running the script. Without one the script stops with an error that asks you to set `ADVERTISE_ADDR`.

```bash
export ADVERTISE_ADDR=<your-private-ip>
curl -sSL https://dokploy-community.devino.ca/install.sh | sh
```

`ADVERTISE_ADDR` only sets the address that Docker Swarm advertises. It does not limit where Dokploy listens. The script publishes port 3000 in host mode and Traefik publishes ports 80 and 443, all on every network interface of the host. If the server also has a public IP address, the panel login on port 3000 is served over plain HTTP, and ports 80 and 443 answer, from the internet until a firewall blocks them. For a server that should be private, allow those ports only from your Tailscale or private network in the cloud or host firewall.

The panel is published on port 3000 of the host, so you can open `http://<your-private-ip>:3000`. The **Disable Port 3000** action in the Web Server card (Settings, Web Server) needs a panel domain, and Dokploy only accepts it when you are connected through that domain. Keep the port on until a domain works.

## Choose how to get HTTPS

Dokploy's default certificate resolver is `letsencrypt` with the HTTP challenge on port 80. Let's Encrypt must reach your server from the internet to complete it, and nothing in Dokploy checks this first. On a server that is only reachable privately, the certificate will not be issued. These are the options that do not depend on it. In the domain form, **Certificate Provider** appears once HTTPS is on.

| Option | How it works | Limits |
| --- | --- | --- |
| Custom certificate | Under **Settings, Certificates**, click **Add Certificate** and enter the certificate and private key. In the domain form choose Certificate Provider **None**. Traefik serves the certificate whose CN or SAN matches the host, chosen by SNI. | Dokploy stores what you upload. You obtain and replace the certificate. |
| Custom resolver | Choose **Custom** and enter the **Resolver Name** (the resolver's name in your Traefik static configuration), or pick a resolver from the list. The list shows the resolvers found in the `traefik.yml` of the server. | Dokploy does not create or check the resolver. You define it in Traefik, and whether it works depends on that configuration. |
| Cloudflare Tunnel | Publish the domain through a Cloudflare Tunnel. TLS ends at Cloudflare. The connector opens an outbound connection, so the tunnel traffic needs no inbound port. Dokploy does not close ports 80 and 443 for you. | The domain becomes public through Cloudflare. See the [Cloudflare Tunnel guide](https://dokploy-community.devino.ca/cloudflare-tunnel/). |

The **DNS Providers** page under Settings can create DNS records at Cloudflare, AWS Route53, Porkbun, Infomaniak and OVHcloud. It does not request certificates, and nothing in Dokploy turns a DNS provider into an ACME resolver. Dokploy does not issue wildcard certificates automatically either: the wildcard domain settings say that a true wildcard certificate needs the DNS challenge and is not configured automatically.

## Names that resolve privately

A domain on a private server must resolve to the private address in the DNS your clients use, for example your own DNS or your VPN's. For the panel itself, set the domain under **Settings, Web Server** in the **Server Domain** card, with **HTTPS** and a **Certificate Provider**. Changing or removing the panel domain needs port 3000 to be enabled.

## Deploys without inbound access

A Git provider or CI system cannot call a webhook on a private panel. The fork has two ways around it.

- **Deploy from GitHub Deployments.** In **Settings, Git**, the **GitHub Deployments** card connects a GitHub account. A workflow creates a GitHub Deployment that names the service, and Dokploy asks GitHub for new deployments and deploys them. The card says this works even when Dokploy is behind Tailscale or a private network that GitHub Actions cannot reach, and that nothing connects inbound. Each application and Compose service has a **Deploy from GitHub Deployments** card on its Advanced tab with the GitHub account, repository and environment.
- **Domain verification by polling.** For [DoDomain](https://dokploy-community.devino.ca/integrations/), a panel on a private address, a `.local` name or a `*.ts.net` name never receives DoDomain's webhooks. That is fine, because Dokploy polls DoDomain for status.

For the ordinary push webhooks of GitHub, GitLab, Gitea and Bitbucket, the panel must be reachable from the provider. See the [webhooks guide](https://dokploy-community.devino.ca/webhooks/).

## Limits

- No Tailscale-specific features: no tailnet certificates and no Tailscale login.
- No automatic DNS challenge or wildcard certificate.
- Let's Encrypt with the default resolver needs public access to port 80.
- A custom resolver is yours to configure and test.

## Common questions

**Can I run Dokploy only on my tailnet?** Yes for the panel and for services that you reach over HTTP or with your own certificates, as long as your firewall keeps the published ports private. HTTPS from Let's Encrypt needs a different route, as described above.

**Is there a Tailscale certificate option?** No. Upload the certificate under Settings, Certificates and use Certificate Provider None.

**What about running without public inbound ports?** Use a Cloudflare Tunnel for the domains that should be public, and block the other ports in your firewall. Dokploy leaves ports 80 and 443 published on the host.

See also the [FAQ](https://dokploy-community.devino.ca/faq/), the [documentation index](https://dokploy-community.devino.ca/docs/) and the [home page](https://dokploy-community.devino.ca/).
