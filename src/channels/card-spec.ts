import { defineCatalog, type PromptContext, type Spec } from '@json-render/core';
import { CardSpecError, schema, standardComponentDefinitions, toCard, type CardLimits } from '@json-render/chat';
import { createEmojiConverter } from '@chat-adapter/shared';
import { cardToDiscordPayload, DiscordContentFormat } from '@chat-adapter/discord';
import { ValidationError } from '@chat-adapter/shared';
import { cardToBlockKit } from '@chat-adapter/slack';
import {
  Actions,
  Button,
  Card,
  CardText,
  Field,
  Fields,
  type CardChild,
  type CardElement,
  type ChartElement,
  type TableElement,
  type TextElement,
} from 'chat';
import { z } from 'zod';

import { isChannelVariant } from '../types.js';
import { chartDrawable } from './card-chart.js';

// A Button sends a click back to the agent, and clicks ride the choice-card flow, so display cards carry links only.
const { Button: _clickBack, ...display } = standardComponentDefinitions;

const richCell = z
  .object({
    text: z.string().min(1),
    url: z.string().url().optional(),
    style: z.enum(['tag', 'bold']).optional(),
    value: z.number().optional(),
  })
  .strict()
  .refine((cell) => cell.value === undefined || (cell.url === undefined && cell.style === undefined), {
    message: 'a cell with a value sorts as a number and takes no url or style',
  });
type RichCell = z.infer<typeof richCell>;
type LinkTarget = { label: string; url: string };

const components = {
  ...display,
  Text: {
    ...display.Text,
    props: display.Text.props
      .extend({ button: display.LinkButton.props.strict().optional() })
      .refine((text) => !(text.button && text.style === 'muted'), {
        message: 'a muted Text cannot carry a button',
        path: ['button'],
      }),
    description: 'A paragraph of markdown text. Use muted for footnotes. button shows a link button beside it.',
  },
  Field: {
    ...display.Field,
    description: 'One label and value pair inside Fields. The value may span lines and use **bold**.',
  },
  Actions: { ...display.Actions, description: 'Row of LinkButton elements that open URLs.' },
  LinkButton: {
    ...display.LinkButton,
    props: display.LinkButton.props.extend({ style: z.enum(['primary']).optional() }),
    description: 'Button that opens a URL. primary highlights it on Slack.',
  },
  Table: {
    ...display.Table,
    props: display.Table.props.extend({
      rows: z.array(z.array(z.union([display.Table.props.shape.rows.element.element, richCell]))),
      pageSize: z.number().int().min(1).max(100).optional(),
    }),
    description:
      'Table for row data. Every row has one cell per header. A cell is a string, { text, url } for a link, { text, style } or { text, value } to sort by number. pageSize pages the rows on Slack. Slack and Discord left-align every column, so align is ignored.',
  },
};

type CardText = TextElement & { button?: LinkTarget };
type CardTable = TableElement & { cells?: RichCell[][] };

/**
 * json-render passes a Table's cells through as the agent wrote them. Every reader of `rows` expects text, so a rich
 * cell's text goes there and the cell itself goes in `cells`, which only the Slack conversion reads.
 */
function splitRichCells(children: CardChild[]): CardChild[] {
  return children.map((child): CardChild => {
    if (child.type === 'section') return { ...child, children: splitRichCells(child.children) };
    if (child.type !== 'table') return child;
    const rows = child.rows as Array<Array<string | RichCell>>;
    if (rows.every((row) => row.every((cell) => typeof cell === 'string'))) return child;
    const cells = rows.map((row) => row.map((cell) => (typeof cell === 'string' ? { text: cell } : cell)));
    return { ...child, rows: cells.map((row) => row.map((cell) => cell.text)), cells } as CardTable;
  });
}

// Slack's adapter degrades content past Block Kit's caps instead of refusing it: a second table becomes a code block
// and a chart past a cap becomes text. Refusing tells the agent to split or trim the card.
const SLACK_LIMITS: CardLimits = {
  tables: 1,
  charts: 2,
  fields: 10,
  tableRows: 100,
  tableColumns: 20,
  chartTitle: 50,
  chartLabel: 20,
  chartSeries: 12,
  chartPoints: 20,
};

const isSlack = (channelType: string) => channelType === 'slack' || isChannelVariant(channelType, 'slack');
const isDiscord = (channelType: string) => channelType === 'discord' || isChannelVariant(channelType, 'discord');

function limitsFor(channelType: string): CardLimits | undefined {
  return isSlack(channelType) ? SLACK_LIMITS : undefined;
}

// Block Kit caps: Slack refuses a message past 50 blocks, an actions block past 25 elements or a button URL past
// 3,000 characters, and the adapter cuts
// section and context text at 3,000 characters (two fewer for bold Text) and a field at 2,000 with its markup.
const SLACK_MAX_BLOCKS = 50;
const SLACK_MAX_ACTIONS = 25;
const SLACK_MAX_URL = 3000;
const SLACK_MAX_TEXT = 3000;
const SLACK_MAX_FIELD = 2000;
const slackEmoji = createEmojiConverter('slack');

