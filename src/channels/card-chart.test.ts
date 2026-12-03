import { Resvg } from '@resvg/resvg-js';
import type { ChartElement } from 'chat';
import { describe, expect, it } from 'vitest';

import { chartFontsAvailable, chartDrawable, chartSvg, renderChartSvg } from './card-chart.js';

const BACKGROUND = [0x2b, 0x2d, 0x31];
const series = (name: string, categories: string[], values: number[]) => ({
  name,
  data: categories.map((label, i) => ({ label, value: values[i]! })),
});
const days = ['First day of the week', 'Day 2', 'Day 3', 'Day 4', 'Day 5', 'Day 6', 'Last day of the week'];
const regions = ['North America East', 'Europe Middle East Africa', 'Asia Pacific', 'Latin America', 'Oceania'];

const charts: Array<[string, ChartElement]> = [
  [
    'an untitled one-series line, whose top tick sits at the top of the image',
    {
      type: 'chart',
      title: '',
      chart: {
        type: 'line',
        categories: ['Q1', 'Q2', 'Q3', 'Q4 2026'],
        series: [series('Orders', ['Q1', 'Q2', 'Q3', 'Q4 2026'], [96, 98, 99, 100])],
      },
    },
  ],
  [
    'a two-series line whose first and last categories are long',
    {
      type: 'chart',
      title: 'Daily trial signups',
      chart: {
        type: 'line',
        categories: days,
        series: [
          series('This week', days, [212, 198, 231, 205, 176, 121, 141]),
          series('Last week', days, [188, 190, 197, 184, 170, 118, 124]),
        ],
        xLabel: 'Day',
      },
    },
  ],
  [
    'a grouped bar with slanted region names, negative values and billions',
    {
      type: 'chart',
      title: 'Revenue by region, a title long enough to need cutting at the edge of the image',
      chart: {
        type: 'bar',
        categories: regions,
        series: [
          series('2025', regions, [1_250_000_000, 980_000_000, -120_000_000, 410_000_000, 220_000_000]),
          series('2026', regions, [1_420_000_000, 1_010_000_000, 330_000_000, 450_000_000, 260_000_000]),
        ],
        xLabel: 'Region',
        yLabel: 'USD',
      },
    },
  ],
  [
    'an area of fractions with a yLabel and many series',
    {
      type: 'chart',
      title: 'Error rate',
      chart: {
        type: 'area',
        categories: ['00:00', '06:00', '12:00', '18:00'],
        series: Array.from({ length: 12 }, (_, s) =>
          series(`service-${s}-with-a-long-name`, ['00:00', '06:00', '12:00', '18:00'], [0.01 * s, 0.02, 0.015, 0.03]),
        ),
        yLabel: 'Share of requests',
      },
    },
  ],
  [
    'a line over 60 days, whose labels cannot all fit',
    {
      type: 'chart',
      title: 'Daily orders',
      chart: {
        type: 'line',
        categories: Array.from({ length: 60 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`),
        series: [
          series(
            'Orders',
            Array.from({ length: 60 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`),
            Array.from({ length: 60 }, (_, i) => 100 + ((i * 37) % 23)),
          ),
        ],
      },
    },
  ],
  [
    'a pie of 12 segments, the most a card may hold',
    {
      type: 'chart',
      title: 'Share by channel',
      chart: {
        type: 'pie',
        segments: Array.from({ length: 12 }, (_, i) => ({ label: `Channel number ${i + 1}`, value: i + 1 })),
      },
    },
  ],
  [
    'a pie with long segment labels',
    {
      type: 'chart',
      title: 'Traffic share',
      chart: {
        type: 'pie',
        segments: [
          { label: 'Organic search from every engine', value: 42 },
          { label: 'Paid', value: 23 },
          { label: 'Email', value: 18 },
          { label: 'Direct', value: 17 },
        ],
      },
    },
  ],
];

function inkOutsideBackground(pixels: Buffer, width: number, height: number, inset = 0): number {
  let ink = 0;
  for (let y = inset; y < height - inset; y++)
    for (let x = inset; x < width - inset; x++) {
      const i = (y * width + x) * 4;
      if (BACKGROUND.some((v, c) => Math.abs(pixels[i + c]! - v) > 2)) ink++;
    }
  return ink;
}

