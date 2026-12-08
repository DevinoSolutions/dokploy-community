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

Change the engine URL only for a self-hosted Resync. **Test connection** asks
the engine about the token (`lookup-self` in the organization's namespace); it
does not prove the token can read the environment, a deploy does.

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

## Tests

`apps/dokploy/__test__/env/vault-resync.test.ts`: the reference grammar and its
refusals, the namespace and mount derivation, the request shape, the error
texts and that no error carries the token.
