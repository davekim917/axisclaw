import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  codexCutoverAlert,
  codexCutoverVerdict,
  gatherCodexCutoverVerdict,
  legacyCodexExposure,
  liveAlertKeys,
  nextHostCodexRefreshMs,
  type CodexCutoverVerdict,
} from './codex-login-cutover.js';
import { RuntimeCallTimeoutError } from './container-runtime.js';

const roots: string[] = [];
function tempRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-codex-cutover-')));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function accessToken(expSeconds: number): string {
  return `header.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url')}.signature`;
}
function writeLogin(file: string, expSeconds: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ tokens: { refresh_token: 'invented', access_token: accessToken(expSeconds) } }),
  );
}
const bind = (source: string, destination: string) => ({ type: 'bind', source, destination });

describe('legacyCodexExposure', () => {
  it('names a host login bind and a credential left in the mounted session tree, and nothing on the new layout', () => {
    const root = tempRoot();
    writeLogin(path.join(root, '.codex', 'auth.json'), 2_000_000_000);
    const credential = path.join(root, '.codex-containers-primary', 'credential');
    fs.mkdirSync(credential, { recursive: true });
    const session = path.join(root, 'sess');
    fs.mkdirSync(path.join(session, 'codex'), { recursive: true });

    expect(
      legacyCodexExposure([bind(path.join(root, '.codex', 'auth.json'), '/home/node/.codex/auth.json')], root),
    ).toEqual([path.join(root, '.codex', 'auth.json')]);
    expect(
      legacyCodexExposure([bind(session, '/workspace'), bind(credential, '/home/node/.codex-logins/1')], root),
    ).toEqual([]);
    // A session that ran Codex before and now runs as Claude still exposes its copy through /workspace alone.
    fs.writeFileSync(path.join(session, 'codex', 'auth.json'), '{}');
    fs.writeFileSync(path.join(session, 'codex', '.auth-Xy12'), '{}');
    expect(legacyCodexExposure([bind(session, '/workspace')], root).sort()).toEqual(
      [path.join(session, 'codex', '.auth-Xy12'), path.join(session, 'codex', 'auth.json')].sort(),
    );
  });
});

describe('codexCutoverVerdict', () => {
  const containers = [
    { name: 'nc-old', sessionId: 'sess-1', heartbeatAgeMs: 60_000 },
    { name: 'nc-new', sessionId: 'sess-2', heartbeatAgeMs: null },
  ];
  it('is clear, names stragglers, or is unknown when the runtime or a record is missing', () => {
    const root = tempRoot();
    fs.mkdirSync(path.join(root, '.codex'));
    const hostBind = bind(path.join(root, '.codex'), '/home/node/.codex-host-primary');
    expect(
      codexCutoverVerdict(
        containers,
        new Map([
          ['nc-old', []],
          ['nc-new', []],
        ]),
        root,
      ),
    ).toEqual({ kind: 'clear' });
    expect(
      codexCutoverVerdict(
        containers,
        new Map([
          ['nc-old', [hostBind]],
          ['nc-new', []],
        ]),
        root,
      ),
    ).toEqual({
      kind: 'stragglers',
      stragglers: [{ ...containers[0], exposure: [path.join(root, '.codex')] }],
    });
    expect(codexCutoverVerdict(containers, new Map([['nc-old', []]]), root)).toMatchObject({
      kind: 'unknown',
      reason: 'no mount record for nc-new',
    });
    expect(codexCutoverVerdict(containers, new Error('runtime inspect failed'), root)).toMatchObject({
      kind: 'unknown',
      reason: 'runtime inspect failed',
    });
  });
});

