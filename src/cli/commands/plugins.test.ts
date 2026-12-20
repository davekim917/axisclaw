import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../log.js', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
  setLogScrubber: vi.fn(),
  isSurvivableIoError: vi.fn(() => false),
}));

vi.mock('../socket-client.js', async () => {
  const { dispatch } = await import('../dispatch.js');
  return {
    DEFAULT_SOCKET_PATH: '/nonexistent/ncl.sock',
    SocketTransport: class {
      sendFrame(req: import('../frame.js').RequestFrame) {
        return dispatch(req, { caller: 'host' });
      }
    },
  };
});

import { handleUpdatePlugins } from '../../channels/discord-slash-commands.js';
import { closeDb, initMigratedTestDb } from '../../db/index.js';
import { getHostShutdownCallbacks } from '../../host-lifecycle.js';
import { log } from '../../log.js';
import {
  formatPluginUpdateReport,
  runPluginUpdatesNow,
  startPluginUpdater,
  stopPluginUpdater,
  summarizePluginUpdate,
  type UpdateResult,
} from '../../plugin-updater.js';
import { main } from '../client.js';
import { dispatch } from '../dispatch.js';
import './index.js';

const FAILED_ROW: UpdateResult = { plugin: 'bootstrap guard snapshot', changed: false, error: 'not published: boom' };

let tmp: string;
const savedHome = process.env.HOME;
let release: (rows: UpdateResult[]) => void;
const probe = vi.fn(() => new Promise<UpdateResult[]>((resolve) => (release = resolve)));

beforeEach(async () => {
  await initMigratedTestDb();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugins-update-'));
  process.env.HOME = tmp;
  probe.mockClear();
  vi.mocked(log.info).mockClear();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  startPluginUpdater({ probeGuardCore: probe });
});

afterEach(async () => {
  stopPluginUpdater();
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.env.HOME = savedHome;
  fs.rmSync(tmp, { recursive: true, force: true });
  await closeDb();
});

function frame(args: Record<string, unknown> = {}) {
  return { id: 'req-1', command: 'plugins-update', args };
}

async function runMain(argv: string[]): Promise<{ out: string; code: number | undefined }> {
  let out = '';
  let code: number | undefined;
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string, cb?: () => void) => {
    out += chunk;
    cb?.();
    return true;
  }) as never);
  vi.spyOn(process, 'exit').mockImplementation(((c?: number) => {
    code = c;
  }) as never);
  const done = main(argv);
  await vi.waitFor(() => expect(probe).toHaveBeenCalled());
  release([FAILED_ROW]);
  await done;
  return { out, code };
}

