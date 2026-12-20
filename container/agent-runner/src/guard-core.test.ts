import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  callGuard,
  readGuard,
  resetGuardCorePathsForTest,
  setGuardCoreDirForTest,
  setGuardCorePathsForTest,
  setGuardSessionContextForTest,
} from './guard-core.js';

/** A core whose evaluateBashCommand answers `allow` with the given reason text, so a test can tell which file answered. */
const allowFrom = (from: string) => `export const evaluateBashCommand = () => ({ action: 'allow', reason: '${from}' });\n`;

describe('callGuard on the installed layout', () => {
  let dir: string;

  afterEach(() => {
    resetGuardCorePathsForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function layout(): void {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-core-layout-'));
    setGuardCoreDirForTest(dir);
  }

  it('answers from the bundle', async () => {
    layout();
    fs.writeFileSync(path.join(dir, 'guard-core.mjs'), allowFrom('bundle'));
    fs.writeFileSync(path.join(dir, 'block-destructive-core.ts'), allowFrom('source'));
    expect(await callGuard('evaluateBashCommand', 'ls')).toEqual({ ok: true, value: { action: 'allow', reason: 'bundle' } });
  });

  it('never falls back to a source core: without the bundle the guard is unavailable, naming the bundle', async () => {
    layout();
    fs.writeFileSync(path.join(dir, 'block-destructive-core.ts'), allowFrom('source'));
    const out = await callGuard('evaluateBashCommand', 'ls');
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.cause).toBe('unavailable');
    expect(out.reason).toContain(path.join(dir, 'guard-core.mjs'));
    expect(out.deny).toStartWith('BLOCKED: evaluateBashCommand guard unavailable');
  });
});

describe('callGuard refuses anything outside an export\'s contract', () => {
  let dir: string;

  afterEach(() => {
    resetGuardCorePathsForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function core(source: string): void {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-core-contract-'));
    const file = path.join(dir, 'core.ts');
    fs.writeFileSync(file, source);
    setGuardCorePathsForTest({ destructive: file });
  }

  it.each([
    ['an unknown action', "{ action: 'maybe' }"],
    ['no action', '{}'],
    ['a reason property holding undefined', "{ action: 'allow', reason: undefined }"],
    ['a non-string reason', "{ action: 'block', reason: 42 }"],
    ['an action behind a getter', "{ get action() { return 'allow'; } }"],
    ['an object with another prototype', "Object.assign(Object.create({ action: 'allow' }), {})"],
    ['a class instance', "new (class { action = 'allow'; })()"],
    ['a prototype lookup that throws', "new Proxy({}, { getPrototypeOf() { throw new Error('trap'); } })"],
    ['a revoked proxy, which throws on every inspection', '(() => { const p = Proxy.revocable({}, {}); p.revoke(); return p.proxy; })()'],
    ['undefined', 'undefined'],
  ])('a verdict with %s is malformed', async (_label, verdict) => {
    core(`export const evaluateBashCommand = () => (${verdict});\n`);
    const out = await callGuard('evaluateBashCommand', 'ls');
    expect(out.ok ? 'answered' : out.cause).toBe('malformed');
  });

  it('a value export that is a revoked proxy is malformed', async () => {
    core('const p = Proxy.revocable({}, {});\np.revoke();\nexport const EDIT_TOOLS = p.proxy;\n');
    setGuardCorePathsForTest({ fileProtection: path.join(dir, 'core.ts') });
    const out = await readGuard('EDIT_TOOLS');
    expect(out.ok ? 'answered' : out.cause).toBe('malformed');
  });

  it.each([
    ['a revoked proxy', 'const p = Proxy.revocable({}, {}); p.revoke(); throw p.proxy;'],
    ['an error whose message getter throws', "throw Object.defineProperty(new Error('x'), 'message', { get() { throw new Error('getter'); } });"],
    ['a value whose string conversion throws', "throw { toString() { throw new Error('toString'); } };"],
  ])('a core that throws %s while it loads or runs is refused, never thrown', async (_label, thrown) => {
    core(`export const evaluateBashCommand = () => { ${thrown} };\n`);
    const ran = await callGuard('evaluateBashCommand', 'ls');
    expect(ran.ok ? 'answered' : ran.cause).toBe('errored');
    fs.rmSync(dir, { recursive: true, force: true });
    core(`${thrown}\nexport const evaluateBashCommand = () => ({ action: 'allow' });\n`);
    const loaded = await callGuard('evaluateBashCommand', 'ls');
    expect(loaded.ok ? 'answered' : loaded.cause).toBe('unavailable');
  });

  it('a throw is reported as an error, with its message', async () => {
    core("export const evaluateBashCommand = () => { throw new Error('boom'); };\n");
    const out = await callGuard('evaluateBashCommand', 'ls');
    expect(out.ok ? 'answered' : [out.cause, out.reason]).toEqual(['errored', 'boom']);
  });

  it('a core without the export is unavailable for it, and still answers its other exports', async () => {
    core("export const evaluateSelfApproval = () => ({ action: 'allow' });\n");
    const missing = await callGuard('evaluateBashCommand', 'ls');
    expect(missing.ok ? 'answered' : missing.cause).toBe('unavailable');
    expect(await callGuard('evaluateSelfApproval', 'ls')).toEqual({ ok: true, value: { action: 'allow' } });
  });

  it.each([
    ['emailGateRequestContent', '42'],
    ['emailGateRequestContent', "'not json'"],
    ['emailGateRequestContent', "'[1]'"],
    ['gateReceiptOf', "'gate-v1:short'"],
    ['claimedPeerReceipt', "''"],
    ['claimedPeerReceipt', 'undefined'],
  ] as const)('a card builder whose %s answers %s is malformed, so no card is staged or joined from it', async (name, result) => {
    core(`export const ${name} = () => ${result};\n`);
    setGuardCorePathsForTest({ gateCard: path.join(dir, 'core.ts') });
    const out =
      name === 'emailGateRequestContent'
        ? await callGuard(name, 'gate-1', { action: 'gate' }, 'cmd')
        : name === 'gateReceiptOf'
          ? await callGuard(name, '{}')
          : await callGuard(name, null, 'gate-1', '{}');
    expect(out.ok ? 'answered' : out.cause).toBe('malformed');
  });

  it('accepts a card builder that answers within its contract', async () => {
    const receipt = `gate-v1:${'a'.repeat(64)}`;
    core(
      [
        "export const emailGateRequestContent = () => '{\"action\":\"request_bash_gate\"}';",
        `export const gateReceiptOf = () => '${receipt}';`,
        'export const claimedPeerReceipt = (stored) => (stored === null ? null : gateReceiptOf());',
        "export const shellCwdOf = () => '';",
        "export const EMAIL_GATE_ACTION = 'request_bash_gate';",
      ].join('\n'),
    );
    setGuardCorePathsForTest({ gateCard: path.join(dir, 'core.ts') });
    expect([
      await callGuard('emailGateRequestContent', 'gate-1', { action: 'gate' }, 'cmd'),
      await callGuard('gateReceiptOf', '{}'),
      await callGuard('claimedPeerReceipt', '{}', 'gate-1', '{}'),
      await callGuard('claimedPeerReceipt', null, 'gate-1', '{}'),
      await callGuard('shellCwdOf', {}),
      await readGuard('EMAIL_GATE_ACTION'),
    ]).toEqual([
      { ok: true, value: '{"action":"request_bash_gate"}' },
      { ok: true, value: receipt },
      { ok: true, value: receipt },
      { ok: true, value: null },
      { ok: true, value: '' },
      { ok: true, value: 'request_bash_gate' },
    ]);
  });

  it('returns a copy of only the checked fields, so the core keeps no handle on the verdict', async () => {
    core("export const evaluateBashCommand = () => ({ action: 'gate', reason: 'r', extra: 'x' });\n");
    expect(await callGuard('evaluateBashCommand', 'ls')).toEqual({ ok: true, value: { action: 'gate', reason: 'r' } });
  });
});

describe('callGuard imports a core once per process', () => {
  let dir: string;
  const imports = () => (globalThis as { __guardCoreImports?: number }).__guardCoreImports ?? 0;

  afterEach(() => {
    resetGuardCorePathsForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not import a broken core again, however many calls ask for it', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-core-once-'));
    const core = path.join(dir, 'core.ts');
    fs.writeFileSync(core, "(globalThis as any).__guardCoreImports = ((globalThis as any).__guardCoreImports ?? 0) + 1;\nthrow new Error('broken');\n");
    setGuardCorePathsForTest({ destructive: core });
    const before = imports();
    for (let i = 0; i < 3; i++) {
      const out = await callGuard('evaluateBashCommand', 'ls');
      expect(out.ok ? 'answered' : out.reason).toContain('broken');
    }
    expect(imports() - before).toBe(1);
  });
});

describe('an install set up without bootstrap is told apart from a guard that is broken', () => {
  let root: string;

  afterEach(() => {
    resetGuardCorePathsForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** A session context with `fields` beside a valid identity, and no loadable bundle. */
  function install(fields: Record<string, unknown>): void {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-install-'));
    const contextPath = path.join(root, 'session.json');
    fs.writeFileSync(contextPath, JSON.stringify({ agentGroupId: 'g', sessionId: 's', mailbox: null, ...fields }));
    setGuardSessionContextForTest(contextPath);
    setGuardCoreDirForTest(path.join(root, 'guards-that-do-not-load'));
  }

  it('with the host mode not-installed, refuses with a not-installed outcome, and says so loudly once', async () => {
    install({ guardMode: 'not-installed' });
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const first = await callGuard('evaluateBashCommand', 'ls');
      const second = await readGuard('EDIT_TOOLS');
      expect([first.ok ? 'answered' : first.cause, second.ok ? 'answered' : second.cause]).toEqual([
        'not-installed',
        'not-installed',
      ]);
      expect(first.ok ? '' : first.deny).toBe(
        'BLOCKED: evaluateBashCommand guard unavailable (this host has no bootstrap guard cores). Denying for safety — report this rather than retrying.',
      );
      expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([
        expect.stringContaining('[guard] NO GUARD CORES: this host has no bootstrap guard cores'),
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it.each([
    ['the host mode configured', { guardMode: 'configured' }],
    ['no host mode', {}],
    ['an unknown host mode', { guardMode: 'none' }],
    ['the older setting field at none', { guardCores: 'none' }],
    ['not-installed in a context with no identity', { guardMode: 'not-installed', agentGroupId: '' }],
  ])('with %s, a core that does not load is unavailable, never not-installed', async (_label, fields) => {
    install(fields);
    const out = await callGuard('evaluateBashCommand', 'ls');
    expect(out.ok ? 'answered' : out.cause).toBe('unavailable');
  });

  it('with no session context, a core that does not load is unavailable', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-install-'));
    setGuardSessionContextForTest(path.join(root, 'missing.json'));
    setGuardCoreDirForTest(path.join(root, 'nothing'));
    const out = await callGuard('evaluateBashCommand', 'ls');
    expect(out.ok ? 'answered' : out.cause).toBe('unavailable');
  });
});
