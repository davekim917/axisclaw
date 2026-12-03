---
name: email-composition
description: Write and send outbound email that reads like a person wrote it, not a bot. Use this whenever a real human will receive the words — client, customer, colleague, vendor, recruiter, support reply, cold intro — whether you send it yourself (`gws gmail +send`, Resend, a mail MCP) or hand a draft to the user to send. Use it even when the request never says "email": "send Dana the numbers", "let the vendor know we're pushing the date", "reply to that thread", "write back to her" all land here. Covers the HTML body shape, subject lines, the ceremony that makes email read as generated, splitting oversized attachments, and verifying the send actually landed.
---

# Email composition

Email is not Slack. The bullets, bold, and emoji that make a good Slack update
make an email look machine-written, because no colleague formats a note to you
that way. Send **HTML**, not plain text, and keep the HTML boring: a wrapper
`<div>` and `<p>` paragraphs, nothing else.

**This skill owns the envelope, not the prose.** The HTML wrapper, the subject
line, the greeting and sign-off convention, attachments, the send command, and
the verification are here. For outbound client or external prose inside the
`<p>` tags, run a single `humanizer` pass on the final draft before sending —
it catches documented AI tells and em-dash habits better than any inline phrase
list — then drop the result into the shape below.

One idea does carry across both halves. **A human email carries information and
nothing else.** The giveaway is rarely word choice; it is the sentences that
convey nothing — the warm opener, the throat-clearing, the closing pleasantry
that repeats the closing pleasantry. Delete a sentence and ask what the
recipient lost. If the answer is nothing, it was ceremony. Spend the space you
free on something they needed: a date, a caveat, what happens next.

## The shape

Use this structure directly rather than composing your own. Mail clients strip
`<style>` blocks, classes, and external CSS, so an inline style on one wrapper
`<div>` is the only styling that survives every client — which is also why real
human mail looks like this.

```html
<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#222">
<p>Hi Dana, Ray,</p>
<p>First paragraph says the thing. No preamble.</p>
<p>Second paragraph handles the one caveat worth knowing.</p>
<p>Happy to send more detail if it helps.</p>
</div>
```

- **Every paragraph is a `<p>`.** Bare newlines collapse in mail clients.
- **Two to four paragraphs.** One idea each. If it needs five, it needs a call
  or an attachment.
- **Greeting**: `Hi <first names>,` — the names they actually go by (Dana, not
  Danielle, if that is how they sign). Skip `Dear`.
- **No sign-off block.** No "Best," no name, no title, no "— sent by an AI
  assistant." The account's own Gmail signature is the sign-off (see
  Signature, below), so yours would be a second one, and an agent signing with
  its own name is the loudest tell there is. Sign with a human's name only
  when that human asked you to send as them and the account has no signature.
- **Allowed inside**: `<br>` within a paragraph, `<a href="https://…">text</a>`
  (a `&` in the address is written `&amp;`), and `<ul><li>` only when the
  content is genuinely a list of parallel items. That is it.
- **Keep it exactly this shape**: the approval card shows the email as the
  recipient reads it, and never the command. The wrapper `<div>` with this
  style string unchanged; inside it only `<p>` paragraphs and `<ul>` lists;
  `<br>` and `<a href="https://…">plain text</a>` only inside a paragraph;
  list items plain text only; `&amp; &lt; &gt; &quot; &#39;` as the only
  entities; and after the closing `</div>` nothing but the signature (below).
  Any other tag, attribute, entity (`&nbsp;`), style, or a link inside a list
  item gets the send refused before any card, with the part to change named.
  So does a line of three backticks or a `{{emoji:…}}` placeholder in the text.
- **Leave out** `<table>` layouts, background colors, buttons, images, tracking
  pixels, web fonts, and headings. Every one of them is a marketing-template
  signal — recipients read them as bulk mail before they read a word. The dark
  mode consequence is concrete too: `color:#222` on no background inverts
  correctly, while a hardcoded background gives some clients black-on-black.

## Body: draft, then humanize

Run one `humanizer` pass on the final outbound client or external email body
before sending, proportional to the message — skip repeat passes after minor
edits or short factual notes that already read plainly.

