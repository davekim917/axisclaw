import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { GeminiRequestSchema } from './gemini-request-schema-opencode.js';

const GENERATE = 'https://opencode.ai/inference/google/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse';

type Sent = { input: RequestInfo | URL; init?: RequestInit };
let sent: Sent[];
const reply = new Response('{}');
let original: typeof fetch;

beforeEach(async () => {
  original = globalThis.fetch;
  sent = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ input, init });
      return reply;
    },
    { preconnect: () => {} },
  ) as typeof fetch;
  await GeminiRequestSchema();
});

afterEach(() => {
  globalThis.fetch = original;
});

describe('Gemini request schema plugin', () => {
  it('rewrites only what Gemini refuses and can be said without admitting a rejected argument', async () => {
    const body = {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: 'make_widget',
              parameters: {
                type: 'object',
                properties: {
                  mode: {
                    anyOf: [
                      { type: 'number', enum: [1] },
                      { type: 'string', enum: ['FIRST'] },
                    ],
                  },
                  ratio: { enum: [0.5] },
                  rows: {
                    type: 'array',
                    items: { type: 'object', properties: { kind: { anyOf: [{ type: 'number', enum: [3] }] } } },
                  },
                  order: { type: 'string', enum: ['', 'asc', 'desc'] },
                  owner: {
                    anyOf: [{ type: 'object' }],
                    nullable: true,
                    properties: { id: { type: 'string' } },
                    required: ['id'],
                  },
                  bare: { properties: { id: { type: 'string' } } },
                  label: { type: 'string', properties: { id: { type: 'string' } } },
                  shouted: { type: 'OBJECT', properties: { id: { type: 'STRING' } }, required: ['id'] },
                },
              },
            },
            {
              name: 'ping',
              parameters: {
                type: 'object',
                properties: { n: { type: 'integer', enum: [2] }, m: { type: 'number', nullable: true, enum: [3] } },
              },
            },
          ],
        },
      ],
    };
    const signal = new AbortController().signal;

    const response = await fetch(GENERATE, { method: 'POST', body: JSON.stringify(body), signal });

    expect(response).toBe(reply);
    expect(sent[0].init?.signal).toBe(signal);
    expect(JSON.parse(String(sent[0].init?.body)).tools).toEqual([
      {
        functionDeclarations: [
          {
            name: 'make_widget',
            parameters: {
              type: 'object',
              properties: {
                mode: {
                  anyOf: [
                    { type: 'number', minimum: 1, maximum: 1 },
                    { type: 'string', enum: ['FIRST'] },
                  ],
                },
                ratio: { type: 'number', minimum: 0.5, maximum: 0.5 },
                rows: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { kind: { anyOf: [{ type: 'number', minimum: 3, maximum: 3 }] } },
                  },
                },
                order: { type: 'string', enum: ['asc', 'desc'] },
                owner: {
                  anyOf: [{ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }],
                  nullable: true,
                },
                bare: { type: 'object', properties: { id: { type: 'string' } } },
                label: { type: 'string' },
                shouted: { type: 'OBJECT', properties: { id: { type: 'STRING' } }, required: ['id'] },
              },
            },
          },
          {
            name: 'ping',
            parameters: {
              type: 'object',
              properties: {
                n: { type: 'integer', minimum: 2, maximum: 2 },
                m: { type: 'number', minimum: 3, maximum: 3 },
              },
            },
          },
        ],
      },
    ]);
  });

  it('leaves a shape it cannot rewrite without widening for Gemini to refuse', async () => {
    const parameters = {
      type: 'object',
      properties: {
        target: {
          anyOf: [{ type: 'object', properties: { mode: { type: 'string', enum: ['safe'] } } }],
          properties: { mode: { type: 'string', enum: ['safe', 'fast'] } },
        },
        blank: { type: 'string', enum: ['', ''] },
        either: {
          anyOf: [
            { type: 'object' },
            { anyOf: [{ type: 'object', properties: { name: { type: 'string' } } }, { type: 'string' }] },
          ],
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
        nothing: { enum: [null] },
        confirm: { type: 'boolean', enum: [true] },
        quoted: { type: 'string', enum: [1] },
      },
    };
    const init = {
      method: 'POST',
      body: JSON.stringify({ tools: [{ functionDeclarations: [{ name: 'x', parameters }] }] }),
    };

    await fetch(GENERATE, init);

    expect(sent[0].init).toBe(init);
  });

  it('reads the method from a Request when the init names none', async () => {
    const body = JSON.stringify({
      tools: [
        { functionDeclarations: [{ name: 'x', parameters: { type: 'object', properties: { n: { enum: [1] } } } }] },
      ],
    });

    await fetch(new Request(GENERATE, { method: 'POST' }), { body });

    expect(JSON.parse(String(sent[0].init?.body)).tools[0].functionDeclarations[0].parameters.properties.n).toEqual({
      type: 'integer',
      minimum: 1,
      maximum: 1,
    });
  });

  it('wraps the process fetch once however often OpenCode loads the plugin, keeping preconnect', async () => {
    const wrapped = globalThis.fetch;
    await GeminiRequestSchema();
    expect(globalThis.fetch).toBe(wrapped);
    expect(typeof globalThis.fetch.preconnect).toBe('function');
  });

  it.each([
    [
      'a non-POST request to a generateContent path',
      GENERATE,
      {
        tools: [
          { functionDeclarations: [{ name: 'x', parameters: { type: 'object', properties: { n: { enum: [1] } } } }] },
        ],
      },
      'PUT',
    ],
    [
      'a request to another endpoint with the same body',
      'https://generativelanguage.googleapis.com/v1beta/cachedContents',
      {
        tools: [
          { functionDeclarations: [{ name: 'x', parameters: { type: 'object', properties: { n: { enum: [1] } } } }] },
        ],
      },
    ],
    [
      'another provider',
      'https://api.example.test/v1/chat/completions',
      { tools: [{ type: 'function', function: { name: 'x', parameters: { enum: [1] } } }] },
    ],
    [
      'a Gemini request whose schemas are already acceptable',
      GENERATE,
      {
        tools: [
          {
            functionDeclarations: [
              { name: 'ping', parameters: { type: 'object', properties: { n: { type: 'integer' } } } },
            ],
          },
        ],
      },
    ],
  ])('passes %s through untouched', async (_case, url, body, method = 'POST') => {
    const init = { method, body: JSON.stringify(body) };

    await fetch(url, init);

    expect(sent[0].init).toBe(init);
  });

  it.each([
    'https://opencode.ai/inference/go/google/v1beta/models/gemini-x:streamGenerateContent?alt=sse',
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent',
    'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-x:generateContent',
    'https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google/models/gemini-x:streamGenerateContent',
    'https://aiplatform.eu.rep.googleapis.com/v1/projects/p/locations/eu/publishers/google/models/gemini-x:generateContent',
  ])('rewrites a Gemini request to %s', async (url) => {
    const body = JSON.stringify({
      tools: [
        { functionDeclarations: [{ name: 'x', parameters: { type: 'object', properties: { n: { enum: [1] } } } }] },
      ],
    });

    await fetch(url, { method: 'POST', body });

    expect(JSON.parse(String(sent[0].init?.body)).tools[0].functionDeclarations[0].parameters.properties.n).toEqual({
      type: 'integer',
      minimum: 1,
      maximum: 1,
    });
  });

  it('leaves a generateContent path on any other host alone', async () => {
    const init = {
      method: 'POST',
      body: JSON.stringify({
        tools: [
          { functionDeclarations: [{ name: 'x', parameters: { type: 'object', properties: { n: { enum: [1] } } } }] },
        ],
      }),
    };

    await fetch('https://internal.example.test/actions:generateContent', init);

    expect(sent[0].init).toBe(init);
  });

  it('sends the original request once when the rewrite throws', async () => {
    let schema = '{"type":"number","enum":[1]}';
    for (let depth = 0; depth < 20_000; depth++) schema = `{"type":"object","properties":{"a":${schema}}}`;
    const init = { method: 'POST', body: `{"tools":[{"functionDeclarations":[{"name":"x","parameters":${schema}}]}]}` };

    const response = await fetch(GENERATE, init);

    expect(response).toBe(reply);
    expect(sent).toHaveLength(1);
    expect(sent[0].init).toBe(init);
  });
});
