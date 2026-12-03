import fs from 'node:fs';
import path from 'node:path';

import { cardToBlockKit } from '@chat-adapter/slack';
import { tableElementToAscii } from 'chat';
import { describe, expect, it } from 'vitest';

import {
  CardSpecError,
  closedDiscordComponents,
  closedDiscordText,
  discordCardPayload,
  discordQuestionPayload,
  questionCard,
  renderCardSpec,
  renderCardGuideModule,
  slackCardBlocks,
  splitQuestionFields,
} from './card-spec.js';

function card(...children: Array<{ type: string; props: Record<string, unknown> }>) {
  return {
    root: 'card',
    elements: {
      card: { type: 'Card', props: { title: 'Report' }, children: children.map((_, i) => `c${i}`) },
      ...Object.fromEntries(children.map((child, i) => [`c${i}`, { ...child, children: [] }])),
    },
  };
}

const table = (cell: string) => ({ type: 'Table', props: { headers: ['x'], rows: [[cell]] } });
const text = (content: string) => ({ type: 'Text', props: { content } });
const richDemo = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'docs/examples/card-rich-demo.json'), 'utf8')) as {
  spec: unknown;
};
const linkButton = (label: string, url: string) => ({
  type: 'button',
  text: { type: 'plain_text', text: label, emoji: true },
  action_id: `link-${url}`,
  url,
});
const richCell = (element: Record<string, unknown>) => ({
  type: 'rich_text',
  elements: [{ type: 'rich_text_section', elements: [element] }],
});

function issuesFor(spec: unknown, channelType: string): string[] {
  try {
    renderCardSpec(spec, channelType);
    return [];
  } catch (err) {
    if (err instanceof CardSpecError) return err.issues;
    throw err;
  }
}

const dayChart = {
  type: 'Chart',
  props: { title: 'Days', chart: { type: 'bar', categories: ['Mon', 'Tue'], series: [{ name: 'n', values: [1, 2] }] } },
};
const barChart = (axes: { categories?: string[]; yLabel?: string }) =>
  card({
    type: 'Chart',
    props: {
      title: 'Days',
      chart: { type: 'bar', categories: ['Mon', 'Tue'], series: [{ name: 'n', values: [1, 2] }], ...axes },
    },
  });

