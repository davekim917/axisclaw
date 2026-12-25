import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MEMORY_SESSION_HOOK } from '../memory/session-hook.js';
import { _setSdkQueryForTesting, ClaudeProvider } from './claude.js';
import { getCredentialRefusals, setCredentialRefusals } from '../modules/mailbox/session-state.js';
import { initTestSessionDb } from '../modules/mailbox/testing.js';

const SERVED = { type: 'result', subtype: 'success', is_error: false, result: 'served' };

/** Runs one query against a CLI that answers with `replies`, and returns the environment that CLI was started with. */
async function runCli(provider: ClaudeProvider, replies: object[]): Promise<Record<string, string | undefined>> {
  let started: Record<string, string | undefined> = {};
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-rotation-'));
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  _setSdkQueryForTesting(((call: { options: { env: typeof started } }) => {
    started = call.options.env;
    return (async function* () {
      yield* replies;
    })();
  }) as unknown as NonNullable<Parameters<typeof _setSdkQueryForTesting>[0]>);
  try {
    provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
    const query = provider.query({ prompt: 'hi', cwd: home });
    for await (const event of query.events) if (event.type === 'result') break;
    query.end();
    return started;
  } finally {
    _setSdkQueryForTesting();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const serveATurn = (provider: ClaudeProvider) => runCli(provider, [SERVED]);

/** Every Claude login the provider's next CLI would start with. */
async function logins(provider: ClaudeProvider): Promise<Record<string, string | undefined>> {
  const env = await runCli(provider, []);
  return Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith('CLAUDE_CODE_OAUTH_TOKEN')));
}

// Circular OAuth rotation (incident 2026-06-25): forward-only rotation could
// land on a spend-capped fallback and dead-end there for the container's life.
// The ring must cycle through every credential and wrap back to the primary,
// give up only after a full cycle, and reset that budget per turn.
describe('ClaudeProvider OAuth circular rotation', () => {
  const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  // rotateApiKey records the refused slot in session state, which opens the
  // outbound session DB — every rotating test needs the in-memory one so no
  // test ever touches the production path.
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = saved;
  });

  const make = (env: Record<string, string>) => new ClaudeProvider({ env });

  it('cycles through every other credential, then gives up for the turn', async () => {
    const p = make({
      CLAUDE_CODE_OAUTH_TOKEN: 'primary',
      CLAUDE_CODE_OAUTH_TOKEN_2: 'two',
      CLAUDE_CODE_OAUTH_TOKEN_3: 'three',
    });
    p.resetRotationCycle();
    expect(p.rotateApiKey()).toEqual({
      rotated: true,
      slot: 'CLAUDE_CODE_OAUTH_TOKEN_2',
      position: 2,
      ringSize: 3,
    });
    expect(await logins(p)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'two' });
    expect(p.rotateApiKey()).toEqual({
      rotated: true,
      slot: 'CLAUDE_CODE_OAUTH_TOKEN_3',
      position: 3,
      ringSize: 3,
    });
    expect(await logins(p)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'three' });
    // ring length 3 → budget is 2 rotations/cycle; the 3rd gives up.
    expect(p.rotateApiKey()).toEqual({ rotated: false });
  });

  it('wraps from the last slot back to the primary on a fresh cycle (sticky position)', async () => {
    const p = make({
      CLAUDE_CODE_OAUTH_TOKEN: 'primary',
      CLAUDE_CODE_OAUTH_TOKEN_2: 'two',
      CLAUDE_CODE_OAUTH_TOKEN_3: 'three',
    });
    p.resetRotationCycle();
    p.rotateApiKey(); // → two
    p.rotateApiKey(); // → three (position is now sticky at index 2)
    p.resetRotationCycle(); // new turn: fresh budget, position stays at three
    expect(p.rotateApiKey()).toEqual({
      rotated: true,
      slot: 'CLAUDE_CODE_OAUTH_TOKEN',
      position: 1,
      ringSize: 3,
    });
    expect(await logins(p)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'primary' }); // wrapped past the end
  });

  it('returns rotated:false when the pool has a single credential', () => {
    const p = make({ CLAUDE_CODE_OAUTH_TOKEN: 'solo' });
    p.resetRotationCycle();
    expect(p.rotateApiKey()).toEqual({ rotated: false });
  });

  it('dedupes identical token values so a doubled token is not a rotation target', () => {
    const p = make({
      CLAUDE_CODE_OAUTH_TOKEN: 'same',
      CLAUDE_CODE_OAUTH_TOKEN_2: 'same',
    });
    p.resetRotationCycle();
    expect(p.rotateApiKey()).toEqual({ rotated: false });
  });

  it('does not rotate OAuth when an API key is the active auth path', () => {
    const p = make({
      ANTHROPIC_API_KEY: 'sk-key',
      CLAUDE_CODE_OAUTH_TOKEN: 'primary',
      CLAUDE_CODE_OAUTH_TOKEN_2: 'two',
    });
    p.resetRotationCycle();
    // usingOauth is false (API key present) → OAuth ring is not consulted;
    // with no ANTHROPIC_API_KEY_N fallbacks the API-key path reports exhausted.
    expect(p.rotateApiKey()).toEqual({ rotated: false });
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(saved);
  });
});

