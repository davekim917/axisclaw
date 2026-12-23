---
name: estuary
description: "Estuary data pipelines: captures, materializations, derivations, collection schemas, flowctl, and task logs, health or restarts. Read this first; it finds the right guide among Estuary's own."
metadata:
  requires-plugin: estuary-agent-skills
---

# Estuary

Estuary's own guides are in `/workspace/plugins/estuary-agent-skills/skills/`, one folder per task. List them with what
each is for, then read the `SKILL.md` of the one that fits before you write a spec or run flowctl:

```bash
grep -H -m1 '^description:' /workspace/plugins/estuary-agent-skills/skills/*/SKILL.md | sed 's|.*/skills/||; s|/SKILL.md:description:|:|'
```

| You need to | Folder names start with |
|---|---|
| bring data in from a source | `capture-` (`capture-generic-create` when the source has none of its own) |
| send collections to a destination | `materialize-` (`materialize-generic-create` when it has none of its own) |
| transform or join collections | `derivation-`, starting with `derivation-basics` |
| choose, rename, redact or default fields | `schema-` |
| set up flowctl, check status, logs or throughput, restart, fix a tunnel | `estuary-` |

A guide that names another by its skill name means the folder of that name there. These guides are not registered as
skills, so open them by path.
