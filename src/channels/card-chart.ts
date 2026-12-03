import fs from 'node:fs';
import path from 'node:path';

import { renderAsync, Resvg, type RenderedImage } from '@resvg/resvg-js';
import type { ChartElement } from 'chat';

/** Discord's dark theme, which most of its clients use; the media gallery rounds the image's corners itself. */
const THEME = {
  background: '#2b2d31',
  text: '#dbdee1',
  muted: '#949ba4',
  grid: '#3f4147',
  axis: '#5c5f66',
};
const PALETTE = [
  '#5b9bf8',
  '#f5a623',
  '#3ba55c',
  '#ed4245',
  '#b57edc',
  '#2ec4b6',
  '#ff7ab6',
  '#c9a26b',
  '#8ea1ff',
  '#9ad65c',
  '#f78c40',
  '#a3a3a3',
];
const FONT = 'DejaVu Sans, sans-serif';
const WIDTH = 800;
const HEIGHT = 420;
/** The plot never gets shorter than this: a legend or labels that need more room make the image taller. */
const MIN_PLOT = 200;
const LEGEND_MAX_CHARS = 60;
const SCALE = 2;
const PAD = 24;
const TITLE_SIZE = 18;
const LABEL_SIZE = 13;
const LABEL_MAX_CHARS = 24;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Wider than DejaVu Sans draws each class of character, so a label measured here always fits where it is placed. */
function textWidth(text: string, size: number, bold = false): number {
  let em = 0;
  for (const ch of text) {
    if (/[0-9]/.test(ch)) em += 0.64;
    else if (/[MWmw@%]/.test(ch)) em += 1.02;
    else if (/[A-Z]/.test(ch)) em += 0.74;
    else if (/[a-z]/.test(ch)) em += 0.62;
    else if (ch === ' ') em += 0.33;
    else if (/[.,:;'|!il]/.test(ch)) em += 0.36;
    else if (ch.codePointAt(0)! > 0x2e80) em += 1.05;
    else em += 0.7;
  }
  return em * size * (bold ? 1.12 : 1);
}

/** Cut from the middle, so labels that differ only at their start or end still read apart. */
function fit(text: string, max = LABEL_MAX_CHARS): string {
  const points = Array.from(text);
  if (points.length <= max) return text;
  const head = Math.ceil((max - 1) / 2);
  return `${points.slice(0, head).join('').trimEnd()}…${points
    .slice(points.length - (max - 1 - head))
    .join('')
    .trimStart()}`;
}

/** Labels cut no shorter than keeps those that differ apart, up to twice the usual length, so none read the same. */
function fitApart(labels: string[], max: number): string[] {
  const distinct = new Set(labels).size;
  const longest = Math.max(0, ...labels.map((l) => Array.from(l).length));
  for (let m = max; m < Math.min(longest, max * 2); m++) {
    const cut = labels.map((l) => fit(l, m));
    if (new Set(cut).size === distinct) return cut;
  }
  return labels.map((l) => fit(l, max * 2));
}

const finite = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function niceStep(raw: number): number {
  const exp = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / exp;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * exp;
}

const MAX_TICKS = 12;

/**
 * Ticks that enclose every value, so the top and bottom ticks sit on or beyond the data. Values too close to tell
 * apart in floating point are drawn as one level, whose step could never advance a loop.
 */
function ticks(min: number, max: number, fromZero: boolean): number[] {
  let lo = fromZero ? Math.min(0, min) : min;
  let hi = fromZero ? Math.max(0, max) : max;
  // Values a step cannot split, too close or too small for a float to divide by four, are drawn as one level.
  const divisible = hi - lo > Math.max(Math.abs(lo), Math.abs(hi)) * 1e-12 && niceStep((hi - lo) / 4) > 0;
  if (!divisible) {
    const pad = Math.abs(hi) >= 1e-300 ? Math.abs(hi) * 0.1 : 1;
    lo = fromZero && lo >= 0 ? lo : lo - pad;
    hi += pad;
  }
  const step = niceStep((hi - lo) / 4);
  const start = Math.floor(lo / step) * step;
  const count = Math.min(MAX_TICKS, Math.max(1, Math.round((Math.ceil(hi / step) * step - start) / step)));
  return Array.from({ length: count + 1 }, (_, i) => Number((start + i * step).toPrecision(15)));
}

/**
 * One unit for the whole axis: k, M or B while every tick reads exactly in two decimals or fewer of it and the largest
 * is under 10,000 of it, else the full number with as many decimals as the step needs. Every label is its tick's exact
 * value, so no label claims a step the grid does not have.
 */
function tickFormat(ticks: number[]): (value: number) => string {
  const step = ticks.length > 1 ? ticks[1]! - ticks[0]! : 1;
  const top = Math.max(...ticks.map(Math.abs));
  // A tick shown in `places` decimals of the unit `d` reads back as itself.
  const exactIn = (d: number, places: number) =>
    ticks.every((t) => Math.abs(Number((t / d).toFixed(places)) * d - t) <= Math.abs(step) * 1e-9);
  const units: Array<[number, string, number]> = [
    [1e9, 'B', 1e9],
    [1e6, 'M', 1e6],
    [1e3, 'k', 1e4],
  ];
  const [div, unit] = units.find(([d, , from]) => top >= from && top / d < 1e4 && exactIn(d, 2)) ?? [1, ''];
  let decimals = 0;
  while (decimals <= 6 && !exactIn(div, decimals)) decimals++;
  // A step that needs more than six decimals, or a number past a trillion with no unit, reads in scientific notation,
  // with the fewest digits that give every tick its exact value.
  if (decimals > 6 || (div === 1 && top >= 1e13)) {
    for (let digits = 2; ; digits++) {
      const format = (value: number) => (value === 0 ? '0' : value.toPrecision(digits));
      const exact = ticks.every((t) => Math.abs(Number(format(t)) - t) <= Math.abs(step) * 1e-6);
      if (digits >= 17 || (exact && new Set(ticks.map(format)).size === ticks.length)) return format;
    }
  }
  const fixed = div === 1 ? decimals : 0;
  return (value) =>
    value === 0 && unit
      ? '0'
      : `${(value / div).toLocaleString('en-US', { minimumFractionDigits: fixed, maximumFractionDigits: decimals })}${unit}`;
}

function text(
  x: number,
  y: number,
  content: string,
  opts: { size?: number; fill?: string; anchor?: string; bold?: boolean; rotate?: number } = {},
): string {
  const size = opts.size ?? LABEL_SIZE;
  const transform = opts.rotate ? ` transform="rotate(${opts.rotate} ${x} ${y})"` : '';
  return `<text x="${x}" y="${y}" font-size="${size}" font-family="${FONT}" fill="${opts.fill ?? THEME.muted}" text-anchor="${opts.anchor ?? 'start'}"${opts.bold ? ' font-weight="bold"' : ''}${transform}>${esc(content)}</text>`;
}

/** Legend entries laid out in rows from the left; returns the markup and the height it takes. */
function legend(names: string[], top: number, maxWidth: number): { svg: string; height: number; fits: boolean } {
  const parts: string[] = [];
  let x = PAD;
  let y = top;
  const row = LABEL_SIZE + 10;
  let fits = true;
  for (const [i, name] of names.entries()) {
    const width = 18 + textWidth(name, LABEL_SIZE) + 18;
    if (width - 18 > maxWidth) fits = false;
    if (x > PAD && x + width > PAD + maxWidth) {
      x = PAD;
      y += row;
    }
    parts.push(`<rect x="${x}" y="${y + 2}" width="12" height="12" rx="3" fill="${PALETTE[i % PALETTE.length]}"/>`);
    parts.push(text(x + 18, y + 12, name, { fill: THEME.text }));
    x += width;
  }
  return { svg: parts.join(''), height: y - top + row, fits };
}

/** The smallest donut, in SVG pixels of radius, that still reads beside its legend. */
const MIN_PIE_RADIUS = 60;

function pieSvg(segments: Array<{ label: string; value: number }>, top: number): { svg: string; fits: boolean } {
  const total = segments.reduce((sum, s) => sum + s.value, 0) || 1;
  const names = fitApart(
    segments.map((s) => s.label),
    LABEL_MAX_CHARS,
  );
  const labels = segments.map((s, i) => `${names[i]}  ${((s.value / total) * 100).toFixed(1)}%`);
  const legendWidth = Math.max(...labels.map((l) => 18 + textWidth(l, LABEL_SIZE)));
  const radius = Math.min((HEIGHT - top - PAD) / 2, (WIDTH - 3 * PAD - legendWidth) / 2);
  const cx = (WIDTH - (2 * radius + 2 * PAD + legendWidth)) / 2 + radius;
  const cy = top + (HEIGHT - top - PAD) / 2;
  const parts: string[] = [];
  let angle = -Math.PI / 2;
  for (const [i, s] of segments.entries()) {
    const sweep = (s.value / total) * Math.PI * 2;
    const color = PALETTE[i % PALETTE.length];
    if (sweep >= Math.PI * 2 - 1e-9) {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${radius}" fill="${color}"/>`);
    } else {
      const end = angle + sweep;
      const [x1, y1] = [cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)];
      const [x2, y2] = [cx + radius * Math.cos(end), cy + radius * Math.sin(end)];
      parts.push(
        `<path d="M${cx},${cy} L${x1},${y1} A${radius},${radius} 0 ${sweep > Math.PI ? 1 : 0} 1 ${x2},${y2} Z" fill="${color}" stroke="${THEME.background}" stroke-width="2"/>`,
      );
    }
    angle += sweep;
  }
  parts.push(`<circle cx="${cx}" cy="${cy}" r="${radius * 0.55}" fill="${THEME.background}"/>`);
  const legendX = cx + radius + 2 * PAD;
  const rowHeight = LABEL_SIZE + 10;
  const legendTop = cy - (segments.length * rowHeight) / 2;
  for (const [i, label] of labels.entries()) {
    const y = legendTop + i * rowHeight;
    parts.push(
      `<rect x="${legendX}" y="${y + 2}" width="12" height="12" rx="3" fill="${PALETTE[i % PALETTE.length]}"/>`,
    );
    parts.push(text(legendX + 18, y + 12, label, { fill: THEME.text }));
  }
  return { svg: parts.join(''), fits: radius >= MIN_PIE_RADIUS };
}

/**
 * The chart as an SVG on a transparent canvas, every label placed from its measured width so none is cut at an edge.
 * Bars and areas start at zero; a line chart's axis spans its data, so a trend that never nears zero still shows.
 */
export function chartSvg(element: ChartElement): string {
  return drawChart(element).svg;
}

/** The chart's SVG, with what decides whether it reads: its narrowest bar and whether its legend fits. */
function drawChart(element: ChartElement): { svg: string; barWidth: number; legible: boolean; height: number } {
  let barWidth = Infinity;
  let legible = true;
  const parts: string[] = [];
  let top = PAD;
  if (element.title) {
    parts.push(text(PAD, top + TITLE_SIZE, fit(element.title, 60), { size: TITLE_SIZE, fill: THEME.text, bold: true }));
    top += TITLE_SIZE + 14;
  }
  const { chart } = element;
  if (chart.type === 'pie') {
    const pie = pieSvg(chart.segments, top);
    parts.push(pie.svg);
    return { svg: wrap(parts), barWidth, legible: pie.fits, height: HEIGHT };
  }

  // Even one series is named: its name often carries the unit, which the axis does not show.
  if (chart.series.length > 0) {
    const l = legend(
      fitApart(
        chart.series.map((s) => s.name),
        LEGEND_MAX_CHARS,
      ),
      top,
      WIDTH - 2 * PAD,
    );
    parts.push(l.svg);
    legible = l.fits;
    top += l.height + 6;
  }

  const values = chart.series.flatMap((s) => s.data.map((d) => finite(d.value)));
  if (!values.length) values.push(0);
  const yTicks = ticks(Math.min(...values), Math.max(...values), chart.type !== 'line');
  const tickLabels = yTicks.map(tickFormat(yTicks));
  const categories = fitApart(chart.categories, LABEL_MAX_CHARS);
  const n = Math.max(categories.length, 1);

  const yLabelRoom = chart.yLabel ? LABEL_SIZE + 10 : 0;
  const tickRoom = Math.max(...tickLabels.map((t) => textWidth(t, LABEL_SIZE))) + 10;
  const labelWidths = categories.map((c) => textWidth(c, LABEL_SIZE));
  const maxLabel = Math.max(0, ...labelWidths);
  const bar = chart.type === 'bar';

  // First pass at the plot's width decides whether the category labels must slant to fit their slots.
  let left = PAD + yLabelRoom + tickRoom;
  let right = WIDTH - PAD;
  const slotOf = (l: number, r: number) => (bar ? (r - l) / n : n > 1 ? (r - l) / (n - 1) : r - l);
  const slant = maxLabel > slotOf(left, right) - 8;
  const cos = Math.cos(Math.PI / 6);
  const sin = Math.sin(Math.PI / 6);
  const xAt = (i: number) =>
    bar ? left + slotOf(left, right) * (i + 0.5) : n > 1 ? left + slotOf(left, right) * i : (left + right) / 2;
  if (slant) {
    // A slanted label ends at its tick and reaches left by its width; the first one must stay on the canvas.
    const reach = (labelWidths[0] ?? 0) * cos;
    const firstOffset = bar ? slotOf(left, right) / 2 : 0;
    if (left + firstOffset - reach < PAD) left = PAD + reach - firstOffset;
  } else {
    // An upright label is centred on its tick; the first and last must not cross the canvas edge.
    const firstOffset = bar ? slotOf(left, right) / 2 : 0;
    if (left + firstOffset - (labelWidths[0] ?? 0) / 2 < PAD) left = PAD + (labelWidths[0] ?? 0) / 2 - firstOffset;
    const lastHalf = (labelWidths[n - 1] ?? 0) / 2;
    if (!bar && right + lastHalf > WIDTH - PAD) right = WIDTH - PAD - lastHalf;
  }
  const xLabelRoom = chart.xLabel ? LABEL_SIZE + 12 : 0;
  const categoryRoom = slant ? maxLabel * sin + LABEL_SIZE * cos + 12 : LABEL_SIZE + 12;
  // Half a label's height above the top tick keeps its label on the canvas.
  const plotTop = top + LABEL_SIZE / 2 + 2;
  const height = Math.max(HEIGHT, Math.ceil(plotTop + MIN_PLOT + categoryRoom + xLabelRoom + PAD));
  const bottom = height - PAD - xLabelRoom - categoryRoom;
  const lo = yTicks[0]!;
  const hi = yTicks[yTicks.length - 1]!;
  const yAt = (v: number) => bottom - ((v - lo) / (hi - lo)) * (bottom - plotTop);

  for (const [i, v] of yTicks.entries()) {
    const y = yAt(v);
    parts.push(
      `<line x1="${left}" y1="${y}" x2="${right}" y2="${y}" stroke="${v === 0 ? THEME.axis : THEME.grid}" stroke-width="1"/>`,
    );
    parts.push(text(left - 8, y + LABEL_SIZE * 0.35, tickLabels[i]!, { anchor: 'end' }));
  }
  // Slanted labels lie a slot's width times sin(30°) apart; under a line's height, only every few is labelled.
  const every = slant ? Math.max(1, Math.ceil((LABEL_SIZE + 2) / (slotOf(left, right) * sin))) : 1;
  for (const [i, c] of categories.entries()) {
    if (i % every !== 0) continue;
    const x = xAt(i);
    if (slant) parts.push(text(x, bottom + 16, c, { anchor: 'end', rotate: -30 }));
    else parts.push(text(x, bottom + 8 + LABEL_SIZE, c, { anchor: 'middle' }));
  }
  if (chart.xLabel)
    parts.push(text((left + right) / 2, height - PAD, fit(chart.xLabel, 50), { anchor: 'middle', fill: THEME.text }));
  if (chart.yLabel) {
    const cy = (plotTop + bottom) / 2;
    parts.push(text(PAD + LABEL_SIZE, cy, fit(chart.yLabel, 40), { anchor: 'middle', fill: THEME.text, rotate: -90 }));
  }

  // Positional: a chart may repeat a category, and the spec gives each series one value per category in order.
  const valueAt = (series: (typeof chart.series)[number], i: number) => finite(series.data[i]?.value);
  if (bar) {
    const slot = slotOf(left, right);
    const group = slot * BAR_GROUP;
    const width = group / chart.series.length;
    barWidth = width;
    const zero = yAt(Math.max(lo, Math.min(hi, 0)));
    for (const [s, series] of chart.series.entries()) {
      for (const i of chart.categories.keys()) {
        const v = valueAt(series, i);
        const x = xAt(i) - group / 2 + s * width;
        const y = Math.min(zero, yAt(v));
        const h = Math.abs(yAt(v) - zero);
        parts.push(
          `<rect x="${x + 1}" y="${y}" width="${Math.max(1, width - 2)}" height="${h}" rx="2" fill="${PALETTE[s % PALETTE.length]}"/>`,
        );
      }
    }
  } else {
    const lines = chart.series.map((series) =>
      chart.categories.map((_, i) => [xAt(i), yAt(valueAt(series, i))] as const),
    );
    // Every fill goes under every line, so no area hides another series' line.
    if (chart.type === 'area') {
      const base = yAt(Math.max(lo, Math.min(hi, 0)));
      for (const [s, points] of lines.entries()) {
        const path = points.map(([x, y]) => `${x},${y}`).join(' ');
        parts.push(
          `<polygon points="${points[0]![0]},${base} ${path} ${points[points.length - 1]![0]},${base}" fill="${PALETTE[s % PALETTE.length]}" fill-opacity="0.16"/>`,
        );
      }
    }
    for (const [s, points] of lines.entries()) {
      const color = PALETTE[s % PALETTE.length];
      const path = points.map(([x, y]) => `${x},${y}`).join(' ');
      parts.push(
        `<polyline points="${path}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>`,
      );
      if (points.length <= 31)
        for (const [x, y] of points) parts.push(`<circle cx="${x}" cy="${y}" r="3" fill="${color}"/>`);
    }
  }
  return { svg: wrap(parts, height), barWidth, legible, height };
}

function wrap(parts: string[], height = HEIGHT): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}">${parts.join('')}</svg>`;
}

