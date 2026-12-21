# x-client-transaction-id on the host

The social read lane (`src/modules/social-read/`) needs X's per-request `x-client-transaction-id`, which X derives from
its own web app page and a script that page loads. This package computes it on the host; nothing in a container loads
it. It is new to the host, so every behaviour below is new. It is classified `runtime`: no channel or provider live
path runs through it, and it is imported lazily, only when an agent first reads X.

## x-client-transaction-id none → 0.3.3

Source: https://github.com/Lqm1/x-client-transaction-id/releases/tag/v0.3.3 (the version added; published to npm by the repository's GitHub workflow through trusted publishing)

- `fetchXDocument` fetches `https://x.com/i/jf/` with Node's global `fetch`, which does not use the gateway proxy, so the request carries no session; the lane reads the operations, feature switches and bearer from that page and its scripts · test: src/modules/social-read/x-web-client.test.ts
- `ClientTransaction.create` fetches the page's `ondemand.s` chunk from abs.twimg.com, also directly, and `generateTransactionId(method, path)` derives the header from it and the clock · not covered: needs X; checked by hand from this host (a live page loaded, all 15 read operations found in 1.6 s, a 94-character id generated); whether X accepts the id on a signed-in read is the first check after sign-in (docs/social-read.md)
- exports `activateGuestToken` and other helpers the lane never calls · not covered: unused; the lane imports only `fetchXDocument` and `ClientTransaction`

## boolbase none → 2.0.0

Source: the npm registry entry for each version listed (a dependency of linkedom or of its HTML parser, new to the host)

- loaded only through linkedom, which only x-client-transaction-id loads, to parse X's public page · not covered: exercised only by the live X page load checked by hand above; no other host path imports it

## css-select none → 7.0.0

Source: the npm registry entry for each version listed (a dependency of linkedom or of its HTML parser, new to the host)

- loaded only through linkedom, which only x-client-transaction-id loads, to parse X's public page · not covered: exercised only by the live X page load checked by hand above; no other host path imports it

## css-what none → 8.1.0

Source: the npm registry entry for each version listed (a dependency of linkedom or of its HTML parser, new to the host)

- loaded only through linkedom, which only x-client-transaction-id loads, to parse X's public page · not covered: exercised only by the live X page load checked by hand above; no other host path imports it

## cssomnom none → 0.1.12

Source: the npm registry entry for each version listed (a dependency of linkedom or of its HTML parser, new to the host)

- loaded only through linkedom, which only x-client-transaction-id loads, to parse X's public page · not covered: exercised only by the live X page load checked by hand above; no other host path imports it

## dom-serializer none → 2.0.0,3.2.0

Source: the npm registry entry for each version listed (a dependency of linkedom or of its HTML parser, new to the host)

- loaded only through linkedom, which only x-client-transaction-id loads, to parse X's public page · not covered: exercised only by the live X page load checked by hand above; no other host path imports it

## domelementtype none → 2.3.0,3.0.0

Source: the npm registry entry for each version listed (a dependency of linkedom or of its HTML parser, new to the host)

- loaded only through linkedom, which only x-client-transaction-id loads, to parse X's public page · not covered: exercised only by the live X page load checked by hand above; no other host path imports it

## domhandler none → 5.0.3,6.0.1

Source: the npm registry entry for each version listed (a dependency of linkedom or of its HTML parser, new to the host)

- loaded only through linkedom, which only x-client-transaction-id loads, to parse X's public page · not covered: exercised only by the live X page load checked by hand above; no other host path imports it

## domutils none → 3.2.2,4.1.2

Source: the npm registry entry for each version listed (a dependency of linkedom or of its HTML parser, new to the host)

- loaded only through linkedom, which only x-client-transaction-id loads, to parse X's public page · not covered: exercised only by the live X page load checked by hand above; no other host path imports it

## entities 4.5.0 → 4.5.0,7.0.1,9.0.0

Source: the npm registry entry for each version listed (a dependency of linkedom or of its HTML parser, new to the host)

- loaded only through linkedom, which only x-client-transaction-id loads, to parse X's public page; the existing 4.5.0 copy and its consumers are unchanged · not covered: exercised only by the live X page load checked by hand above; no other host path imports it

## html-escaper none → 3.0.3

Source: the npm registry entry for each version listed (a dependency of linkedom or of its HTML parser, new to the host)

- loaded only through linkedom, which only x-client-transaction-id loads, to parse X's public page · not covered: exercised only by the live X page load checked by hand above; no other host path imports it

## htmlparser2 none → 10.1.0

Source: the npm registry entry for each version listed (a dependency of linkedom or of its HTML parser, new to the host)

- loaded only through linkedom, which only x-client-transaction-id loads, to parse X's public page · not covered: exercised only by the live X page load checked by hand above; no other host path imports it

## linkedom none → 0.18.15

Source: the npm registry entry for each version listed (a dependency of linkedom, new to the host)

- parses the X page into a DOM for x-client-transaction-id; loaded by nothing else on the host · not covered: exercised only by the live X page load checked by hand above; no other host path imports it

## nth-check none → 3.0.1

Source: the npm registry entry for each version listed (a dependency of linkedom or of its HTML parser, new to the host)

- loaded only through linkedom, which only x-client-transaction-id loads, to parse X's public page · not covered: exercised only by the live X page load checked by hand above; no other host path imports it

## uhyphen none → 0.2.0

Source: the npm registry entry for each version listed (a dependency of linkedom or of its HTML parser, new to the host)

- loaded only through linkedom, which only x-client-transaction-id loads, to parse X's public page · not covered: exercised only by the live X page load checked by hand above; no other host path imports it