describe('ClaudeProvider ANTHROPIC_API_KEY fallback rotation reports slot/position/ringSize', () => {
  const savedKey = process.env.ANTHROPIC_API_KEY;
  afterEach(() => {
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = savedKey;
  });

  it('reports the fallback name, 1-based position (primary=1), and total ring size', () => {
    const p = new ClaudeProvider({
      env: {
        ANTHROPIC_API_KEY: 'primary-key',
        ANTHROPIC_API_KEY_2: 'fallback-two',
        ANTHROPIC_API_KEY_3: 'fallback-three',
      },
    });
    expect(p.rotateApiKey()).toEqual({
      rotated: true,
      slot: 'ANTHROPIC_API_KEY_2',
      position: 2,
      ringSize: 3,
    });
    expect(process.env.ANTHROPIC_API_KEY).toBe('fallback-two');
    expect(p.rotateApiKey()).toEqual({
      rotated: true,
      slot: 'ANTHROPIC_API_KEY_3',
      position: 3,
      ringSize: 3,
    });
    // Forward-only: no more fallbacks left.
    expect(p.rotateApiKey()).toEqual({ rotated: false });
  });

  // Regression guard for the forward-only-pool review finding: persisting a
  // cursor on a pool that never wraps can only ever advance it, so if the
  // LAST fallback also fails, a restored cursor after a respawn would sit
  // past the end and the primary would never become eligible again. An
  // unpersisted respawn resets to the primary instead, giving the whole pool
  // another chance — that reset IS the recovery mechanism for this pool, so
  // rotateApiKey's ANTHROPIC_API_KEY_N branch must never write to
  // session_state.
  it('does NOT persist the fallback — a respawn resets to the primary, not the exhausted end of the pool', () => {
    initTestSessionDb();
    const env = {
      ANTHROPIC_API_KEY: 'primary-key',
      ANTHROPIC_API_KEY_2: 'fallback-two',
    };
    const p = new ClaudeProvider({ env });
    p.rotateApiKey(); // → fallback-two (the last slot in this pool)
    expect(getCredentialRefusals('claude')).toEqual({});

    // A "respawn" is just a fresh instance over the same declared env — its
    // own `nextFallback` starts at 0 regardless of what the prior instance
    // did, since nothing was persisted for it to restore. Proven by its
    // first rotation landing on slot 2 (fresh start), not `rotated: false`
    // (which is what an already-exhausted-and-restored cursor would report).
    const respawned = new ClaudeProvider({ env });
    expect(respawned.rotateApiKey()).toEqual({
      rotated: true,
      slot: 'ANTHROPIC_API_KEY_2',
      position: 2,
      ringSize: 2,
    });
  });
});

const HOUR_MS = 60 * 60_000;
const later = (ms: number) => new Date(Date.now() + ms).toISOString();
const fp = (token: string) => createHash('sha256').update(token).digest('hex');

/** A respawn is a fresh process and instance over the same env, its start chosen at `atMs` once the mailbox is up. */
function respawn(env: Record<string, string>, atMs?: number): ClaudeProvider {
  const provider = new ClaudeProvider({ env });
  if (atMs !== undefined) setSystemTime(new Date(atMs));
  try {
    provider.restorePersistedCredentialSlot();
  } finally {
    setSystemTime();
  }
  return provider;
}