describe('Discord chart images', () => {
  it('finds a font on this host, without which every label would be missing', () => {
    expect(chartFontsAvailable()).toBe(true);
  });

  it('labels with the host font it found once, never the system font scan', async () => {
    // A system scan would draw this family with its own font; without one, resvg falls back to the DejaVu it was given.
    const label = (family: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="40"><text x="10" y="28" font-size="20" font-family="${family}" fill="#fff">Revenue 1,284</text></svg>`;
    const system = new Resvg(label('Nimbus Sans'), { font: { loadSystemFonts: true } }).render().pixels;
    const dejavu = (await renderChartSvg(label('DejaVu Sans'))).pixels;
    expect(system.equals((await renderChartSvg(label('DejaVu Sans'))).pixels)).toBe(false);
    expect((await renderChartSvg(label('Nimbus Sans'))).pixels.equals(dejavu)).toBe(true);
  });

  it.each(charts)('keeps every mark of %s inside the image, clear of its edges', async (_name, element) => {
    const svg = chartSvg(element);
    // resvg measures what it draws, including what falls off the canvas, so a label drawn wholly outside counts too.
    const drawn = new Resvg(svg, { font: { loadSystemFonts: true, defaultFontFamily: 'DejaVu Sans' } }).getBBox()!;
    expect(drawn.x).toBeGreaterThanOrEqual(4);
    expect(drawn.y).toBeGreaterThanOrEqual(4);
    const image = await renderChartSvg(svg);
    const { width, height } = image;
    expect(width).toBe(1600);
    expect(height).toBeGreaterThanOrEqual(840);
    expect(drawn.x + drawn.width).toBeLessThanOrEqual(796);
    expect(drawn.y + drawn.height).toBeLessThanOrEqual(height / 2 - 4);
    const pixels = image.pixels;
    const all = inkOutsideBackground(pixels, width, height);
    const inner = inkOutsideBackground(pixels, width, height, 8);
    expect(all).toBeGreaterThan(0);
    expect(all - inner).toBe(0);
  });

  it.each(charts)('draws the labels of %s, not just its marks', async (_name, element) => {
    const svg = chartSvg(element);
    const ink = async (s: string) => {
      const image = await renderChartSvg(s);
      return inkOutsideBackground(image.pixels, image.width, image.height);
    };
    expect((await ink(svg)) - (await ink(svg.replace(/<text[^>]*>[^<]*<\/text>/g, '')))).toBeGreaterThan(2000);
  });
});

describe('Discord chart glyphs', () => {
  const named = (name: string): ChartElement => ({
    type: 'chart',
    title: 'Sales',
    chart: { type: 'bar', categories: ['Q1'], series: [series(name, ['Q1'], [1])] },
  });

  it.each([
    ['plain ASCII', 'Revenue (USD)', true],
    ['accented Latin', 'Größe – Café', true],
    ['Japanese, which DejaVu Sans lacks', '東京', false],
    [
      'more distinct non-ASCII characters than are worth checking',
      Array.from({ length: 65 }, (_, i) => String.fromCodePoint(0x100 + i)).join(''),
      false,
    ],
  ])('knows whether the host font draws %s', (_name, label, covered) => {
    expect(chartDrawable(named(label))).toBe(covered);
  });
});

describe('Discord chart labels', () => {
  it('keeps pie labels apart that a cut to the usual length would make the same', () => {
    const svg = chartSvg({
      type: 'chart',
      title: 'Share',
      chart: {
        type: 'pie',
        segments: [
          { label: 'model-run/region-east/finished.csv', value: 9 },
          { label: 'model-run/region-west/finished.csv', value: 1 },
        ],
      },
    });
    const labels = [...svg.matchAll(/>(model-run[^<]*)</g)].map((m) => m[1]);
    expect(labels).toHaveLength(2);
    expect(new Set(labels).size).toBe(2);
  });
});

describe('Discord charts drawn as text', () => {
  it('sends to the text table a pie whose labels differ only where any cut would fall', () => {
    const path = (region: string) => `model-run/${'a'.repeat(30)}/${region}/${'b'.repeat(30)}/finished.csv`;
    expect(
      chartDrawable({
        type: 'chart',
        title: 'Share',
        chart: {
          type: 'pie',
          segments: [
            { label: path('East'), value: 1 },
            { label: path('West'), value: 1 },
          ],
        },
      }),
    ).toBe(false);
  });
});

describe('Discord chart legends', () => {
  it('sends to the text table a chart whose legend entries are wider than the image', () => {
    // The names differ only at character 50 of 130, so only a cut long enough to be wider than the image keeps them apart.
    const name = (end: string) => `${'a'.repeat(49)}${end}${'b'.repeat(80)}`;
    expect(
      chartDrawable({
        type: 'chart',
        title: 'Revenue',
        chart: {
          type: 'line',
          categories: ['Q1', 'Q2'],
          series: [series(name('X'), ['Q1', 'Q2'], [1, 2]), series(name('Y'), ['Q1', 'Q2'], [1, 3])],
        },
      }),
    ).toBe(false);
  });
});

describe('Discord chart measured extent', () => {
  it('sends to the text table a chart whose real glyphs run past the image, whatever the width estimate said', () => {
    const names = ['W'.repeat(59) + '!', 'W'.repeat(59) + '.'];
    expect(
      chartDrawable({
        type: 'chart',
        title: 'Wide',
        chart: { type: 'line', categories: ['Q1', 'Q2'], series: names.map((n) => series(n, ['Q1', 'Q2'], [1, 2])) },
      }),
    ).toBe(false);
  });
});

describe('Discord charts a float cannot draw', () => {
  it.each([
    [
      'a pie whose total overflows',
      {
        type: 'pie' as const,
        segments: [
          { label: 'a', value: 1e308 },
          { label: 'b', value: 1e308 },
        ],
      },
    ],
    [
      'a line whose scale overflows',
      { type: 'line' as const, categories: ['a', 'b'], series: [series('n', ['a', 'b'], [-1.7e308, 1.7e308])] },
    ],
  ])('sends to the text table %s', (_name, chart) => {
    expect(chartDrawable({ type: 'chart', title: 'Huge', chart })).toBe(false);
  });
});

describe('Discord chart counts', () => {
  it('turns down a chart of a hundred thousand points on its count, before drawing anything', () => {
    const categories = Array.from({ length: 100_000 }, (_, i) => `p${i}`);
    const started = performance.now();
    expect(
      chartDrawable({
        type: 'chart',
        title: 'Many',
        chart: {
          type: 'line',
          categories,
          series: [
            series(
              'n',
              categories,
              categories.map((_, i) => i),
            ),
          ],
        },
      }),
    ).toBe(false);
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe('Discord chart text bound', () => {
  it('turns down a chart with a 1 MB label on its text length, before reading the label', () => {
    const categories = ['x'.repeat(1_000_000)];
    const started = performance.now();
    expect(
      chartDrawable({
        type: 'chart',
        title: 'Big',
        chart: { type: 'bar', categories, series: [series('n', categories, [1])] },
      }),
    ).toBe(false);
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe('Discord chart room', () => {
  it.each([
    [12, 5, 1, true],
    [72, 12, 1, false],
    [41, 4, 1e60, false],
  ])(
    'draws %i categories of %i bars up to %d as an image only while each bar has room',
    (n, seriesCount, top, drawable) => {
      const categories = Array.from({ length: n }, (_, i) => `c${i}`);
      const element: ChartElement = {
        type: 'chart',
        title: 'Bars',
        chart: {
          type: 'bar',
          categories,
          series: Array.from({ length: seriesCount }, (_, s) =>
            series(
              `s${s}`,
              categories,
              categories.map(() => (s + 1) * top),
            ),
          ),
        },
      };
      expect(chartDrawable(element)).toBe(drawable);
    },
  );
});

describe('Discord chart scales', () => {
  it('grows the image rather than squeezing the plot under a tall legend and long labels, so up still reads as up', () => {
    const categories = Array.from({ length: 20 }, (_, i) => `Region with a long name ${i}`);
    const svg = chartSvg({
      type: 'chart',
      title: 'Revenue',
      chart: {
        type: 'line',
        categories,
        xLabel: 'Region',
        series: Array.from({ length: 12 }, (_, s) =>
          series(
            `North America net revenue series ${s} (forecast)`,
            categories,
            categories.map((_, i) => i + s),
          ),
        ),
      },
    });
    const ys = [...svg.matchAll(/<polyline points="([^"]+)"/g)][0]![1]!.split(' ').map((p) => Number(p.split(',')[1]));
    expect(ys[0]).toBeGreaterThan(ys[ys.length - 1]!);
    expect(ys[0]! - ys[ys.length - 1]!).toBeGreaterThan(100);
  });

  it('keeps category labels apart that differ only past the length a label is cut to', () => {
    const categories = ['Region with a long name 1', 'Region with a long name 2'];
    const svg = chartSvg({
      type: 'chart',
      title: '',
      chart: { type: 'bar', categories, series: [series('n', categories, [1, 2])] },
    });
    const labels = [...svg.matchAll(/<text [^>]*text-anchor="(?:middle|end)"[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
    expect(labels.filter((l) => l!.startsWith('Region'))).toEqual([
      'Region with…long name 1',
      'Region with…long name 2',
    ]);
  });

  it('names a lone series, whose name often carries the unit', () => {
    const steps = ['Cart', 'Paid'];
    const svg = chartSvg({
      type: 'chart',
      title: 'Checkout funnel',
      chart: { type: 'line', categories: steps, series: [series('Conversion rate (%)', steps, [4, 6])] },
    });
    expect(svg).toContain('>Conversion rate (%)<');
  });

  it('keeps series names apart in the legend that differ only at their end', () => {
    const svg = chartSvg({
      type: 'chart',
      title: 'Revenue',
      chart: {
        type: 'line',
        categories: ['Q1', 'Q2'],
        series: [
          series('North America net revenue (actual)', ['Q1', 'Q2'], [1, 2]),
          series('North America net revenue (forecast)', ['Q1', 'Q2'], [1, 3]),
        ],
      },
    });
    expect(svg).toContain('>North America net revenue (actual)<');
    expect(svg).toContain('>North America net revenue (forecast)<');
  });

  const line = (values: number[], categories = values.map((_, i) => `P${i + 1}`)): ChartElement => ({
    type: 'chart',
    title: 'Level',
    chart: { type: 'line', categories, series: [series('Level', categories, values)] },
  });
  const tickLabels = (svg: string) =>
    [...svg.matchAll(/<text [^>]*text-anchor="end"[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);

  it('draws values too close to tell apart as one level, rather than looping on a step that never advances', () => {
    expect(tickLabels(chartSvg(line([1, 1.0000000000000002])))).toEqual(['0.8', '0.9', '1.0', '1.1', '1.2']);
  });

  it('labels each tick apart when the values differ only below a million', () => {
    expect(tickLabels(chartSvg(line([1_000_000, 1_000_004])))).toEqual([
      '1,000,000',
      '1,000,001',
      '1,000,002',
      '1,000,003',
      '1,000,004',
    ]);
  });

  it('gives a tick the decimals its step needs, at any magnitude', () => {
    expect(tickLabels(chartSvg(line([1_000_000, 1_000_010])))).toEqual([
      '1,000,000.0',
      '1,000,002.5',
      '1,000,005.0',
      '1,000,007.5',
      '1,000,010.0',
    ]);
  });

  it('labels a scale of tiny values apart, rather than all as 0', () => {
    expect(tickLabels(chartSvg(line([0, 0.000004])))).toEqual([
      '0.000000',
      '0.000001',
      '0.000002',
      '0.000003',
      '0.000004',
    ]);
  });

  it('labels ticks between millionths exactly', () => {
    expect(tickLabels(chartSvg(line([0, 9e-6])))).toEqual(['0', '0.0000025', '0.0000050', '0.0000075', '0.000010']);
  });

  it('labels every tick apart on a range a millionth of its value', () => {
    const labels = tickLabels(chartSvg(line([1e-12, 1.000001e-12])));
    expect(labels.length).toBeGreaterThanOrEqual(3);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('draws values too small for a float to divide as one level, on a finite scale', () => {
    const svg = chartSvg(line([5e-324, 1e-323]));
    expect(tickLabels(svg).length).toBeGreaterThanOrEqual(2);
    expect(svg).not.toContain('NaN');
  });

  it('labels each tick with its own value where the step needs more decimals than a unit shows', () => {
    expect(tickLabels(chartSvg(line([1_000_000_000, 1_090_000_000])))).toEqual([
      '1,000M',
      '1,025M',
      '1,050M',
      '1,075M',
      '1,100M',
    ]);
  });

  it('labels values past a trillion in scientific notation, not as an 80-digit number', () => {
    expect(tickLabels(chartSvg(line([0, 2e60])))).toEqual(['0', '5.0e+59', '1.0e+60', '1.5e+60', '2.0e+60']);
  });

  it('labels a scale too fine for six decimals in scientific notation', () => {
    expect(tickLabels(chartSvg(line([0, 4e-15])))).toEqual(['0', '1.0e-15', '2.0e-15', '3.0e-15', '4.0e-15']);
  });

  it('keeps a small change on a huge value visible, rather than drawing it flat', () => {
    expect(tickLabels(chartSvg(line([1e12, 1e12 + 500])))).toEqual([
      '1,000,000,000,000',
      '1,000,000,000,200',
      '1,000,000,000,400',
      '1,000,000,000,600',
    ]);
  });

  it('shortens ticks to k, M and B where that keeps them apart', () => {
    expect(tickLabels(chartSvg(line([0, 2_000_000_000])))).toEqual(['0', '0.5B', '1B', '1.5B', '2B']);
  });

  it('draws a repeated category at its own value, as it would a distinct one', () => {
    const bars = (categories: string[]): ChartElement => ({
      type: 'chart',
      title: 'Days',
      chart: { type: 'bar', categories, series: [series('n', categories, [12, 99])] },
    });
    const marks = (svg: string) => svg.replace(/<text[^>]*>[^<]*<\/text>/g, '');
    expect(marks(chartSvg(bars(['Mon', 'Mon'])))).toBe(marks(chartSvg(bars(['Mon', 'Tue']))));
  });
});
