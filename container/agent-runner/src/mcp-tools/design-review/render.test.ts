import { describe, it, expect } from 'bun:test';
import { classifyRender, BLANK_MIN_BYTES, chromiumArgs, measureCopy, parseMeasurement } from './render.js';

const HEALTHY = { scrollWidth: 1440, scrollHeight: 2000, textLen: 500 };

describe('classifyRender — blank/overflow thresholds', () => {
  it('test_good_render_no_findings', () => {
    const f = classifyRender({ viewport: 'desktop', viewportWidth: 1440, viewportHeight: 900, exitOk: true, pngBytes: 50_000, dom: HEALTHY });
    expect(f).toHaveLength(0);
  });

  it('test_nonzero_exit_is_blank_high', () => {
    const f = classifyRender({ viewport: 'desktop', viewportWidth: 1440, viewportHeight: 900, exitOk: false, pngBytes: 50_000 });
    expect(f.find((x) => x.id === 'render-blank:desktop')?.severity).toBe('high');
  });

  it('test_tiny_png_is_blank', () => {
    const f = classifyRender({ viewport: 'mobile', viewportWidth: 390, viewportHeight: 844, exitOk: true, pngBytes: BLANK_MIN_BYTES - 1 });
    expect(f.some((x) => x.id === 'render-blank:mobile')).toBe(true);
  });

  it('test_empty_dom_is_blank', () => {
    // measured: no text and no content height beyond the viewport ⇒ empty render (Codex P1:
    // this branch is now reachable because renderViewports actually measures the DOM)
    const f = classifyRender({
      viewport: 'desktop', viewportWidth: 1440, viewportHeight: 900, exitOk: true, pngBytes: 9000,
      dom: { scrollWidth: 1440, scrollHeight: 900, textLen: 0 },
    });
    expect(f.some((x) => x.id === 'render-blank:desktop')).toBe(true);
  });

  it('test_content_present_not_blank', () => {
    // a tall page with text is NOT blank even though it is one solid background colour
    const f = classifyRender({
      viewport: 'desktop', viewportWidth: 1440, viewportHeight: 900, exitOk: true, pngBytes: 9000,
      dom: { scrollWidth: 1440, scrollHeight: 3200, textLen: 1200 },
    });
    expect(f.some((x) => x.id === 'render-blank:desktop')).toBe(false);
  });

  it('test_overflow_flagged', () => {
    const f = classifyRender({
      viewport: 'mobile', viewportWidth: 390, viewportHeight: 844, exitOk: true, pngBytes: 40_000,
      dom: { scrollWidth: 520, scrollHeight: 1200, textLen: 300 },
    });
    expect(f.find((x) => x.id === 'overflow:mobile')?.severity).toBe('high');
  });

  it('test_within_slack_no_overflow', () => {
    const f = classifyRender({
      viewport: 'desktop', viewportWidth: 1440, viewportHeight: 900, exitOk: true, pngBytes: 40_000,
      dom: { scrollWidth: 1441, scrollHeight: 2000, textLen: 300 },
    });
    expect(f.some((x) => x.id.startsWith('overflow:'))).toBe(false);
  });

  it('test_floored_viewport_no_false_overflow', () => {
    // Regression: headless chromium floored the 390 request to a wider layout (or used the
    // ~980 no-viewport-meta fallback). scrollWidth equals the ACTUAL layout width (clientWidth)
    // ⇒ NOT overflow, even though scrollWidth > the requested viewportWidth. Previously this
    // false-high'd on every page (a blank page tripped overflow:mobile too).
    const f = classifyRender({
      viewport: 'mobile', viewportWidth: 390, viewportHeight: 844, exitOk: true, pngBytes: 40_000,
      dom: { scrollWidth: 500, scrollHeight: 1200, textLen: 300, clientWidth: 500 },
    });
    expect(f.some((x) => x.id.startsWith('overflow:'))).toBe(false);
  });

  it('test_real_overflow_against_clientWidth', () => {
    // Content genuinely wider than the actual layout viewport ⇒ still flagged high.
    const f = classifyRender({
      viewport: 'mobile', viewportWidth: 390, viewportHeight: 844, exitOk: true, pngBytes: 40_000,
      dom: { scrollWidth: 700, scrollHeight: 1200, textLen: 300, clientWidth: 500 },
    });
    expect(f.find((x) => x.id === 'overflow:mobile')?.severity).toBe('high');
  });

  it('test_unmeasured_dom_is_a_loud_measure_failed_finding', () => {
    const f = classifyRender({
      viewport: 'desktop', viewportWidth: 1440, viewportHeight: 900, exitOk: true, pngBytes: 40_000,
      measureError: 'measure pass failed: ENOBUFS',
    });
    expect(f.some((x) => x.id.startsWith('overflow:'))).toBe(false);
    expect(f.some((x) => x.id.startsWith('render-blank:'))).toBe(false);
    const m = f.find((x) => x.id === 'measure-failed:desktop');
    expect(m?.severity).toBe('high');
    expect(m?.message).toContain('ENOBUFS');
  });
  it('test_measure_failure_reported_alongside_a_failed_screenshot', () => {
    const f = classifyRender({
      viewport: 'mobile', viewportWidth: 390, viewportHeight: 844, exitOk: false, pngBytes: 0, measureError: 'measure pass failed: ETIMEDOUT',
    });
    expect(f.map((x) => x.id).sort()).toEqual(['measure-failed:mobile', 'render-blank:mobile']);
  });
});

describe('chromium passes for adopted pages', () => {
  const RM = '--force-prefers-reduced-motion';
  it('test_adopted_screenshot_and_measure_passes_request_reduced_motion', () => {
    const shot = chromiumArgs({ width: 390, height: 844, adopted: true, screenshot: '/o/m.png', url: 'file:///a.html' });
    const dump = chromiumArgs({ width: 390, height: 844, adopted: true, url: 'file:///a.html' });
    expect(shot).toContain(RM);
    expect(shot).toContain('--screenshot=/o/m.png');
    expect(dump).toContain(RM);
    expect(dump).toContain('--dump-dom');
    expect(chromiumArgs({ width: 390, height: 844, adopted: false, url: 'file:///a.html' })).not.toContain(RM);
  });
  it('test_measure_copy_keeps_csp_only_for_adopted_pages', () => {
    const page = '<head><meta http-equiv="Content-Security-Policy" content="script-src \'self\'"></head><body>x</body>';
    expect(measureCopy(page, 'n1', true)).toContain('Content-Security-Policy');
    expect(measureCopy(page, 'n1', false)).not.toContain('Content-Security-Policy');
  });
  it('test_measurement_accepted_only_under_this_runs_nonce', () => {
    const spoof = '<title>__NC_DR__:1,1,1,1</title><p>__NC_DR__-other:2,2,2,2</p>';
    expect(parseMeasurement(spoof, 'abc')).toBe('measurement sentinel missing from the DOM dump');
    expect(parseMeasurement(spoof + '<title>__NC_DR__-abc:1440,3000,500,1440</title>', 'abc')).toEqual({
      scrollWidth: 1440, scrollHeight: 3000, textLen: 500, clientWidth: 1440,
    });
  });
});