describe('card spec', () => {
  it.each([
    [
      'an inner Card, whose image json-render would drop',
      'slack',
      {
        root: 'card',
        elements: {
          card: { type: 'Card', props: { title: 'Report' }, children: ['inner'] },
          inner: { type: 'Card', props: { imageUrl: 'https://example.com/chart.png' }, children: [] },
        },
      },
      'inner: only the root may be a Card',
    ],
    [
      'a caption on a Table with no rows, which Slack drops',
      'slack',
      card({ type: 'Table', props: { headers: ['Week'], rows: [], caption: 'No deploys this week' } }),
      'loses its caption on Slack',
    ],
    [
      'repeated Chart categories, which Slack shows as text',
      'slack',
      barChart({ categories: ['Mon', 'Mon'] }),
      'a Chart would reach Slack as plain text',
    ],
    [
      'a card past the 4,000 characters of text Discord takes',
      'discord',
      card(text('x'.repeat(3993))),
      'allow up to 4000 characters across all text',
    ],
    [
      'a card past the 40 components Discord takes',
      'discord',
      card(...Array.from({ length: 39 }, () => text('a line'))),
      'allow up to 40 components',
    ],
    [
      'a line break in a Table cell, which breaks the columns of Discord’s text table',
      'discord',
      card({ type: 'Table', props: { headers: ['query'], rows: [['SELECT 1 -- first\nUNION ALL SELECT 2']] } }),
      'a line break in a header or cell breaks its columns',
    ],
    [
      'an Image alt past the 1,024 characters Discord takes for a media description',
      'discord',
      card({ type: 'Image', props: { url: 'https://example.com/chart.png', alt: 'x'.repeat(1025) } }),
      'an Image alt is over 1024 characters',
    ],
    [
      'a code fence in a Table cell, which would end the code block Discord draws the table in',
      'discord-example',
      card(table('```sql')),
      'a ``` in a header or cell would end',
    ],
    [
      'a button on a muted Text, which Slack shows as a context block with no room for one',
      'slack',
      card({
        type: 'Text',
        props: { content: 'Footnote', style: 'muted', button: { label: 'Open', url: 'https://example.com/open' } },
      }),
      'a muted Text cannot carry a button',
    ],
    [
      'a number cell that also links, which Slack cannot show as one cell',
      'discord',
      card({
        type: 'Table',
        props: { headers: ['Revenue'], rows: [[{ text: '$1K', value: 1000, url: 'https://example.com/a' }]] },
      }),
      'takes no url or style',
    ],
  ])('refuses %s', (_name, channelType, spec, issue) => {
    expect(issuesFor(spec, channelType)).toEqual([expect.stringContaining(issue)]);
  });

  it('describes a Discord chart image with its values by position, a repeated category included', () => {
    const report = renderCardSpec(
      card({
        type: 'Chart',
        props: {
          title: 'Days',
          chart: { type: 'bar', categories: ['Mon', 'Mon'], series: [{ name: 'n', values: [12, 99] }], xLabel: 'Day' },
        },
      }),
      'discord',
    );
    const gallery = discordCardPayload(report).components[0]!.components!.find((c) => c.type === 12)!;
    expect(gallery.items).toEqual([
      { media: { url: 'attachment://chart_0.png' }, description: '**Days**\nDay  n\nMon  12\nMon  99' },
    ]);
  });

  it('keeps a Chart yLabel in the heading of its Discord text table, which has no axis to show it', () => {
    const report = renderCardSpec(
      card({
        type: 'Chart',
        props: {
          title: 'Latency',
          chart: { type: 'bar', categories: ['東京'], series: [{ name: 'p50', values: [12] }], yLabel: 'milliseconds' },
        },
      }),
      'discord',
    );
    expect(discordCardPayload(report).components[0]!.components![1]!.content).toBe(
      '**Latency** (milliseconds)\n```\n    p50\n東京  12\n```',
    );
  });

  it('draws on Discord the Charts its old text tables refused: repeated categories and a yLabel', () => {
    expect(issuesFor(barChart({ categories: ['Mon', 'Mon'], yLabel: 'Seconds' }), 'discord')).toEqual([]);
    expect(issuesFor(barChart({ yLabel: 'Seconds' }), 'slack')).toEqual([]);
  });

  it.each([
    ['a line break', ['First line\nc1', 'c1'], 'as one in a Chart label does'],
    ['a code fence', ['```', 'c1'], 'as one in a Chart label would'],
  ])('refuses %s in a Chart label, which its text table form would break', (_name, categories, issue) => {
    expect(issuesFor(barChart({ categories }), 'discord')).toEqual([expect.stringContaining(issue)]);
  });

  it('posts a Discord card as Components V2: a heading, compact fields, an aligned table and the chart as an image', () => {
    const report = renderCardSpec(
      {
        root: 'card',
        elements: {
          card: {
            type: 'Card',
            props: { title: 'Weekly deploys', subtitle: 'Week of Nov 23' },
            children: ['note', 'kpis', 'rows', 'days', 'pic', 'foot'],
          },
          note: { type: 'Text', props: { content: 'All services green' }, children: [] },
          kpis: { type: 'Fields', props: {}, children: ['total', 'failed'] },
          total: { type: 'Field', props: { label: 'Deploys', value: '12' }, children: [] },
          failed: { type: 'Field', props: { label: 'Failed', value: '0' }, children: [] },
          foot: {
            type: 'Text',
            props: { content: 'Source: deploy log\nUpdated hourly', style: 'muted' },
            children: [],
          },
          rows: {
            type: 'Table',
            props: { headers: ['Service', 'Count'], rows: [['ledger-api', '9']], caption: 'By service' },
            children: [],
          },
          days: {
            type: 'Chart',
            props: {
              title: 'Per day',
              chart: { type: 'bar', categories: ['Mon'], series: [{ name: 'n', values: [3] }] },
            },
            children: [],
          },
          pic: { type: 'Image', props: { url: 'https://example.com/chart.png', alt: 'Chart' }, children: [] },
        },
      },
      'discord',
    );
    const payload = discordCardPayload(report);
    expect(payload.flags).toBe(1 << 15);
    expect(payload.components).toHaveLength(1);
    expect(payload.components[0]!.components!.map((c) => (c.type === 10 ? c.content : c.type))).toEqual([
      '## Weekly deploys',
      '-# Week of Nov 23',
      'All services green',
      '**Deploys**  12\n**Failed**  0',
      '**By service**\n```\nService     Count\nledger-api  9\n```',
      12,
      12,
      '-# Source: deploy log\n-# Updated hourly',
    ]);
    const [chart, pic] = payload.components[0]!.components!.filter((c) => c.type === 12);
    expect(chart!.items).toEqual([
      { media: { url: 'attachment://chart_0.png' }, description: expect.stringContaining('Mon') },
    ]);
    expect(pic!.items).toEqual([{ media: { url: 'https://example.com/chart.png' }, description: 'Chart' }]);
    expect(payload.charts.map((c) => c.title)).toEqual(['Per day']);
  });

  it('posts in the plain forms a Discord card that fit the 4,000 characters before the ## title, and styled otherwise', () => {
    const atLimit = renderCardSpec(card(text('x'.repeat(4000 - '# Report'.length))), 'discord');
    const [limitTitle] = discordCardPayload(atLimit).components[0]!.components!;
    expect(limitTitle!.content).toBe('# Report');
    const short = renderCardSpec(card(text('All green')), 'discord');
    expect(discordCardPayload(short).components[0]!.components![0]!.content).toBe('## Report');
  });

  it('posts a card that was exactly at the limit before the restyle, its subtitle, muted text, fields and captioned table in the plain forms', () => {
    // Before the restyle these parts rendered as 114 characters, so 3,886 more put the card at exactly 4,000.
    const spec = {
      root: 'card',
      elements: {
        card: {
          type: 'Card',
          props: { title: 'Report', subtitle: 'Week 48\nAll regions' },
          children: ['k', 't', 'm', 'body'],
        },
        k: { type: 'Fields', props: {}, children: ['a', 'b'] },
        a: { type: 'Field', props: { label: 'Deploys', value: '12' }, children: [] },
        b: { type: 'Field', props: { label: 'Failed', value: '0' }, children: [] },
        t: { type: 'Table', props: { headers: ['Service'], rows: [['api']], caption: 'By service' }, children: [] },
        m: { type: 'Text', props: { content: 'Source: log\nHourly', style: 'muted' }, children: [] },
        body: { type: 'Text', props: { content: 'x'.repeat(3886) }, children: [] },
      },
    };
    expect(
      discordCardPayload(renderCardSpec(spec, 'discord')).components[0]!.components!.map((c) => c.content),
    ).toEqual([
      '# Report',
      'Week 48\nAll regions',
      '**Deploys**\n12\n\n**Failed**\n0',
      '*By service*\n```\nService\napi\n```',
      '*Source: log\nHourly*',
      'x'.repeat(3886),
    ]);
  });

  it('posts a table of emoji that was exactly at the limit before the restyle, whose cells count as the SDK counts them', () => {
    const headers = ['Status', 'Service'];
    const rows = Array.from({ length: 8 }, (_, i) => ['✅🚀', `service-${i}`]);
    const before = `*By service*\n\`\`\`\n${tableElementToAscii(headers, rows)}\n\`\`\``;
    const spec = card(
      { type: 'Table', props: { headers, rows, caption: 'By service' } },
      text('x'.repeat(4000 - '# Report'.length - before.length)),
    );
    expect(issuesFor(spec, 'discord')).toEqual([]);
  });

  it('draws as a text table a Chart whose labels the host font lacks, its values in place', () => {
    const report = renderCardSpec(
      card({
        type: 'Chart',
        props: {
          title: 'Sales',
          chart: { type: 'bar', categories: ['東京', '東京'], series: [{ name: 'n', values: [3, 9] }] },
        },
      }),
      'discord',
    );
    const payload = discordCardPayload(report);
    expect(payload.charts).toEqual([]);
    expect(payload.components[0]!.components!.map((c) => c.content)).toEqual([
      '## Report',
      '**Sales**\n```\n    n\n東京  3\n東京  9\n```',
    ]);
  });

  it('posts a Discord question as written, no emoji placeholder converted, as it was posted before cards', () => {
    const question = 'Run \\` {{emoji:check}} this:\n```\necho {{EMOJI:check}}\n```\nand `ls {{Emoji:x}}`';
    const { components } = discordQuestionPayload({
      title: 'Run {{emoji:rocket}}?',
      question,
      questionId: 'q',
      options: [{ label: 'Approve', style: 'primary' }],
    });
    const [title, body] = components[0]!.components!;
    expect(title!.content).toBe('## Run {{emoji:rocket}}?');
    expect(body!.content).toBe(question);
  });

  it('posts any question text exactly as written, brace runs and emoji placeholders included', () => {
    // Seeded, so a failure reproduces: a linear congruential generator over pieces chosen to trip a placeholder or a
    // marker, with no bullet a field grid would take.
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
    const pieces = [
      '{',
      '}',
      '{{',
      '}}',
      '{{emoji:',
      'check}}',
      '{{EMOJI:x}}',
      '`',
      '```',
      '\n',
      ' ',
      'a',
      'Z',
      '✅',
      '😀',
      '\\',
      ':',
      '#',
    ];
    for (let run = 0; run < 300; run++) {
      const length = 1 + (next() % 40);
      const question = `q${Array.from({ length }, () => pieces[next() % pieces.length]).join('')}`;
      const { components } = discordQuestionPayload({
        title: 'T',
        question,
        questionId: 'q',
        options: [{ label: 'Approve' }],
      });
      expect(components[0]!.components![1]!.content).toBe(question);
    }
  });

  it('still converts an emoji placeholder in an agent card, as the adapter always has', () => {
    const [, body] = discordCardPayload(renderCardSpec(card(text('Done {{emoji:check}}')), 'discord')).components[0]!
      .components!;
    expect(body!.content).not.toContain('{{emoji:check}}');
  });

  it.each([
    [
      'a Chart with a 1 MB label',
      card({
        type: 'Chart',
        props: {
          title: 'Big',
          chart: { type: 'bar', categories: ['x'.repeat(1_000_000)], series: [{ name: 'n', values: [1] }] },
        },
      }),
    ],
    [
      'a Table whose 1 MB cell would widen every one of its rows',
      card({
        type: 'Table',
        props: {
          headers: ['a', 'b'],
          rows: [['x'.repeat(1_000_000), '1'], ...Array.from({ length: 98 }, () => ['y', '2'])],
        },
      }),
    ],
  ])('refuses %s on Discord at a cost linear in its text, never padding it', (_name, spec) => {
    const started = performance.now();
    expect(issuesFor(spec, 'discord')).toEqual([expect.stringContaining('allow up to 4000 characters')]);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('joins unpadded a table one long cell would widen past Discord’s 4,000 characters, rather than refusing it', () => {
    const rows = [['x'.repeat(300), '1'], ...Array.from({ length: 20 }, (_, i) => [`r${i}`, '2'])];
    const report = renderCardSpec(card({ type: 'Table', props: { headers: ['a', 'b'], rows } }), 'discord');
    const table = discordCardPayload(report).components[0]!.components![1]!.content!;
    expect(table).toContain('\nr1  2\n');
    expect(table.length).toBeLessThan(600);
  });

  it('trims the trailing spaces of a table joined unpadded, as the padded one and the SDK’s table do', () => {
    const rows = Array.from({ length: 40 }, (_, i) => [`row ${i}`, `desc ${i}`.padEnd(120)]);
    const spec = card({ type: 'Table', props: { headers: ['Name', 'Description'], rows } });
    expect(issuesFor(spec, 'discord')).toEqual([]);
    const table = discordCardPayload(renderCardSpec(spec, 'discord')).components[0]!.components![1]!.content!;
    expect(table).toContain('\nrow 7  desc 7\n');
    expect(table.length).toBeLessThan(800);
  });

  it('adds no component for empty Fields, so a card at Discord’s 40 components before still posts', () => {
    const lines = Array.from({ length: 38 }, () => ({ type: 'text' as const, content: 'a line' }));
    const payload = discordCardPayload({
      type: 'card',
      title: 'Report',
      children: [...lines, { type: 'fields', children: [] }],
    });
    expect(payload.components[0]!.components).toHaveLength(39);
  });

  it.each([
    [
      'a pie of 13 segments',
      { type: 'pie', segments: Array.from({ length: 13 }, (_, i) => ({ label: `s${i}`, value: i + 1 })) },
    ],
    [
      'a line of 13 series',
      {
        type: 'line',
        categories: ['a', 'b'],
        series: Array.from({ length: 13 }, (_, i) => ({ name: `s${i}`, values: [i, i + 1] })),
      },
    ],
    [
      'a line of 121 points',
      {
        type: 'line',
        categories: Array.from({ length: 121 }, (_, i) => `${i}`),
        series: [{ name: 'n', values: Array.from({ length: 121 }, (_, i) => i % 7) }],
      },
    ],
  ])('posts %s, past what an image holds, as the text table it was before', (_name, chart) => {
    const report = renderCardSpec(card({ type: 'Chart', props: { title: 'Share', chart } }), 'discord');
    const payload = discordCardPayload(report);
    expect(payload.charts).toEqual([]);
    expect(payload.components[0]!.components![1]!.content).toMatch(/^\*\*Share\*\*\n```\n/);
  });

  it('posts eleven Charts, the ten Discord attaches as images and the eleventh as text', () => {
    const payload = discordCardPayload(renderCardSpec(card(...Array.from({ length: 11 }, () => dayChart)), 'discord'));
    expect(payload.charts).toHaveLength(10);
    expect(payload.components[0]!.components!.filter((c) => c.type === 12)).toHaveLength(10);
    expect(payload.components[0]!.components!.at(-1)!.content).toMatch(/^\*\*Days\*\*\n```/);
  });

  it('stacks Discord fields whose values span lines, so one value never runs into the next label', () => {
    const report = renderCardSpec(
      {
        root: 'card',
        elements: {
          card: { type: 'Card', props: {}, children: ['kpis'] },
          kpis: { type: 'Fields', props: {}, children: ['a', 'b'] },
          a: { type: 'Field', props: { label: 'This quarter', value: 'Revenue: $4.2M\nARR: $16.8M' }, children: [] },
          b: { type: 'Field', props: { label: 'Pipeline', value: 'Win rate: 31%' }, children: [] },
        },
      },
      'discord',
    );
    expect(discordCardPayload(report).components[0]!.components!.map((c) => c.content)).toEqual([
      '**This quarter**\nRevenue: $4.2M\nARR: $16.8M\n\n**Pipeline**\nWin rate: 31%',
    ]);
  });

  it('keeps a Discord card in spec order through nested Sections', () => {
    const report = renderCardSpec(
      {
        root: 'card',
        elements: {
          card: { type: 'Card', props: { title: 'Deploys' }, children: ['envs'] },
          envs: { type: 'Section', props: {}, children: ['prod', 'prodRuns', 'stage', 'stageRuns'] },
          prod: { type: 'Text', props: { content: 'Production' }, children: [] },
          prodRuns: { type: 'Section', props: {}, children: ['prodCount'] },
          prodCount: { type: 'Text', props: { content: 'Deploys: 12' }, children: [] },
          stage: { type: 'Text', props: { content: 'Staging' }, children: [] },
          stageRuns: { type: 'Section', props: {}, children: ['stageCount'] },
          stageCount: { type: 'Text', props: { content: 'Deploys: 3' }, children: [] },
        },
      },
      'discord',
    );
    expect(discordCardPayload(report).components[0]!.components!.map((c) => c.content)).toEqual([
      '## Deploys',
      'Production',
      'Deploys: 12',
      'Staging',
      'Deploys: 3',
    ]);
  });

  it('turns a spec using every rich piece into the Block Kit of the hand-built Slack demo', () => {
    const blocks = slackCardBlocks(renderCardSpec(richDemo.spec, 'slack'));
    expect(blocks.map((block) => block.type)).toEqual([
      'section',
      'section',
      'divider',
      'section',
      'data_visualization',
      'data_visualization',
      'data_table',
      'actions',
      'context',
    ]);
    expect(blocks[1]).toEqual({
      type: 'section',
      text: { type: 'mrkdwn', text: '*Q3 revenue at a glance*' },
      accessory: linkButton('View report', 'https://example.com/report'),
    });
    expect(blocks[3]).toEqual({
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: '*This quarter*\nRevenue: *$4.2M* +18%\nARR: *$16.8M* +12%\nNet retention: *118%*' },
        { type: 'mrkdwn', text: '*Pipeline*\nNew customers: *64*\nAvg deal: *$65.6K*\nWin rate: *31%*' },
      ],
    });
    const table = blocks[6] as unknown as { caption: string; page_size: number; rows: unknown[][] };
    expect(table.caption).toBe('Top accounts this quarter');
    expect(table.page_size).toBe(4);
    expect(table.rows).toHaveLength(7);
    expect(table.rows[0]).toEqual(['Account', 'Region', 'Revenue', 'QoQ'].map((h) => ({ type: 'raw_text', text: h })));
    expect(table.rows[1]).toEqual([
      richCell({ type: 'link', url: 'https://example.com/accounts/northwind', text: 'Northwind Labs' }),
      richCell({ type: 'text', text: 'NA', style: { code: true } }),
      { type: 'raw_number', value: 412000, text: '$412K' },
      richCell({ type: 'text', text: '+22%', style: { bold: true } }),
    ]);
    expect(blocks[7]).toEqual({
      type: 'actions',
      elements: [
        { ...linkButton('Open dashboard', 'https://example.com/dashboard'), style: 'primary' },
        linkButton('Export CSV', 'https://example.com/export.csv'),
      ],
    });
  });

  it('posts a card without the rich pieces as the adapter writes it, and leaves plain neighbours of rich ones alone', () => {
    const plain = renderCardSpec(
      card(
        text('All green'),
        { type: 'Table', props: { headers: ['Service', 'Deploys'], rows: [['ledger-api', 9]] } },
        { type: 'Divider', props: {} },
      ),
      'slack',
    );
    expect(slackCardBlocks(plain)).toEqual([
      { type: 'header', text: { type: 'plain_text', text: 'Report', emoji: true } },
      { type: 'section', text: { type: 'mrkdwn', text: 'All green' } },
      {
        type: 'data_table',
        caption: 'Table',
        rows: [
          [
            { type: 'raw_text', text: 'Service' },
            { type: 'raw_text', text: 'Deploys' },
          ],
          [
            { type: 'raw_text', text: 'ledger-api' },
            { type: 'raw_text', text: '9' },
          ],
        ],
      },
      { type: 'divider' },
    ]);

    const mixed = renderCardSpec(
      card(text('All green'), {
        type: 'Table',
        props: { headers: ['Service', 'Deploys'], rows: [['ledger-api', { text: '9', value: 9 }]] },
      }),
      'slack',
    );
    const [header, note, rich] = slackCardBlocks(mixed);
    expect([header, note]).toEqual(cardToBlockKit(mixed).slice(0, 2));
    expect((rich as unknown as { rows: unknown[][] }).rows[1]).toEqual([
      { type: 'raw_text', text: 'ledger-api' },
      { type: 'raw_number', value: 9, text: '9' },
    ]);
  });

  it('posts the same rich spec on Discord with the button beside its text and every value in the card', () => {
    const [container] = discordCardPayload(renderCardSpec(richDemo.spec, 'discord')).components;
    const parts = container!.components!;
    expect(parts.find((c) => c.type === 9)).toEqual({
      type: 9,
      components: [{ type: 10, content: '**Q3 revenue at a glance**' }],
      accessory: { type: 2, style: 5, label: 'View report', url: 'https://example.com/report' },
    });
    expect(parts.find((c) => c.type === 1)!.components!.map((b) => [b.label, b.url])).toEqual([
      ['Open dashboard', 'https://example.com/dashboard'],
      ['Export CSV', 'https://example.com/export.csv'],
    ]);
    const shown = parts.map((c) => c.content ?? '').join('\n');
    for (const value of [
      '$4.2M',
      'Win rate: **31%**',
      'Northwind Labs    NA      $412K    +22%',
      'Osprey Analytics  LATAM   $142K    +15%',
      'Top accounts this quarter',
      'Source: demo data',
    ])
      expect(shown).toContain(value);
  });

  it('is described to agents by the guide generated into the runner tree', () => {
    const generated = path.join(process.cwd(), 'container/agent-runner/src/mcp-tools/card-guide.generated.ts');
    expect(fs.readFileSync(generated, 'utf8')).toBe(renderCardGuideModule());
  });

  it('holds Slack to one table per card, and lets Discord, which renders tables as text, take two', () => {
    const twoTables = card(table('1'), table('2'));
    expect(issuesFor(twoTables, 'slack-example')).toEqual(['at most 1 Table per message']);
    expect(renderCardSpec(twoTables, 'discord').children.map((child) => child.type)).toEqual(['table', 'table']);
  });

  it.each([
    [
      '55 Text elements, past the 50 blocks Slack keeps',
      card(...Array.from({ length: 55 }, () => text('a line'))),
      'Slack blocks',
      ['allow up to 40 components'],
    ],
    ['a Text element Slack would cut', card(text('x'.repeat(3001))), 'where Slack cuts it', []],
    [
      'a Text that Slack’s emoji conversion grows past its cap',
      card(text('{{emoji:check}}'.repeat(200))),
      'where Slack cuts it',
      [],
    ],
    [
      'a Table whose cells Slack would show as text',
      card(table('x'.repeat(10_001))),
      'a Table would reach Slack as plain text',
      ['allow up to 4000 characters across all text'],
    ],
    [
      'a Field Slack would cut once it converts label and value apart',
      {
        root: 'card',
        elements: {
          card: { type: 'Card', props: { title: 'Field' }, children: ['kpis'] },
          kpis: { type: 'Fields', props: {}, children: ['f'] },
          f: { type: 'Field', props: { label: `${'x'.repeat(1983)}{{emoji:`, value: 'smile}}' }, children: [] },
        },
      },
      'where Slack cuts it',
      [],
    ],
    [
      'a LinkButton URL Slack refuses',
      {
        root: 'card',
        elements: {
          card: { type: 'Card', props: { title: 'Link' }, children: ['row'] },
          row: { type: 'Actions', props: {}, children: ['open'] },
          open: {
            type: 'LinkButton',
            props: { label: 'Open', url: `https://example.com/${'x'.repeat(2981)}` },
            children: [],
          },
        },
      },
      'which Slack refuses',
      ['URL is over 512'],
    ],
    [
      '26 LinkButtons in one Actions element',
      {
        root: 'card',
        elements: {
          card: { type: 'Card', props: { title: 'Links' }, children: ['row'] },
          row: { type: 'Actions', props: {}, children: Array.from({ length: 26 }, (_, i) => `b${i}`) },
          ...Object.fromEntries(
            Array.from({ length: 26 }, (_, i) => [
              `b${i}`,
              { type: 'LinkButton', props: { label: `Link ${i}`, url: `https://example.com/${i}` }, children: [] },
            ]),
          ),
        },
      },
      'Slack takes 25',
      [],
    ],
    [
      'a Text button URL Slack refuses',
      card({
        type: 'Text',
        props: { content: 'Report', button: { label: 'Open', url: `https://example.com/${'x'.repeat(2981)}` } },
      }),
      'which Slack refuses',
      ['URL is over 512'],
    ],
  ])('refuses %s on Slack, and holds it to Discord’s own limits', (_name, spec, issue, discordIssues: string[]) => {
    expect(issuesFor(spec, 'slack')).toEqual([expect.stringContaining(issue)]);
    expect(issuesFor(spec, 'discord')).toEqual(
      discordIssues.map((discordIssue) => expect.stringContaining(discordIssue)),
    );
  });
});

