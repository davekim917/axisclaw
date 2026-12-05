/**
 * design-artifact-loop — render module (C2/C3 pinned env).
 *
 * Splits the testable classification logic (blank/overflow thresholds) from the
 * chromium invocation (infra-gated — needs the image's pinned chromium, validated
 * by the live spike, not unit-testable here).
 *
 * Chromium binary: $CHROMIUM_BIN if set, else `chromium` on PATH. Viewports
 * 1440x900 + 390x844, PNG output.
 */
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Finding } from './linter.js';

export interface Viewport { name: string; width: number; height: number; }
export const VIEWPORTS: Viewport[] = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
];

export const BLANK_MIN_BYTES = 2048;       // PNG < 2KB ⇒ effectively blank
export const OVERFLOW_SLACK_PX = 2;        // scrollWidth > viewport + 2 ⇒ overflow

/** Layout metrics measured from the rendered page (all-or-nothing — present iff the measure pass succeeded). */
export interface DomMetrics {
  scrollWidth: number;   // document.documentElement.scrollWidth at this viewport
  scrollHeight: number;  // document.documentElement.scrollHeight at this viewport
  textLen: number;       // body.innerText length (trimmed)
  // documentElement.clientWidth = the ACTUAL layout-viewport width chromium used. Overflow is
  // judged against this, not the requested vp.width: headless chromium can floor a small
  // --window-size (e.g. 390) to a wider layout — or fall back to the ~980 default when the
  // artifact has no viewport meta — which made content that actually fits false-positive
  // against the requested width (every page, even blank, tripped overflow:mobile). Optional
  // with a viewportWidth fallback so older callers/tests are byte-unaffected. See classifyRender.
  clientWidth?: number;
}

export interface RenderSignals {
  viewport: string;
  viewportWidth: number;
  viewportHeight: number;
  exitOk: boolean;       // chromium exited 0
  pngBytes: number;      // size of the produced PNG
  dom?: DomMetrics;      // present iff the headless measure pass returned metrics
  measureError?: string; // why the measure pass returned no metrics
}

/**
 * Pure: classify a viewport render into high-severity findings.
 * Blank ⇒ `render-blank:<vp>`; horizontal overflow ⇒ `overflow:<vp>`.
 *
 * Blank is detected from (a) a failed chromium exit, (b) a sub-2KB PNG, or (c) an
 * EMPTY DOM (no text and no content height beyond the viewport). NOTE: (c) catches a
 * truly empty render; a styled-but-invisible whiteout (e.g. white-on-white text) has
 * DOM text so it is NOT caught here — true pixel-ratio whiteout detection needs a PNG
 * decoder (supply-chain-gated dep, deferred). The L1 vision critic, which Reads the PNG,
 * is the backstop for that case.
 */
export function classifyRender(s: RenderSignals): Finding[] {
  const out: Finding[] = [];
  const domBlank =
    s.dom !== undefined &&
    s.dom.textLen === 0 &&
    s.dom.scrollHeight <= s.viewportHeight + OVERFLOW_SLACK_PX;
  const blank = !s.exitOk || s.pngBytes < BLANK_MIN_BYTES || domBlank;
  if (blank) {
    out.push({
      id: `render-blank:${s.viewport}`,
      severity: 'high',
      locus: s.viewport,
      message: `Render at ${s.viewport} is blank/failed (exit=${s.exitOk}, ${s.pngBytes}B`
        + (domBlank ? ', empty DOM' : '') + ').',
    });
  }
  // Judge overflow against the ACTUAL layout width chromium used (clientWidth), not the
  // requested vp.width — the canonical `scrollWidth > clientWidth` idiom. This is immune to
  // headless chromium flooring a small --window-size (or the no-viewport-meta ~980 fallback),
  // which otherwise false-positived every page against the requested width. Falls back to
  // viewportWidth when clientWidth is absent (older callers/tests). See DomMetrics.clientWidth.
  if (s.dom === undefined && s.measureError !== undefined) {
    out.push({
      id: `measure-failed:${s.viewport}`,
      severity: 'high',
      locus: s.viewport,
      message: `The overflow and empty-page checks could not run at ${s.viewport} (${s.measureError ?? 'no metrics'}). `
        + 'This is a review-tool failure, not a design defect: re-run the round, and if it persists tell the person these checks did not run.',
    });
  }
  const layoutWidth = s.dom?.clientWidth ?? s.viewportWidth;
  if (s.dom !== undefined && s.dom.scrollWidth > layoutWidth + OVERFLOW_SLACK_PX) {
    out.push({
      id: `overflow:${s.viewport}`,
      severity: 'high',
      locus: s.viewport,
      message: `Horizontal overflow at ${s.viewport}: scrollWidth ${s.dom.scrollWidth} > layout width ${layoutWidth}.`,
    });
  }
  return out;
}

