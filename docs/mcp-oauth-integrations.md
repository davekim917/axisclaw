# Remote MCP integrations (OAuth)

Connecting a remote MCP server — Dropbox, Amplitude, anything that answers `401` with
`WWW-Authenticate: Bearer resource_metadata="…"` — usually without creating a developer app, never pasting an
API key. The host does what a first-party MCP client does: discovers the authorization server,
registers itself dynamically, runs an authorization-code flow with PKCE, and then keeps the access
token fresh on its own.

```
ncl integrations login --name <n> --url <mcp-url> --group <agent-group-id>
ncl integrations complete --name <n> --redirect-url '<the URL your browser landed on>'
ncl integrations list
ncl integrations refresh
ncl integrations remove --name <n> [--delete-secret]
```

## In brief

**Remote MCP servers use OAuth, not a pasted key**: `ncl integrations login|complete|list|remove` runs MCP authorization (discovery → dynamic client registration, or a public client you created there named by `--client-id` where the server has no registration → PKCE authorization-code), writes the access token into the group's bearer secret, and a sweep duty keeps it fresh. `ncl integrations add-client` does the same for an API that issues tokens for a client id and secret (Looker), read once from named host env vars; `ncl secrets intake --client-credentials <name>` takes a rotated pair through the form, into the host store. The refresh token is host-side (`data/mcp-oauth/`, 0600) because OneCLI secret values are **write-only** — `PATCH /v1/secrets/{id}` exists, no read route does.

## What it fixes

A remote MCP server authenticates with a short-lived OAuth access token. Before this, the operator
pasted one into a OneCLI header-injection secret by hand. When it expired the gateway kept injecting
the dead value — `status=401 injections_applied=1` in the gateway log — and the container's stdio
bridge died with `CONNECTION_CLOSED` on every spawn, until a human noticed and pasted a new one.

## Where each piece of state lives

| Thing                                          | Where                                                       | Why there                                                                                                                                                                                                                                       |
| ---------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access token (the bearer)                      | OneCLI secret, injected at the proxy                        | The container never sees a credential; this is the existing model                                                                                                                                                                               |
| Refresh token, client id/secret                | `data/mcp-oauth/<name>.json`, mode 0600 in a 0700 directory | OneCLI's API is **write-only** for secret values (see below), so a refresh token parked there could never be read back. The **access token is not here** — the exception covers what mints the next bearer, never a bearer that works right now |
| Endpoints, scopes, secret name, expiry, status | `mcp_oauth_integrations` (migrations 082, 095)              | Metadata only — no token material, so `ncl integrations list` is safe to read and to share                                                                                                                                                      |

**Why the refresh token is not in OneCLI.** Verified against the live gateway on 2026-09-17,
`onecli@1.4.1`: `POST /api/secrets` → 201, `PATCH /api/secrets/{id}` with `{"value":…}` → 200
(leaving hostPattern / pathPattern / injectionConfig untouched), `DELETE /api/secrets/{id}` → 204.
There is **no read route**: `GET /api/secrets/{id}`, `…/value`, `…/reveal`, `?reveal=true` and
`?include=value` all 404 or return the same value-free listing. A refresher that cannot read its
refresh token cannot refresh. The precedent for holding it host-side is exact — the GitHub App
**private key** already sits on this host's filesystem at `GITHUB_APP_PRIVATE_KEY_PATH` and the host
mints short-lived installation tokens from it (`src/github-app-token.ts`). `DATA_DIR` itself is
never bind-mounted into a container; only named subpaths under it are, and `mcp-oauth/` is not one.

## Logging in

The host is headless and you reach it over ssh, so nothing here ever tries to open a browser — no
`xdg-open`, no `$DISPLAY`, no `BROWSER`. There are three ways in; the first needs no setup at all.

### 1. Paste (the default)

```bash
ncl integrations login --name amplitude-analytics \
  --url https://mcp.amplitude.com/mcp \
  --group <agent-group-id> \
  --secret Amplitude-MCP-Analytics
```

