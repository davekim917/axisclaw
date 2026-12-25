/**
 * Outbound secret scrubber for text that might reach a user or a log. Defense in depth only: OneCLI keeps
 * credentials out of agents; this catches one that reached agent context anyway and is echoed outbound.
 */
import fs from 'fs';
import path from 'path';

import { log, setLogScrubber } from './log.js';

const secretValues = new Set<string>();

/** Shorter values are not registered, to avoid false-positive redactions. */
const MIN_LENGTH = 8;

export function registerSecrets(secrets: Record<string, string>): void {
  for (const value of Object.values(secrets)) {
    if (value && value.length >= MIN_LENGTH) {
      secretValues.add(value);
    }
  }
}

/**
 * Register `.env` values whose KEYS match credential-name patterns. An allowlist, not a blacklist: short config
 * values (e.g. NANOCLAW_DEFAULT_* slugs) would otherwise be redacted out of every message.
 */
const SECRET_KEY_PATTERNS: RegExp[] = [
  /_TOKEN(_|$)/,
  /_KEY(_|$)/,
  /_SECRET(_|$)/,
  /_PASSWORD(_|$)/,
  /_CREDENTIALS(_|$)/,
  /_OAUTH/,
  /_SIGNING/,
  /_PG_/,
  /_POSTGRES/,
  /_REDIS_URL/,
  /_DB_URL/,
  /_DATABASE_URL/,
];

function isLikelySecretKey(key: string): boolean {
  if (key.length === 0) return false;
  for (const pattern of SECRET_KEY_PATTERNS) {
    if (pattern.test(key)) return true;
  }
  return false;
}

export function registerSecretsFromEnv(envPath?: string): number {
  const filePath = envPath ?? path.join(process.cwd(), '.env');
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return 0;
  }

  let count = 0;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!isLikelySecretKey(key)) continue;
    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (value && value.length >= MIN_LENGTH) {
      secretValues.add(value);
      count++;
    }
    // A container gets a database password apart from its URL.
    const password = /^[a-z]+:\/\/[^:@/?#]*:([^@/?#]+)@/.exec(value)?.[1];
    if (password && password.length >= MIN_LENGTH) secretValues.add(password);
  }
  log.info('Registered secrets for scrubbing', { count });
  return count;
}

/** Credentials recognizable only with the surrounding text (header, CLI flag, query key); useless on a bare value. */
const CONTEXTUAL_SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/Authorization:\s*(?:Bearer|Basic|Digest)\s+[^\s'"]+/gi, 'Authorization: [REDACTED]'],
  [/-H\s+['"]?(?:X-API-Key|X-Auth-Token|X-Access-Token|Api-Key|X-Token)[:=]\s*[^'"\s]+['"]?/gi, '-H [REDACTED]'],
  [/(?:-u|--user)\s+[^:\s]+:[^\s]+/g, '-u [REDACTED]'],
  [/([?&])(api[_-]?key|token|access[_-]?token|password|passwd|pwd|auth|sig|signature)=[^&\s"'`]+/gi, '$1$2=[REDACTED]'],
];

// Only the first \beyJ in a token run can start a match; the lazy lookbehind stops each later one at the previous
// \beyJ instead of rescanning the run (greedy * in the lookbehind or no lookbehind at all is quadratic).
const JWT_SHAPE_PATTERN =
  /\beyJ(?<!\beyJ[A-Za-z0-9_-]+?eyJ)[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g;

/**
 * Token shapes recognizable from the value alone, safe on an isolated string. Exported so MCP config intake
 * (container-config.ts) rejects the same shapes this scrubs.
 */
export const TOKEN_SHAPE_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]'],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]'],
  [/\bxox[abeprs]-[A-Za-z0-9-]+\b/g, '[REDACTED]'],
  [/\bxapp-[A-Za-z0-9-]+\b/g, '[REDACTED]'],
  [/\bghp_[A-Za-z0-9]+\b/g, '[REDACTED]'],
  [/\bgh[ousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]'],
  [/\bglpat-[A-Za-z0-9_-]+\b/g, '[REDACTED]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED]'],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, '[REDACTED]'],
  [/\bhf_[A-Za-z0-9]{30,}\b/g, '[REDACTED]'],
  [JWT_SHAPE_PATTERN, '[REDACTED]'],
];

/**
 * Deliberately no high-entropy catch-all: every heuristic destroyed legitimate identifiers (model and table names,
 * digests, trace IDs). A novel vendor's token needs a one-line prefix addition.
 */
const NON_JWT_SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  ...CONTEXTUAL_SECRET_PATTERNS,
  ...TOKEN_SHAPE_PATTERNS.filter(([re]) => re !== JWT_SHAPE_PATTERN),
];

interface Span {
  start: number;
  end: number;
  repl: string;
}

