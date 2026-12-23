import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';

import { requireDenialCheck } from '../../denied-models.js';
import { geminiSafeSchema, isGeminiRoute } from '../../gemini-request-schema.js';
import { clampOpenCodeEffort, constrainRegistryParams, openCodeRequestRules } from '../opencode-custom-providers.js';
import { OPENCODE_GATEWAY_API_KEY, skipsGateway } from '../opencode-subprocess-proxy.js';

type Json = Record<string, unknown>;
type Model = { providerID: string; id: string; variant?: string };
export type RequestContext = {
  model: Model;
  system: Array<{ type: 'text'; text: string }>;
  options: Json;
};
export type HttpRequest = { model: Model; request: Request };

function effortOf(model: Model, fallback: unknown): string | undefined {
  if (model.variant && model.variant !== 'default') return model.variant;
  return typeof fallback === 'string' ? fallback : undefined;
}

export function shapeRequest({ model, system, options }: RequestContext, instructions: string): void {
  if (instructions && !system.some((part) => part.text === instructions))
    system.push({ type: 'text', text: instructions });
  if (!openCodeRequestRules(`${model.providerID}/${model.id}`)) return;
  const { maxTokens } = options;
  options.reasoningEffort = effortOf(model, options.reasoningEffort);
  constrainRegistryParams(model.providerID, options);
  if (maxTokens !== undefined) options.maxTokens = maxTokens;
}

function object(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function fixGeminiTools(tools: unknown, interactions: boolean): void {
  if (!Array.isArray(tools)) return;
  for (const tool of tools) {
    if (!object(tool)) continue;
    if (interactions) {
      if (tool.type === 'function' && tool.parameters !== undefined)
        tool.parameters = geminiSafeSchema(tool.parameters, true);
    } else if (Array.isArray(tool.functionDeclarations)) {
      for (const declaration of tool.functionDeclarations) {
        if (!object(declaration)) continue;
        for (const key of ['parametersJsonSchema', 'parameters']) {
          if (declaration[key] !== undefined)
            declaration[key] = geminiSafeSchema(declaration[key], key === 'parametersJsonSchema');
        }
      }
    }
  }
}

// The headers OpenCode 2.5.1's provider packages put a configured key in. A credential stored in OpenCode's own state
// replaces the configured key, or adds its own beside it, so any value here but the placeholder came from that state.
const KEY_HEADERS = ['authorization', 'x-api-key', 'x-goog-api-key', 'api-key', 'xi-api-key', 'cf-aig-authorization'];

export function requireGatewayKey({ model, request }: HttpRequest): void {
  const keys = KEY_HEADERS.flatMap((name) => request.headers.get(name) ?? []);
  if (keys.length && keys.every((key) => key.replace(/^Bearer /, '') === OPENCODE_GATEWAY_API_KEY)) return;
  throw new Error(
    `OpenCode 2 refuses ${model.providerID}/${model.id}: the gateway placeholder must be the only key a model request ` +
      "carries, and a credential stored in OpenCode's own state replaces it.",
  );
}

// OpenCode applies transport compression before http.request, including gzip by default on Go.
const codecs = {
  gzip: { decode: promisify(gunzip), encode: promisify(gzip) },
  zstd: { decode: (body: Uint8Array) => Bun.zstdDecompress(body), encode: (body: string) => Bun.zstdCompress(body) },
};

/** Every model request, subagent, title and compaction ones included, passes here before it leaves the server. */
export async function shapeHttpRequest(event: HttpRequest): Promise<void> {
  const { request, model } = event;
  const url = new URL(request.url);
  if (skipsGateway(process.env, url.hostname.toLowerCase()))
    throw new Error(
      `OpenCode 2 refuses ${model.providerID}/${model.id}: NO_PROXY sends ${url.hostname} past the OneCLI gateway, ` +
        'so the request would carry the placeholder key.',
    );
  const denied = requireDenialCheck('opencode2', `${model.providerID}/${model.id}`);
  if (denied)
    throw new Error(
      `OpenCode 2 refuses ${model.providerID}/${model.id}: it is on the operator deny list` +
        (denied.reason ? ` (${denied.reason}).` : '.'),
    );
  if (request.method !== 'POST') return;
  const interactions = /\/interactions(?::createPerUserQuota)?$/.test(url.pathname);
  const gemini = isGeminiRoute(url) && (interactions || /:(stream)?generateContent$/i.test(url.pathname));
  const slug = `${model.providerID}/${model.id}`;
  const rules = url.pathname.endsWith('/chat/completions') ? openCodeRequestRules(slug) : undefined;
  if (!gemini && !rules) return;
  const encoding = request.headers.get('content-encoding')?.toLowerCase() ?? 'identity';
  if (encoding !== 'identity' && encoding !== 'gzip' && encoding !== 'zstd')
    throw new Error('Unsupported OpenCode request encoding');
  const codec = encoding === 'identity' ? undefined : codecs[encoding];
  const copy = request.clone();
  const body: unknown = codec
    ? JSON.parse(new TextDecoder().decode(await codec.decode(new Uint8Array(await copy.arrayBuffer()))))
    : await copy.json();
  if (!object(body)) throw new Error('Expected an OpenCode model request object');
  const before = JSON.stringify(body);
  if (gemini) {
    fixGeminiTools(body.tools, interactions);
    if (interactions && Array.isArray(body.input)) {
      for (const step of body.input) {
        if (object(step) && step.type === 'system_input') fixGeminiTools(step.added_tools, true);
      }
    }
  }
  if (rules) {
    // The model's native defaults and variant are merged after the session options hook.
    if (!Array.isArray(body.messages)) throw new Error('Expected OpenCode chat messages');
    const mapped = clampOpenCodeEffort(effortOf(model, body.reasoning_effort), slug);
    for (const field of Object.keys(body)) if (!rules.chatCompletionFields.has(field)) delete body[field];
    if (mapped) body.reasoning_effort = mapped;
  }
  const encoded = JSON.stringify(body);
  if (encoded === before) return;
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  event.request = new Request(request, {
    headers,
    body: codec ? new Uint8Array(await codec.encode(encoded)) : encoded,
  });
}
