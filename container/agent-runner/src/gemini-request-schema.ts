import { fileURLToPath } from 'url';

/**
 * Every tool's schema (OpenCode built-ins, runner tools, every MCP server) reaches Gemini in one request, after
 * OpenCode's Gemini pass and @ai-sdk/google's conversion; Gemini refuses the whole request over one bad node. OpenCode
 * stringifies `enum` but not `const`, which the SDK then lowers to a one-value `enum`, and OpenCode's split of
 * `type: [T, "null"]` into `anyOf` leaves `properties` on an untyped node.
 */

export const GEMINI_REQUEST_SCHEMA_OPENCODE_PLUGIN_PATH = fileURLToPath(
  new URL('./gemini-request-schema-opencode.ts', import.meta.url),
);

type Json = Record<string, unknown>;
type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const GENERATE_CONTENT_PATH = /:(stream)?generateContent$/i;
const SCHEMA_LIST_KEYS = ['anyOf', 'oneOf', 'allOf'] as const;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isObjectType(type: unknown): boolean {
  return typeof type === 'string' && type.toLowerCase() === 'object';
}

function moveIntoSplitBranch(node: Json, branches: unknown[]): void {
  const bare = branches.every(
    (branch) => isRecord(branch) && typeof branch.type === 'string' && Object.keys(branch).length === 1,
  );
  const objectBranches = branches.filter((branch) => isRecord(branch) && isObjectType(branch.type));
  const [target] = objectBranches;
  if (!bare || objectBranches.length !== 1 || !isRecord(target)) return;
  const moved = {
    ...target,
    ...(node.properties !== undefined ? { properties: node.properties } : {}),
    ...(node.required !== undefined ? { required: node.required } : {}),
  };
  node.anyOf = branches.map((branch) => (branch === target ? moved : branch));
  delete node.properties;
  delete node.required;
}

export function geminiSafeSchema(schema: unknown, nativeJson = false): unknown {
  if (!isRecord(schema)) return schema;
  const visit = (value: unknown) => geminiSafeSchema(value, nativeJson);
  const out: Json = { ...schema };
  if (isRecord(out.properties)) {
    out.properties = Object.fromEntries(Object.entries(out.properties).map(([name, sub]) => [name, visit(sub)]));
  }
  if (out.items !== undefined) {
    out.items = Array.isArray(out.items) ? out.items.map(visit) : visit(out.items);
  }
  for (const key of SCHEMA_LIST_KEYS) {
    const list = out[key];
    if (Array.isArray(list)) out[key] = list.map(visit);
  }

  if (Array.isArray(out.enum) && out.enum.length === 1 && typeof out.enum[0] !== 'string') {
    const [value] = out.enum;
    if (typeof value === 'number' && (out.type === undefined || out.type === 'number' || out.type === 'integer')) {
      delete out.enum;
      out.type ??= Number.isInteger(value) ? 'integer' : 'number';
      out.minimum = value;
      out.maximum = value;
      delete out.nullable;
    }
  }
  if (Array.isArray(out.enum) && out.enum.includes('')) {
    const kept = out.enum.filter((entry) => entry !== '');
    if (kept.length > 0) out.enum = kept;
  }

  // Native JSON Schema accepts nullable type arrays without splitting out the object branch.
  if (nativeJson && Array.isArray(out.type)) return out;
  if ((out.properties !== undefined || out.required !== undefined) && !isObjectType(out.type)) {
    if (out.type !== undefined) {
      delete out.properties;
      delete out.required;
    } else if (!Array.isArray(out.anyOf)) {
      out.type = 'object';
    } else {
      moveIntoSplitBranch(out, out.anyOf);
    }
  }
  return out;
}

function requestMethod(input: RequestInfo | URL, init: RequestInit): string {
  return (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function geminiSafeRequestBody(body: string): string {
  const parsed: unknown = JSON.parse(body);
  if (!isRecord(parsed) || !Array.isArray(parsed.tools)) return body;
  const tools = parsed.tools.map((tool) => {
    if (!isRecord(tool) || !Array.isArray(tool.functionDeclarations)) return tool;
    return {
      ...tool,
      functionDeclarations: tool.functionDeclarations.map((declaration) =>
        isRecord(declaration) && declaration.parameters !== undefined
          ? { ...declaration, parameters: geminiSafeSchema(declaration.parameters) }
          : declaration,
      ),
    };
  });
  return JSON.stringify(tools) === JSON.stringify(parsed.tools) ? body : JSON.stringify({ ...parsed, tools });
}

/**
 * The Gemini routes OpenCode reaches: the Zen and OpenCode Go Google routes (every Gemini model those providers list on
 * models.dev), AI Studio (the Google SDK's default base URL) and Vertex's global, regional and multi-region hosts (the
 * Vertex SDK's host choice).
 */
export function isGeminiRoute(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  if (host === 'opencode.ai') return /^\/inference\/(go\/)?google\//.test(url.pathname);
  return (
    host === 'generativelanguage.googleapis.com' ||
    host === 'aiplatform.googleapis.com' ||
    /^[a-z0-9-]+-aiplatform\.googleapis\.com$/.test(host) ||
    /^aiplatform\.[a-z0-9-]+\.rep\.googleapis\.com$/.test(host)
  );
}

/** The body to send, or undefined to send the request as it came. */
function rewrittenBody(input: RequestInfo | URL, init: RequestInit & { body: string }): string | undefined {
  if (requestMethod(input, init) !== 'POST') return undefined;
  const url = new URL(requestUrl(input));
  if (!isGeminiRoute(url) || !GENERATE_CONTENT_PATH.test(url.pathname)) return undefined;
  const body = geminiSafeRequestBody(init.body);
  return body === init.body ? undefined : body;
}

export function geminiSafeFetch(base: FetchFn): FetchFn {
  return (input, init) => {
    if (typeof init?.body !== 'string') return base(input, init);
    let body: string | undefined;
    try {
      body = rewrittenBody(input, init as RequestInit & { body: string });
    } catch {
      // A rewrite that fails (a schema deep enough to overflow the walk) must cost the rewrite, not the request.
      body = undefined;
    }
    return base(input, body === undefined ? init : { ...init, body });
  };
}