function findOverlappingJwtSpans(text: string, re: RegExp, repl: string): Span[] {
  const scanner = new RegExp(re.source, re.flags);
  let match = scanner.exec(text);
  if (!match) return [];
  const spans: Span[] = [];
  let rangeStart = match.index;
  let rangeEnd = match.index + match[0].length;
  for (;;) {
    scanner.lastIndex = text.indexOf('.', match.index) + 1;
    match = scanner.exec(text);
    if (!match) break;
    const nextStart = match.index;
    const nextEnd = nextStart + match[0].length;
    if (nextStart <= rangeEnd) {
      if (nextEnd > rangeEnd) rangeEnd = nextEnd;
    } else {
      spans.push({ start: rangeStart, end: rangeEnd, repl });
      rangeStart = nextStart;
      rangeEnd = nextEnd;
    }
  }
  spans.push({ start: rangeStart, end: rangeEnd, repl });
  return spans;
}

function applyMergedSpans(text: string, spans: readonly Span[]): string {
  if (spans.length === 0) return text;
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  let out = '';
  let cursor = 0;
  let curStart = sorted[0].start;
  let curEnd = sorted[0].end;
  let curRepl = sorted[0].repl;
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i];
    if (next.start <= curEnd) {
      if (next.end > curEnd) curEnd = next.end;
      if (next.repl === '[REDACTED]') curRepl = '[REDACTED]';
    } else {
      out += text.slice(cursor, curStart) + curRepl;
      cursor = curEnd;
      curStart = next.start;
      curEnd = next.end;
      curRepl = next.repl;
    }
  }
  return out + text.slice(cursor, curStart) + curRepl + text.slice(curEnd);
}

function mapSpansFromReplaced(postSpans: readonly Span[], baseSpans: readonly Span[]): Span[] {
  const mapped: Span[] = [];
  let j = 0;
  let delta = 0;
  const mapPos = (pos: number): number => {
    while (j < baseSpans.length && pos >= baseSpans[j].start + delta + baseSpans[j].repl.length) {
      delta += baseSpans[j].repl.length - (baseSpans[j].end - baseSpans[j].start);
      j++;
    }
    return pos - delta;
  };
  for (const s of postSpans) {
    mapped.push({ start: mapPos(s.start), end: mapPos(s.end), repl: s.repl });
  }
  return mapped;
}

/**
 * A password typed after its label: "Password: x", "pw=x", "the passcode is `x`". One token, read conservatively
 * because this runs on every client message: an ambiguous value is left alone. Secret and API-key values are left to
 * the token shapes above.
 */
