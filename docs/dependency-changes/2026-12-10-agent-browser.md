# agent-browser 0.41.2

The pin moves to fix `Failed to install browser network controls: CDP error (Page.enable): Session with given id not found`, which closes the browser and leaves the tab on `about:blank`. In an agent container agent-browser uses the OneCLI gateway's proxy, unless `AGENT_BROWSER_PROXY` or a config-file proxy is set. The gateway URL carries credentials, so agent-browser installs its proxy-auth network controls on every target. A residential proxy, which the entrypoint sets as `AGENT_BROWSER_PROXY`, was not tested. On 0.38.2, a page whose cross-origin iframes detach during that setup fails about 1 load in 6. The cause is the iframe race, not the page's Cross-Origin-Opener-Policy: the same page without COOP fails the same way. Under `--allowed-domains`, every page with a cross-origin iframe fails on 0.38.2. Checked by hand in throwaway containers from the agent image, with local pages and a local credentialed proxy: 0.39.4, 0.41.2 and 0.45.0 show neither failure.

The pin stays below the latest stable (0.45.0). From 0.42.0 through 0.45.0, a fresh launch behind a credentialed proxy sometimes leaves a second blank tab active after a successful `open`, so the agent reads `chrome-error://chromewebdata/` or New Tab: the same symptom from another cause. Counts: 0.42.0 4 of 30 reads; 0.43.0, 0.44.0 and 0.45.0 2 of 12 each; 0.41.2 0 of 30; 0.39.4 0 of 30; 0.38.2 0 of 12. A weekly audit that lists agent-browser as outdated is answered here. Move up only to a release that passes the stray-tab repro and the iframe race at 0 of 30. `container/update-sources.json` holds the pin below 0.42.0 with that condition, so the weekly advisory shows it and `apply` refuses the bump.

Both repros run in a throwaway container from the agent image (`docker run --rm` through `scripts/heavy-run`), with two local HTTP servers on `127.0.0.1:8080` and `127.0.0.1:8081` and a local proxy that requires Basic auth, given as `HTTP_PROXY` and `HTTPS_PROXY` with credentials in the URL. Close the browser and wait 3 seconds between iterations.

- **Stray active tab:** from a closed browser, `open` a plain local page, wait 1.5 s, and read `get url`. It passes when the URL is the page opened and `tab` lists one tab.
- **Iframe controls race:** `open` a page on `localhost:8081`, then a page on `127.0.0.1:8080` that adds five iframes from `localhost:8081` and removes them 0 to 60 ms later. It passes when `open` succeeds and `get url` is that page, not `about:blank`.

## docker:agent-browser 0.38.2 → 0.41.2

Source: https://github.com/vercel-labs/agent-browser/blob/main/CHANGELOG.md (0.39.0 through 0.41.2)

