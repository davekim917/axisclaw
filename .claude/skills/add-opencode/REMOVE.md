# Take groups off OpenCode

The runtime is part of trunk and stays. Switch every group that uses it to another
provider, then revoke what only OpenCode used.

```bash
ncl groups list
ncl groups config update --id <group-id> --provider claude
ncl groups restart --id <group-id>
```

Do not hand-edit the provider in `container.json` or the legacy
`agent_groups.agent_provider` field.

Remove the group's entry from `NANOCLAW_OPENCODE2_MCP_GRANTS` in `.env`, and
`NANOCLAW_OPENCODE_FLEET_SECRET` once no group uses OpenCode. The host reads
`.env` only when it starts.

## Delete a secret only when nothing names it

A group whose own config or whose workgroup names a secret the vault no longer has
cannot start, whatever its provider. For each OpenCode secret, find who names it, by
name or by id:

```bash
onecli secrets list
jq -r --arg n "<secret name>" --arg i "<secret id>" \
  'select((.onecliSecrets // []) | any(. == $n or . == $i)) | input_filename' groups/*/container.json
pnpm exec tsx scripts/q.ts data/v2.db "SELECT id, onecli_secrets FROM workgroups"
```

An error from `jq` means it could not read one of the files and did not search the ones
after it. Repair that file and search again before you delete anything.

1. Group: take the name out of `onecliSecrets` in `groups/<folder>/container.json`.
2. Workgroup: set its list again without the name. This replaces the whole list; a
   single comma (`--secrets ,`) empties it.

   ```bash
   pnpm exec tsx scripts/set-workgroup-secrets.ts <workgroup-id> --secrets <the other names>
   ```

3. Run the searches again. Only when neither they nor
   `NANOCLAW_OPENCODE_FLEET_SECRET` name the secret: `onecli secrets delete --id <id>`.
