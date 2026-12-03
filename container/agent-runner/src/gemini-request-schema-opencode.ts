import { geminiSafeFetch } from './gemini-request-schema.js';

const WRAPPED = Symbol.for('nanoclaw.geminiRequestSchema');

type MarkedFetch = typeof fetch & { [WRAPPED]?: true };

// OpenCode calls every export of a plugin file as a plugin, so this file exports the plugin alone.
// The process-wide fetch, not a provider's `options.fetch`: in OpenCode 1.18 the Google SDK reaches the global fetch
// at call time through OpenCode's timeout wrapper, a provider-owned fetch (Snowflake's) still calls it underneath, and
// Vertex deletes `options.fetch` outright. OpenAI's Codex auth path in WebSocket mode captures fetch at load, which
// Gemini never takes.
export const GeminiRequestSchema = async () => {
  const current = globalThis.fetch as MarkedFetch;
  if (!current[WRAPPED]) {
    globalThis.fetch = Object.assign(geminiSafeFetch(current), {
      ...(typeof current.preconnect === 'function' ? { preconnect: current.preconnect.bind(current) } : {}),
      [WRAPPED]: true as const,
    }) as MarkedFetch;
  }
  return {};
};