function flatten(children: CardChild[]): CardChild[] {
  return children.flatMap((child) => (child.type === 'section' ? [child, ...flatten(child.children)] : [child]));
}

type SlackBlock = { type: string; [key: string]: unknown };
type SlackCell = { type: string; [key: string]: unknown };

const hasButton = (child: CardChild): child is CardText => child.type === 'text' && Boolean((child as CardText).button);
const hasCells = (child: CardChild): child is CardTable =>
  child.type === 'table' && Boolean((child as CardTable).cells);

function slackLinkButton(button: LinkTarget): SlackBlock {
  const [row] = cardToBlockKit({
    type: 'card',
    children: [{ type: 'actions', children: [{ type: 'link-button', ...button }] }],
  });
  return (row as unknown as { elements: SlackBlock[] }).elements[0]!;
}

function slackCell(cell: RichCell, plain: SlackCell): SlackCell {
  const text = slackEmoji(cell.text);
  if (cell.value !== undefined) return { type: 'raw_number', value: cell.value, text };
  if (!cell.url && !cell.style) return plain;
  const style = cell.style === 'tag' ? { code: true } : cell.style === 'bold' ? { bold: true } : undefined;
  const element = { ...(cell.url ? { type: 'link', url: cell.url } : { type: 'text' }), text, ...(style && { style }) };
  return { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [element] }] };
}

/**
 * The adapter writes a subtitle into its context block as written, so **bold** would show its asterisks; as a muted
 * Text it gets the same block through the adapter's bold conversion. The image moves with it to keep its place.
 */
function slackSubtitleAsText(card: CardElement): CardElement {
  if (!card.subtitle) return card;
  const { subtitle, imageUrl, ...rest } = card;
  const image: CardChild[] = imageUrl ? [{ type: 'image', url: imageUrl, alt: card.title || 'Card image' }] : [];
  return { ...rest, children: [{ type: 'text', content: subtitle, style: 'muted' }, ...image, ...card.children] };
}

