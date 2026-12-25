# Resync secrets provider

[Resync](https://resyncsecrets.com) keeps a team's app secrets and hands a
Dokploy server a read-only token for one environment (or one entry of it).
Settings > Secrets Providers > Add Provider > **Resync** reads those secrets at
deploy time.

## Connect it

In Resync, open the environment, section Servers, add the server and create a
token. Resync shows the token once, with the values to copy:

| Dokploy field              | What Resync shows                                      |
| -------------------------- | ------------------------------------------------------ |
| Engine URL                 | OpenBao URL (`https://engine.resyncsecrets.com`)       |
| Organization (namespace)   | Namespace, `o-<id>` (the `o-` prefix may be left on)   |
| Project (KV mount)         | Secrets engine mount, `p-<id>` (same for `p-`)         |
| Server Token               | Token                                                  |

Change the engine URL only for a self-hosted Resync. It must use `https`;
plain `http` is accepted only to loopback (`localhost`, `127.0.0.1`, `[::1]`)
or to a single-label host with no dot (a docker service name such as
`rsp-openbao` on the server's own network). A user or password in the URL is
refused. **Test connection** asks
the engine about the token (`lookup-self` in the organization's namespace); it
does not prove the token can read the environment, a deploy does.

## What Dokploy accepts, and how it keeps the token

- **Only a server token.** On save, on Test connection and at every deploy,
  Dokploy calls `lookup-self` and refuses the token unless it holds exactly one
  policy, `p-<project>-<env>-m` (a server of a whole environment) or
  `p-<project>-<env>-m-<server>` (a server limited to one entry), for the
  project configured here, in the organization's namespace, with no identity
  policies and with an expiry. A member's token (`-r`, `-rw`), an operator's
  token (`root`, `default`), a token of another project or organization, or one
  that never expires is refused with a message that names Resync and never the
  token. Shape from control: `reconcile.MachinePolicyName`.
- **No redirects.** Every request to the engine is sent with
  `redirect: "manual"`: a 3xx answer is an error ("the engine answered with a
  redirect"), never followed, because fetch would carry `X-Vault-Token` and
  `X-Vault-Namespace` on to whatever host it names.
- **The token is printable ASCII.** A token with a space, a line break or any
  other control or non-ASCII character is refused on save, so fetch never
  quotes it back in an error. A request that fails before an answer reports
  only the error's name and code (`TypeError: ECONNREFUSED`), never fetch's
  message, which can hold the header value or the URL.
- **One environment per provider.** A reference to another environment than the
  token's is refused before any read; add one provider per environment.
- **Encrypted at rest.** The token is stored encrypted in
  `vault_provider.config` (`enc:v1:...`, AES-256-GCM with the key behind
  `encryptedText`: `ENCRYPTION_KEY`, else `BETTER_AUTH_SECRET`). Only the
  Resync client decrypts it, right before a request. The browser only ever gets
  `********`; leaving that in the form keeps the saved token. A value that
  starts with `enc:` is refused as input, so a copied ciphertext cannot be fed
  back to make Dokploy decrypt it. A database dump alone no longer holds a
  usable token; a dump plus the key still does.
- **Expiry on the provider card.** The token's `expire_time` is read on save
  and at every deploy and stored as `vault_provider.credentialExpiresAt`
  (migration 0241). The card shows "Token expires in N days", in the warning
  colour under 7 days and red once expired. Only that date reaches the browser.

## Reference a secret

```
DATABASE_URL=${{vault.<provider name>.prod:DATABASE_URL}}
GOOGLE_CLIENT_SECRET=${{vault.<provider name>.prod/postify:GOOGLE_CLIENT_SECRET}}
```

- `<env>:KEY` reads the `app` entry, the one Resync's web editor and CLI write
  by default; `<env>/<entry>:KEY` reads another entry.
- Environment and entry names are 3-32 lowercase letters and digits, keys are
  `[A-Za-z_][A-Za-z0-9_.-]*`. A reference that does not fit is refused before
  any request, and the deploy fails with a message that names it.
- A token limited to one entry cannot list, so the secret picker shows an empty
  list for it: type the reference.

## How it works

The provider is the HashiCorp Vault / OpenBao provider with Resync's layout
filled in (`packages/server/src/utils/vault/resync.ts`): namespace
`o-<organization>`, KV v2 mount `p-<project>`, path `<env>/<entry>`. The
requests, the secret picker and the KV v2 reads are the HashiCorp client's own.
Errors start with "Resync:" and name the path, the HTTP status and, for a
refused read or token, what to check; they never carry the token or a value.

Dokploy reads Resync only at deploy, so a changed value reaches a service on
its next deploy. Resync server tokens last 30 days: create a new one in Resync,
update the provider, then revoke the old one there.

### When Resync does not answer

While Resync is updated, its address does not answer for some seconds. A deploy
waits that out (`packages/server/src/utils/vault/resync-outage.ts`): a read is
sent again after 1, 2, 4 and then every 8 seconds, for about a minute over all
reads of the deploy together. After that the deploy fails with an error that
names Resync and the last answer; it never goes on with a missing value.

- Sent again: a connection that is refused, dropped (halfway through an answer
  too) or times out; 502, 503, 504 and 421; 520 to 524 and 530, which
  Cloudflare answers when it cannot reach Resync; and the 404 of the proxy in
  front of Resync, the plain text `404 page not found` (every 404 of the engine
  is JSON). A sealed engine's 503 counts: it has just started and unseals itself.
- Never sent again: 401, 403, the engine's own 404, a 503 that says the
  organization is locked (it is being deleted), every other status, a redirect,
  a certificate that does not check out.
- Saving or testing the provider, the secret picker and the check behind
  "redeploy when a secret changes" do not wait: they answer at once.

## Tests

`apps/dokploy/__test__/env/vault-resync.test.ts`: the reference grammar and its
refusals, the namespace and mount derivation, the request shape, the error
texts and that no error carries the token or its ciphertext; the server-token
check (two accepted shapes, twenty refused ones); the token sealed on save,
kept sealed through a masked update and decrypted only for the request; the
expiry recorded on save and on deploy, and its label on the card; the Engine
URL and token shapes accepted and refused; no request allowed to follow a
redirect. `apps/dokploy/__test__/env/vault-resync-network.test.ts` runs the
client against real local HTTP servers with Node's own fetch: a 302/307/308 to
another origin fails and that origin never sees a request, and a token with a
line break, carriage return or NUL, or an Engine URL with a password, fails
with an error that holds neither. `vault-resync-outage.test.ts` takes a local engine
away in every way above and brings it back, or not.
