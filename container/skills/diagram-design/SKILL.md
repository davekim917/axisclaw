---
name: diagram-design
description: Draw a diagram or chart as branded HTML, SVG or PNG (architecture, flowchart, sequence, state, ER, timeline, swimlane, org chart, Gantt, Sankey, and about fifty more), redraw a draw.io, Mermaid, Excalidraw or PlantUML file, or export one.
metadata:
  requires-plugin: diagram-design
---

# Diagram design

Read `/workspace/plugins/diagram-design/skills/diagram-design/SKILL.md` and follow it. It calls that folder "the
installed skill directory": its `references/` and `scripts/` are there.

Its commands are not registered here, so read the file and follow it, with the arguments its `argument-hint` names:

| To | File in `/workspace/plugins/diagram-design/commands/` |
|---|---|
| redraw an existing file | `import-drawio.md`, `import-mermaid.md`, `import-excalidraw.md`, `import-plantuml.md` |
| export to SVG, PNG or PDF | `export-diagram.md` |
| save or load a client's profile | `profile.md` |
| check that the tools work here | `doctor.md` |