/** Where Debian and Ubuntu, Fedora, Arch and Alpine install DejaVu Sans; the first that holds it is used. */
const FONT_DIRS = [
  '/usr/share/fonts/truetype/dejavu',
  '/usr/share/fonts/dejavu-sans-fonts',
  '/usr/share/fonts/TTF',
  '/usr/share/fonts/dejavu',
];
let fontFiles: string[] | null | undefined;

/**
 * Two font files, found once. resvg's system font scan reads every font on the host for each render, so it is never
 * used; resvg 2.6 takes fonts only as files, so these two are read per render, off the event loop.
 */
function chartFonts(): { loadSystemFonts: false; fontFiles: string[]; defaultFontFamily: string } | null {
  if (fontFiles === undefined) {
    const dir = FONT_DIRS.find((d) => fs.existsSync(path.join(d, 'DejaVuSans.ttf')));
    fontFiles = dir
      ? ['DejaVuSans.ttf', 'DejaVuSans-Bold.ttf'].map((f) => path.join(dir, f)).filter((f) => fs.existsSync(f))
      : null;
  }
  return fontFiles ? { loadSystemFonts: false, fontFiles, defaultFontFamily: 'DejaVu Sans' } : null;
}

/** The chart drawn at twice its size on Discord's dark background, on resvg's thread pool rather than the event loop. */
export async function renderChartSvg(svg: string): Promise<RenderedImage> {
  const font = chartFonts();
  if (!font) throw new Error('no font to label a chart image; install DejaVu Sans');
  return renderAsync(svg, { background: THEME.background, fitTo: { mode: 'width', value: WIDTH * SCALE }, font });
}

