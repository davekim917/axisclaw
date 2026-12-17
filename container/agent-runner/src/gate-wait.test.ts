import { describe, expect, it } from 'bun:test';

import { OWNER_APPROVAL_WINDOW_MS } from '../../../src/modules/approvals/window.js';
import { GATE_HOOK_KILL_MARGIN_S, MAX_GATE_WAIT_MS } from './gate-wait.js';
import { readSystemCodexHooks } from './providers/codex-app-server.js';
import { agyGuardRegistration } from './providers/agy.js';

const ONE_HOUR_MS = 60 * 60 * 1000;

type Handler = { command?: string; timeout?: number; onFailure?: string };

function codexChainHandler(): Handler {
  const hooks = readSystemCodexHooks(new URL('../../codex-system/hooks.json', import.meta.url).pathname) as {
    PreToolUse: Array<{ hooks: Handler[] }>;
  };
  return hooks.PreToolUse[0].hooks[0];
}

/**
 * Every registration in this repo that runs a hook which waits on an owner's card, with how long the CLI lets it run
 * and whether a timeout runs the tool. The Claude in-process email matcher is held to the same bound by
 * claude.preToolUse-registration.test.ts, and the bootstrap plugin's own registrations by its check-plugin-boundaries.
 */
const WAITERS: Array<[string, Handler, boolean]> = [
  ['Codex: the in-tree guard chain (/etc/codex/hooks.json)', codexChainHandler(), true],
  ['agy: the guard registration NanoClaw mounts', agyGuardRegistration()['nanoclaw-agy-guard'].PreToolUse[0].hooks[0], false],
];

describe('every owner card stays open one hour', () => {
  it('the host holds a card as long as the longest wait a hook may name', () => {
    expect([OWNER_APPROVAL_WINDOW_MS, MAX_GATE_WAIT_MS]).toEqual([ONE_HOUR_MS, ONE_HOUR_MS]);
  });

  it.each(WAITERS)('%s outlives the hour-long wait by the kill margin', (_what, handler, mustBlock) => {
    expect(handler.timeout).toBeGreaterThanOrEqual(MAX_GATE_WAIT_MS / 1000 + GATE_HOOK_KILL_MARGIN_S);
    // Codex runs the tool when a hook times out unless the registration blocks; agy's guard denies on its own watchdog.
    if (mustBlock) expect(handler.onFailure).toBe('block');
  });
});