export interface ViewportRender { viewport: string; pngPath: string; findings: Finding[]; }

// Hardened chromium flags: no sandbox escape, no /dev/shm exhaustion, no local
// file:// cross-origin reads.
//
// EGRESS ISOLATION (the robust no-egress boundary — verified against the container's
// chromium 149): --host-resolver-rules fails DNS for every host EXCEPT the declared font
// CDN, so the render cannot fetch ANY external resource regardless of how the artifact
// tries (src/<base>/object/iframe/url()/srcdoc/…). This makes the deterministic linter's
// network checks advisory (fast feedback + keeping the DELIVERED artifact clean) rather
// than the security boundary — so we don't chase every fetch-bearing HTML construct in
// regex. The font CDN allowlist mirrors linter.ts's FONT_CDN_HOSTS. JS may still execute
// during a render, but with the network blocked and the render thrown away it cannot
// egress or persist (and --blink-settings=scriptEnabled=false breaks --screenshot on
// chromium 149, so it is deliberately not used).
const FONT_CDN_RESOLVER_RULE =
  'MAP * ~NOTFOUND , EXCLUDE fonts.googleapis.com , EXCLUDE fonts.gstatic.com';
const CHROMIUM_BASE_ARGS = [
  '--headless',
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--disable-file-access-from-files',
  '--hide-scrollbars',
  `--host-resolver-rules=${FONT_CDN_RESOLVER_RULE}`,
];

const CHROMIUM = process.env.CHROMIUM_BIN || 'chromium';

/**
 * Env for chromium child processes. Chromium's crashpad helper derives its
 * database path from XDG_CONFIG_HOME (default $HOME/.config); when that dir
 * exists but is not writable — e.g. a credential file bind-mounted beneath it
 * caused the runtime to create the parent as root — chromium aborts with
 * `chrome_crashpad_handler: --database is required` (exit 133) before any
 * render, which surfaced as blanket render-blank findings. Point XDG at a
 * per-run dir we create ourselves, so rendering never depends on $HOME layout.
 */
function chromiumEnv(outDir: string): NodeJS.ProcessEnv {
  const xdg = path.join(outDir, '.chromium-xdg');
  try { fs.mkdirSync(xdg, { recursive: true }); } catch { /* execFileSync will surface it */ }
  return { ...process.env, XDG_CONFIG_HOME: xdg, XDG_CACHE_HOME: xdg };
}

const MEASURE_SENTINEL = '__NC_DR__';

/** argv for one chromium pass; adopted pages render with reduced motion so scripted reveals show their settled state. */
export function chromiumArgs(o: { width: number; height: number; adopted: boolean; screenshot?: string; url: string }): string[] {
  return [
    ...CHROMIUM_BASE_ARGS,
    ...(o.adopted ? ['--force-prefers-reduced-motion'] : []),
    `--window-size=${o.width},${o.height}`,
    o.screenshot ? `--screenshot=${o.screenshot}` : '--dump-dom',
    o.url,
  ];
}

/**
 * The throwaway copy the measure pass loads: the artifact plus a script that writes the metrics,
 * tagged with a per-run nonce, into <title>. A hand-made artifact's CSP <meta> is dropped so it
 * can't block that script; an adopted page keeps its CSP, because its own scripts run under it in
 * the screenshot and in delivery, and the measured layout must be that one.
 */