const PASSWORD_LABEL = /(?<![A-Za-z0-9])(?:password|passcode|passwd|pwd|pw)(?![A-Za-z0-9])/gi;
const LEADING_LABEL = /^(?:password|passcode|passwd|pwd|pw)\*{0,2}[ \t]?[:=]/i;
const LABEL_HINT = /pass|pwd?(?![A-Za-z0-9])/i;
const SEPARATOR = /\*{0,2}[ \t]?[:=]\*{0,2}[ \t]{0,2}|[ \t]is[ \t]/y;
/** A token ends at whitespace, a quote, a backslash, a query-string "&" or a table pipe. */
const TOKEN_END = /[\s"'`“”‘’\\&|]/;
const OPEN_QUOTE = /["'`“‘]/;
const MIN_TOKEN = 6;
const MAX_TOKEN = 128;
const REDACTED_PASSWORD = '[redacted]';
const STATUS_WORDS = new Set(['n/a', 'none', 'null', 'unset', 'empty', 'tbd', 'redacted', 'required', 'stored']);

/**
 * A password has a letter and a digit or symbol, and is not a placeholder, reference, path, URL, number or plain
 * hyphenated word. Judged without trailing sentence punctuation; the whole token is still what gets redacted.
 */
function isPasswordToken(token: string): boolean {
  let end = token.length;
  while (end > 0 && '.,;:!?)'.includes(token[end - 1])) end--;
  const core = token.slice(0, end);
  if (core.length < MIN_TOKEN || core.length > MAX_TOKEN) return false;
  if (!/[A-Za-z]/.test(core) || !/[^A-Za-z]/.test(core)) return false;
  if (STATUS_WORDS.has(core.toLowerCase()) || /^[a-z-]+$/.test(core)) return false;
  if (/^[:$?@%<([{*•/~.#]/.test(core)) return false;
  if (/^[+-]?[\d.,]+%?$/.test(core)) return false;
  if (/:\/\/|^www\./i.test(core) || /^[\w.~+-]*\/[\w.~+/-]*$/.test(core)) return false;
  if (/[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_]/.test(core)) return false;
  if (/^[A-Za-z_][A-Za-z0-9_]*\(/.test(core)) return false;
  return true;
}

/**
 * One left-to-right pass. A label whose token is not a password still consumes that token, so a label inside it is
 * never read and a second pass sees exactly what the first did: the output of one pass is a fixed point.
 */
function findPasswordValueSpans(text: string, maskedSpans: readonly Span[] = []): Span[] {
  if (!LABEL_HINT.test(text)) return [];
  const spans: Span[] = [];
  let consumed = 0;
  let maskIdx = 0;
  for (const label of text.matchAll(PASSWORD_LABEL)) {
    if (label.index < consumed) continue;
    SEPARATOR.lastIndex = label.index + label[0].length;
    const sep = SEPARATOR.exec(text);
    if (!sep) continue;
    let start = SEPARATOR.lastIndex;
    if (OPEN_QUOTE.test(text[start] ?? '')) start++;
    // "Password: password: x" — the token is the next label, which must still be read.
    if (LEADING_LABEL.test(text.slice(start, start + 13))) continue;
    let end = start;
    while (end < text.length && !TOKEN_END.test(text[end])) end++;
    consumed = end;
    const raw = text.slice(start, end);
    if (!isPasswordToken(raw)) {
      while (maskIdx < maskedSpans.length && maskedSpans[maskIdx].end <= start) maskIdx++;
      if (maskIdx >= maskedSpans.length || maskedSpans[maskIdx].start >= end) continue;
      let masked = '';
      let cursor = start;
      for (; maskIdx < maskedSpans.length && maskedSpans[maskIdx].start < end; maskIdx++) {
        const m = maskedSpans[maskIdx];
        masked += text.slice(cursor, m.start) + m.repl;
        cursor = m.end;
      }
      if (!isPasswordToken(masked + text.slice(cursor, end))) continue;
    }
    spans.push({ start, end, repl: REDACTED_PASSWORD });
  }
  return spans;
}

function scrubText(text: string): string {
  let s1 = text;
  for (const secret of secretValues) {
    if (s1.includes(secret)) s1 = s1.replaceAll(secret, '[REDACTED]');
  }
  for (const [re, repl] of NON_JWT_SECRET_PATTERNS) {
    s1 = s1.replace(re, repl);
  }
  const jwtSpans = findOverlappingJwtSpans(s1, JWT_SHAPE_PATTERN, '[REDACTED]');
  const pwSpansPre = findPasswordValueSpans(s1, jwtSpans);
  if (jwtSpans.length === 0) return applyMergedSpans(s1, pwSpansPre);
  const sJwt = applyMergedSpans(s1, jwtSpans);
  const pwSpansPost = mapSpansFromReplaced(findPasswordValueSpans(sJwt), jwtSpans);
  return applyMergedSpans(s1, [...jwtSpans, ...pwSpansPre, ...pwSpansPost]);
}

/**
 * Rewrites only a JSON document's string values, each decoded, scrubbed as plain text and re-encoded if it changed.
 * Keys, numbers and structure stay byte-identical, so the result is valid JSON and its decoded text is exactly what
 * the plain-string scrub gives. The input must already parse, so every literal it scans is closed.
 */
function scrubJsonStringValues(json: string): string {
  let out = '';
  let copied = 0;
  let i = 0;
  while (i < json.length) {
    if (json[i] !== '"') {
      i++;
      continue;
    }
    let end = i + 1;
    while (json[end] !== '"') end += json[end] === '\\' ? 2 : 1;
    end++;
    let next = end;
    while (next < json.length && ' \t\n\r'.includes(json[next])) next++;
    if (json[next] !== ':') {
      const text = JSON.parse(json.slice(i, end)) as string;
      const scrubbed = scrubText(text);
      if (scrubbed !== text) {
        out += json.slice(copied, i) + JSON.stringify(scrubbed);
        copied = end;
      }
    }
    i = end;
  }
  return copied === 0 ? json : out + json.slice(copied);
}

/** Names that mark the value beside them as a secret, matched on a key normalized to `_UPPER_SNAKE_`. */
const SECRET_NAME =
  /_(?:TOKEN|SECRET|SECRETS|PASSWORD|PASSWD|PWD|PASSPHRASE|KEY|APIKEY|CREDENTIAL|CREDENTIALS|SIGNING|OAUTH|PRIVATE)_/;

function secretName(key: string): boolean {
  const normalized = `_${key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toUpperCase()}_`;
  return SECRET_NAME.test(normalized) || SECRET_KEY_PATTERNS.some((pattern) => pattern.test(normalized.slice(0, -1)));
}

/**
 * A key and its separator, in assignment, YAML, JSON, quoted, backticked or table-cell form. The value is read
 * after it from a bounded slice, so a match never consumes the next key and the scan stays linear.
 */
const KEY_SEPARATOR = /(?:^|[\s{,(|>`"'])(["'`]?)([A-Za-z][A-Za-z0-9_.-]{0,62}[A-Za-z0-9_])\1[ \t]*(?:=>|:=|=|:|\|)/g;
const VALUE_AFTER_SEPARATOR = /^[ \t]*["'`]?[^\s"'`|,;)}\]]{4}/;
/** A command-line flag and its value: `--password <v>`, `--api-key=<v>`. */
const FLAG_VALUE = /(?:^|\s)--?([A-Za-z][A-Za-z0-9-]{1,40})[ =]["']?[^\s"'-][^\s"']{3}/g;
const URL_USERINFO = /\b[a-z][a-z0-9+.-]{0,31}:\/\/([^\s/?#@]+)@/gi;
const AUTHORIZATION = /\bauthorization\b["'`]?\s*[:=]\s*["'`]?\S|\b(?:bearer|token|basic)\s+[A-Za-z0-9._~+/=-]{12,}/i;
const PEM_MARKER = /-----BEGIN [A-Z0-9 ]+-----/;
const OPAQUE_RUN = /[A-Za-z0-9_+/=-]{24,}/g;
const NAMED_IN_PROSE =
  /\b(?:token|secret|password|passphrase|api[ _-]?key|access[ _-]?key|secret[ _-]?key|private[ _-]?key|credentials?)\b[^\n.]{0,40}?(?:\bis\b|\bwas\b|=|:)\s*["'`]?([A-Za-z0-9._~+/=-]{12,})/gi;

function opaque(run: string): boolean {
  return /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run) && !/^[0-9a-f-]+$/i.test(run);
}

/**
 * The first reason the text may hold a credential, or null: a registered value, a vendor token shape, anything the
 * redactor would change, a secret-named key beside any value, URL userinfo, an Authorization header or a bearer
 * token, a PEM marker, a value named in prose, or a long opaque run. High recall by design, for a caller that
 * withholds the whole text, where a false positive costs only that text. Never used to redact.
 */
export function detectSecret(text: string): string | null {
  if (!text) return null;
  if ([...secretValues].some((secret) => text.includes(secret))) return 'registered value';
  if (scrubText(text) !== text) return 'token shape';
  for (const match of text.matchAll(KEY_SEPARATOR)) {
    const end = match.index + match[0].length;
    if (secretName(match[2]) && VALUE_AFTER_SEPARATOR.test(text.slice(end, end + 64))) return 'secret-named key';
  }
  for (const match of text.matchAll(FLAG_VALUE)) if (secretName(match[1])) return 'secret-named flag';
  for (const match of text.matchAll(URL_USERINFO)) if (match[1] !== 'git') return 'URL userinfo';
  if (AUTHORIZATION.test(text)) return 'authorization';
  if (PEM_MARKER.test(text)) return 'PEM marker';
  for (const match of text.matchAll(NAMED_IN_PROSE))
    if (/\d/.test(match[1]) && /[A-Za-z]/.test(match[1])) return 'named in prose';
  for (const match of text.matchAll(OPAQUE_RUN)) if (opaque(match[0])) return 'opaque token';
  return null;
}

export function containsSecret(text: string): boolean {
  return detectSecret(text) !== null;
}

/**
 * Replace registered `.env` secrets and secret-shaped tokens with `[REDACTED]`, and a labelled password with
 * `[redacted]`. A JSON envelope is scrubbed per string value, so every rule sees real text rather than escapes.
 */
export function scrubSecrets(text: string): string {
  if (!text) return text;
  const lead = text.trimStart()[0];
  if (lead === '{' || lead === '[') {
    try {
      JSON.parse(text);
      // eslint-disable-next-line no-catch-all/no-catch-all -- text that only looks like JSON is scrubbed as text
    } catch {
      return scrubText(text);
    }
    return scrubJsonStringValues(text);
  }
  return scrubText(text);
}

function holdsFragmentOf(text: string, secret: string): boolean {
  if (secret && text.includes(secret)) return true;
  if (secret.split(/\s+/).some((line) => line.length >= 2 && line.length < MIN_LENGTH && text.includes(line))) {
    return true;
  }
  for (let i = 0; i + MIN_LENGTH <= secret.length; i++) {
    if (text.includes(secret.slice(i, i + MIN_LENGTH))) return true;
  }
  return false;
}

/**
 * An error's text, for a call that sent `secret`. Text holding any part of it is withheld whole: an error can quote a
 * credential cut, escaped or one line at a time, and a cut-out leaves the rest.
 */
export function scrubErrorText(err: unknown, secret: string): string {
  const text = err instanceof Error ? err.message : String(err);
  return holdsFragmentOf(text, secret) ? '[REDACTED]' : scrubSecrets(text);
}

export function _clearSecretsForTest(): void {
  secretValues.clear();
}

// Every log line is scrubbed too.
setLogScrubber(scrubSecrets);
