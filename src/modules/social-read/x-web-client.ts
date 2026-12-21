/**
 * What a signed-in request to X's web API needs besides the session, read from X's own web app: each GraphQL
 * operation's query id and feature switches, the web client's public bearer, and the per-request
 * `x-client-transaction-id`. Query ids change whenever X ships its web app, so nothing here is pinned; the app is read
 * again when it is an hour old or when X stops recognising an id. These reads carry no session: they go straight to
 * X's public pages, never through the gateway.
 */
import { ReadRefusal } from './diagnostics.js';

export interface XOperation {
  queryId: string;
  name: string;
  type: string;
  features: string[];
  fieldToggles: string[];
}

export interface XWebClient {
  bearer: string;
  operations: Map<string, XOperation>;
  /** The web app's own value for a feature switch or field toggle; false when it names none. */
  flag(name: string): boolean;
  transactionId(method: string, path: string): Promise<string>;
  loadedAt: number;
}

export interface XWebDeps {
  fetchDocument(): Promise<{ documentElement?: { outerHTML?: string } | null }>;
  fetchText(url: string): Promise<string>;
  createTransaction(
    document: unknown,
  ): Promise<{ generateTransactionId(method: string, path: string): Promise<string> }>;
}

class XWebClientError extends ReadRefusal {}

const ASSET_ORIGIN = 'https://abs.twimg.com/responsive-web/client-web/';
const MAIN_RE = /https:\/\/abs\.twimg\.com\/responsive-web\/client-web\/main\.[a-z0-9]+\.js/;
const OPERATION_RE =
  /queryId:"([A-Za-z0-9_-]+)",operationName:"(\w+)",operationType:"(\w+)",metadata:\{featureSwitches:\[([^\]]*)\],fieldToggles:\[([^\]]*)\]/g;
const BEARER_RE = /"(AAAAAAAAAAAAAAAAAAAAA[A-Za-z0-9%]{40,200})"/;
const CHUNK_SCAN_CONCURRENCY = 6;

function names(list: string): string[] {
  return [...list.matchAll(/"(\w+)"/g)].map((m) => m[1]);
}

/** Every operation a script defines, by name. */
function operationsIn(script: string): XOperation[] {
  return [...script.matchAll(OPERATION_RE)].map((m) => ({
    queryId: m[1],
    name: m[2],
    type: m[3],
    features: names(m[4]),
    fieldToggles: names(m[5]),
  }));
}

/**
 * The web app's lazily loaded scripts, from the webpack runtime inlined in its page: one map from chunk id to name and
 * one from chunk id to content hash. Shared chunks come first: X defines most operations in them.
 */
export function chunkUrls(html: string): string[] {
  const hashes = new Map([...html.matchAll(/(\d+):"([0-9a-f]{12,24})"/g)].map((m) => [m[1], m[2]] as const));
  const suffix = /\}\[e\]\+"([a-z]*\.js)"/.exec(html)?.[1] ?? 'a.js';
  const chunks = [...html.matchAll(/(\d+):"([A-Za-z~][A-Za-z0-9_.~-]+)"/g)]
    .filter((m) => hashes.has(m[1]) && !/^[0-9a-f]{12,24}$/.test(m[2]))
    .map((m) => ({ name: m[2], url: `${ASSET_ORIGIN}${m[2]}.${hashes.get(m[1])}${suffix}` }));
  const shared = (n: string) => (n.startsWith('shared~') ? 0 : 1);
  return [...new Map(chunks.map((c) => [c.url, c])).values()]
    .sort((a, b) => shared(a.name) - shared(b.name))
    .map((c) => c.url);
}

/** Reads the web app until every operation in `wanted` is found; refuses when one is missing. */
export async function loadXWebClient(deps: XWebDeps, wanted: readonly string[], now = Date.now()): Promise<XWebClient> {
  const document = await deps.fetchDocument();
  const html = document.documentElement?.outerHTML ?? '';
  const main = MAIN_RE.exec(html)?.[0];
  if (!main) throw new XWebClientError("X's web app page names no main script; X changed its page");
  const transaction = await deps.createTransaction(document);

  const operations = new Map<string, XOperation>();
  const missing = () => wanted.filter((name) => !operations.has(name));
  const take = (script: string) => {
    for (const op of operationsIn(script)) if (!operations.has(op.name)) operations.set(op.name, op);
  };
  const mainScript = await deps.fetchText(main);
  take(mainScript);
  const bearer = BEARER_RE.exec(mainScript)?.[1];
  if (!bearer) throw new XWebClientError("X's main script holds no web bearer; X changed its web app");

  const queue = chunkUrls(html);
  let unread = 0;
  while (missing().length && queue.length) {
    const batch = queue.splice(0, CHUNK_SCAN_CONCURRENCY);
    for (const result of await Promise.allSettled(batch.map((url) => deps.fetchText(url)))) {
      if (result.status === 'fulfilled') take(result.value);
      else unread++;
    }
  }
  const absent = missing();
  if (absent.length) {
    throw new XWebClientError(
      unread
        ? `${unread} of X's web app scripts could not be read, and ${absent.join(', ')} was not found in the rest; try again`
        : `X's web app no longer defines ${absent.join(', ')}; the read lane needs updating`,
    );
  }

  const flags = new Map<string, boolean>();
  for (const m of html.matchAll(/"(\w+)":\{"value":(true|false)\b/g))
    if (!flags.has(m[1])) flags.set(m[1], m[2] === 'true');
  return {
    bearer,
    operations,
    flag: (name) => flags.get(name) ?? false,
    transactionId: (method, path) => transaction.generateTransactionId(method, path),
    loadedAt: now,
  };
}
