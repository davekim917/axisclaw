# Social read: X and Reddit as a signed-in reader

Every agent reads X and Reddit through `ncl social` (`ncl social help`): threads, replies, search, profiles,
timelines, lists, followers, subreddit listings, posts with their comment trees, searches and user pages. Nothing in
the lane can post, reply, like, follow, vote, subscribe or send a message.

## How it holds the session

- **The sessions live in the OneCLI vault**, one throwaway account per site, as reserved lane tokens
  (`src/reserved-secrets.ts`): `approved-run-social-x token-cookie` and `approved-run-social-x token-csrf` (X's
  `Cookie` and `x-csrf-token` headers), and `approved-run-social-reddit token` (Reddit's `Cookie` header). Each is
  injected only for its lane identity, which no container can run as; the token guard sweep removes any other grant.
- **The host makes every read** (`src/modules/social-read/lane.ts`) as that identity, GET only, and only as one of the
  lane's read shapes: the fifteen GraphQL queries in `x-operations.ts` for X, the path shapes in `reddit.ts` for
  Reddit. It returns the shaped body and never a response header, so a cookie a site sets (Reddit rotates one) never
  reaches an agent. Answers over 60,000 characters are cut at item boundaries and marked `truncated`.
- **The gateway rules** in [`onecli-rules/social-read.json`](onecli-rules/social-read.json) are the second layer: each lane
  identity may send GET only for those reads, and everything else it sends to that site is refused before the
  session is attached.
- **Off the delivery loop:** each `ncl social` read returns an id at once and runs on the host in its site's queue,
  the way `ncl secrets intake` does (`src/modules/social-read/requests.ts`). The result reaches the requesting
  conversation as a host note, and `ncl social status --id <id>` reads it for an hour. A host restart drops queued and
  finished reads; read again.
- **Errors in the lane's own words:** an error names the site, the HTTP status, the operation and the meaning of any
  error code the lane knows (`src/modules/social-read/diagnostics.ts`); no text from the site or the gateway is passed
  on.
- **Pacing:** one queue per site, X at least 3 s apart and Reddit 2 s, so the accounts read at a person's pace. A 429
  pauses that site until the reset time the site gives (at most 15 minutes), and the agent is told when reads resume.
- **X's query ids** change whenever X ships its web app. The host reads them, the feature switches and the public web
  bearer from X's own app (no session) at the first X read and hourly, and computes each request's
  `x-client-transaction-id` with the pinned `x-client-transaction-id` package. The first X read after a host restart or an X release waits while that loads.

## Setting it up (owner, once per account)

Done after the PR is merged and deployed. Never paste a cookie or password into chat.

1. **Accounts.** Create a throwaway X account (verify a phone number on it: X refuses some reads to unverified
   accounts) and a throwaway Reddit account.
2. **Gateway rules.** In the OneCLI dashboard, add the four rules in `docs/onecli-rules/social-read.json` in that order,
   each allow directly above its block, naming the agents `approved-run-social-x` and `approved-run-social-reddit`
   (create them first if the dashboard has not seen them: `onecli agents create --name <id> --identifier <id>`).
3. **X session.** From the host: `ncl secrets intake --reserved-for approved-run-social-x --host-pattern x.com --host-wide
--field 'cookie|X cookie request header|Cookie' --field 'csrf|X x-csrf-token request header|x-csrf-token'`. The
   form arrives in the owner's DM. In a private browser window, sign in to x.com with the throwaway account, open the
   developer tools' Network tab, filter on `graphql`, click any request, and from its request headers copy the whole
   `cookie` value into the first field and the `x-csrf-token` value into the second. Close the window without signing
   out: signing out ends the session the vault now holds.
4. **Reddit session.** `ncl secrets intake --reserved-for approved-run-social-reddit --host-pattern www.reddit.com
--host-wide --header Cookie --value-format '{value}'`. Sign in to www.reddit.com the same way, reload, click the
   first request to `www.reddit.com`, and copy its whole `cookie` request header into the form. Close without signing
   out.

The form accepts a `cookie` header as copied, with its `; ` separators. Re-entering after a session ends is the same
command with `--rotate` (and the `--field` names without headers for X).

## Checks after sign-in (no writes)

Run from the host; each answer is the evidence.

1. `ncl social status`: both sites `ready: true`. Each read below prints an id; `ncl social status --id <id>` shows its
   result once it is done.
2. X with a signed-in session and a computed transaction id: `ncl social x-user --handle <a public account>`, then
   `ncl social x-search --query 'from:<that account>'`. Posts and an account come back. A 404 on every read means X
   refuses the transaction id; a 403 naming the session means the cookie pair is wrong.
3. A GET under a write operation's name is refused before X sees it: the lane has no verb for one, and the gateway
   refuses it for the lane identity: `onecli run --agent approved-run-social-x -- curl -q -s -o /dev/null -w '%{http_code}\n'
https://x.com/i/api/graphql/AAAAAAAAAAAAAAAAAAAAAA/CreateTweet` prints the gateway's `403`.
4. Reddit signed in from this host: `ncl social reddit --path /r/<a public subreddit>/new --limit 3`. Posts come back.
   A 403 "blocked by network security" means Reddit refuses this host's address even signed in.