const SLACK_CODE = /```[\s\S]*?```|`[^`\n]+`/g;

/**
 * The adapter turns **bold** into Slack's *bold* inside code too, which would change the code an approval shows. Here
 * only the `**` outside code count, paired in order within a line as the adapter pairs them, so bold around a code
 * span still converts. One pass, no backtracking.
 */
function slackBold(text: string): string {
  const source = slackEmoji(text);
  const code: Array<[number, number]> = [...source.matchAll(SLACK_CODE)].map((m) => [m.index, m.index + m[0].length]);
  const paired = new Set<number>();
  let open = -1;
  let span = 0;
  for (let i = 0; i < source.length; i++) {
    while (span < code.length && code[span]![1] <= i) span++;
    const inCode = span < code.length && code[span]![0] <= i;
    if (source[i] === '\n') open = -1;
    if (inCode || source[i] !== '*' || source[i + 1] !== '*') continue;
    if (open >= 0 && i - open > 2) {
      paired.add(open).add(i);
      open = -1;
    } else open = i;
    i++;
  }
  let out = '';
  for (let i = 0; i < source.length; i++) {
    out += source[i];
    if (paired.has(i)) i++;
  }
  return out;
}

function withCodeKept(block: SlackBlock, element: CardChild): SlackBlock {
  if (element.type === 'text' && block.type === 'section') {
    const content = cut(slackBold(element.content), element.style === 'bold' ? SLACK_MAX_TEXT - 2 : SLACK_MAX_TEXT);
    return { ...block, text: { type: 'mrkdwn', text: element.style === 'bold' ? `*${content}*` : content } };
  }
  if (element.type === 'text' && block.type === 'context')
    return { ...block, elements: [{ type: 'mrkdwn', text: cut(slackBold(element.content), SLACK_MAX_TEXT) }] };
  if (element.type === 'fields' && block.type === 'section')
    return {
      ...block,
      fields: element.children.map((field) => ({
        type: 'mrkdwn',
        text: cut(`*${slackBold(field.label)}*\n${slackBold(field.value)}`, SLACK_MAX_FIELD),
      })),
    };
  return block;
}

/**
 * The one cut every card text takes: at most `max` UTF-16 units, an ellipsis included, ending on a whole code point,
 * so a cut never leaves half an emoji.
 */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let kept = '';
  for (const point of text) {
    if (kept.length + point.length > max - 1) break;
    kept += point;
  }
  return `${kept.trimEnd()}…`;
}

/**
 * The Block Kit a card posts as on Slack: the adapter's own conversion, with the subtitle's markdown converted, a
 * Text's button as its section's accessory and a Table's rich cells in its
 * data_table. The adapter writes one block per element below a section, after one each for the card's title and
 * image, which is how a block is matched to the element it came from.
 */
export function slackCardBlocks(original: CardElement): SlackBlock[] {
  const card = slackSubtitleAsText(original);
  const blocks = cardToBlockKit(card) as SlackBlock[];
  const elements = flatten(card.children).filter((child) => child.type !== 'section');
  const rich = elements.some((child) => hasButton(child) || hasCells(child));
  const head = [card.title, card.subtitle, card.imageUrl].filter(Boolean).length;
  if (blocks.length !== head + elements.length) {
    if (rich)
      throw new Error('the Slack adapter no longer writes one block per card element; slackCardBlocks needs updating');
    return blocks;
  }
  return blocks.map((adapterBlock, i) => {
    const element = elements[i - head];
    if (!element) return adapterBlock;
    const block = withCodeKept(adapterBlock, element);
    if (hasButton(element)) return { ...block, accessory: slackLinkButton(element.button!) };
    if (hasCells(element) && block.type === 'data_table') {
      const [header, ...rows] = block.rows as SlackCell[][];
      return {
        ...block,
        rows: [header, ...element.cells!.map((row, r) => row.map((cell, c) => slackCell(cell, rows[r]![c]!)))],
      };
    }
    return block;
  });
}

/**
 * What would not reach Slack whole, read from the converter the adapter posts with (`cardToBlockKit`), so its own
 * rules decide which tables and charts it shows natively. Text is measured after the adapter's emoji conversion,
 * which only grows it, and before its markdown conversion, which only shrinks it, so a long Text is never cut
 * unnoticed. A title, button label or alt text past its cap is shortened with an ellipsis, and that is allowed.
 */
function slackLosses(card: CardElement): string[] {
  const blocks = slackCardBlocks(card);
  const children = flatten(card.children);
  const count = (types: string[]) => blocks.filter((block) => types.includes(block.type)).length;
  const issues: string[] = [];
  if (blocks.length > SLACK_MAX_BLOCKS)
    issues.push(
      `the card makes ${blocks.length} Slack blocks and Slack takes ${SLACK_MAX_BLOCKS}; merge Text elements`,
    );
  if (count(['table', 'data_table']) < children.filter((child) => child.type === 'table').length)
    issues.push('a Table would reach Slack as plain text: keep its headers and cells under 10,000 characters in all');
  if (children.some((child) => child.type === 'table' && child.caption && child.rows.length === 0))
    issues.push('a Table with no rows loses its caption on Slack; put the caption in a Text');
  if (count(['data_visualization']) < children.filter((child) => child.type === 'chart').length)
    issues.push('a Chart would reach Slack as plain text: give every category and every series a distinct label');
  const over = (text: string, cap: number) => slackEmoji(text).length > cap;
  if (card.subtitle && over(card.subtitle, SLACK_MAX_TEXT))
    issues.push(`the Card subtitle is over ${SLACK_MAX_TEXT} characters, where Slack cuts it`);
  for (const child of children) {
    if (child.type === 'text' && over(child.content, child.style === 'bold' ? SLACK_MAX_TEXT - 2 : SLACK_MAX_TEXT))
      issues.push(`a Text element is over ${SLACK_MAX_TEXT} characters, where Slack cuts it; split it`);
    if (hasButton(child) && child.button!.url.length > SLACK_MAX_URL)
      issues.push(`a Text button URL is over ${SLACK_MAX_URL} characters, which Slack refuses`);
    if (child.type === 'fields')
      for (const field of child.children)
        if (slackEmoji(field.label).length + slackEmoji(field.value).length > SLACK_MAX_FIELD - 3)
          issues.push(
            `the Field "${field.label.slice(0, 40)}" is over ${SLACK_MAX_FIELD} characters, where Slack cuts it`,
          );
    if (child.type === 'actions') {
      if (child.children.length > SLACK_MAX_ACTIONS)
        issues.push(`an Actions element holds ${child.children.length} buttons and Slack takes ${SLACK_MAX_ACTIONS}`);
      for (const button of child.children)
        if (button.type === 'link-button' && button.url.length > SLACK_MAX_URL)
          issues.push(`a LinkButton URL is over ${SLACK_MAX_URL} characters, which Slack refuses`);
    }
  }
  return issues;
}

const codeBlock = (text: string) => `\`\`\`\n${text}\n\`\`\``;

/** Discord's small grey text, which applies to one line at a time. */
const subtext = (text: string) =>
  text
    .split('\n')
    .map((line) => (line.trim() ? `-# ${line}` : line))
    .join('\n');

/**
 * Columns padded to their widest cell and two spaces apart, with no rules, as a monospaced table reads best. Widths are
 * counted as the Chat SDK's own text table counts them, so this one is never the longer of the two. The padded size is
 * worked out before any padding: a table that would pass Discord's 4,000 characters is joined unpadded instead, at a
 * cost linear in its text, since one long cell would otherwise widen every row.
 */
