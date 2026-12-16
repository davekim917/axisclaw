# HTML artifact delivery

Begin with the approved foundation mounted read-only at `/app/html-artifact-foundation.css`. Paste its contents verbatim at the start of the first plain `<style>` in `<head>`. Add your own palette, typography and layout after it. If your workgroup has a template, start there and keep its approved stylesheet in that position.

Follow html-artifact's render guidance and use design-artifact-loop's independent screenshot critique. Attach the finished file with `send_file`.

The host checks the embedded foundation in `.html` and `.htm` files, including members of `.zip` archives. Chat, Slack owner uploads and Desk previews use the same check. Direct HTML file links are refused because the host cannot verify which bytes a reader will open. A refusal records the reason and queues a durable notice to the authoring session. Outbound email follows its existing approval gate.

The gate catches deliveries that skip their approved foundation. Deliberate evasion, such as renaming HTML to an ordinary extension, is outside its scope. The host activates the check on restart and mounts the selected stylesheet when it sets up each fresh container. Containers already running can use the same stylesheet from their existing skill assets where available. The host checks the delivered bytes regardless of the runner version.

## Foundation registry

The shipped registry at `assets/html-artifact/design-registry.json` selects the fleet foundation. An optional `data/html-artifact-designs.json` overrides it. A malformed or unreadable override blocks HTML delivery and alerts operators. Sessions can still start and deliver other files.

Place an approved template's initial stylesheet in `data/html-artifact-designs/`. Start it with a CSS comment that contains its registered marker. Register it under the source agent's workgroup ID.

```json
{
  "workgroups": {
    "harbor": {
      "marker": "harbor report foundation v2",
      "stylesheet": "harbor-v2.css",
      "fallback": "/workspace/workgroup/skills/harbor-report/assets/template.html"
    }
  }
}
```

Install the stylesheet before atomically replacing the registry. The next HTML check reads the current foundation, and fresh containers get the current mount. A top-level `default` entry replaces the fleet foundation for workgroups without their own entry.

Use `fallback` to name an existing stylesheet or template under `/workspace/workgroup` or `/workspace/plugins` that adopted sessions can read. The refusal points to that copy until the normal foundation mount appears at the session's next start.
