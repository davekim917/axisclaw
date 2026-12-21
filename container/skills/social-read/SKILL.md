---
name: social-read
description: >
  Read YouTube videos (info, captions, search), and X/Twitter and Reddit as a signed-in reader (threads, replies,
  search, profiles, timelines, lists, subreddits, posts and comment trees), for research. Use whenever a task involves a
  youtube.com, youtu.be, x.com, twitter.com, reddit.com or redd.it link. Read-only: never post, reply, like, follow,
  vote or message.
---

# Reading YouTube, X and Reddit

Web search and `web_fetch` do not reach these: X answers 402 and Reddit refuses this host. For LinkedIn people, companies and posts, use Exa's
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

## X (Twitter) and Reddit: `ncl social`

Every X and Reddit read goes through the host's read lane, signed in as a throwaway reader account. You never see or
handle the account's session, and the lane can only read. Run `ncl social status` first when unsure; if a site is not
set up, say so (see the fallback below).

Each command below prints an `id` at once and runs on the host. The result arrives in this conversation as a host note
starting `Social read <id>`; wait for it rather than sending the read again. `ncl social status --id <id>` shows it too
(running, done with the result, or failed), for an hour.

```bash
ncl social x-thread --id 1234567890123456789              # a post, its thread and replies; or pass the post link
ncl social x-search --query 'from:example_handle since:2026-12-01' [--tab latest|top|people|media]
ncl social x-user --handle example_handle                 # profile
ncl social x-posts --handle example_handle [--kind posts|replies|media|likes]
ncl social x-follows --handle example_handle --direction followers|following
ncl social x-list --id 1234567890123456789 [--part posts|members|info]
ncl social x-engagers --id 1234567890123456789 --kind reposts|likes
ncl social reddit --path /r/examplesub/top --limit 10     # any listing; or a reddit.com / redd.it link
ncl social reddit --path https://www.reddit.com/r/examplesub/comments/abc123/   # post + comment tree
ncl social reddit --path '/search?q=vector+databases&sort=new'
ncl social reddit --path /user/example_user/comments
ncl social reddit-more --post abc123 --children def456,ghi789   # expand a "more" item
```

- **Paging:** X answers carry `next`; pass it back as `--cursor`. Reddit listings carry `after`; pass it as `--after`.
- **Answers are JSON**: X gives `posts` (author, text, metrics, `media` with photo and video URLs, `links`,
  `reply_to`, `quoted_id`), `users`, `lists` and `unavailable`; Reddit gives `post` with nested `comments`, or
  `items`. A reply's `reply_to` is the post it answers, so a thread is the chain of `reply_to` ids.
- **Photos and videos:** a post's `media` lists its attached photos (`type: photo`, `url`) and videos (`video`). The
  text alone often leaves out what an infographic or diagram says, so when the task depends on what a post shows,
  save each photo URL under `/workspace` (only `https://pbs.twimg.com/` URLs, `curl -q -sSf -o <file> <url>`, one
  file per photo) and open it with your image reading before you summarise. Report a photo that fails to download as
  one you could not view, and never describe an image you did not open. Videos stay links: say one is attached, never
  what it shows.
- **`truncated`** means the answer was cut to fit: say so, and read the next page or a narrower scope rather than
  presenting it as complete.
- **Errors are the answer:** never retry in a loop, and never reach X or Reddit another way (no mirrors, scrapers or
  logins of your own).
- A failed read's note says why in the lane's own words (a rate limit says when reads resume). Report it as it says.

### Fallback while X reading is not set up

A single X post, without replies, comes from FxTwitter.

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

The fallback has the full text and any quoted post, but never the replies. Never present a lone post as the whole
thread. Reddit has no fallback: say it is not set up.
