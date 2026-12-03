import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sweep = vi.hoisted(() => ({ sources: [] as Array<() => void>, duties: [] as Array<{ run: () => void }> }));
const runtime = vi.hoisted(() => ({
  listInstallContainersWithScope: vi.fn(),
  inspectContainerMounts: vi.fn(),
}));
const owner = vi.hoisted(() => ({ notifyOwner: vi.fn(async () => ({ code: 0 })) }));
const logged = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }));
const dataDir = vi.hoisted(() => ({ path: '' }));
const refresh = vi.hoisted(() => ({ windowMs: null as number | null }));

vi.mock('../../host-sweep.js', () => ({
  SWEEP_DUTY_INVENTORY: { FORK13: 'codex-login-cutover' },
  registerSweepDuty: (duty: { run: () => void }) => sweep.duties.push(duty),
  registerSweepDutySource: (_name: string, register: () => void) => sweep.sources.push(register),
}));
vi.mock('../../container-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runtime.js')>()),
  ...runtime,
}));
vi.mock('../../notify-owner.js', () => owner);
vi.mock('../../log.js', () => ({ log: logged, setLogScrubber: vi.fn() }));
vi.mock('../../session-manager.js', () => ({ heartbeatPath: () => '/nonexistent/heartbeat' }));
vi.mock('../../config.js', () => ({
  get DATA_DIR() {
    return dataDir.path;
  },
}));
// No host Codex login is read. A refresh time, when a test sets one, is replaced by one three days on once it passes.
vi.mock('../../codex-login-cutover.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../codex-login-cutover.js')>()),
  nextHostCodexRefreshMs: () =>
    refresh.windowMs === null
      ? null
      : Date.now() < refresh.windowMs
        ? refresh.windowMs
        : refresh.windowMs + 3 * 24 * 60 * 60_000,
}));

const INTERVAL_MS = 10 * 60 * 1000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-cutover-duty-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

beforeEach(() => {
  vi.useFakeTimers();
  dataDir.path = fs.mkdtempSync(path.join(tmp, 'data-'));
  owner.notifyOwner.mockClear();
  logged.warn.mockClear();
  refresh.windowMs = null;
  runtime.listInstallContainersWithScope.mockReset();
  runtime.inspectContainerMounts.mockReset();
  runtime.listInstallContainersWithScope.mockResolvedValue([
    { name: 'nc-a', workgroupId: null, sessionId: null, groupId: null },
  ]);
});
afterEach(() => {
  vi.useRealTimers();
});

async function duty(): Promise<{ run: () => void }> {
  sweep.sources.length = 0;
  sweep.duties.length = 0;
  vi.resetModules();
  await import('./index.js');
  for (const register of sweep.sources) register();
  expect(sweep.duties).toHaveLength(1);
  vi.advanceTimersByTime(INTERVAL_MS);
  return sweep.duties[0];
}

const failedInspect = () => Promise.reject(new Error('Cannot read container mounts: runtime inspect failed'));
const cleanInspect = async () => new Map([['nc-a', []]]);
const unknownWarnings = () =>
  logged.warn.mock.calls.filter(([, data]) => (data as { verdict?: { kind?: string } })?.verdict?.kind === 'unknown');

/** A sweep tick that starts a check, which settles before the next tick: `settled` passes once it has. */
async function checkingTick(d: { run: () => void }, settled: () => void): Promise<void> {
  const started = runtime.listInstallContainersWithScope.mock.calls.length;
  d.run();
  expect(runtime.listInstallContainersWithScope).toHaveBeenCalledTimes(started + 1);
  await vi.waitFor(settled);
  await vi.advanceTimersByTimeAsync(0);
}

function idleTick(d: { run: () => void }): void {
  const started = runtime.listInstallContainersWithScope.mock.calls.length;
  d.run();
  expect(runtime.listInstallContainersWithScope).toHaveBeenCalledTimes(started);
}

const warned = (n: number) => () => expect(unknownWarnings()).toHaveLength(n);

