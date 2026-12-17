import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';

import { RUNNER_ID } from './opencode2-plugins.js';

type Kind = 'title' | 'generate' | 'compaction';
export type AuxiliaryRequest = {
  sessionID: string;
  kind: Kind | 'primary';
  model: { providerID: string; id: string };
};
export type Storage = { set(key: string, value: object): Promise<void> };

export const balanceFields = `parent_id AS parentID, tokens_input AS input, tokens_output AS output,
  tokens_reasoning AS reasoning, tokens_cache_read AS cacheRead, tokens_cache_write AS cacheWrite, cost AS costUsd`;

type Sample = {
  seq: number;
  through: number;
  parentID: string | null;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
};

function sample(file: string, session: string, title = false) {
  using db = new Database(file, { readonly: true });
  db.exec('PRAGMA busy_timeout=0');
  const row = db
    .prepare<Sample & { title: string | null }, [string]>(
      `
    SELECT ${balanceFields}, s.title, e.seq,
      coalesce((SELECT seq FROM session_message WHERE session_id=s.id AND type='assistant'
        AND json_extract(data,'$.time.completed') IS NOT NULL ORDER BY seq DESC LIMIT 1),-1) AS through
    FROM session_v2 s JOIN event_sequence e ON e.aggregate_id=s.id WHERE s.id=?`,
    )
    .get(session);
  if (!row || !Number.isSafeInteger(row.seq) || row.seq < 0) throw new Error('Missing OpenCode usage sequence');
  const inputs =
    title && row.parentID === null
      ? db
          .prepare<
            { id: string; type: string },
            [string]
          >("SELECT id,type FROM session_message WHERE session_id=? AND type IN ('user','synthetic','idle') ORDER BY seq LIMIT 2")
          .all(session)
      : [];
  const promptId = inputs.length === 1 && inputs[0].type === 'user' ? inputs[0].id : undefined;
  const { title: currentTitle, seq, through, ...balance } = row;
  return { seq, through, promptId, currentTitle, balance: { ...balance, costUsd: String(row.costUsd) } };
}

const prefix = (session: string) => 'usage-v1:' + encodeURIComponent(session) + ':';
const suffix = (seq: number) => String(seq).padStart(16, '0') + ':';
export const auxiliaryNamespace =
  'plugin:' +
  RUNNER_ID.split('')
    .map((c) => c.charCodeAt(0).toString(16).padStart(4, '0'))
    .join('') +
  ':';

export function auxiliaryPrefix(session: string) {
  return auxiliaryNamespace + prefix(session);
}

export function titleDigest(title: string) {
  return createHash('sha256').update(title).digest('hex');
}

export async function captureAuxiliary(file: string, storage: Storage, { sessionID, kind, model }: AuxiliaryRequest) {
  if (kind !== 'title' && kind !== 'generate' && kind !== 'compaction') return;
  try {
    const { seq, through, promptId, balance } = sample(file, sessionID, kind === 'title');
    const id = randomUUID();
    const key = prefix(sessionID) + suffix(seq) + id;
    await storage.set(key, {
      id,
      seq,
      through,
      balance,
      kind,
      model: model.providerID + '/' + model.id,
      ts: new Date().toISOString(),
    });
    return { id, promptId, sessionID, kind, model: model.providerID + '/' + model.id };
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses to infer a missing request boundary and reports the gap without changing model execution
  } catch (error) {
    console.warn('OpenCode 2 auxiliary request boundary unavailable', kind, error);
  }
}

export type Boundary = {
  id: string;
  seq: number;
  through: number;
  balance: Omit<Sample, 'seq' | 'through' | 'costUsd'> & { costUsd: string };
  kind: Kind;
  model: string;
  ts: string;
};

const responsePrefix = (session: string) => 'reply-v1:' + encodeURIComponent(session) + ':';

export function readBoundaries(
  db: Database,
  session: string,
  from: number,
  to: number,
  limit: number,
  replies = false,
) {
  if (to <= from) return [];
  const base = replies ? auxiliaryNamespace + responsePrefix(session) : auxiliaryPrefix(session);
  const key = (seq: number) => base + suffix(seq);
  const rows = db
    .prepare<
      { key: string; value: string },
      [string, string, number]
    >('SELECT key,value FROM kv WHERE key>=? AND key<? ORDER BY key LIMIT ?')
    .all(key(from), key(to), limit + 1);
  if (rows.length > limit) {
    console.warn('OpenCode 2 auxiliary window exceeds request limit, retaining unsplit balance', session, limit);
    throw new Error('Incomplete OpenCode auxiliary window');
  }
  return rows;
}

export function decodeBoundaries(session: string, rows: { key: string; value: string }[]) {
  let last = -1;
  const ids = new Set<string>();
  return rows.map((row) => {
    const item = JSON.parse(row.value) as Boundary;
    if (
      !Number.isSafeInteger(item.seq) ||
      !Number.isSafeInteger(item.through) ||
      !['title', 'generate', 'compaction'].includes(item.kind) ||
      typeof item.model !== 'string' ||
      typeof item.id !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(item.id) ||
      row.key !== auxiliaryPrefix(session) + suffix(item.seq) + item.id ||
      typeof item.ts !== 'string' ||
      new Date(item.ts).toISOString() !== item.ts
    )
      throw new Error('Invalid OpenCode auxiliary boundary');
    if (item.seq <= last || ids.has(item.id)) throw new Error('Ambiguous OpenCode auxiliary boundaries');
    last = item.seq;
    ids.add(item.id);
    return item;
  });
}