const slackBodyBlocks = (content: string) =>
  slackCardBlocks(
    renderCardSpec(
      {
        root: 'card',
        elements: {
          card: { type: 'Card', props: { title: 'T' }, children: ['b'] },
          b: { type: 'Text', props: { content }, children: [] },
        },
      },
      'slack',
    ),
  );

describe('question cards', () => {
  const approval = {
    title: 'Approve production deploy: ledger-sync v3.8.0',
    question:
      '**ledger-sync** v3.8.0 is staged and green.\n• Migrations: 2 (additive, reversible)\n• Tests: 412 / 412 pass\n• Canary error rate: 0.02%',
    questionId: 'q-deploy',
    options: [
      { label: 'Approve', style: 'primary' as const },
      { label: 'Hold until tomorrow' },
      { label: 'Reject', style: 'danger' as const },
    ],
  };

  it.each([
    [
      'a closing list of labelled bullets, as a grid of fields',
      'Deploy is staged.\n• Migrations: 2\n- **Tests**: 412 / 412\n* **Canary:** 0.02%',
      'Deploy is staged.',
      [
        ['Migrations', '2'],
        ['Tests', '412 / 412'],
        ['Canary', '0.02%'],
      ],
    ],
    ['a list with one unlabelled bullet, whole', 'Install?\n• numpy: 2.1\n• and anything it needs', null, []],
    ['a single labelled bullet, whole', 'Install?\n• numpy: 2.1', null, []],
    [
      'labelled bullets the question goes on after, whole',
      'Install?\n• numpy: 2.1\n• pandas: 2.2\nThen restart.',
      null,
      [],
    ],
    [
      'a list that starts above with a nested bullet, whole',
      'Deploy?\n- Service: api\n  - Skip region: east\n- Service: web\n- Owner: ops',
      null,
      [],
    ],
    [
      'a list whose nested bullet a blank line separates from the rest, whole',
      'Deploy?\n- Service: api\n  - Skip region: east\n\n- Service: web\n- Owner: ops',
      null,
      [],
    ],
    [
      'labelled bullets below a paragraph and a blank line, as fields',
      'Deploy is staged.\n\n- Service: web\n- Owner: ops',
      'Deploy is staged.',
      [
        ['Service', 'web'],
        ['Owner', 'ops'],
      ],
    ],
    [
      'a labelled bullet Slack would cut once it expands its emoji, whole',
      `Approve?\n• Scope: ${'{{emoji:check}}'.repeat(130)} final threshold\n• Owner: ops`,
      null,
      [],
    ],
    ['indented labelled bullets, whole', 'Deploy?\n  - Service: api\n  - Owner: ops', null, []],
    ['a link written after a colon, whole', 'Open?\n• see https://example.com\n• or http://example.org', null, []],
    [
      'more labelled bullets than Slack shows as fields, whole',
      `Install?\n${Array.from({ length: 11 }, (_, i) => `• pkg${i}: 1.0`).join('\n')}`,
      null,
      [],
    ],
  ])('reads %s', (_name, question, lead, fields) => {
    expect(splitQuestionFields(question)).toEqual({
      lead: lead ?? question,
      fields: fields.map(([label, value]) => ({ label, value })),
    });
  });

  it('posts on Slack with the body in a section, bold converted, fields in a grid, and one click on every button', () => {
    expect(slackCardBlocks(questionCard(approval))).toEqual([
      { type: 'header', text: { type: 'plain_text', text: approval.title, emoji: true } },
      { type: 'section', text: { type: 'mrkdwn', text: '*ledger-sync* v3.8.0 is staged and green.' } },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: '*Migrations*\n2 (additive, reversible)' },
          { type: 'mrkdwn', text: '*Tests*\n412 / 412 pass' },
          { type: 'mrkdwn', text: '*Canary error rate*\n0.02%' },
        ],
      },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'Decision: pending' }] },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Approve', emoji: true },
            action_id: 'ncq:q-deploy:0',
            value: '0',
            style: 'primary',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Hold until tomorrow', emoji: true },
            action_id: 'ncq:q-deploy:1',
            value: '1',
          },
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Reject', emoji: true },
            action_id: 'ncq:q-deploy:2',
            value: '2',
            style: 'danger',
          },
        ],
      },
    ]);
  });

  it('keeps code in a Slack question as written, converting bold only around it', () => {
    const [, body, fields] = slackCardBlocks(
      questionCard({
        ...approval,
        question:
          "Run on **prod**:\n```\nSELECT '**audit**';\n```\nand `a**b**c`, **use `--dry-run` first**\n• Target: `**x**`\n• Rows: **12**",
      }),
    );
    expect(body).toEqual({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: "Run on *prod*:\n```\nSELECT '**audit**';\n```\nand `a**b**c`, *use `--dry-run` first*",
      },
    });
    expect(fields).toEqual({
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: '*Target*\n`**x**`' },
        { type: 'mrkdwn', text: '*Rows*\n*12*' },
      ],
    });
  });

  it.each([
    ['an unpaired marker before code that holds one', 'Compare ** with `**/*.ts`', 'Compare ** with `**/*.ts`'],
    ['bold on two lines, which does not pair across the break', '**a\nb**', '**a\nb**'],
    ['two bold runs on one line', '**a** and **b**', '*a* and *b*'],
    ['a long unclosed run of code spans, in one pass', `**${'`x` '.repeat(600)}`, `**${'`x` '.repeat(600)}`],
  ])('converts Slack bold for %s', (_name, content, expected) => {
    const [, body] = slackBodyBlocks(content);
    expect(body).toEqual({ type: 'section', text: { type: 'mrkdwn', text: expected } });
  });

  it('shows an answered question with its decision and no buttons', () => {
    const blocks = slackCardBlocks(questionCard({ ...approval, options: [], decision: 'Approve — Dana' }));
    expect(blocks.map((block) => block.type)).toEqual(['header', 'section', 'section', 'context']);
    expect(blocks[3]).toEqual({ type: 'context', elements: [{ type: 'mrkdwn', text: 'Decision: Approve — Dana' }] });
  });

  it('converts **bold** in a Slack card subtitle, which the adapter writes as it is', () => {
    const blocks = slackCardBlocks(
      renderCardSpec(
        {
          root: 'card',
          elements: { card: { type: 'Card', props: { title: 'Runs', subtitle: '**3** failed' }, children: [] } },
        },
        'slack',
      ),
    );
    expect(blocks).toEqual([
      { type: 'header', text: { type: 'plain_text', text: 'Runs', emoji: true } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '*3* failed' }] },
    ]);
  });

  it('replaces the outcome a first close wrote when a second close follows, as a reason follows a rejection', () => {
    const open = [
      {
        type: 17,
        accent_color: 0xf5a623,
        components: [
          { type: 10, content: '## Ship' },
          { type: 10, content: '-# Decision: pending' },
          { type: 1, components: [{ type: 2, style: 4, label: 'Reject' }] },
        ],
      },
    ];
    const once = closedDiscordComponents(open, 'Rejected (awaiting reason)');
    expect(closedDiscordComponents(once, 'Rejected: wrong window')).toEqual([
      {
        type: 17,
        accent_color: 0x80848e,
        components: [
          { type: 10, content: '## Ship' },
          { type: 10, content: '-# Rejected: wrong window' },
        ],
      },
    ]);
  });

  it('closes the pending line above the buttons, not a body that reads like one', () => {
    const open = [
      {
        type: 17,
        components: [
          { type: 10, content: '-# Decision: pending' },
          { type: 10, content: '-# Decision: pending' },
          { type: 1, components: [{ type: 2, style: 4, label: 'Reject' }] },
        ],
      },
    ];
    expect(closedDiscordComponents(closedDiscordComponents(open, 'Rejected'), 'Rejected: no')).toEqual([
      {
        type: 17,
        accent_color: 0x80848e,
        components: [
          { type: 10, content: '-# Decision: pending' },
          { type: 10, content: '-# Rejected: no' },
        ],
      },
    ]);
  });

  it('refuses a line break in a Chart yLabel, which heads its text table form', () => {
    expect(issuesFor(barChart({ yLabel: 'Seconds\nper run' }), 'discord')).toEqual([
      expect.stringContaining('as one in a Chart label does'),
    ]);
  });

  it('closes a card it could not read within Discord’s 4,000 characters, however long a handler’s failure text', () => {
    const failure = `Approved, but applying it failed: ${'stack frame '.repeat(500)}`;
    const [container] = closedDiscordText(`Install?\n\n${'package '.repeat(400)}\n\n${failure}`, failure);
    const parts = container!.components!;
    expect(parts.reduce((sum, c) => sum + c.content!.length, 0)).toBeLessThanOrEqual(4000);
    expect(parts.at(-1)!.content).toMatch(/^-# Approved, but applying it failed: stack frame/);
    expect(parts[0]!.content).toMatch(/^Install\?/);
  });

  it('closes a full card within Discord’s 4,000 characters, trimming its longest text for a long outcome', () => {
    const open = [
      {
        type: 17,
        components: [
          { type: 10, content: '## Ship' },
          { type: 10, content: 'x'.repeat(3960) },
          { type: 10, content: '-# Decision: pending' },
          { type: 1, components: [{ type: 2, style: 4, label: 'Reject' }] },
        ],
      },
    ];
    const [container] = closedDiscordComponents(open, `Approved, but applying it failed: ${'e'.repeat(2000)}`);
    const parts = container!.components!;
    expect(parts.reduce((sum, c) => sum + c.content!.length, 0)).toBeLessThanOrEqual(4000);
    expect(parts[0]!.content).toBe('## Ship');
    expect(parts.at(-1)!.content!.length).toBeGreaterThanOrEqual(1000);
    expect(open[0]!.components[1]!.content).toHaveLength(3960);
  });

  it.each([
    ['a body cut for a long outcome', () => closedDiscordText(`T\n\n${'😀'.repeat(2500)}\n\nDone`, 'Done')],
    [
      'a card trimmed for a long outcome',
      () =>
        closedDiscordComponents(
          [
            {
              type: 17,
              components: [
                { type: 10, content: '😀'.repeat(1990) },
                { type: 10, content: '-# Decision: pending' },
                { type: 1, components: [] },
              ],
            },
          ],
          `Failed: ${'e'.repeat(1500)}`,
        ),
    ],
    ['an outcome longer than the card', () => closedDiscordText('T\n\nx', `x${'😀'.repeat(3000)}`)],
  ])('cuts %s on a whole emoji, never half of one', (_name, close) => {
    for (const part of close()[0]!.components!) {
      expect(() => encodeURIComponent(part.content!)).not.toThrow();
      expect(part.content!.length).toBeLessThanOrEqual(4000);
    }
  });

  it('closes a Discord card that has no pending line by adding the outcome at its end', () => {
    expect(
      closedDiscordComponents(
        [
          {
            type: 17,
            accent_color: 0x5865f2,
            components: [
              { type: 10, content: '## New secret: EXAMPLE_KEY' },
              { type: 1, components: [{ type: 2, style: 1, label: 'Enter secret' }] },
            ],
          },
        ],
        'Replaced by a newer request\nnothing was stored.',
      ),
    ).toEqual([
      {
        type: 17,
        accent_color: 0x80848e,
        components: [
          { type: 10, content: '## New secret: EXAMPLE_KEY' },
          { type: 10, content: '-# Replaced by a newer request\n-# nothing was stored.' },
        ],
      },
    ]);
  });
});