describe('codex login cutover duty', () => {
  it('checks a failed inspect again on the next ticks and DMs only on the third in a row, warning each time', async () => {
    runtime.inspectContainerMounts.mockImplementation(failedInspect);
    const d = await duty();
    await checkingTick(d, warned(1));
    await checkingTick(d, warned(2));
    expect(owner.notifyOwner).not.toHaveBeenCalled();
    await checkingTick(d, () => expect(owner.notifyOwner).toHaveBeenCalledTimes(1));
    expect(unknownWarnings()).toHaveLength(3);
    expect(owner.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('runtime inspect failed') }),
    );
    // Back on the usual interval once the owner has been told.
    idleTick(d);
    vi.advanceTimersByTime(INTERVAL_MS);
    await checkingTick(d, warned(4));
  });

  it('starts the count again after a check that read every container', async () => {
    runtime.inspectContainerMounts
      .mockImplementationOnce(failedInspect)
      .mockImplementationOnce(failedInspect)
      .mockImplementationOnce(cleanInspect)
      .mockImplementation(failedInspect);
    const d = await duty();
    await checkingTick(d, warned(1));
    await checkingTick(d, warned(2));
    await checkingTick(d, () => expect(runtime.inspectContainerMounts).toHaveBeenCalledTimes(3));
    idleTick(d);
    vi.advanceTimersByTime(INTERVAL_MS);
    await checkingTick(d, warned(3));
    await checkingTick(d, warned(4));
    expect(owner.notifyOwner).not.toHaveBeenCalled();
  });

  it('keeps the count across a host restart', async () => {
    runtime.inspectContainerMounts.mockImplementation(failedInspect);
    const d = await duty();
    await checkingTick(d, warned(1));
    await checkingTick(d, warned(2));
    const restarted = await duty();
    await checkingTick(restarted, () => expect(owner.notifyOwner).toHaveBeenCalledTimes(1));
    expect(unknownWarnings()).toHaveLength(3);
  });

  it('DMs a confirmed straggler found before the refresh, though the check ends after it', async () => {
    const d = await duty();
    refresh.windowMs = Date.now() + 30_000;
    const both = [
      { name: 'nc-a', workgroupId: null, sessionId: null, groupId: null },
      { name: 'nc-b', workgroupId: null, sessionId: null, groupId: null },
    ];
    runtime.listInstallContainersWithScope.mockResolvedValueOnce(both).mockImplementationOnce(async () => {
      vi.setSystemTime(refresh.windowMs! + 60_000);
      return both;
    });
    // nc-a binds the whole host filesystem, which reaches every host Codex login; nc-b has no record.
    runtime.inspectContainerMounts.mockResolvedValueOnce(
      new Map([['nc-a', [{ type: 'bind', source: '/', destination: '/host' }]]]),
    );
    await checkingTick(d, () => expect(owner.notifyOwner).toHaveBeenCalledTimes(1));
    expect(owner.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('- nc-a (session unknown, no heartbeat): /') }),
    );
  });
  const named = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ name: `nc-${i}`, workgroupId: null, sessionId: null, groupId: null }));
  // A bind of the whole host filesystem reaches every host Codex login.
  const exposed = (names: string[]) =>
    new Map(names.map((name) => [name, [{ type: 'bind', source: '/', destination: '/host' }]]));

  it('DMs a newly confirmed straggler when its state cannot be recorded, and logs why', async () => {
    const state = path.join(dataDir.path, 'codex-login-cutover-alert.json');
    fs.writeFileSync(state, JSON.stringify({ keys: [], unknownInARow: 1 }));
    fs.chmodSync(state, 0o444);
    const d = await duty();
    runtime.listInstallContainersWithScope.mockResolvedValue(named(2));
    runtime.inspectContainerMounts.mockResolvedValueOnce(exposed(['nc-0']));
    await checkingTick(d, () => expect(owner.notifyOwner).toHaveBeenCalledTimes(1));
    expect(owner.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('- nc-0 (session unknown, no heartbeat): /') }),
    );
    expect(logged.warn).toHaveBeenCalledWith('Codex login cutover: could not record its state', {
      path: state,
      code: 'EACCES',
    });
  });

  it('keeps counting and remembers what it sent while every state write fails', async () => {
    const state = path.join(dataDir.path, 'codex-login-cutover-alert.json');
    fs.writeFileSync(state, JSON.stringify({ keys: [], unknownInARow: 0 }));
    fs.chmodSync(state, 0o444);
    runtime.inspectContainerMounts.mockImplementation(failedInspect);
    const d = await duty();
    await checkingTick(d, warned(1));
    await checkingTick(d, warned(2));
    await checkingTick(d, () => expect(owner.notifyOwner).toHaveBeenCalledTimes(1));
    runtime.inspectContainerMounts.mockResolvedValue(exposed(['nc-a']));
    vi.advanceTimersByTime(INTERVAL_MS);
    await checkingTick(d, () => expect(owner.notifyOwner).toHaveBeenCalledTimes(2));
    vi.advanceTimersByTime(INTERVAL_MS);
    await checkingTick(d, () => expect(runtime.inspectContainerMounts).toHaveBeenCalledTimes(5));
    expect(owner.notifyOwner).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fs.readFileSync(state, 'utf8'))).toEqual({ keys: [], unknownInARow: 0 });
  });

  it('writes the state the next check once storage recovers, though nothing changed since', async () => {
    const state = path.join(dataDir.path, 'codex-login-cutover-alert.json');
    fs.writeFileSync(state, JSON.stringify({ keys: [], unknownInARow: 0 }));
    fs.chmodSync(state, 0o444);
    runtime.inspectContainerMounts.mockResolvedValue(exposed(['nc-a']));
    const d = await duty();
    await checkingTick(d, () => expect(owner.notifyOwner).toHaveBeenCalledTimes(1));
    fs.chmodSync(state, 0o644);
    vi.advanceTimersByTime(INTERVAL_MS);
    await checkingTick(d, () => expect(runtime.inspectContainerMounts).toHaveBeenCalledTimes(2));
    expect(owner.notifyOwner).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(state, 'utf8'))).toEqual({
      keys: ['expiry-unknown:straggler:nc-a'],
      unknownInARow: 0,
    });
  });

  it('DMs each of many stragglers in one window once', async () => {
    const d = await duty();
    refresh.windowMs = Date.now() + 3 * 60 * 60_000;
    const all = named(250);
    runtime.listInstallContainersWithScope.mockResolvedValue(all);
    runtime.inspectContainerMounts.mockResolvedValue(exposed(all.map((c) => c.name)));
    await checkingTick(d, () => expect(owner.notifyOwner).toHaveBeenCalledTimes(1));
    vi.advanceTimersByTime(INTERVAL_MS);
    await checkingTick(d, () => expect(runtime.inspectContainerMounts).toHaveBeenCalledTimes(2));
    expect(owner.notifyOwner).toHaveBeenCalledTimes(1);
  });
});
