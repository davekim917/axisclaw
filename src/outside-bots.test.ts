import fs from 'fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dirs = vi.hoisted(() => {
  const root = uniqueTmpRoot('outside-bots');
  return { TEST_ROOT: root, DATA_DIR: `${root}/data` };
});

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: dirs.DATA_DIR,
}));

import { lookup } from './cli/registry.js';
import './cli/commands/outside-bots.js';
import { log } from './log.js';
import {
  admittedOutsideBot,
  outsideBotsPath,
  readOutsideBots,
  updateOutsideBots,
  type OutsideBot,
} from './outside-bots.js';

const BOT: OutsideBot = { userId: '123456789000000001', displayName: 'Owner Relay' };
const ctx = {} as never;

beforeEach(() => {
  fs.mkdirSync(dirs.DATA_DIR, { recursive: true });
  fs.rmSync(outsideBotsPath(), { force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dirs.TEST_ROOT, { recursive: true, force: true });
});

describe('the outside-bots list', () => {
  it('admits no bot until written, then exactly the listed ones', () => {
    expect(admittedOutsideBot(BOT.userId)).toBeNull();
    updateOutsideBots(() => [BOT]);
    expect(admittedOutsideBot(BOT.userId)).toEqual(BOT);
    expect(admittedOutsideBot('123456789000000002')).toBeNull();
    expect(admittedOutsideBot(undefined)).toBeNull();
  });

  it.each([
    ['a non-numeric id', { ...BOT, userId: 'relay' }],
    ['a multi-line name', { ...BOT, displayName: 'Owner\nRelay' }],
    ['an unknown field', { ...BOT, role: 'owner' }],
  ])('refuses %s on write and leaves the file as it was', (_name, bad) => {
    updateOutsideBots(() => [BOT]);
    expect(() => updateOutsideBots(() => [bad as OutsideBot])).toThrow(/Invalid outside bots/);
    expect(readOutsideBots()).toEqual([BOT]);
  });

  it('a hand-broken file admits no bot and says so once, while the reader throws', () => {
    updateOutsideBots(() => [BOT]);
    expect(admittedOutsideBot(BOT.userId)).toEqual(BOT);
    const error = vi.spyOn(log, 'error').mockImplementation(() => {});
    fs.writeFileSync(outsideBotsPath(), '{"version":1,"bots":[{');
    expect(admittedOutsideBot(BOT.userId)).toBeNull();
    expect(admittedOutsideBot(BOT.userId)).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    expect(() => readOutsideBots()).toThrow(/JSON parse failed/);
  });
});

describe('a file changed in place with its size and modification time kept', () => {
  it('is read again: the cache key includes the change time a permission or content edit moves', async () => {
    updateOutsideBots(() => [BOT]);
    const stamp = 1_700_000_000;
    fs.utimesSync(outsideBotsPath(), stamp, stamp);
    expect(admittedOutsideBot(BOT.userId)).toEqual(BOT);
    vi.spyOn(log, 'error').mockImplementation(() => {});
    const before = fs.statSync(outsideBotsPath());
    // File timestamps advance on the kernel's coarse clock: let it tick, or the change time can read the same.
    await new Promise((resolve) => setTimeout(resolve, 25));
    fs.writeFileSync(outsideBotsPath(), 'x'.repeat(before.size));
    fs.utimesSync(outsideBotsPath(), stamp, stamp);
    expect([fs.statSync(outsideBotsPath()).mtimeMs, fs.statSync(outsideBotsPath()).ino]).toEqual([
      before.mtimeMs,
      before.ino,
    ]);
    expect(admittedOutsideBot(BOT.userId)).toBeNull();
  });
});

describe('ncl outside-bots', () => {
  it('is operator-only, and add, list and remove round-trip through the file', async () => {
    for (const verb of ['list', 'add', 'remove']) expect(lookup(`outside-bots-${verb}`)?.hostOnly, verb).toBe(true);
    const add = lookup('outside-bots-add')!;
    await add.handler(add.parseArgs({ user_id: BOT.userId, display_name: 'Owner Relay' }), ctx);
    const list = lookup('outside-bots-list')!;
    expect(await list.handler(list.parseArgs({}), ctx)).toEqual({ path: outsideBotsPath(), bots: [BOT] });
    const remove = lookup('outside-bots-remove')!;
    await remove.handler(remove.parseArgs({ user_id: BOT.userId }), ctx);
    expect(readOutsideBots()).toEqual([]);
    await expect(remove.handler(remove.parseArgs({ user_id: BOT.userId }), ctx)).rejects.toThrow(/no outside bot/);
  });
});