export async function chartPng(element: ChartElement): Promise<Buffer> {
  return (await renderChartSvg(chartSvg(element))).asPng();
}

const MAX_CHECKED_GLYPHS = 64;
/** The most series, or pie segments, a legend fits beside the plot. */
const MAX_IMAGE_SERIES = 12;
/** The most categories an image draws; past it, labels thin to nothing and the drawing work grows on the host. */
const MAX_IMAGE_POINTS = 120;
/** The most text, in UTF-16 units, an image's title, labels and series names hold together. */
const MAX_IMAGE_TEXT = 4000;
/** A bar's slot, its 2px gap included: a bar under 3px wide does not read. */
const MIN_BAR_WIDTH = 5;
const BAR_GROUP = 0.72;

/**
 * Whether the chart can be drawn as an image whose every mark and label reads. Each character its text draws must be
 * in the host font: resvg draws one the font lacks as the font's empty box, so a label would show as boxes. A
 * character is missing when it draws exactly as a private-use one no font has.
 */
export function chartDrawable(element: ChartElement): boolean {
  const { chart } = element;
  // Counts first: they cost nothing, and they bound the layout, shaping and measuring below, which run on the host.
  if (chart.type === 'pie' ? chart.segments.length > MAX_IMAGE_SERIES : chart.series.length > MAX_IMAGE_SERIES)
    return false;
  if (chart.type !== 'pie' && chart.categories.length > MAX_IMAGE_POINTS) return false;
  // Then the text, summed without copying: every step below reads labels, so it is bounded by this.
  const lengths = [
    element.title,
    ...(chart.type === 'pie'
      ? chart.segments.map((s) => s.label)
      : [chart.xLabel ?? '', chart.yLabel ?? '', ...chart.categories, ...chart.series.map((s) => s.name)]),
  ];
  if (lengths.reduce((sum, t) => sum + t.length, 0) > MAX_IMAGE_TEXT) return false;
  const font = chartFonts();
  if (!font) return false;
  // Labels a cut would make the same leave the reader guessing which is which.
  const apart = (labels: string[], max: number) => new Set(fitApart(labels, max)).size === new Set(labels).size;
  if (
    chart.type === 'pie'
      ? !apart(
          chart.segments.map((s) => s.label),
          LABEL_MAX_CHARS,
        )
      : !apart(chart.categories, LABEL_MAX_CHARS) ||
        !apart(
          chart.series.map((s) => s.name),
          LEGEND_MAX_CHARS,
        )
  )
    return false;
  // Each bar needs room of its own, measured in the layout the chart is drawn with, or later series paint over
  // earlier ones.
  // Shares of a total a float cannot hold, or a scale it cannot span, would draw nothing true.
  if (chart.type === 'pie' && !Number.isFinite(chart.segments.reduce((sum, s) => sum + s.value, 0))) return false;
  const drawn = drawChart(element);
  if (/NaN|Infinity/.test(drawn.svg)) return false;
  if (!drawn.legible || (chart.type === 'bar' && drawn.barWidth < MIN_BAR_WIDTH)) return false;
  // The layout places labels by estimated widths; resvg measures what it really draws, off-canvas parts included.
  const extent = new Resvg(drawn.svg, { font }).getBBox();
  if (
    !extent ||
    extent.x < 0 ||
    extent.y < 0 ||
    extent.x + extent.width > WIDTH ||
    extent.y + extent.height > drawn.height
  )
    return false;
  const texts = [
    element.title,
    ...(chart.type === 'pie'
      ? chart.segments.map((s) => s.label)
      : [chart.xLabel ?? '', chart.yLabel ?? '', ...chart.categories, ...chart.series.map((s) => s.name)]),
  ];
  // DejaVu Sans covers every printable ASCII character; only the rest need a look.
  const chars = [...new Set(Array.from(texts.join('')).filter((ch) => ch.codePointAt(0)! > 0x7e && ch.trim()))];
  if (!chars.length) return true;
  // Past this many, the check costs more than the chart is worth; the chart goes out as text.
  if (chars.length > MAX_CHECKED_GLYPHS) return false;
  const missing = String.fromCodePoint(0x10fffd);
  const row = 24;
  const cells = [missing, ...chars];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="${cells.length * row}">${cells
    .map((ch, i) => `<text x="4" y="${i * row + 18}" font-size="16" font-family="${FONT}">${esc(ch)}</text>`)
    .join('')}</svg>`;
  const image = new Resvg(svg, { font }).render();
  const pixels = image.pixels;
  const band = (i: number) => pixels.subarray(i * row * image.width * 4, (i + 1) * row * image.width * 4);
  const box = band(0);
  return chars.every((_, i) => !band(i + 1).equals(box));
}

let fontsFound: boolean | undefined;

/** resvg draws no text when no font resolves, and says nothing; a chart with no labels would mislead. */
export function chartFontsAvailable(): boolean {
  const font = chartFonts();
  fontsFound ??= !!font && new Resvg(wrap([text(PAD, PAD + LABEL_SIZE, '0')]), { font }).getBBox() !== undefined;
  return fontsFound;
}
