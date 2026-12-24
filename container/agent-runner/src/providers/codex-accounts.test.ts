import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { askAboutCodexHome } from '../cli/account-client.js';
import { startAccountService, type AccountService } from '../cli/account-service.js';
import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';
import { codexHomeRests } from './codex-accounts.js';
import { CodexProvider } from './codex.js';

const ENV = ['HOME', 'CODEX_HOME', 'CODEX_FALLBACK_HOMES', 'CODEX_RESTING_HOMES', 'NANOCLAW_CODEX_LOGIN_IDS'] as const;
const saved = ENV.map((key) => [key, process.env[key]] as const);

describe("a codex exec and the runner's session share one memory of the accounts", () => {
  let root: string;
  let service: AccountService;
  let homes: string[];
  const ask = (home: string) => askAboutCodexHome(service.socketPath, { codexHome: home });
  const refused = async (home: string, classification: 'quota' | 'auth_invalidated', resetAt: string | null = null) =>
    (await askAboutCodexHome(service.socketPath, { codexHome: home, refusal: { classification, resetAt } })).rests;

  beforeEach(async () => {
    initTestSessionDb();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-accounts-'));
    homes = ['.codex', '.codex-fallback-1', '.codex-fallback-2'].map((name) => path.join(root, name));
    for (const home of homes) {
      fs.mkdirSync(path.join(root, 'logins', path.basename(home)), { recursive: true });
      fs.writeFileSync(path.join(root, 'logins', path.basename(home), 'auth.json'), '{}');
      fs.mkdirSync(home);
      fs.symlinkSync(path.join(root, 'logins', path.basename(home), 'auth.json'), path.join(home, 'auth.json'));
    }
    process.env.HOME = root;
    process.env.CODEX_HOME = homes[0];
    process.env.CODEX_FALLBACK_HOMES = homes.slice(1).join(':');
    process.env.NANOCLAW_CODEX_LOGIN_IDS = JSON.stringify({ [homes[0]]: 'id-1', [homes[1]]: 'id-2' });
    delete process.env.CODEX_RESTING_HOMES;
    service = await startAccountService([]);
  });
  afterEach(async () => {
    await service.stop();
    closeSessionDb();
    fs.rmSync(root, { recursive: true, force: true });
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('rests a refused account for both, whichever home it is reached through, and tells the host', async () => {
    const resetAt = new Date(Date.now() + 5 * 60_000).toISOString();
    // A home of the caller's own that links to the first account's login.
    const linked = path.join(root, 'linked');
    fs.mkdirSync(linked);
    fs.symlinkSync(path.join(root, 'logins', '.codex', 'auth.json'), path.join(linked, 'auth.json'));

    expect((await ask(homes[0])).rests).toBe(false);
    expect(await refused(linked, 'quota', resetAt)).toBe(true);
    expect(await refused(homes[1], 'auth_invalidated')).toBe(true);
    // An account the host gave no id cannot be named to the owner.
    expect(await refused(homes[2], 'auth_invalidated')).toBe(true);

    expect(homes.map(codexHomeRests)).toEqual([true, true, true]);
    expect(getUndeliveredMessages().map(({ content }) => JSON.parse(content))).toEqual([
      { action: 'codex_account_exhausted', home: linked, resetAt, loginId: 'id-1' },
      { action: 'codex_login_refused', loginId: 'id-2' },
    ]);
  });

  it('rests the accounts the host had marked until the time it gave for each', async () => {
    const resets = [Date.now() + 200, Date.now() + 24 * 60 * 60_000];
    const until = resets.map((at) => new Date(at).toISOString());
    process.env.CODEX_RESTING_HOMES = JSON.stringify({
      [homes[0]]: until[0],
      [homes[2]]: until[1],
      '/not-mounted': until[1],
    });
    expect(homes.map(codexHomeRests)).toEqual([true, false, true]);
    expect((await ask(homes[0])).next).toEqual([homes[1], homes[2]]);
    await Bun.sleep(resets[0] - Date.now() + 5);
    expect(homes.map(codexHomeRests)).toEqual([false, false, true]);
  });

  it('sends the session and a codex exec to the same account, round the ring from the one in use', async () => {
    const session = new CodexProvider();
    const moves = async (home: string) => [session.rotateCodexHome(home, new Set([home])), (await ask(home)).next[0]];
    expect(await moves(homes[1])).toEqual([homes[2], homes[2]]);
    expect(await moves(homes[2])).toEqual([homes[0], homes[0]]);
    await refused(homes[0], 'quota');
    expect(await moves(homes[2])).toEqual([homes[1], homes[1]]);
    expect((await ask(homes[2])).next).toEqual([homes[1], homes[0]]);
  });

  it('drops a request that is not one', async () => {
    const request = { codexHome: homes[0], refusal: 'quota' } as unknown as Parameters<typeof askAboutCodexHome>[1];
    expect(await askAboutCodexHome(service.socketPath, request).catch(String)).toContain('did not answer');
    expect(codexHomeRests(homes[0])).toBe(false);
  });
});
