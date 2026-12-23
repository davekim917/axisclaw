import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

import { _setCentralDbForTest } from '../central-db.js';
import { _resetConfig, _setConfigForTest } from '../config.js';
import { getOutboundDb } from '../mailbox/sqlite/connection.js';
import { getStickyEffort, getStickyModel } from '../modules/mailbox/index.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';

const registeredToolNames: string[][] = [];
mock.module('./server.js', () => ({
  registerTools: (tools: Array<{ tool: { name: string } }>) =>
    registeredToolNames.push(tools.map((tool) => tool.tool.name)),
}));

// NOTE: do NOT mock.module('../db/messages-out.js') here. bun runs every test
// file sequentially in ONE process and mock.module is process-global and
// permanent, so stubbing writeMessageOut sends every later file's outbound
// writes nowhere — see the same warning at the top of agents.test.ts. Assert
// against the real in-memory session DB instead.
// The handlers are imported, not taken from the registerTools mock: bun shares
// one module cache across files, so self-mod.js may already have registered its
// tools against another suite's mock before this file's mock exists.
const { addMcpServer, installPackages, changeModel } = await import('./self-mod.js');

/** The most recent system action add_mcp_server wrote to the outbound DB. */
function lastSystemAction(): Record<string, unknown> | undefined {
  const row = getOutboundDb()
    .prepare(`SELECT content FROM messages_out WHERE kind = 'system' ORDER BY seq DESC LIMIT 1`)
    .get() as { content: string } | undefined;
  return row ? (JSON.parse(row.content) as Record<string, unknown>) : undefined;
}

/** Run a tool and return either the submitted payload or the error text. */
async function submit(
  args: Record<string, unknown>,
  tool: { handler: typeof addMcpServer.handler } = addMcpServer,
): Promise<{ payload?: Record<string, unknown>; error?: string }> {
  const result = await tool.handler(args);
  if (result.isError) return { error: result.content[0]?.text ?? '' };
  return { payload: lastSystemAction() };
}

beforeEach(() => {
  registeredToolNames.length = 0;
  initTestSessionDb();
});

afterEach(() => {
  _setCentralDbForTest(null);
  closeSessionDb();
  _resetConfig();
});

/** Text of a tool result, for either outcome. */
function text(result: { content: Array<{ text?: string }> }): string {
  return result.content[0]?.text ?? '';
}

/**
 * The container is untrusted, so these tools only shape the request; the host
 * validates it (src/modules/self-mod/request.ts, pinned by request.test.ts).
 */
describe('add_mcp_server forwards the request for the host to validate', () => {
  it('requires a name and nothing else', async () => {
    expect((await submit({ url: 'https://example.com/mcp' })).error).toContain('name is required');
    // Validation is the host's: an input the host will reject still reaches it.
    expect((await submit({ name: 'bad name!', url: 'http://example.com/mcp' })).payload).toEqual({
      action: 'add_mcp_server',
      name: 'bad name!',
      url: 'http://example.com/mcp',
    });
  });

  it('forwards the fields an approval card can show, and drops the rest', async () => {
    const { payload } = await submit({
      name: 'fs',
      type: 'stdio',
      command: 'mcp-fs',
      args: ['/data'],
      env: { ROOT: '/data' },
      cwd: '/workspace/agent',
      instructions: 'Use for file reads.',
      displayName: 'Files',
      description: 'Local file server',
      unrelated: 'dropped',
    });
    expect(payload).toEqual({
      action: 'add_mcp_server',
      name: 'fs',
      type: 'stdio',
      command: 'mcp-fs',
      args: ['/data'],
      env: { ROOT: '/data' },
      instructions: 'Use for file reads.',
    });
    expect(
      (
        await submit({
          name: 'deepwiki',
          url: 'https://mcp.deepwiki.com/mcp',
          headers: { Authorization: 'Bearer onecli-managed' },
        })
      ).payload,
    ).toEqual({
      action: 'add_mcp_server',
      name: 'deepwiki',
      url: 'https://mcp.deepwiki.com/mcp',
      headers: { Authorization: 'Bearer onecli-managed' },
    });
  });
});