- 0.39.0 experimental Obscura engine (`--engine obscura`) · not covered: no fleet code or skill selects an engine
- 0.39.0 the CLI's own HTTPS requests (`read`, `install`, `upgrade`, `doctor`) honour `--ca-cert`, `--use-system-ca` and `SSL_CERT_FILE` · not covered: the fleet runs none of those commands; Chromium's trust of the gateway CA comes from the NSS database the runner writes, unchanged
- 0.39.0 `snapshot -s` no longer prints elements twice or drops a custom element's shadow root · not covered: output fix, no fleet code parses snapshots
- 0.39.0 `--auto-connect` waits for Chrome's remote-debugging prompt · not covered: unused by the fleet
- 0.39.0 the daemon accepts connections, including `close`, while a long command holds its lock, and keeps a SIGTERM sent then · not covered: needs a command held mid-run; no fleet code depends on close being refused
- 0.39.1 a mutating or launch command whose daemon response is lost is not retried, and JSON or MCP output reports `outcome_unknown` · not covered: needs a dropped daemon socket; the agent now sees an error where it could have seen a repeated action
- 0.39.2 paused network requests are no longer lost when the CDP event receiver falls behind · not covered: needs a saturated receiver; every proxied request is paused for auth, so this guards against stalled loads
- 0.39.2 `open` reports an error when the main document redirects to a host the allowlist blocks · not covered: the fleet sets no allowlist
- 0.39.2 Eve compatibility with the current tool contract · not covered: unused by the fleet
- 0.39.2 commas and negative numbers in `--args` and `AGENT_BROWSER_ARGS` are preserved · not covered: the takeover sidecar's only value, `--disable-blink-features=AutomationControlled`, has neither, so it parses the same; the host tests check the value passed, not how agent-browser splits it
- 0.39.2 MCP rejects undeclared argument keys · not covered: the fleet does not run `agent-browser mcp`
- 0.39.2 click and double-click on hidden, disabled or off-viewport elements return an error instead of success · not covered: agent-facing; the agent now sees the failure it previously missed
- 0.39.2 follow-up commands keep a browser attached with `connect` or `--cdp` · not covered: unused by the fleet
- 0.39.2 ambiguous stale-ref recovery fails instead of picking another element · not covered: agent-facing; the agent takes a new snapshot
- 0.39.2 targets and sessions invalidated in the same event batch are dropped together · not covered: no repo test drives Chromium; checked by hand with the iframe-race repro above (0.38.2 fails, 0.41.2 does not)
- 0.39.2 an unreadable or invalid policy file denies actions instead of being ignored · not covered: the image ships no policy file
- 0.39.3 an invalid configured or stored auth encryption key no longer overwrites the key file · not covered: the fleet does not use the auth vault
- 0.39.3 an auto-discovered project config can no longer set the executable path, browser arguments or plugins, and `plugin add` writes the user config · not covered: the image sets the executable path and arguments through `AGENT_BROWSER_*` environment variables, not a config file
- 0.39.3 MCP tool arguments cannot widen the server's network, file, policy or host access · not covered: the fleet does not run `agent-browser mcp`
- 0.39.3 inspect WebSocket connections must come from the local DevTools origin · not covered: the fleet does not use `inspect`
- 0.39.3 stale-process cleanup checks process identity before signalling · not covered: needs a recycled pid; each container's pids are its own
- 0.39.3 a copied Chrome profile is marked cleanly closed · not covered: the fleet does not copy profiles
- 0.39.3 dashboard chat sessions stay in their thread's session · not covered: browser takeover uses only the dashboard's session list and stream, not chat
- 0.39.3 Windows output capture fixes · not covered: Linux image
- 0.39.3 `connect` and `--cdp` wait up to two seconds for a refusing debugging port · not covered: unused by the fleet
- 0.39.4 `wait --download` no longer times out on a download that finished first, and moves the file to the requested path · not covered: no fleet code waits on downloads
- 0.39.4 `--allowed-domains` launches no longer fail with "Cannot find default execution context" on pages with cross-origin iframes · not covered: the fleet sets no allowlist; checked by hand, 0.38.2 fails every such load and 0.41.2 none
- 0.39.4 full-page screenshots on a scaled viewport are the page's size instead of twice it with the page in one quarter · not covered: the remotion skill's `set viewport … 2` screenshots are viewport captures, not full-page
- 0.39.4 selector screenshots are no longer blank outside the first viewport, after scrolling or inside iframes · not covered: output fix
- 0.39.4 an unresponsive tab fails with `page_wedged` and a launched browser replaces it after a second timeout · not covered: needs a wedged renderer
- 0.39.4 another session cannot take a `--pin-tab` tab · not covered: unused by the fleet
- 0.40.0 `@agent-browser/eve` requires eve 0.84.0 · not covered: unused by the fleet
- 0.40.0 one MCP server per Vercel Sandbox · not covered: unused by the fleet
- 0.40.0 `batch --omit-command` · not covered: new option, unused
- 0.40.0 `state load` and launch-time storage restores write storage through DevTools only while the page is on the saved origin, and report skipped origins ; an origin that redirects away on load no longer has its storage written at the redirect target, and a launch-time restore reports the skip in `session info` · not covered: no redirecting origin was tried locally, so an app that redirects on load may now lose storage it got on 0.38.2; no repo test drives agent-browser; checked by hand on 0.41.2, `state save` writes the same cookies and origins shape that browser takeover filters, and `state load` then opening the saved origin restored the cookie, localStorage and sessionStorage, as on 0.38.2
- 0.40.0 `<session>.config` files are removed when a daemon exits · not covered: each container's socket directory dies with it
- 0.40.0 `network route --body` takes `--allow-origin` and sends a JSON body as `application/json` · not covered: unused by the fleet
- 0.40.0 Windows pinned-tab and same-name session fixes · not covered: Linux image
- 0.41.0 `@agent-browser/eve` takes its tools from the MCP catalog (breaking for eve) · not covered: unused by the fleet
- 0.41.0 `agent-browser mcp call` runs one MCP tool without a stdio session · not covered: new, unused
- 0.41.0 `@agent-browser/sandbox/mcp-tools.json` lists every MCP tool · not covered: unused by the fleet
- 0.41.0 `@agent-browser/eve` runs each tool as its own short-lived process and defers 14 of its 42 tools behind `eve__search` · not covered: unused by the fleet
- 0.41.0 MCP tool arguments can no longer set global flags · not covered: the fleet does not run `agent-browser mcp`
- 0.41.1 `cookies set` honours `--http-only` and `--same-site` and rejects unknown arguments · not covered: agent-facing; an unknown argument now errors
- 0.41.1 `errors --clear` clears captured errors · not covered: output fix
- 0.41.1 bare integer MCP selector waits are an error · not covered: the fleet does not run `agent-browser mcp`
- 0.41.1 plugin error redaction · not covered: the fleet loads no plugins
- 0.41.1 an overflowing idle timeout or invalid output limit warns instead of overflowing or being ignored · not covered: the fleet sets only `AGENT_BROWSER_IDLE_TIMEOUT_MS=600000`, which is in range, and no output limit; the host tests check the value passed at spawn, not agent-browser's parsing
- 0.41.1 the installed agent skill drops its unpinned npx permission · not covered: the fleet ships its own agent-browser skill
- 0.41.2 `skills get <name> --ref` and the MCP `agent_browser_skills_get` tool's `refs` argument load one skill reference at a time · not covered: new, unused
- 0.41.2 agent-browser warns when Chrome is behind a stable release with CVE fixes, after fetching Chrome's release feed; the image sets `AGENT_BROWSER_NO_VERSION_CHECK=1` because its advice, `agent-browser install`, cannot update the image's Chromium · not covered: checked by hand, the variable silences the warning and an open with no network still succeeds without it
- 0.41.2 a command that omits or changes timeout settings keeps the session's pages and the daemon's default timeout · not covered: needs a running daemon with a changed timeout
- 0.41.2 a bare `open` keeps configured profiles and browser arguments instead of relaunching with a temporary profile · not covered: the takeover sidecar sets its arguments through the environment and opens with a bare `open`; checked by hand, an emulated takeover on 0.41.2 (the proxy's exact headers, session list 200, stream upgrade 101, a tap, typing, backspace and a scroll all landing) matched 0.38.2
- 0.41.2 browserless commands no longer start a browser when launch options are set in the environment · not covered: the image sets launch options in the environment, so commands such as `--version` now stay browserless
- 0.41.2 Windows home-directory detection · not covered: Linux image
- 0.41.2 the bundled core skill is slimmed · not covered: the fleet ships its own agent-browser skill