// Only accept explicit USD and the inclusive OpenAI chat token layout. No catalog pricing guesses.
function reported(value: unknown) {
  const data = value as Record<string, number> & {
    prompt_tokens_details?: Record<string, number>;
    completion_tokens_details?: Record<string, number>;
  };
  if (!data || !Number.isFinite(data.cost) || data.cost < 0) return;
  const cacheRead =
    data.prompt_tokens_details?.cached_tokens ??
    data.prompt_cache_hit_tokens ??
    data.cached_tokens ??
    data.cache_read_input_tokens ??
    0;
  const cacheWrite = data.prompt_tokens_details?.cache_write_tokens ?? data.cache_created_input_tokens ?? 0;
  const reasoning = data.completion_tokens_details?.reasoning_tokens ?? data.reasoning_tokens ?? 0;
  const input = data.prompt_tokens - cacheRead - cacheWrite;
  const output = data.completion_tokens - reasoning;
  if (
    ![data.prompt_tokens, data.completion_tokens, input, output, reasoning, cacheRead, cacheWrite].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    data.total_tokens !== data.prompt_tokens + data.completion_tokens
  )
    return;
  return { input, output, reasoning, cacheRead, cacheWrite, costUsd: String(data.cost) };
}

export type PendingRequest = NonNullable<Awaited<ReturnType<typeof captureAuxiliary>>>;

export type Reply = {
  promptId?: string;
  titleHash?: string;
  id: string;
  seq: number;
  kind: Kind;
  model: string;
  ts: string;
  usage: NonNullable<ReturnType<typeof reported>>;
};

export function captureReply(
  file: string,
  storage: Storage,
  event: AuxiliaryRequest & { request: Request; response: Response },
  pending: PendingRequest,
) {
  const { response, sessionID, model, kind } = event;
  const { id, promptId } = pending;
  let finished = false;
  let text = '';
  function refuse(reason: string) {
    if (!finished) console.warn('OpenCode 2 auxiliary reply not itemized', kind, reason);
    finished = true;
    text = '';
  }
  if (pending.sessionID !== sessionID || pending.kind !== kind || pending.model !== model.providerID + '/' + model.id)
    return refuse('request mismatch');
  if (!response.ok || !response.body || response.body.locked || response.bodyUsed) return refuse('unavailable body');
  if (!new URL(event.request.url).pathname.endsWith('/chat/completions')) return refuse('unsupported endpoint');
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type !== 'application/json' && type !== 'text/event-stream') return refuse('unsupported content type');
  const decoder = new TextDecoder();
  let size = 0;
  const maxBytes = 256 * 1024;
  async function finish() {
    if (finished) return;
    try {
      text += decoder.decode();
      const frames =
        type === 'application/json'
          ? [text]
          : text
              .split(/\r?\n/)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim());
      if (type === 'text/event-stream' && frames.pop() !== '[DONE]') return refuse('missing stream terminator');
      const decoded = frames.map((frame) => JSON.parse(frame));
      if (decoded.some((frame) => frame?.error != null)) return refuse('error frame');
      const records = decoded.map((frame) => frame?.usage).filter((item) => item != null);
      if (records.length !== 1) return refuse('missing or multiple usage records');
      const usage = reported(records[0]);
      if (!usage) return refuse('missing price or invalid usage');
      const { seq, currentTitle } = sample(file, sessionID);
      const key = responsePrefix(sessionID) + suffix(seq) + id;
      let titleHash: string | undefined;
      if (kind === 'title' && promptId) {
        const title = decoded.map((frame) => {
          const choice = frame.choices?.[0];
          const part = choice?.delta?.content ?? choice?.message?.content ?? '';
          if (typeof part !== 'string') throw new Error('Invalid title fragment');
          return part;
        }).join('').trim();
        if (!title || title.length > 100 || currentTitle === title) return refuse('no distinct title');
        titleHash = titleDigest(title);
      }
      await storage.set(key, { id, seq, kind, promptId, titleHash, model: pending.model, ts: new Date().toISOString(), usage });
      finished = true;
      // eslint-disable-next-line no-catch-all/no-catch-all -- refuses the optional breakdown without logging raw provider content or retrying the call
    } catch {
      refuse('decode or storage failed');
    } finally {
      text = '';
    }
  }
  // The driver can stop at [DONE] before EOF. Keep backpressure and cancellation on the original stream.
  const reader = response.body.getReader();
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          await finish();
          controller.close();
          return;
        }
        if (!finished) {
          size += value.byteLength;
          if (size > maxBytes) refuse('response over 256 KiB');
          else {
            const part = decoder.decode(value, { stream: true });
            const tail = text.slice(-24) + part;
            text += part;
            if (type === 'text/event-stream' && /(?:^|\n)data: *\[DONE\] *\r?\n/.test(tail)) await finish();
          }
        }
        controller.enqueue(value);
      },
      cancel(reason) {
        refuse('consumer cancelled');
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  event.response = new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function readReply(session: string, row: { key: string; value: string }): Reply {
  const item = JSON.parse(row.value) as Reply;
  if (
    !Number.isSafeInteger(item.seq) ||
    !['title', 'generate', 'compaction'].includes(item.kind) ||
    (item.promptId !== undefined && (item.kind !== 'title' || typeof item.promptId !== 'string')) ||
    typeof item.model !== 'string' ||
    !item.model ||
    typeof item.id !== 'string' ||
    !/^[0-9a-f-]{36}$/.test(item.id) ||
    row.key !== auxiliaryNamespace + responsePrefix(session) + suffix(item.seq) + item.id ||
    typeof item.ts !== 'string' ||
    new Date(item.ts).toISOString() !== item.ts
  )
    throw new Error('Invalid OpenCode auxiliary reply');
  return item;
}