It prints an authorization URL. Open that **on your own machine**. Approve. Your browser will fail
to load the redirect (`http://127.0.0.1:8765/callback?code=…`) — that is expected, nothing is
listening there. Copy the whole URL out of the address bar:

```bash
ncl integrations complete --name amplitude-analytics \
  --redirect-url 'http://127.0.0.1:8765/callback?code=abc123&state=xyz'
```

A bare `?code=…&state=…` or a bare code works too. A login is a once-per-integration event, which is
why the simplest thing that always works is the default.

### 2. `--listen` (optional, needs an ssh tunnel)

Add `--listen` and the host also binds `127.0.0.1:8765`. That port is only reachable from your
laptop if you forward it, so open a second terminal and run — verbatim, both sides the same port:

```bash
ssh -L 8765:127.0.0.1:8765 <user>@<host>
```

With the tunnel up, approving in the browser completes the login by itself; confirm with
`ncl integrations list`. The paste path stays open alongside it, so a tunnel you forgot to open
costs nothing. `--port <n>` moves both the redirect URI and the listener together (they must match).
`--listen-timeout <seconds>` defaults to 600. If the port will not bind, the command says so and you
paste instead.

Passing `--port` (or `--redirect-uri`) on a **re**-login changes the binding the authorization server
stored at registration, so the next `login` registers a new client rather than replaying one the
server would reject at the exchange. Leave both off and the re-login reuses the existing client.

### 3. `--device` (optional, only where the server publishes it)

RFC 8628 — a user code and a verification URL, no redirect at all. It needs
`device_authorization_endpoint` in the authorization server's metadata. **Neither first target
publishes one**: Amplitude does not list the grant at all, and Dropbox lists `device_code` in
`grant_types_supported` while publishing no endpoint to start it at. `--device` says exactly that
rather than guessing a URL; `--device-endpoint <url>` overrides it if you know the endpoint.

## Provider notes

**Dropbox** (`https://mcp.dropbox.com/mcp`) issues **no refresh token** unless the authorization
request carries `token_access_type=offline`, and nothing in its metadata says so:

```bash
ncl integrations login --name dropbox-files --url https://mcp.dropbox.com/mcp \
  --group <agent-group-id> --secret Dropbox-Files \
  --authorize-param token_access_type=offline
```

Its token endpoint is on `api.dropboxapi.com` while its issuer is `www.dropbox.com` — the two are
discovered and stored separately, never derived from each other.

**Amplitude** (`https://mcp.amplitude.com/mcp`) is its own authorization server. Its protected
resource advertises `mcp:read` and `mcp:write`; the AS also supports `offline_access`, which some
servers require before they will issue a refresh token — add it with
`--scopes 'mcp:read mcp:write offline_access'` if `complete` warns that none was issued.

**A server with no dynamic registration** (no `registration_endpoint` in its metadata) needs a client you create
in its developer console. `login --client-id <id>` uses it instead of registering, as a **public** client: PKCE,
no secret, sent as `client_id` in the token-request body on the exchange and every refresh.

- **Re-login.** Without the flag, a re-login reuses the stored client while the issuer and redirect URI are unchanged
  and no refresh has recorded the server refusing it. Otherwise it falls back to dynamic registration where the
  server offers it. Where it does not, it stops and says to remove the integration (`ncl integrations remove --name <n>`)
  and log in again with `--client-id`, since `--client-id` signs in a new integration only.
- **`--client-id` starts a new integration only.** If the name, or the same group and MCP URL, already has an
  integration in any status, `login --client-id` refuses: remove it first (`ncl integrations remove --name <n>`).
  A refresh token belongs to the client it was issued to, so a new client cannot take one over. A `--client-id --device`
  login writes nothing until the server issues a device code, so a failed first attempt can be retried.