describe('install_packages forwards the request for the host to validate', () => {
  it('requires at least one package array', async () => {
    expect((await submit({}, installPackages)).error).toContain('at least one package');
    expect((await submit({ apt: [], npm: [] }, installPackages)).error).toContain('at least one package');
    expect((await submit({ apt: 'curl' }, installPackages)).error).toContain('at least one package');
  });

  it('forwards names as given', async () => {
    expect((await submit({ apt: ['curl'], npm: ['Bad Name'], reason: 'why' }, installPackages)).payload).toEqual({
      action: 'install_packages',
      apt: ['curl'],
      npm: ['Bad Name'],
      reason: 'why',
    });
  });
});

describe('change_model sets the session-sticky model like the -m flag', () => {
  it('requires a slug and a known effort before touching session state', async () => {
    _setConfigForTest({ provider: 'claude' });
    expect(text(await changeModel.handler({}))).toContain('slug is required');
    expect(text(await changeModel.handler({ slug: '   ' }))).toContain('slug is required');
    expect(text(await changeModel.handler({ slug: 'opus', effort: 'extreme' }))).toContain(
      'effort must be one of: low, medium, high, xhigh, max',
    );
    expect(text(await changeModel.handler({ slug: 'opus', effort: 'ultra' }))).toContain(
      'effort must be one of: low, medium, high, xhigh, max',
    );
    expect(getStickyModel()).toBeUndefined();
    expect(getStickyEffort()).toBeUndefined();
  });

  it('accepts xhigh on claude and codex, and excludes ultra from change_model on every provider', async () => {
    const schemaEffort = (changeModel.tool.inputSchema.properties as { effort: { enum: string[] } }).effort;
    expect(schemaEffort.enum).not.toContain('ultra');
    expect(changeModel.tool.description).not.toContain('ultra');

    _setConfigForTest({ provider: 'claude' });
    expect((await changeModel.handler({ slug: 'opus', effort: 'xhigh' })).isError).toBeUndefined();
    expect(getStickyEffort()).toBe('xhigh');
    expect((await changeModel.handler({ slug: 'opus', effort: 'ultra' })).isError).toBe(true);
    expect(getStickyEffort()).toBe('xhigh');

    _setConfigForTest({ provider: 'codex' });
    expect((await changeModel.handler({ slug: 'gpt-6.2-sol', effort: 'xhigh' })).isError).toBeUndefined();
    expect(getStickyEffort()).toBe('xhigh');
    expect((await changeModel.handler({ slug: 'gpt-6.2-sol', effort: 'max' })).isError).toBeUndefined();
    expect(getStickyEffort()).toBe('max');
    const codexUltra = await changeModel.handler({ slug: 'gpt-6.2-sol', effort: 'ultra' });
    expect(codexUltra.isError).toBe(true);
    expect(text(codexUltra)).toContain('effort must be one of: low, medium, high, xhigh, max');
    expect(getStickyEffort()).toBe('max');

    _setConfigForTest({ provider: 'agy' });
    expect((await changeModel.handler({ slug: 'gemini-4-neon', effort: 'ultra' })).isError).toBe(true);

    _setConfigForTest({ provider: 'opencode2' });
    expect((await changeModel.handler({ slug: 'opencode-go/kimi-k2.6', effort: 'xhigh' })).isError).toBe(true);
    expect((await changeModel.handler({ slug: 'opencode-go/kimi-k2.6', effort: 'ultra' })).isError).toBe(true);
  });

  it('enforces model-specific Claude effort support before persisting', async () => {
    _setConfigForTest({ provider: 'claude' });
    const opus46 = await changeModel.handler({ slug: 'claude-opus-4-6[1m]', effort: 'xhigh' });
    expect(opus46.isError).toBe(true);
    expect(text(opus46)).toContain('does not support effort "xhigh"');
    expect(getStickyModel()).toBeUndefined();
    expect(getStickyEffort()).toBeUndefined();

    const haiku45 = await changeModel.handler({ slug: 'claude-haiku-4-5', effort: 'low' });
    expect(haiku45.isError).toBe(true);
    expect(text(haiku45)).toContain('does not support effort');
    expect(getStickyModel()).toBeUndefined();

    const opus46Ok = await changeModel.handler({ slug: 'claude-opus-4-6[1m]', effort: 'max' });
    expect(opus46Ok.isError).toBeUndefined();
    expect(getStickyModel()).toBe('claude-opus-4-6[1m]');
    expect(getStickyEffort()).toBe('max');
  });

  it('on opencode2, takes a registry alias exactly as it takes the slug it names, deny list included', async () => {
    process.env.NANOCLAW_OPENCODE_MODEL_ALIASES = JSON.stringify({ savant: 'subq/subq-savant-latest' });
    process.env.NANOCLAW_MODEL_DENY_ALIASES = JSON.stringify({ opencode: { savant: 'subq/subq-savant-latest' } });
    const db = new Database(':memory:');
    db.exec('CREATE TABLE denied_models (provider TEXT, slug TEXT, reason TEXT);');
    _setCentralDbForTest(db);
    try {
      _setConfigForTest({ provider: 'opencode2' });
      db.prepare('INSERT INTO denied_models VALUES (?, ?, ?)').run('opencode', 'subq/subq-savant-latest', 'not yet');
      for (const slug of ['savant', 'subq/subq-savant-latest']) {
        const denied = await changeModel.handler({ slug });
        expect(denied.isError).toBe(true);
        expect(text(denied)).toContain('operator deny list (not yet)');
      }
      expect(getStickyModel()).toBeUndefined();

      db.exec('DELETE FROM denied_models');
      expect((await changeModel.handler({ slug: 'Savant', effort: 'high' })).isError).toBeUndefined();
      expect(getStickyModel()).toBe('Savant');
    } finally {
      delete process.env.NANOCLAW_OPENCODE_MODEL_ALIASES;
      delete process.env.NANOCLAW_MODEL_DENY_ALIASES;
      db.close();
    }
  });

  it('on agy, persists only the models and efforts its runner passes on', async () => {
    _setConfigForTest({ provider: 'agy' });
    for (const args of [{ slug: 'gemini-4-neon', effort: 'max' }, { slug: 'claude-opus-5[1m]' }]) {
      expect((await changeModel.handler(args)).isError).toBe(true);
    }
    expect(text(await changeModel.handler({ slug: 'gemini-4-neon', effort: 'max' }))).toContain(
      'effort must be one of: low, medium, high, xhigh',
    );
    expect(getStickyModel()).toBeUndefined();
    expect(getStickyEffort()).toBeUndefined();

    const result = await changeModel.handler({ slug: 'gemini-4-neon', effort: 'xhigh' });
    expect(result.isError).toBeUndefined();
    expect(getStickyModel()).toBe('gemini-4-neon');
    expect(getStickyEffort()).toBe('xhigh');
  });

  it('refuses an opencode2 slug without a provider prefix', async () => {
    _setConfigForTest({ provider: 'opencode2' });
    for (const slug of ['kimi-k2.6', 'opencode-go/', '/kimi']) {
      const result = await changeModel.handler({ slug });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain('is not a valid OpenCode model slug');
    }
    expect(getStickyModel()).toBeUndefined();
  });

  it('stores the trimmed slug and the effort for the next turn', async () => {
    _setConfigForTest({ provider: 'opencode2' });
    const result = await changeModel.handler({ slug: '  opencode-go/kimi-k2.6 ', effort: 'max' });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain('Switched to `opencode-go/kimi-k2.6` (effort `max`)');
    expect(getStickyModel()).toBe('opencode-go/kimi-k2.6');
    expect(getStickyEffort()).toBe('max');
  });

  it('drops the effort on any switch that names none, and does not apply the OpenCode slug rule elsewhere', async () => {
    _setConfigForTest({ provider: 'claude' });
    for (let pass = 0; pass < 2; pass++) {
      await changeModel.handler({ slug: 'opus', effort: 'high' });
      expect(getStickyEffort()).toBe('high');
      await changeModel.handler({ slug: 'opus' });
      expect(getStickyEffort()).toBeUndefined();
      await changeModel.handler({ slug: 'sonnet' });
      expect(getStickyModel()).toBe('sonnet');
      expect(getStickyEffort()).toBeUndefined();
    }
  });
});