export function measureCopy(html: string, nonce: string, adopted: boolean): string {
  const inject =
    `<script>window.addEventListener('load',function(){`
    + `var d=document.documentElement,b=document.body;`
    + `document.title='${MEASURE_SENTINEL}-${nonce}:'+d.scrollWidth+','+d.scrollHeight+','+`
    + `((b&&b.innerText||'').trim().length)+','+d.clientWidth;});</script>`;
  const base = adopted
    ? html
    : html.replace(/<meta\b[^>]*>/gi, (tag) =>
      /http-equiv\s*=\s*["']?content-security-policy\b/i.test(tag) ? '' : tag,
    );
  return base.includes('</body>') ? base.replace('</body>', `${inject}</body>`) : base + inject;
}

/** Metrics from a DOM dump, accepted only under this run's nonce; a reason string otherwise. */
export function parseMeasurement(dom: string, nonce: string): DomMetrics | string {
  const m = dom.match(new RegExp(`${MEASURE_SENTINEL}-${nonce}:(\\d+),(\\d+),(\\d+),(\\d+)`));
  if (!m) return 'measurement sentinel missing from the DOM dump';
  const [scrollWidth, scrollHeight, textLen, clientWidth] = [m[1], m[2], m[3], m[4]].map((n) => parseInt(n, 10));
  return { scrollWidth, scrollHeight, textLen, clientWidth };
}

// Monotonic suffix so each render call's throwaway measure file is unique even for
// overlapping calls on the same id/token/viewport (Codex P2): otherwise one call's
// `finally` unlink could delete a file another call is mid-`--dump-dom` on.
let measureSeq = 0;

/**
 * Measure layout metrics at `width` by loading measureCopy() with --dump-dom (which waits for
 * load). Returns the failure reason as a string if anything fails, which classifyRender turns
 * into a `measure-failed:` finding.
 */
function measureDom(html: string, outDir: string, vpName: string, width: number, height: number, adopted: boolean): DomMetrics | string {
  const nonce = crypto.randomBytes(8).toString('hex');
  const tmp = path.join(outDir, `.measure-${vpName}-${process.pid}-${++measureSeq}.html`);
  try {
    fs.writeFileSync(tmp, measureCopy(html, nonce, adopted));
    const dom = execFileSync(
      CHROMIUM,
      // probe at the SAME height as the screenshot viewport so scrollHeight is comparable
      // to viewportHeight (Codex P2: 900 ≠ the 844 mobile height ⇒ missed render-blank:mobile)
      chromiumArgs({ width, height, adopted, url: `file://${tmp}` }),
      { timeout: 15_000, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], env: chromiumEnv(outDir) },
    );
    return parseMeasurement(dom, nonce);
  } catch (e) {
    return `measure pass failed: ${(e as NodeJS.ErrnoException).code ?? (e instanceof Error ? e.message : String(e))}`;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
  }
}

/**
 * Infra: render `htmlPath` at every pinned viewport via image-pinned chromium,
 * returning the PNG paths + classification findings. Not unit-tested (needs chromium);
 * the live spike validates it. Layout metrics (scrollWidth/scrollHeight/textLen) are
 * measured via an injected-script + --dump-dom pass so the overflow/empty-DOM checks
 * actually fire in production; when the measure pass fails the round gets a `measure-failed:` finding.
 */
export function renderViewports(htmlPath: string, outDir: string, token = '', opts: { adopted?: boolean } = {}): ViewportRender[] {
  const adopted = opts.adopted === true;
  fs.mkdirSync(outDir, { recursive: true });
  const html = fs.readFileSync(htmlPath, 'utf-8');
  const results: ViewportRender[] = [];
  // Filenames are keyed by the artifact's reviewToken (Codex P2) so two overlapping
  // design_review calls for the same id write DISTINCT PNGs — an earlier response's
  // screenshotPaths can never point at a later artifact's pixels.
  const prefix = token ? `${token}-` : '';
  for (const vp of VIEWPORTS) {
    const pngPath = path.join(outDir, `${prefix}${vp.name}.png`);
    // Unlink any PNG from a PRIOR round first (Codex P2): if this chromium run times out
    // or crashes before writing, the existence check below must not pick up a stale
    // screenshot from an earlier artifact version (which the critic would then review as if
    // it were the current pixels).
    fs.rmSync(pngPath, { force: true });
    let exitOk = true;
    try {
      execFileSync(
        CHROMIUM,
        chromiumArgs({ width: vp.width, height: vp.height, adopted, screenshot: pngPath, url: `file://${htmlPath}` }),
        { stdio: 'ignore', timeout: 30_000, env: chromiumEnv(outDir) },
      );
    } catch {
      exitOk = false;
    }
    const pngBytes = fs.existsSync(pngPath) ? fs.statSync(pngPath).size : 0;
    const measured = measureDom(html, outDir, vp.name, vp.width, vp.height, adopted);
    const findings = classifyRender({
      viewport: vp.name, viewportWidth: vp.width, viewportHeight: vp.height, exitOk, pngBytes,
      ...(typeof measured === 'string' ? { measureError: measured } : { dom: measured }),
    });
    results.push({ viewport: vp.name, pngPath, findings });
  }
  return results;
}
