import { describe, expect, it } from 'bun:test';

import { geminiSafeSchema, isGeminiRoute } from './gemini-request-schema.js';

describe('Gemini request schema', () => {
  it('rewrites only what Gemini refuses and can be said without admitting a rejected argument', () => {
    const widget = {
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
    };
    const ping = {
      type: 'object',
      properties: { n: { type: 'integer', enum: [2] }, m: { type: 'number', nullable: true, enum: [3] } },
    };

    expect(geminiSafeSchema(widget)).toEqual({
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
    });
    expect(geminiSafeSchema(ping)).toEqual({
      type: 'object',
      properties: {
        n: { type: 'integer', minimum: 2, maximum: 2 },
        m: { type: 'number', minimum: 3, maximum: 3 },
      },
    });
  });

  it('leaves a shape it cannot rewrite without widening for Gemini to refuse', () => {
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

    expect(geminiSafeSchema(parameters)).toEqual(parameters);
  });

  it.each([
    ['https://opencode.ai/inference/google/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse', true],
    ['https://opencode.ai/inference/go/google/v1beta/models/gemini-x:streamGenerateContent?alt=sse', true],
    ['https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent', true],
    [
      'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-x:generateContent',
      true,
    ],
    [
      'https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google/models/gemini-x:streamGenerateContent',
      true,
    ],
    [
      'https://aiplatform.eu.rep.googleapis.com/v1/projects/p/locations/eu/publishers/google/models/gemini-x:generateContent',
      true,
    ],
    ['https://internal.example.test/actions:generateContent', false],
    ['https://api.example.test/v1/chat/completions', false],
  ])('takes %s for a Gemini route: %p', (url, gemini) => {
    expect(isGeminiRoute(new URL(url))).toBe(gemini);
  });
});