describe('ClaudeProvider respawn start slot', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    delete process.env.CLAUDE_SPENT_SLOTS;
  });

  const oauthEnv = {
    CLAUDE_CODE_OAUTH_TOKEN: 'primary',
    CLAUDE_CODE_OAUTH_TOKEN_2: 'two',
    CLAUDE_CODE_OAUTH_TOKEN_3: 'three',
  };

  it('skips every slot it rotated off, and rotates on from the slot it starts on', async () => {
    const first = new ClaudeProvider({ env: oauthEnv });
    first.resetRotationCycle();
    first.rotateApiKey(); // → two
    first.rotateApiKey(); // → three
    await serveATurn(first);

    const second = respawn(oauthEnv);
    expect(await logins(second)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'three' });
    second.resetRotationCycle();
    expect(second.rotateApiKey()).toEqual({
      rotated: true,
      slot: 'CLAUDE_CODE_OAUTH_TOKEN',
      position: 1,
      ringSize: 3,
    });
  });

  it('holds a refusal that reported no reset for an hour', async () => {
    const first = new ClaudeProvider({ env: oauthEnv });
    first.resetRotationCycle();
    const refusedAt = Date.now();
    first.rotateApiKey(new Error('upstream refused the turn'));

    expect(await logins(respawn(oauthEnv, refusedAt + HOUR_MS - 60_000))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'two' });
    expect(await logins(respawn(oauthEnv, refusedAt + HOUR_MS + 60_000))).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: 'primary',
    });
  });

  it('drops refusals whose time has passed from session state', async () => {
    setCredentialRefusals('claude', { [fp('primary')]: later(-60_000), [fp('two')]: later(HOUR_MS) });
    expect(await logins(respawn(oauthEnv))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'primary' });
    expect(Object.keys(getCredentialRefusals('claude'))).toEqual([fp('two')]);
  });

  it('starts on a refused slot once its token was replaced', async () => {
    const first = new ClaudeProvider({ env: { ...oauthEnv, CLAUDE_CODE_OAUTH_TOKEN: 'retired-primary' } });
    first.resetRotationCycle();
    first.rotateApiKey(new Error('upstream refused the turn'));

    const p = respawn(oauthEnv);
    expect(await logins(p)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'primary' });
    p.resetRotationCycle();
    expect(p.rotateApiKey()).toEqual({
      rotated: true,
      slot: 'CLAUDE_CODE_OAUTH_TOKEN_2',
      position: 2,
      ringSize: 3,
    });
  });

  it('no recorded refusal leaves a fresh instance on the primary', () => {
    const p = respawn(oauthEnv);
    expect(getCredentialRefusals('claude')).toEqual({});
    p.resetRotationCycle();
    expect(p.rotateApiKey()).toEqual({
      rotated: true,
      slot: 'CLAUDE_CODE_OAUTH_TOKEN_2',
      position: 2,
      ringSize: 3,
    });
  });

  it('skips a slot the host marks spent as well as one the session holds refused', async () => {
    setCredentialRefusals('claude', { [fp('two')]: later(HOUR_MS) });
    process.env.CLAUDE_SPENT_SLOTS = 'CLAUDE_CODE_OAUTH_TOKEN';
    expect(await logins(respawn(oauthEnv))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'three' });
  });

  it('starts on the first unmarked slot, and rotates on from it', async () => {
    process.env.CLAUDE_SPENT_SLOTS = 'CLAUDE_CODE_OAUTH_TOKEN,CLAUDE_CODE_OAUTH_TOKEN_2';
    const p = respawn(oauthEnv);
    expect(await logins(p)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'three' });
    p.resetRotationCycle();
    expect(p.rotateApiKey()).toMatchObject({ rotated: true, slot: 'CLAUDE_CODE_OAUTH_TOKEN' });
  });

  it('with every slot refused or marked, lets the host marks decide, and a slot that serves drops its refusal', async () => {
    setCredentialRefusals('claude', { [fp('primary')]: later(HOUR_MS) });
    process.env.CLAUDE_SPENT_SLOTS = 'CLAUDE_CODE_OAUTH_TOKEN_2,CLAUDE_CODE_OAUTH_TOKEN_3';
    const p = respawn(oauthEnv);
    expect(await logins(p)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'primary' });
    await serveATurn(p);
    expect(getCredentialRefusals('claude')).toEqual({});
  });

  it('starts past a marked primary when nothing was refused, and stays on it otherwise', async () => {
    process.env.CLAUDE_SPENT_SLOTS = 'CLAUDE_CODE_OAUTH_TOKEN';
    expect(await logins(respawn(oauthEnv))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'two' });

    process.env.CLAUDE_SPENT_SLOTS = 'CLAUDE_CODE_OAUTH_TOKEN_9';
    expect(await logins(respawn(oauthEnv))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'primary' });
  });
});
