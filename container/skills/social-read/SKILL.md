---
name: social-read
description: >
  Read YouTube videos (info, captions, search) and single X/Twitter posts, for research. Use whenever a task involves
  a youtube.com, youtu.be, x.com or twitter.com link. Read-only: never post, reply, like, follow or message.
---

# Reading YouTube and X

Web search and `web_fetch` do not reach these: X answers 402. For LinkedIn people, companies and posts, use Exa's
`web_search_advanced_exa` with `category: "people"` or `"company"`, or `includeDomains: ["linkedin.com"]`; nothing
here is needed for that.

## YouTube

No account is involved. Use only this reader; never run `yt-dlp` yourself:

```bash
R=/app/skills/social-read/scripts/yt_read.py
$R info <video>                  # title | channel | upload date | duration
$R description <video>
$R search '<query>' --count 5    # up to 10: "<id> <title>" per line
$R captions <video>              # English; --lang en-GB (or another code) for another track
$R list-subs <video>
```

`<video>` is the 11-character id or a youtube.com/youtu.be link to one video; anything else is refused, and so is any
option not shown here. `captions` prints the `.vtt` (strip timing lines and repeated auto-caption fragments before
quoting) and tells you what happened by exit status:

- 0: the captions were printed.
- 4: they could not be retrieved (a 429, or YouTube skipped the track). Report that; don't claim the video has none.
- 5 (any operation): the container's gateway settings are missing; report it, don't work around it.
- 3: no track with that exact code. Run `list-subs`; if it lists a regional English track (`en-GB`, `en-US`), fetch
  that with `--lang`. If the listing failed or ended with "TRACKS WERE LEFT OUT" (exit 4), say English captions could not be
  confirmed. Say the video has no English captions only when a clean listing shows none, rather than summarising
  from the title.

"Sign in to confirm you're not a bot" is YouTube refusing this host for a while; report it.

## X (Twitter): single posts

A post id is the number after `/status/`. Check it is digits only before using it, and call curl with `-q` first so
no curl config applies:

```bash
ID=<post id>
case "$ID" in ''|*[!0-9]*) echo "not a post id"; exit 1;; esac
curl -q -sS "https://api.fxtwitter.com/i/status/$ID" | jq '{code, message, post: (.tweet // null | if . then {text, author: .author.screen_name, created_at, replies, quote, photos: [.media.photos[]?.url], videos: [.media.videos[]?.url]} else null end)}'
```

`code` 200 with a `post` is the post. Anything else is not: 404 means it does not exist or was deleted, 401 that the
account is private, 500 that X or FxTwitter failed. No output or a `curl` error means the fetch failed. Say which,
and never read a missing `post` as an empty one.

`photos` and `videos` list the post's attached media as URLs; the text alone often leaves out what an infographic
or diagram says. When the task depends on what the post shows, download each photo under `/workspace` and open it
with your image reading before you summarise. This runs on its own, fetches the post's photos and the quoted post's,
never pastes a URL into the command, and prints one `saved <file>` or `FAILED <url>` line per photo:

```bash
ID=<post id>
case "$ID" in ''|*[!0-9]*) echo "not a post id"; exit 1;; esac
mkdir -p /workspace/x-media; n=0
curl -q -sS "https://api.fxtwitter.com/i/status/$ID" | jq -r 'if .code != 200 then error("fetch failed: \(.code)") else .tweet | (.media.photos, .quote.media.photos)[]?.url end' |
  while read -r U; do
    n=$((n+1)); F="/workspace/x-media/$ID-$n.jpg"
    if printf '%s\n' "$U" | grep -qE '^https://pbs\.twimg\.com/[A-Za-z0-9/_.?=&-]+$' && curl -q -sSf -o "$F" "$U"
    then echo "saved $F"; else echo "FAILED $U"; fi
  done
```

`fetch failed` means nothing was downloaded. Open every `saved` file; report each `FAILED` line as a photo you could
not view, and never describe an image you did not open.
Videos stay links: say one is attached, never what it shows.

It has the full text and any quoted post, but never the replies, and nothing reads a thread, a profile timeline or a
search. When a task needs those, say you could read only the post itself. Never present a lone post as the whole
thread.

## Reddit

Not available yet: Reddit refuses this host without an account, and there is no approved way in. Say so, and don't
try to work around it (no mirrors, no logins).