- **Refusal.** A provider that only issues confidential clients is not supported. When the token endpoint answers
  `invalid_client` or `unauthorized_client` to a pre-registered client, `complete`, a `--listen` or `--device`
  login, and the refresher (in the row's `status_detail`) say the server may require a confidential client.

Token-endpoint errors are shown as a recognized OAuth error code, the HTTP status and fixed guidance, never the
provider's own `error_description`: a server can echo back the code, verifier or secret it was sent, and that text
would otherwise land in `ncl integrations list` and the logs. `--authorize-param` refuses a key the login sets itself
(`client_id`, `redirect_uri`, `state`, `scope`, `resource`, `response_type`, `code_challenge*`).

**Zoom** (`https://mcp.zoom.us/mcp/meeting/streamable`; use this host, not `zoom.us`, whose URL fails the
resource check) has no dynamic registration.

> **Unverified:** Zoom documents secret-free PKCE clients for its OAuth in general
> ([PKCE](https://developers.zoom.us/docs/integrations/PKCE/)), but its MCP setup page shows only confidential clients
> ([MCP](https://developers.zoom.us/docs/mcp/servers/connect-to-zoom-mcp-servers/)). Nobody has yet signed in to the
> Meetings MCP resource with a public client; the first login is the test. If `complete` reports that the server may
> require a confidential client, that path is not built yet: stop and report it rather than reworking the Zoom app.
> How Zoom treats the `resource` parameter is likewise untested; `--no-resource` is the fallback.

One-time setup in the Zoom App Marketplace:

1. **Develop → Build app → General app → Create.**
2. **Basic Information → App Credentials:** toggle **Use Public Client OAuth** on and copy the **public client
   ID**, not the regular client ID. Set the public client's redirect URL to `http://127.0.0.1:8765/callback`,
   not the confidential client's OAuth Redirect URL. Zoom rejects `localhost` here.
3. **Scopes:** add exactly the four read scopes below.

```bash
ncl integrations login --name zoom-meetings --url https://mcp.zoom.us/mcp/meeting/streamable \
  --group <agent-group-id> --client-id <public client id> \
  --scopes 'meeting:read:search meeting:read:assets cloud_recording:read:list_user_recordings cloud_recording:read:content'
```

`--scopes` is required in practice: without it the login asks for everything the resource advertises, which
includes meeting write and delete. Zoom rotates the refresh token on every refresh and expires an unused one after
90 days, at which point the row goes to `needs_login`.

If `complete` reports **"the server issued no refresh token"**, fix it now rather than later: that
bearer will expire and nothing can renew it.

**A fleet-wide server** — say `example-notes` at `https://mcp.example.com/mcp` — is inherited by every group from
`data/fleet-mcp-servers.json` ([docs/fleet-mcp-servers.md](fleet-mcp-servers.md)), so the bearer has
to be granted to every workgroup whose groups use it, not just the one that logged in. If its
authorization server publishes `offline_access` while its protected resource does not, ask for it
explicitly or no refresh token is issued and the bearer dies at its first expiry:

```bash
ncl integrations login --name example-notes --url https://mcp.example.com/mcp \
  --group <agent-group-id> --secret Example-Notes \
  --scopes 'notes:read openid email offline_access'
# then, per workgroup — extend-only union, keep the existing names:
pnpm exec tsx scripts/set-workgroup-secrets.ts <workgroup-id> --secrets <existing...>,Example-Notes
```

## Which secret it writes

The bearer goes into a OneCLI secret named `<Name>-MCP-<Group>` by default
(so an integration named `amplitude-analytics` on a group foldered `analytics` writes
`AmplitudeAnalytics-MCP-Analytics`). `--secret <name>` points it at a different one — use this to
**adopt** a secret you already created by hand, which is the usual case when a server was previously
wired up with a pasted token. Adopting updates the value in place and leaves the existing
host/path/header matching rule alone, so a secret of that name on any other host is refused: the
token would go to that host, and the integration's own host would get 401s.

`complete` also declares the secret name on the group's **workgroup** (`workgroups.onecli_secrets`),
so every sibling gets the integration, because that declaration is what actually grants it:
`applyOnecliSecrets` reconciles each member's OneCLI agent to exactly the declared set (workgroup ∪
group) on every spawn (`src/onecli-secrets.ts`). A group in no workgroup gets it in its own
`container.json` `onecliSecrets`, and a bearer the group's `container.json` already declares stays
there rather than widening to the siblings. A secret that exists in the vault but is declared
nowhere a member inherits is a secret the agent is not granted, however fresh its value is. Every
refresh re-runs the same declaration, so a failed one heals.

**Restart the group (and any sibling that should use it now) afterwards** so the spawn path picks
up the new declaration:

```bash
ncl groups restart --id <agent-group-id>
```

An already-running container does not need a restart for a later _refresh_ — the gateway injects the
new value on the next request.

## What it refuses

- **Anything cleartext.** Every URL this flow fetches — `--url` itself, the `resource_metadata` URL
  the server's 401 challenge advertises, the issuer it reads metadata from, the authorization, token,
  registration and device endpoints, and the verification URI a device login prints for you to open —
  must be `https` (RFC 8414 §2), whether it was discovered or supplied by `--issuer` /
  `--device-endpoint`. The issuer is the load-bearing one: metadata fetched over cleartext can be
  substituted wholesale, and every `https` endpoint inside a forged document would pass a per-endpoint
  check. There is no exemption, loopback included; the redirect is not fetched by this host at all —
  your browser resolves it. A cleartext `--url` is refused before anything is probed, and a cleartext
  `resource_metadata` URL from a challenge is skipped as a candidate, so the https well-known paths
  still get their turn.
- **An authorization server that does not own its own metadata.** RFC 8414 §3.3: the `issuer` in the
  metadata document must be identical — trailing slash aside — to the issuer URL the document was
  fetched for, and the field must be present. Without it, whoever controls `authorization_servers[0]`
  can hand back a document speaking for someone else, and that value is what the client-reuse check
  keys on.
- **A protected-resource document describing something else.** RFC 9728 §3.3: its `resource` must
  cover `--url`, matched by origin plus path prefix. Checked per candidate, like the two above, so a
  generic document on a shared origin is skipped rather than ending the probe. Prefix rather than equality because the live
  servers differ — Dropbox names `…/mcp` exactly, Amplitude names its origin while
  serving MCP under `/mcp`.
- **A second integration for the same group and URL.** Refused _before_ dynamic client registration:
  the row would hit `UNIQUE(agent_group_id, mcp_url)` anyway, and discovering that after registering
  leaves a client minted at the provider that nothing here can see or revoke.
- **A `plain` PKCE downgrade.** S256 or nothing, even where a server still advertises `plain`.
- **A path-traversing integration name.** Names are `[a-z0-9-]`, because a name is a file name.

## Staying fresh

`mcp-oauth-refresh` (FORK4) runs in the 60-second host sweep, `tick:housekeeping` order 27, right
after the two GitHub credential duties. Any `active` integration within 10 minutes of expiry gets a
new access token, PATCHed over the same OneCLI secret.

- **Refresh-token rotation** is persisted before the row is updated, so a server that reissues one on
  every refresh cannot lock the integration out.
- **`invalid_grant` / `invalid_client` / `unauthorized_client`** move the row to `needs_login`, log
  one WARN, and stop retrying. Only a fresh `login` clears it. The last two also condemn the
  _registration_, which is recorded on the bundle so the next `login` registers a new client instead
  of replaying the one the server just refused.
- **A rotated refresh token reaches disk before the OneCLI write**, which is the fallible step. A
  server that reissued one has already killed the old one, so the other order would turn a live grant
  into a forced human login on any gateway hiccup. The reverse failure — fresh credentials on disk, a
  stale bearer in OneCLI — parks the row in `error` and the next tick fixes it.
- **A OneCLI outage costs one grant, not one per minute.** When the token was minted and only the
  vault write failed, the access token is held in memory and the sweep retries _the write_ — never
  the grant — on a doubling backoff from 60 s to a 15-minute cap. Re-running the grant instead would
  rotate the refresh token once a tick for the length of the outage. If the outage outlives the
  parked token (it gets within the 10-minute refresh margin of its own expiry) the parked copy is
  dropped and a fresh grant is taken, because writing a dead bearer to the vault buys nothing. A host
  restart forgets the parked write and the next tick does a full refresh, which is correct — the
  refresh token on disk is current.
- **Two overlapping sweeps cannot both refresh one integration.** The decision to refresh is taken
  again inside the per-integration lock, against the re-read row; the pass that was queued behind
  finds the row no longer due and does nothing. Acting on the pre-lock snapshot would send a second
  grant carrying a refresh token the first one had already rotated away.
- **Anything else** leaves the row in `error` with the old bearer untouched. An `error` row is due
  on the **next tick regardless of its expiry** — the status is a statement about the last attempt,
  not about the token's clock — so a failure is retried in 60 seconds rather than when the token it
  could not deliver is nearly dead.
- **A narrowed grant is tracked.** If the server grants fewer scopes than were asked for, the row
  records the granted set and the next refresh asks for exactly that; re-sending the wider set reads
  as an attempt to widen the grant, which a strict server answers with `invalid_scope`.
- **No `expires_in`** from the server falls back to refreshing every 12 hours.

`ncl integrations refresh` runs the same pass on demand.

## Client-credentials integrations

Some APIs issue tokens for a client id and secret, with no browser login: OAuth `client_credentials`. Looker's
`/api/4.0/login` is one. `ncl integrations add-client` registers one:

```bash
ncl integrations add-client --name looker-example --group <agent-group-id> \
  --api-url https://example.cloud.looker.com \
  --token-url https://example.cloud.looker.com/api/4.0/login \
  --client-id-env LOOKER_CLIENT_ID_EXAMPLE --client-secret-env LOOKER_CLIENT_SECRET_EXAMPLE
```

- **Input.** The flags name two of the host's own env vars, never values, so nothing lands in argv, chat or logs.
- **What it does.** The host mints a token first, which proves the pair, so a wrong pair leaves nothing behind. Then:
  - the pair goes to `data/mcp-oauth/<name>.json` (0600);
  - the token goes to a OneCLI secret on the API host as `Bearer {value}`, declared on the group's workgroup.
- **After that, the env lines can go.** The bundle is what the refresher reads.
- **Refresh.** The same sweep duty mints a new token inside the expiry margin. A refused pair (any 4xx but 408 and 429) moves the row to `needs_login` and is not retried until it gets a new pair. `login` and `complete` refuse a client-credentials integration.
- **Rotation.** `ncl secrets intake --client-credentials <name>` posts a card whose form takes the new pair, with nothing passing through chat or `.env` ([secret-intake.md](secret-intake.md#a-client-credentials-pair)). `add-client --replace` does the same from named host env vars, which reach the host only at boot.
- **Storage.** The row's `grant_type` is `client_credentials`; it has no authorization endpoint and no redirect URI (migration 095).

Looker runs through it like this: the container holds only the instance URL. toolbox's Looker client ignores
`HTTPS_PROXY`, so the runner's `looker-mcp.ts` starts it in client-OAuth mode against a loopback forwarder. The
forwarder sends each call to that one origin through the gateway, which replaces the placeholder `Authorization`
with the vaulted token.

## OneCLI path patterns

A pattern ending in `*` matches the raw request path as a prefix without resolving dot segments, so
`/v1internal:x/../../v1/projects` matches `/v1internal:*`; an exact pattern does not match that detour. The upstream
service resolves the dot segments itself, so a wildcard path is never a boundary on a host that serves other APIs.

agy's Google login is not an integration: see [agy-login.md](agy-login.md).

## One group per integration

An integration's `--group` is fixed at its first `login`. A re-login naming a different group is
refused, because moving it silently would declare it for the new group while leaving the old
declaration in place — and a declared secret is granted on every spawn, so the old group would keep
a live bearer, and on a shared `--secret` would keep receiving refreshed ones. To move one: `remove`
it, drop its secret from the old group's workgroup `onecli_secrets` and its `container.json`
`onecliSecrets`, wherever it is declared, then log in under the new group — the same order
`startLogin`'s own refusal prints.
Do **not** reach for `--delete-secret` here: a `--secret` may name a secret that predates the
integration and that other groups are granted, and
deleting it to move one integration takes it away from all of them.

## Removing one

```bash
ncl integrations remove --name dropbox-files
```

Deletes the registry row and the host-side bundle. The OneCLI secret and its declarations (the
owning group's workgroup and `container.json`) are left alone — the secret may predate the
integration and other requests may match on it.

```bash
ncl integrations remove --name dropbox-files --delete-secret
```

`--delete-secret` is **subtractive or nothing**. It refuses, deleting nothing, unless the owning
group's workgroup and its own `container.json` are the only things that still depend on the bearer;
when they are, it drops the declarations there and _then_ deletes the vault secret, both inside the
per-integration lock.

The refusal is the important half, because a declaration lives in two kinds of place and the spawn
takes their **union** — `workgroups.onecli_secrets` merged with the group's own
`onecliSecrets`, where neither list can subtract from the other. Deleting a secret that another
workgroup still declares aborts **every spawn of every group in that workgroup**; deleting one
another group's `container.json` still names breaks that group. Two integrations
in one group can also share a `--secret`, and deleting it takes the credential the survivor needs.
So the command lists everything it found and what to do about it, and stops. For a fleet-wide integration
`example-notes` whose secret `Example-Notes` other workgroups declare:

```
Refusing to delete "Example-Notes": 7 other place(s) this command cannot edit still depend on it, and
deleting it would break them. Nothing was deleted.
  - workgroup main (workgroups.onecli_secrets) declares "Example-Notes" — pnpm exec tsx scripts/set-workgroup-secrets.ts main --secrets <the list without "Example-Notes">
  …
Clear those first, then run this again. To end the integration without touching the secret, use
`ncl integrations remove --name example-notes` on its own.
```

Both spellings a declaration can take are matched — the secret's name and its vault UUID, either of
which `onecliSecrets` accepts — because once the secret is gone, a leftover declaration in either
one fails the spawn the same way.

Why the owning group's own undeclare happens here rather than by hand first: every successful
refresh re-declares the bearer, so a refresh landing between a hand edit and this command
re-declares the name it is about to delete. The two run under one lock, so doing it here closes
that window. If an undeclare write fails, nothing is deleted from the vault and the integration is
left in place; run the same command again once the write can succeed.

**After a plain `remove`, drop the declaration yourself** unless you meant to keep the secret: a
name left in `onecliSecrets` — at either level — is re-granted on every spawn, so a bearer whose
integration is gone stays usable until someone edits it out.

Removal is serialized against the refresher. Every mutation of one integration — row, bundle file,
vault secret and, on `--delete-secret`, the owning group's declarations — runs under
one per-name lock, so a removal that lands while a refresh is awaiting the token endpoint cannot be
undone by that refresh's continuation recreating the bundle, the secret or the declaration.

## Access

`login`, `complete`, `remove` and `refresh` are **operator-only** (`hostOnly`): an OAuth login mints
a credential for your account at a third party, and no `cli_scope` — not even `global` — makes that
appropriate for an agent to initiate. `list` and `get` are open; they carry no token material and
answer the question an agent hitting a 401 through its MCP bridge actually has. `integrations` is not
in `GROUP_SCOPE_RESOURCES`, so a group-scoped agent is refused it regardless.