function alignedTable(headers: string[], rows: string[][]): string {
  const all = [headers, ...rows];
  const widths = headers.map(() => 0);
  let text = 0;
  for (const row of all)
    for (const [c, width] of widths.entries()) {
      const length = (row[c] ?? '').length;
      text += length;
      if (length > width) widths[c] = length;
    }
  const rowWidth = widths.reduce((sum, w) => sum + w, 0) + 2 * (widths.length - 1);
  if (all.length * (rowWidth + 1) > DISCORD_MAX_TEXT || text > DISCORD_MAX_TEXT)
    return all
      .map((row) =>
        headers
          .map((_, c) => row[c] ?? '')
          .join('  ')
          .trimEnd(),
      )
      .join('\n');
  return all
    .map((row) =>
      headers
        .map((_, c) => (row[c] ?? '').padEnd(widths[c]!))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

/** A chart's title, with the unit its y axis would show, which a text table has nowhere else to put. */
function chartHeading({ title, chart }: ChartElement): string {
  return `**${title}**${chart.type !== 'pie' && chart.yLabel ? ` (${chart.yLabel})` : ''}`;
}

/** A chart's data as a text table, value by position as the chart draws it. */
function chartTable({ chart }: ChartElement): string {
  if (chart.type === 'pie')
    return alignedTable(
      ['', 'Value'],
      chart.segments.map((s) => [s.label, String(s.value)]),
    );
  const rows = chart.categories.map((category, i) => [
    category,
    ...chart.series.map((s) => String(s.data[i]?.value ?? '')),
  ]);
  return alignedTable([chart.xLabel ?? '', ...chart.series.map((s) => s.name)], rows);
}

const DISCORD_BUTTONS_PER_ROW = 5;
const DISCORD_MAX_MEDIA_DESCRIPTION = 1024;

/**
 * Discord markdown has no tables, so a Table goes out as a monospaced text table in a code block, which keeps its
 * columns lined up; the adapter's own rendering is GFM pipe syntax, which Discord shows as written. A Chart becomes an
 * attached image, collected into `charts` in attachment order. Fields read one per line and muted Text as Discord's
 * subtext. A Section is spread into the card, because the adapter's V2 Section puts all its text ahead of its other
 * children; a Text with a button becomes a Section of its own, which the adapter shows with the button beside the
 * text.
 */
function discordChildren(children: CardChild[], charts: ChartElement[], styled: boolean): CardChild[] {
  return children.flatMap((child): CardChild[] => {
    if (child.type === 'section') return discordChildren(child.children, charts, styled);
    if (hasButton(child)) {
      const { button, ...text } = child;
      return [
        { type: 'section', children: [text, { type: 'actions', children: [{ type: 'link-button', ...button! }] }] },
      ];
    }
    if (styled && child.type === 'text' && child.style === 'muted')
      return [{ type: 'text', content: subtext(child.content) }];
    if (child.type === 'fields') {
      if (!child.children.length) return [];
      // One line per field reads tightest; a value that spans lines would run into the next label, so those stack.
      const stacked = !styled || child.children.some((f) => f.value.includes('\n'));
      const lines = child.children.map((f) => (stacked ? `**${f.label}**\n${f.value}` : `**${f.label}**  ${f.value}`));
      return [{ type: 'text', content: lines.join(stacked ? '\n\n' : '\n') }];
    }
    if (child.type === 'table') {
      const table = codeBlock(alignedTable(child.headers, child.rows));
      const caption = styled ? `**${child.caption}**` : `*${child.caption}*`;
      return [{ type: 'text', content: child.caption ? `${caption}\n${table}` : table }];
    }
    if (child.type === 'chart') {
      // A chart past Discord's ten images, or one the host cannot draw legibly (too many points or series, no font for
      // its labels, no room for its bars), goes out as text, as every chart did before images.
      if (charts.length >= DISCORD_MAX_ATTACHMENTS || !chartDrawable(child))
        return [{ type: 'text', content: `${chartHeading(child)}\n${codeBlock(chartTable(child))}` }];
      const url = `attachment://chart_${charts.length}.png`;
      charts.push(child);
      const alt = `${chartHeading(child)}\n${chartTable(child)}`;
      return [{ type: 'image', url, alt: cut(alt, DISCORD_MAX_MEDIA_DESCRIPTION) }];
    }
    if (child.type === 'actions' && child.children.length > DISCORD_BUTTONS_PER_ROW) {
      const rows: CardChild[] = [];
      for (let i = 0; i < child.children.length; i += DISCORD_BUTTONS_PER_ROW)
        rows.push({ ...child, children: child.children.slice(i, i + DISCORD_BUTTONS_PER_ROW) });
      return rows;
    }
    return [child];
  });
}

export type V2Component = {
  type: number;
  components?: V2Component[];
  content?: string;
  description?: string;
  items?: Array<{ description?: string }>;
  label?: string;
  url?: string;
  style?: number;
  accent_color?: number;
  accessory?: V2Component;
};

export interface DiscordCardPayload {
  flags: number;
  components: V2Component[];
  /** The charts to attach, `charts[i]` as `chart_<i>.png`. */
  charts: ChartElement[];
}

/**
 * The Components V2 message a card posts as on Discord: a container headed by the title, the subtitle as subtext. A
 * client can hide embeds and still show components, and an embed card there showed only its buttons. A card whose
 * styled text would pass Discord's 4,000 characters goes out in the plain forms instead (a `#` title, the subtitle
 * and muted text as written, stacked fields), which are never longer than the adapter's own rendering, so any card that
 * fit before still fits. Throws the adapter's ValidationError past Discord's 40-component or 4,000-character caps.
 */
export function discordCardPayload(card: CardElement, literal = false): DiscordCardPayload {
  try {
    return buildDiscordPayload(card, true, literal);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    return buildDiscordPayload(card, false, literal);
  }
}

function buildDiscordPayload(card: CardElement, styled: boolean, literal: boolean): DiscordCardPayload {
  const charts: ChartElement[] = [];
  const head: CardChild[] = [
    ...(card.title ? [{ type: 'text', content: `${styled ? '##' : '#'} ${card.title}` } as const] : []),
    ...(card.subtitle ? [{ type: 'text', content: styled ? subtext(card.subtitle) : card.subtitle } as const] : []),
    ...(card.imageUrl ? [{ type: 'image', url: card.imageUrl } as const] : []),
  ];
  const children = [...head, ...discordChildren(card.children, charts, styled)];
  const { flags, components } = cardToDiscordPayload(
    { type: 'card', children },
    { contentFormat: DiscordContentFormat.ComponentsV2 },
  ) as { flags: number; components: V2Component[] };
  return { flags, components: literal ? withLiteralTexts(components, literalTexts(children)) : components, charts };
}

/**
 * The adapter turns `{{emoji:name}}` into an emoji, code included, and may change text in other ways. A question is
 * posted with its text as written, as it was before cards, so a command shown for approval is the one approved: each
 * Text Display the adapter writes is given back, in order, the text it was made from.
 */
function literalTexts(children: CardChild[]): string[] {
  return children.flatMap((child) => {
    if (child.type === 'text') return [child.content];
    if (child.type === 'section') return literalTexts(child.children);
    return [];
  });
}

function withLiteralTexts(components: V2Component[], texts: string[]): V2Component[] {
  let next = 0;
  const put = (list: V2Component[]): V2Component[] =>
    list.map((c) => {
      if (c.type === DISCORD_TEXT_DISPLAY) {
        if (next >= texts.length) throw new Error('the Discord adapter wrote a Text Display for no text');
        return { ...c, content: texts[next++] };
      }
      return c.components ? { ...c, components: put(c.components) } : c;
    });
  const result = put(components);
  if (next !== texts.length) throw new Error('the Discord adapter dropped a text; withLiteralTexts needs updating');
  if (texts.reduce((sum, t) => sum + t.length, 0) > DISCORD_MAX_TEXT)
    throw new ValidationError(
      'discord',
      `Discord Components v2 messages allow up to ${DISCORD_MAX_TEXT} characters across all text`,
    );
  return result;
}

/**
 * A line break in a table cell breaks its columns, and a code fence in one ends the code block it is drawn in. A
 * Chart's labels count too: a chart the host cannot draw goes out as a text table.
 */
function discordLosses(card: CardElement): string[] {
  const cells = flatten(card.children).flatMap((child) => {
    if (child.type === 'table') return [child.headers, ...child.rows].flat();
    if (child.type !== 'chart') return [];
    const { chart } = child;
    if (chart.type === 'pie') return chart.segments.map((segment) => segment.label);
    return [chart.xLabel ?? '', chart.yLabel ?? '', ...chart.categories, ...chart.series.map((series) => series.name)];
  });
  const issues: string[] = [];
  if (cells.some((cell) => /[\r\n]/.test(cell)))
    issues.push(
      'Discord can show a Table or Chart as text, where a line break in a header or cell breaks its columns, as one in a Chart label does; put that content in a Text',
    );
  if (cells.some((cell) => cell.includes('```')))
    issues.push(
      'Discord can show a Table or Chart in a code block, which a ``` in a header or cell would end, as one in a Chart label would; put that content in a Text',
    );
  return issues;
}

// Discord refuses a message with a link button or image description past these, or more attachments; the adapter
// checks the component and text caps itself.
const DISCORD_MAX_LABEL = 80;
const DISCORD_MAX_URL = 512;
const DISCORD_MAX_ATTACHMENTS = 10;

function discordRefusals(card: CardElement): string[] {
  let payload: DiscordCardPayload;
  try {
    payload = discordCardPayload(card);
  } catch (err) {
    if (err instanceof ValidationError) return [err.message];
    throw err;
  }
  const all = (components: V2Component[]): V2Component[] =>
    components.flatMap((c) => [c, ...all(c.components ?? []), ...(c.accessory ? [c.accessory] : [])]);
  const buttons = all(payload.components).filter((c) => c.url !== undefined || c.label !== undefined);
  const issues: string[] = [];
  const descriptions = all(payload.components).flatMap((c) => [
    c.description,
    ...(c.items ?? []).map((i) => i.description),
  ]);
  if (descriptions.some((description) => (description ?? '').length > DISCORD_MAX_MEDIA_DESCRIPTION))
    issues.push(`an Image alt is over ${DISCORD_MAX_MEDIA_DESCRIPTION} characters, which Discord refuses`);
  if (buttons.some((button) => (button.label ?? '').length > DISCORD_MAX_LABEL))
    issues.push(`a LinkButton label is over ${DISCORD_MAX_LABEL} characters, which Discord refuses`);
  if (buttons.some((button) => (button.url ?? '').length > DISCORD_MAX_URL))
    issues.push(`a LinkButton URL is over ${DISCORD_MAX_URL} characters, which Discord refuses`);
  return issues;
}

// A question card: an approval or an ask_user_question. Its buttons ride the `ncq:` click flow, whose handlers read
// the question id and option index back from the button.

const QUESTION_PENDING = 'Decision: pending';
const QUESTION_PENDING_ACCENT = 0xf5a623;
const RESOLVED_ACCENT = 0x80848e;
const DISCORD_SUCCESS_BUTTON = 3;
const DISCORD_PRIMARY_BUTTON = 1;
export const DISCORD_COMPONENTS_V2 = 1 << 15;
const DISCORD_ACTION_ROW = 1;
const DISCORD_TEXT_DISPLAY = 10;
const DISCORD_CONTAINER = 17;
const DISCORD_MAX_TEXT = 4000;
const SLACK_MAX_QUESTION_FIELDS = 10;

interface QuestionOption {
  label: string;
  style?: 'primary' | 'danger';
}

export interface QuestionCardInput {
  title: string;
  question: string;
  questionId: string;
  options: QuestionOption[];
  /** Who chose what, once answered: the card then has no buttons. */
  decision?: string;
}

const BULLET = /^[•*-]\s+(.+)$/;
const LIST_LINE = /^(\s+\S|\s*[•*-]\s)/;
const LABELLED = /^(?:\*\*([^*:\n]{1,40}?):?\*\*:?|([^*:\n`[\]]{1,40}?):)\s+(\S.*)$/;

/**
 * A question that ends in a list of "Label: value" bullets reads as a grid of fields, as a status reads on a card. Any
 * bullet in that list without a label keeps the whole list in the text, so nothing is reordered or dropped.
 */
export function splitQuestionFields(question: string): {
  lead: string;
  fields: Array<{ label: string; value: string }>;
} {
  const lines = question.trimEnd().split('\n');
  let start = lines.length;
  while (start > 0 && BULLET.test(lines[start - 1]!)) start--;
  const bullets = lines.slice(start);
  // A list that starts above, nested or indented, keeps its shape in the text, blank lines between items or not.
  let above = start - 1;
  while (above >= 0 && !lines[above]!.trim()) above--;
  if (above >= 0 && LIST_LINE.test(lines[above]!)) return { lead: question, fields: [] };
  const fields = bullets.map((line) => {
    const match = LABELLED.exec(BULLET.exec(line)![1]!.trim());
    return match ? { label: (match[1] ?? match[2])!.trim(), value: match[3]!.trim() } : null;
  });
  const usable =
    fields.length >= 2 &&
    fields.length <= SLACK_MAX_QUESTION_FIELDS &&
    fields.every(
      (field) => field && slackEmoji(field.label).length + slackEmoji(field.value).length <= SLACK_MAX_FIELD - 3,
    );
  if (!usable) return { lead: question, fields: [] };
  return { lead: lines.slice(0, start).join('\n').trim(), fields: fields as Array<{ label: string; value: string }> };
}

export function questionCard(input: QuestionCardInput): CardElement {
  const { lead, fields } = splitQuestionFields(input.question);
  const children: CardChild[] = [];
  if (lead) children.push(CardText(lead));
  if (fields.length) children.push(Fields(fields.map((field) => Field(field))));
  children.push(CardText(input.decision ? `Decision: ${input.decision}` : QUESTION_PENDING, { style: 'muted' }));
  if (!input.decision)
    children.push(
      Actions(
        input.options.map((option, index) =>
          Button({
            id: `ncq:${input.questionId}:${index}`,
            label: option.label,
            value: String(index),
            ...(option.style ? { style: option.style } : {}),
          }),
        ),
      ),
    );
  return Card({ title: input.title, children });
}

/** An open question on Discord: amber, with its primary choice green, as a go-ahead reads. */
export function discordQuestionPayload(input: QuestionCardInput): { flags: number; components: V2Component[] } {
  const { flags, components } = discordCardPayload(questionCard(input), true);
  const recolor = (component: V2Component): V2Component => ({
    ...component,
    ...(component.style === DISCORD_PRIMARY_BUTTON && component.label !== undefined && !component.url
      ? { style: DISCORD_SUCCESS_BUTTON }
      : {}),
    ...(component.components ? { components: component.components.map(recolor) } : {}),
  });
  return {
    flags,
    components: components.map((component) =>
      component.type === DISCORD_CONTAINER
        ? recolor({ ...component, accent_color: input.decision ? RESOLVED_ACCENT : QUESTION_PENDING_ACCENT })
        : recolor(component),
    ),
  };
}

/**
 * A posted Components V2 card, closed: its buttons gone, grey, and `outcome` in place of the pending line, or of the
 * outcome a previous close wrote (a reason that follows a rejection), else below the rest. A V2 message takes no plain
 * content, so a close edits the components it already has.
 */
const MIN_OUTCOME = 1000;

/** Cuts the longest text other than `keep` until all the text fits Discord's 4,000 characters. */
function trimToBudget(components: V2Component[], keep: V2Component): void {
  const all = (list: V2Component[]): V2Component[] => list.flatMap((c) => [c, ...all(c.components ?? [])]);
  const displays = all(components).filter((c) => c.type === DISCORD_TEXT_DISPLAY && c !== keep);
  let excess = all(components).reduce((sum, c) => sum + (c.content?.length ?? 0), 0) - DISCORD_MAX_TEXT;
  while (excess > 0 && displays.length) {
    const longest = displays.reduce((a, b) => ((b.content?.length ?? 0) > (a.content?.length ?? 0) ? b : a));
    const length = longest.content?.length ?? 0;
    if (length <= 1) break;
    const next = Math.max(1, length - excess);
    longest.content = cut(longest.content!, next);
    excess -= length - longest.content.length;
  }
}

export function closedDiscordComponents(components: V2Component[], outcome: string): V2Component[] {
  const texts = (list: V2Component[]): number =>
    list.reduce((sum, c) => sum + (c.content?.length ?? 0) + texts(c.components ?? []), 0);
  const hasRows = (list: V2Component[]): boolean =>
    list.some((c) => c.type === DISCORD_ACTION_ROW || hasRows(c.components ?? []));
  const strip = (list: V2Component[]): V2Component[] =>
    list
      .filter((c) => c.type !== DISCORD_ACTION_ROW)
      .map((c) => (c.components ? { ...c, components: strip(c.components) } : { ...c }));
  // The pending line is the text just above an open card's buttons; a closed card's outcome is its last line.
  const source = components.find((c) => c.type === DISCORD_CONTAINER)?.components ?? components;
  const row = source.findIndex((c) => c.type === DISCORD_ACTION_ROW);
  const pending = subtext(QUESTION_PENDING);
  const closed = strip(components);
  const holder = closed.find((c) => c.type === DISCORD_CONTAINER)?.components ?? closed;
  const last = holder[holder.length - 1];
  let at = -1;
  if (row > 0 && source[row - 1]!.type === DISCORD_TEXT_DISPLAY && source[row - 1]!.content === pending) at = row - 1;
  else if (!hasRows(components) && last?.type === DISCORD_TEXT_DISPLAY && last.content?.startsWith('-# '))
    at = holder.length - 1;
  const used = texts(closed) - (at >= 0 ? (holder[at]!.content?.length ?? 0) : 0);
  // The outcome keeps at least MIN_OUTCOME of its text; the card's longest text gives way for it.
  const full = subtext(outcome);
  const line: V2Component = {
    type: DISCORD_TEXT_DISPLAY,
    content: cut(full, Math.max(DISCORD_MAX_TEXT - used, Math.min(full.length, MIN_OUTCOME))),
  };
  if (at >= 0) holder[at] = line;
  else holder.push(line);
  trimToBudget(closed, line);
  return closed.map((c) => (c.type === DISCORD_CONTAINER ? { ...c, accent_color: RESOLVED_ACCENT } : c));
}

/**
 * A card that could not be read back, closed with what the host still has: its text with no buttons, the outcome as
 * the last line, as a card read back is closed, so a later close (a reason after a rejection) replaces it.
 */
export function closedDiscordText(text: string, outcome: string): V2Component[] {
  const head = text.endsWith(outcome) ? text.slice(0, text.length - outcome.length).trimEnd() : text;
  // The outcome, however long (a handler's error text has no cap), leaves the body at least a quarter of the budget.
  const line = cut(subtext(outcome), head ? DISCORD_MAX_TEXT - MIN_OUTCOME : DISCORD_MAX_TEXT);
  const body = head ? [{ type: DISCORD_TEXT_DISPLAY, content: cut(head, DISCORD_MAX_TEXT - line.length) }] : [];
  return [
    {
      type: DISCORD_CONTAINER,
      accent_color: RESOLVED_ACCENT,
      components: [...body, { type: DISCORD_TEXT_DISPLAY, content: line }],
    },
  ];
}

/** json-render turns an inner Card into a Section and keeps only its text, so its image would vanish. */
function nestedCards(spec: Spec): string[] {
  return Object.entries(spec.elements ?? {})
    .filter(([key, element]) => key !== spec.root && element?.type === 'Card')
    .map(([key]) => `${key}: only the root may be a Card; group with Section`);
}

export { CardSpecError };

export function renderCardSpec(spec: unknown, channelType: string): CardElement {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new CardSpecError(['spec must be an object']);
  const nested = nestedCards(spec as Spec);
  if (nested.length) throw new CardSpecError(nested);
  const built = toCard(spec as Spec, { components, limits: limitsFor(channelType) });
  const card = { ...built, children: splitRichCells(built.children) };
  const losses = isSlack(channelType)
    ? slackLosses(card)
    : isDiscord(channelType)
      ? [...discordLosses(card), ...discordRefusals(card)]
      : [];
  if (losses.length) throw new CardSpecError(losses);
  return card;
}

export function checkCardContent(
  content: Record<string, unknown>,
  channelType: string,
): { card: CardElement; fallbackText: string } | { issues: string[] } {
  const fallbackText = typeof content.fallbackText === 'string' ? content.fallbackText.trim() : '';
  const issues = fallbackText ? [] : ['fallbackText is required'];
  try {
    const card = renderCardSpec(content.spec, channelType);
    return issues.length ? { issues } : { card, fallbackText };
  } catch (err) {
    if (err instanceof CardSpecError) return { issues: [...issues, ...err.issues] };
    throw err;
  }
}

export function isAgentCardContent(content: Record<string, unknown> | null | undefined): boolean {
  return content?.type === 'card';
}

const SLACK_LIMIT_NOTES = [
  `Slack: at most ${SLACK_LIMITS.tables} Table, ${SLACK_LIMITS.charts} Charts and ${SLACK_LIMITS.fields} Fields per Fields element`,
  `${SLACK_LIMITS.tableRows} rows including the header and ${SLACK_LIMITS.tableColumns} columns per Table`,
  `${SLACK_LIMITS.chartPoints} categories, ${SLACK_LIMITS.chartSeries} series or segments, ${SLACK_LIMITS.chartLabel}-character labels and a ${SLACK_LIMITS.chartTitle}-character title per Chart`,
  `${SLACK_MAX_BLOCKS} blocks per card, ${SLACK_MAX_ACTIONS} LinkButtons per Actions, and ${SLACK_MAX_TEXT} characters per Text.`,
  'Discord: at most 4,000 characters of text, tables and charts included, and 40 components per card.',
].join(', ');

const DISPLAY_RULES: Record<string, string> = {
  'Pick components by the shape of the data: Fields for a few key numbers, Table for row data, Chart for a trend or a share of a whole, Actions for next steps.':
    'Pick components by the shape of the data: Fields for a few key numbers, Table for row data, Chart for a trend or a share of a whole, Actions for links.',
  'Text content uses markdown: **bold**, _italic_, `code` and [label](https://url). Do not use headings inside Text.':
    'Text content uses markdown: **bold**, _italic_ and `code`. Do not use headings inside Text. Put a link in a LinkButton, a Text button or a Table cell: Slack shows a [label](url) link inside Text as written.',
  'Field elements MUST be children of a Fields element. Button and LinkButton elements MUST be children of an Actions element.':
    'Field elements MUST be children of a Fields element. LinkButton elements MUST be children of an Actions element.',
};

function cardGuide(context: PromptContext): string {
  const defs = (
    context.catalog as { components: Record<string, { props: never; slots?: string[]; description: string }> }
  ).components;
  const lines = [
    'Post a card to the current conversation: a native Slack or Discord message with a header, fields, tables, charts and links. Use it for structured results such as tables, metrics, status and comparisons, not for ordinary conversation.',
    'It returns once the host has posted the card. If the spec breaks a rule below, nothing is posted and the result lists every problem; fix them and call again.',
    '',
    'spec: { "root": "<key>", "elements": { "<key>": { "type": "<component>", "props": { ... }, "children": ["<key>", ...] } } }',
    '',
    'Components:',
    ...Object.entries(defs).map(([name, def]) => {
      const children = def.slots?.includes('default') ? ' [accepts children]' : '';
      return `- ${name}: ${context.formatZodType(def.props)} - ${def.description}${children}`;
    }),
    '',
    'Rules:',
    ...(schema.defaultRules ?? []).map((rule) => `- ${DISPLAY_RULES[rule] ?? rule}`),
    `- ${SLACK_LIMIT_NOTES}`,
    '',
    'fallbackText (required): the same content as plain text. Search, thread history, the mobile app and the terminal show it; Slack and Discord show the card.',
  ];
  return lines.join('\n');
}

export function renderCardGuideModule(): string {
  const unmatched = Object.keys(DISPLAY_RULES).filter((rule) => !(schema.defaultRules ?? []).includes(rule));
  if (unmatched.length) throw new Error(`json-render rules changed; update DISPLAY_RULES: ${unmatched.join(' | ')}`);
  const guide = defineCatalog({ ...schema, promptTemplate: cardGuide }, { components }).prompt();
  return [
    '// Generated from src/channels/card-spec.ts by `pnpm card-guide:generate`. Do not edit.',
    `export const CARD_SPEC_GUIDE = ${JSON.stringify(guide)};`,
    '',
  ].join('\n');
}
