---
name: communication
description: >-
  Load this BEFORE you write in the owner's name, or write anything they will send themselves: a Slack reply, DM, thread
  reply, channel post or draft for them ("reply to her", "send them the numbers", "what should I say back"), and before
  you read the owner's Slack (did they already ask or answer this?). Also load it before any email a person will
  receive, sent by you or drafted for someone, even when nobody says "email" ("let the vendor know we're pushing the
  date"); to lay out a message, report or table in Slack; to report a finding, a comparison or numbers in any channel;
  and to polish or humanize prose so it doesn't read as AI-written.
metadata:
  fronts-plugins: humanizer slack-as-*
---

# Communication

Pick by whose name the words go out in and where they go. Read the file before you write the first word.

| The words | Read |
|---|---|
| go out in the owner's name, or are for the owner to send; or you are about to read the owner's Slack | [as-owner.md](as-owner.md), first and always |
| are an email a person will receive | [email.md](email.md) |
| are your own message in Slack | [slack.md](slack.md) |
| report a finding, a comparison or numbers, anywhere | [analysis.md](analysis.md) |
| are prose to polish, or a finished draft for a client or anyone outside | [polish.md](polish.md) |

More than one can apply: an email from the owner needs as-owner.md and then email.md. Where two disagree, the owner's
own rules win.