describe('ncl plugins update', () => {
  it('joins the hourly tick in flight from the CLI and Discord, and starts no second run', async () => {
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));

    const cli = dispatch(frame(), { caller: 'host' });
    const interaction = { reply: vi.fn(async () => undefined), followUp: vi.fn(async () => undefined) };
    const discord = handleUpdatePlugins(interaction as never);
    const direct = runPluginUpdatesNow();
    const joined = () =>
      vi
        .mocked(log.info)
        .mock.calls.filter(([msg]) => msg === 'Plugin updater: previous run still in progress, joining it');
    await vi.waitFor(() => expect(joined()).toHaveLength(3));
    release([FAILED_ROW]);

    const [res, , rows] = await Promise.all([cli, discord, direct]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(rows).toEqual([FAILED_ROW]);
    expect(res).toMatchObject({ ok: false, data: summarizePluginUpdate([FAILED_ROW]) });
    expect(interaction.followUp).toHaveBeenCalledWith({
      content: expect.stringContaining('bootstrap guard snapshot: not published: boom'),
    });

    const next = runPluginUpdatesNow();
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    release([]);
    await expect(next).resolves.toEqual([]);
  });

  it('fails a waiting request at once when the host shuts down, without waiting for the run', async () => {
    const shuttingDown = {
      ok: false,
      error: { code: 'handler-error', message: 'host shutting down; rerun after restart' },
    };
    const cli = dispatch(frame(), { caller: 'host' });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));

    const hook = getHostShutdownCallbacks().find((cb) => cb.name === 'pluginUpdaterHostShutdown');
    await hook!();

    await expect(cli).resolves.toMatchObject(shuttingDown);
    await expect(dispatch(frame(), { caller: 'host' })).resolves.toMatchObject(shuttingDown);
    expect(probe).toHaveBeenCalledTimes(1);
    release([]);
  });

  it('refuses a container caller of any cli_scope before running anything', async () => {
    const res = await dispatch(frame(), {
      caller: 'agent',
      sessionId: 'sess-synthetic',
      agentGroupId: 'ag-synthetic',
      messagingGroupId: 'mg-synthetic',
    });
    expect(res).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(probe).not.toHaveBeenCalled();
  });

  it('refuses an argument instead of running the whole update', async () => {
    for (const args of [{ 'dry-run': true }, { id: 'bootstrap' }]) {
      const res = await dispatch(frame(args), { caller: 'host' });
      expect(res).toMatchObject({ ok: false, error: { code: 'invalid-args' } });
    }
    expect(probe).not.toHaveBeenCalled();
  });

  it('shows the fatal line of a failed pull, not the command it ran', async () => {
    const error = 'Command failed: git pull --ff-only\nhint: x\nfatal: Authentication failed for repo';
    expect(formatPluginUpdateReport(summarizePluginUpdate([{ plugin: 'down', changed: false, error }]))).toContain(
      'down: fatal: Authentication failed for repo',
    );
  });

  it('prints the summary and exits non-zero when a step failed', async () => {
    const { out, code } = await runMain(['plugins', 'update']);
    expect(code).toBe(1);
    expect(out).toBe(
      'Plugin update FAILED: 0 updated, 0 Codex install(s), 0 left out, 1 failed\n\n' +
        'Failed:\n  bootstrap guard snapshot: not published: boom\n',
    );
  });

  it('prints the report frame with --json', async () => {
    const { out, code } = await runMain(['plugins', 'update', '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({
      ok: false,
      error: { code: 'handler-error' },
      data: {
        failed: true,
        updated: [],
        codexInstalls: [],
        hookTrust: [],
        leftOut: [],
        failures: [{ plugin: 'bootstrap guard snapshot', error: 'not published: boom' }],
      },
    });
  });

  it('exits zero when every step succeeded', async () => {
    let code: number | undefined;
    vi.spyOn(process.stdout, 'write').mockImplementation(((_c: string, cb?: () => void) => (cb?.(), true)) as never);
    vi.spyOn(process, 'exit').mockImplementation(((c?: number) => {
      code = c;
    }) as never);
    const done = main(['plugins', 'update']);
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    release([{ plugin: 'bootstrap guard snapshot', changed: true }]);
    await done;
    expect(code).toBe(0);
  });
});

describe('summarizePluginUpdate', () => {
  it('sorts each kind of row into the report', () => {
    const sha = 'a'.repeat(40);
    expect(
      summarizePluginUpdate([
        { plugin: 'bootstrap', changed: true, sha },
        { plugin: 'quiet', changed: false },
        { plugin: 'compass@local', changed: true },
        { plugin: 'Codex hook trust .codex', changed: true, granted: ['compass:hooks.json:0:0'] },
        { plugin: 'Codex hook trust .codex-host-secondary', changed: null, error: 'Outcome unknown: timeout' },
        {
          plugin: 'Codex plugin install',
          changed: false,
          error:
            'Not installed: .codex unlisted (not in marketplace)\n' +
            'unlisted: planned for Codex but missing from the Bootstrap marketplace in .codex',
        },
        { plugin: 'Codex plugin install .codex compass@sample-bootstrap', changed: true },
        { plugin: 'Codex Bootstrap plugin checks', changed: false, error: undefined },
        { plugin: 'gone', changed: false, error: 'fatal: repository not found' },
      ]),
    ).toEqual({
      failed: true,
      updated: [{ plugin: 'bootstrap', sha }, { plugin: 'compass@local' }],
      codexInstalls: [{ home: '.codex', plugin: 'compass@sample-bootstrap' }],
      hookTrust: [
        { home: '.codex', changed: true, granted: ['compass:hooks.json:0:0'] },
        { home: '.codex-host-secondary', changed: null, granted: [] },
      ],
      leftOut: ['unlisted: planned for Codex but missing from the Bootstrap marketplace in .codex'],
      failures: [
        { plugin: 'Codex hook trust .codex-host-secondary', error: 'Outcome unknown: timeout' },
        { plugin: 'gone', error: 'fatal: repository not found' },
      ],
    });
  });

  it('is not failed when nothing failed and nothing was left out', () => {
    expect(summarizePluginUpdate([{ plugin: 'bootstrap', changed: false }]).failed).toBe(false);
  });
});
