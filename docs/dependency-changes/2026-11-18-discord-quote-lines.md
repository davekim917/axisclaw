# Discord: every line of a quote keeps its quote marker

Discord's client quotes a run of lines that each start with `>` and at least one space, and ends a list at the first
line that starts with neither a space nor a list marker (`-`, `*`, `1.`). The adapter's markdown renderer put `> `
only on the first line of each block inside a quote, so the second line of a paragraph and every line of a list after
its first left the quote. It also wrote a list item's continuation lines, such as a lettered sub-item, at column 0,
which ends the list on Discord. The patch prefixes every line of a quoted block, and indents the continuation lines of
an item's first block to the item's content column. A later block in an item follows a blank line, which already ends
the list on Discord, so it stays as written; Chat SDK's `indentListContinuationLines` would indent it too and shift
the lines of a code block there. Slack has its own converter and
is unchanged.

## @chat-adapter/discord 4.44.0 → 4.44.0

Source: patches/@chat-adapter__discord@4.44.0.patch (the only change; the release is unchanged)

- every line of a block inside a quote starts with `> `, so a multi-line paragraph or a list stays one quote · test: src/channels/discord-live-path.test.ts
- the continuation lines of a list item's first block are indented to the item's content column, inside or outside a quote · test: src/channels/discord-live-path.test.ts
- a later block in a list item, such as code after the item's text, comes out as before · test: src/channels/discord-live-path.test.ts
- a quote of one-line blocks, and code outside a quote, come out as before · test: src/channels/discord-live-path.test.ts