describe('the cutover alert', () => {
  it('times the next host refresh from the access token expiry, ignoring container logins and past expiries', () => {
    const root = tempRoot();
    const now = 1_800_000_000_000;
    writeLogin(path.join(root, '.codex', 'auth.json'), now / 1000 + 3600);
    writeLogin(path.join(root, '.codex-secondary', 'auth.json'), now / 1000 + 7200);
    writeLogin(path.join(root, '.codex-containers-primary', 'auth.json'), now / 1000 + 60);
    writeLogin(path.join(root, '.codex-old', 'auth.json'), now / 1000 - 60);
    expect(nextHostCodexRefreshMs(root, now)).toBe(now + 3600_000 - 5 * 60_000);
  });

  const day = 24 * 60 * 60_000;
  const stragglers: CodexCutoverVerdict = {
    kind: 'stragglers',
    stragglers: [
      { name: 'nc-old', sessionId: 'sess-1', heartbeatAgeMs: 20 * 60_000, exposure: ['/h/.codex/auth.json'] },
    ],
  };

  it('DMs once per window from a day before it, names the containers, and tells nobody what to restart', () => {
    const windowMs = 1_800_000_000_000;
    expect(codexCutoverAlert(stragglers, windowMs - day - 1, windowMs, new Set(), 0)).toBeNull();
    const alert = codexCutoverAlert(stragglers, windowMs - day, windowMs, new Set(), 0);
    expect(alert?.keys).toEqual([`${windowMs}:straggler:nc-old`]);
    expect(alert?.body).toContain('- nc-old (session sess-1, last heartbeat 20 min ago): /h/.codex/auth.json');
    expect(alert?.body).toContain(new Date(windowMs).toISOString());
    expect(alert?.body).not.toMatch(/restart/i);
    expect(
      codexCutoverAlert(stragglers, windowMs - 60_000, windowMs, new Set([`${windowMs}:straggler:nc-old`]), 0),
    ).toBeNull();
    expect(codexCutoverAlert({ kind: 'clear' }, windowMs - 60_000, windowMs, new Set(), 0)).toBeNull();
  });

  it('DMs at once when no refresh time is known, and when the check could not finish three times in a row', () => {
    expect(codexCutoverAlert(stragglers, 0, null, new Set(), 0)?.keys).toEqual(['expiry-unknown:straggler:nc-old']);
    expect(codexCutoverAlert(stragglers, 0, null, new Set(['expiry-unknown:straggler:nc-old']), 0)).toBeNull();
    const failed: CodexCutoverVerdict = { kind: 'unknown', reason: 'runtime inspect failed', stragglers: [] };
    expect(codexCutoverAlert(failed, 0, null, new Set(), 1)).toBeNull();
    expect(codexCutoverAlert(failed, 0, null, new Set(), 2)).toBeNull();
    const unknown = codexCutoverAlert(failed, 0, null, new Set(), 3);
    expect(unknown?.title).toMatch(/Could not confirm/);
    expect(unknown?.body).toContain('Could not check every container: runtime inspect failed.');
    // An unknown alert already sent never swallows the alert for confirmed stragglers.
    expect(codexCutoverAlert(stragglers, 0, null, new Set(unknown!.keys), 0)?.keys).toEqual([
      'expiry-unknown:straggler:nc-old',
    ]);
  });

  it('DMs a first unknown at once within 45 minutes of the refresh, and caps the reason it quotes', () => {
    const windowMs = 1_800_000_000_000;
    const failed: CodexCutoverVerdict = { kind: 'unknown', reason: 'x'.repeat(1000), stragglers: [] };
    expect(codexCutoverAlert(failed, windowMs - 45 * 60_000 - 1, windowMs, new Set(), 1)).toBeNull();
    const alert = codexCutoverAlert(failed, windowMs - 45 * 60_000, windowMs, new Set(), 1);
    expect(alert?.keys).toEqual([`${windowMs}:unknown`]);
    expect(alert?.body.split('\n').at(-1)).toBe(`Could not check every container: ${'x'.repeat(599)}….`);
  });

  it('DMs each straggler once a window as it is confirmed, partial verdicts included', () => {
    type Straggler = Extract<CodexCutoverVerdict, { kind: 'stragglers' }>['stragglers'][number];
    const old: Straggler = {
      name: 'nc-old',
      sessionId: 'sess-1',
      heartbeatAgeMs: 20 * 60_000,
      exposure: ['/h/.codex'],
    };
    const fresh: Straggler = { name: 'nc-new', sessionId: 'sess-2', heartbeatAgeMs: null, exposure: ['/h/.codex'] };
    const partial = (found: Straggler, unread: string): CodexCutoverVerdict => ({
      kind: 'unknown',
      reason: `no mount record for ${unread}`,
      stragglers: [found],
    });
    const sent = new Set(['expiry-unknown:unknown']);
    const first = codexCutoverAlert(partial(old, 'nc-new'), 0, null, sent, 1);
    expect(first?.body).toContain('- nc-old (session sess-1');
    first!.keys.forEach((key) => sent.add(key));
    const second = codexCutoverAlert(partial(fresh, 'nc-old'), 0, null, sent, 2);
    expect(second?.keys).toEqual(['expiry-unknown:straggler:nc-new']);
    expect(second?.body).toContain('- nc-new (session sess-2, no heartbeat): /h/.codex');
    second!.keys.forEach((key) => sent.add(key));
    expect(codexCutoverAlert({ kind: 'stragglers', stragglers: [old, fresh] }, 0, null, sent, 0)).toBeNull();
  });

  it('keeps the alert keys of the current and later windows, and of no known window only while none is known', () => {
    const keys = ['100:unknown', '300:straggler:nc-a', '900:unknown', 'expiry-unknown:straggler:nc-b'];
    expect(liveAlertKeys(keys, 200, 300)).toEqual(['300:straggler:nc-a', '900:unknown']);
    expect(liveAlertKeys(keys, 200, null)).toEqual([
      '300:straggler:nc-a',
      '900:unknown',
      'expiry-unknown:straggler:nc-b',
    ]);
  });

  const listing = (...names: string[]) => names.map((name) => ({ name, sessionId: null, groupId: null }));
  const gather = (second: () => Promise<ReturnType<typeof listing>>, read: string[] = ['nc-a']) => {
    const list = vi.fn(second).mockResolvedValueOnce(listing('nc-a', 'nc-b'));
    return gatherCodexCutoverVerdict(
      { list, inspect: async () => new Map(read.map((name) => [name, []])), heartbeatAgeMs: () => null },
      tempRoot(),
    );
  };

  it('drops a container it could not read only once a second listing shows it gone', async () => {
    expect(await gather(async () => listing('nc-a'))).toEqual({ kind: 'clear' });
    expect(await gather(async () => listing('nc-a', 'nc-b'))).toEqual({
      kind: 'unknown',
      reason: 'no mount record for nc-b',
      stragglers: [],
    });
    expect(await gather(() => Promise.reject(new Error('runtime listing failed')))).toEqual({
      kind: 'unknown',
      reason: 'listing again failed: runtime listing failed; no mount record for nc-b',
      stragglers: [],
    });
  });

  it('lists only once when every container was read', async () => {
    expect(await gather(() => Promise.reject(new Error('listed twice')), ['nc-a', 'nc-b'])).toEqual({ kind: 'clear' });
  });

  const run = (message: string, fields: { code?: number | string | null; signal?: string }) =>
    Object.assign(new Error(message), { cmd: 'docker inspect nc-a', ...fields });
  it.each([
    [
      'a timeout',
      new RuntimeCallTimeoutError(['inspect', 'nc-a'], 10_000, {
        cause: run('Command failed: docker inspect nc-a\n', { code: null, signal: 'SIGKILL' }),
      }),
      'timed out after 10000ms: SIGKILL',
    ],
    [
      'output past the buffer',
      run('stdout maxBuffer length exceeded', { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }),
      'ERR_CHILD_PROCESS_STDIO_MAXBUFFER: stdout maxBuffer length exceeded',
    ],
    [
      'a daemon error',
      run('Command failed: docker inspect nc-a\nerror during connect: proxy answered token=invented-value\n', {
        code: 1,
      }),
      'exit 1',
    ],
    [
      'output that did not parse',
      new SyntaxError('Unexpected token, "[{"Env":["INVENTED_TOKEN=abc123"]" is not valid JSON'),
      'its output did not parse',
    ],
  ])('keeps why an inspect failed in the unknown reason, never the output itself: %s', async (_name, cause, why) => {
    const verdict = await gatherCodexCutoverVerdict(
      {
        list: async () => listing('nc-a'),
        inspect: () => Promise.reject(new Error('Cannot read container mounts: runtime inspect failed', { cause })),
        heartbeatAgeMs: () => null,
      },
      tempRoot(),
    );
    expect(verdict).toEqual({
      kind: 'unknown',
      reason: `Cannot read container mounts: runtime inspect failed: ${why}`,
      stragglers: [],
    });
  });

  it('calls a listing that fails or times out unknown, not clear', async () => {
    const verdict = await gatherCodexCutoverVerdict(
      {
        list: () => Promise.reject(new Error('Cannot prove install-scoped container absence: runtime listing failed')),
        inspect: async () => new Map(),
        heartbeatAgeMs: () => null,
      },
      tempRoot(),
    );
    expect(verdict).toMatchObject({ kind: 'unknown', reason: expect.stringMatching(/runtime listing failed/) });
  });
});