What `humanizer` cannot know is what belongs in an email at all. That part is
here:

- **Lead with the thing.** "Here is the spring planting plan for Elm Street." No
  runway before it.
- **Caveats go inline as plain facts**, never in a `Note:` block. "The site
  photos would not fit in the same message, so they come in the next one."
- **Define units and terms once, tersely.** "Counts are trays, not
  single plants."
- **One closing offer, or none.** "Happy to send more detail if it helps." Two
  closers ("let me know if you have questions" stacked on an offer) is the
  single most common tell left after humanizing.
- **Never restate the recipient's question** back at them before answering it.
- **No bullets** unless the content is genuinely a list of parallel items. The
  Slack register does not transfer.

Resist re-editing after `humanizer` returns. Its output is the body; reaching
back in to "warm it up" is how the ceremony gets reintroduced.

### The same message, twice

Everything cut from the first version was ceremony. The second is shorter and
tells Sarah strictly more than the first did.

**Reads as generated:**

> Hi Sarah,
>
> I hope this email finds you well! I wanted to reach out regarding your
> request for the Q3 numbers. Per our conversation, please find attached the
> updated report. Please note that the September figures are preliminary at
> this time. Please don't hesitate to reach out if you have any questions.
>
> Best regards,
> Alex

**Reads as a person:**

> Hi Sarah,
>
> Q3 numbers attached. September is still preliminary. The month closes on the
> 14th and I'll send the final that afternoon.
>
> Happy to cut it a different way if that's more useful.

Four of the first version's five sentences carry no information. The one that
did ("September figures are preliminary") is buried behind "Please note that"
and left unresolved; the rewrite promotes it and answers the obvious follow-up
before Sarah has to ask it.

## Subject lines

Concrete and specific, sentence case, no `Re:` unless it is a real reply.
Number a split so the recipient knows what is coming.

```
Elm Street garden (1 of 2): planting plan
Elm Street garden (2 of 2): site photos
```

Not: `Requested data`, `Following up`, `Your files`.

## Attachments

`gws` caps total attachments at **25 MB**. Check sizes before composing:

```bash
ls -lh /workspace/agent/send/
```

Over the cap, split into numbered emails and say so in the body — do not
silently drop a file or reach for a share link. A public link to client data is
a disclosure decision the human makes, not you; a named Drive share only works
if the recipient's domain is on Google.

Name files so they mean something a month later:
`Elm-Street_planting-plan_spring.xlsx`, not `export_final.xlsx`.

## Sending

Outside scheduled tasks, sends are approval-gated. The card shows the sender,
the recipients, the subject (a reply's real `Re:` subject, read from the
original) and the body as the recipient reads it. It never shows the command:
a send the card cannot show that way is refused before any card, and the
refusal says what to change. Fix that and send again.

Compose the whole thing first, then run the send as **its own Bash command**:
the `export`, the `BODY`, and the `gws gmail` call, nothing else, optionally
ending with `2>&1 | tail -N`. A send that shares its command with any other
step (a `mkdir`, a draft file, a second command) is refused; do those in a
separate Bash call first. Values go in plainly: no globs, `~`, `$'…'`,
escapes or other variables. The call takes `--to`, `--cc`, `--bcc`,
`--subject`, `--body`, `--html`, `-a`/`--attach`, `--format`, and for a reply
`--message-id` and `--remove`; `--from` takes an address or
`'Name <address>'`. `+forward` and the raw `users messages send` form are
refused, since the card cannot show what they send.

Put the HTML in `BODY` with a quoted heredoc, so its quotes and apostrophes
survive, then pass it with `--html`:

```bash
export GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE=/home/node/.config/gws/accounts/<account>.json
BODY=$(cat <<'EOF'
<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#222">
<p>Hi Dana, Ray,</p>
<p>…</p>
</div>
EOF
)
gws gmail +send --to "dana@example.com,ray@example.com" --cc "chris@example.com" --subject "Elm Street garden (1 of 2): planting plan" --body "$BODY" --html -a /workspace/agent/send/Elm-Street_planting-plan_spring.xlsx --format json 2>&1 | tail -8
```

