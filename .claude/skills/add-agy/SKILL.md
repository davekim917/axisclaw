---
name: add-agy
description: Run an agent group on agy (Google's Antigravity CLI, Gemini models such as gemini-4-neon) through a Google AI subscription login. Every agent container gets its own copy of one login on the host, kept for agy alone, and agy refreshes it. Per group via `ncl groups config update --provider agy`. Host session only.
---

# agy agent provider

The agy provider ships in trunk: the image pins the agy binary (`container/Dockerfile`), the runner is
`container/agent-runner/src/providers/agy.ts`, and the host side is `src/providers/agy.ts`. This skill is the
operator walkthrough for putting a group on it. Google's consumer terms do not cover third-party agent wrappers; the
owner decides whether to use one.

The login is the one credential that sits inside containers rather than the OneCLI vault, by the owner's decision
for this account only ([docs/agy-login.md](../../../docs/agy-login.md)). Use a Google account that exists for agy and
nothing else.

## 1. Pre-flight

- The running image carries agy: `docker run --rm --entrypoint agy <image> --version` prints the pinned version. If
  not, rebuild with `./container/build.sh`.
- The bootstrap plugin is mounted (`/workspace/plugins/bootstrap`): its `agy-guard.sh` is the only tool gate, and a
  container refuses to start agy without it.
- A group with a GCP service-account key: agy inherits `GOOGLE_APPLICATION_CREDENTIALS` and usually
  `GOOGLE_CLOUD_PROJECT`, and no live run has shown whether it ignores them. Check an agy reply and a BigQuery call
  after the switch.

## 2. Log in once, on the host

Skip this if `data/agy-login/.gemini/antigravity-cli/antigravity-oauth-token` already exists: every agy group shares it.
Otherwise, in a host terminal, signed in as the agy account (paste the code back; nothing opens a browser here):

```bash
umask 077 && mkdir -p <install>/data/agy-login && HOME=<install>/data/agy-login AGY_CLI_DISABLE_AUTO_UPDATE=true agy acp --login
```

## 3. Switch the group

```bash
ncl groups config update --id <agent-group-id> --provider agy --model gemini-4-neon
ncl groups restart --id <agent-group-id>
```

The switch drops the previous provider's `providerConfig` (agy reads only `model` and `effort`). Declare
`"providerFallback": { "provider": "claude" }` in the group's `container.json` so a quota outage or a refused login
fails over (`docs/provider-fallback.md`). Efforts are `low|medium|high|xhigh`.

## 4. Verify

Send the group a message and confirm a reply. `logs/nanoclaw.log` shows the spawn on the agy provider. If Google ever
refuses the login, the owner is paged with the login command in step 2; log in again and restart the agy groups.

## Remove

`ncl groups config update --id <agent-group-id> --provider claude`, then restart. The shared login stays for the other
agy groups and for `agy --print` in every other container; delete `data/agy-login` to end both.