**A reply takes its recipients from the thread, not from your draft.**
`+reply` goes to the original sender (or its Reply-To) and `+reply-all` to
everyone on the original. So before a reply, check the draft's To and Cc
against the thread. Add anyone the draft names who isn't on the thread with
`--to` or `--cc`, and in a reply-all, `--remove` anyone the draft leaves
out. The approval card lists the addresses the reply actually reaches. If the
gate refuses a reply for leaving people off, add the `--cc` it names. gws
quotes the original message under your reply (and an HTML reply carries its
inline images); the card says so but does not show it, so anyone you add sees it.

Keep the `gws gmail` call on one line: a `\` line continuation is refused like
any other escape. The `export` line is required — without it `gws` reports
`auth_method: none` even with credentials mounted. Which account to send from is a group decision;
check the group's own instructions before assuming. `--html` takes fragment
tags only, no `<html>`/`<body>` wrapper. Add `--draft` when the human asked to
eyeball it in Gmail before it goes out. It saves instead of delivering, and it
still gets a card, which says it saves a draft: gws reads where that request
goes from a cached API description, so the card is what keeps it from sending.

```bash
export GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE=/home/node/.config/gws/accounts/<account>.json
BODY=$(cat <<'EOF'
…
EOF
)
gws gmail +send --to "dana@example.com" --subject "…" --body "$BODY" --html --draft --format json 2>&1 | tail -8
```

Never drop `--draft` to get past a refusal. Sending that draft later with
`gws gmail users drafts send` gets a card only if the draft, as it stands when
the card is made, is laid out the way gws saves one (one body, optionally with
attachments), with its HTML in this shape and the signature byte for byte; any
change to the draft after the card is made refuses the send. A draft that fails
those checks is refused, so the person sends it from Gmail instead.

### Signature

Gmail does not add the account's signature to mail sent through `gws`, so you
do. Whenever the host keeps one for the sending account, at
`/workspace/.host/email-signatures/<account>.signature.html` (refreshed daily
from Gmail; the file is absent when the account has none), every send from that
account's own address carries it, new message or reply: the gate refuses one
without it. Read it in its own Bash call first, then paste it into `BODY`
exactly as it is, right after the wrapper's closing `</div>`, and send with
`--html`. Change nothing in it: the card names the signature only when it
matches that copy byte for byte. Don't fetch the signature from Gmail
yourself. A send `--from` another alias needs none. If the gate says the file
is there but cannot be read, tell the person; don't send without it.

If this install uses a different mail tool (Resend, a mail MCP), everything
above still applies except the command — the body shape and voice are the skill.

## Verify

A success response is not evidence the mail went out with its attachments.
Check the Sent folder and confirm recipients, subject, and attachments:

```bash
gws gmail users messages list \
  --params '{"userId":"me","q":"in:sent subject:\"Elm Street garden\"","maxResults":5}'
gws gmail users messages get \
  --params '{"userId":"me","id":"<ID>","format":"full"}' | grep -o '"filename":"[^"]*"'
```

Report what you verified, not what you assume. "Verified in the Sent folder:
attachments present at 12 MB and 18 MB, recipients and CC correct."

## Worked example

Two emails sent together, delivering files to a customer. The people, the
garden and every figure are invented; what to copy is the register, not the
subject. The genre is narrow but the shape is not: a scheduling note, a support
reply, or a vendor chase uses the same wrapper, the same two-to-four paragraphs,
and the same delete test.

**Subject:** `Elm Street garden (1 of 2): planting plan`

> Hi Dana, Ray,
>
> Here is the spring planting plan for Elm Street, exported from the design tool
> on Tuesday. Beds one to four are final, bed five is a sketch, and the orchard
> strip is still a guess. Ray signed off the layout on 3 March.
>
> The site photos would not fit in the same message, so they come in the next one.
>
> Counts are trays, not single plants.

**Subject:** `Elm Street garden (2 of 2): site photos`

> Hi Dana, Ray,
>
> Second of two. Here are the Elm Street site photos from the February walk:
> beds one to three in full sun, bed four at dusk, bed five not yet cleared.
>
> One thing to watch when you match photos to the plan. The plan numbers each
> bed, while the photos are filed by corner of the garden, so use the key on the
> first photo before you count trays.
>
> Happy to send the watering schedule too.
