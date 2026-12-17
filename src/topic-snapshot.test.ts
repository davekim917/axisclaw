import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  calls: [] as string[][],
  run: null as null | ((args: string[]) => string),
  fail: null as Error | null,
}));
vi.mock('./container-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-runtime.js')>()),
  runRuntime: async (args: string[]) => {
    runtime.calls.push(args);
    if (args[0] !== 'run') return '';
    if (runtime.fail) throw runtime.fail;
    return runtime.run ? runtime.run(args) : '';
  },
}));

import { snapshotTopics, type TopicSnapshotOptions } from './topic-snapshot.js';

let root: string;
let data: string;
let options: TopicSnapshotOptions;

/** The staging dir the host mounted read-write: the one mount whose target is not read-only and not source code. */
function stagedDir(args: string[]): string {
  const mount = args.find((arg) => arg.startsWith('type=bind,') && !arg.endsWith(',readonly'));
  return /source=([^,]+)/.exec(mount!)![1]!;
}

beforeEach(() => {
  runtime.calls = [];
  runtime.run = null;
  runtime.fail = null;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'topic-snapshot-host-')));
  data = path.join(root, 'data');
  fs.mkdirSync(path.join(data, 'v2-topics'), { recursive: true });
  fs.mkdirSync(path.join(data, 'repositories'), { recursive: true });
  fs.mkdirSync(path.join(root, 'out'));
  options = {
    dataRoot: data,
    outDir: path.join(root, 'out', 'topics'),
    manifestPath: path.join(root, 'out', 'MANIFEST.txt'),
    patterns: [path.join(data, 'v2-topics', '*', '*', 'worktrees', '*')],
    timeoutMs: 30_000,
    maxUntrackedBytes: 1000,
    image: 'example-agent-image:latest',
  };
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const result = (fields: Record<string, unknown> = {}, matched = 1) =>
  `RESULT ${JSON.stringify({
    captured: 0,
    bundled: 0,
    unreadable: [],
    failures: [],
    matchedByPattern: { [options.patterns[0]!]: matched },
    ...fields,
  })}\n`;
const runFor = (args: string[]) => args[args.indexOf('--name') + 1]!;
const workgroups = (...names: string[]) => {
  for (const name of names) fs.mkdirSync(path.join(data, 'v2-topics', name));
};

describe('snapshotTopics on the host', () => {
  it("runs one sandbox per workgroup, each mounting only that workgroup's trees read-only and its own staging dir", async () => {
    workgroups('wg-a', 'wg-b');
    fs.mkdirSync(path.join(data, 'repositories', 'wg-a'));
    runtime.run = () => result();

    await snapshotTopics(options);

    const runs = runtime.calls.filter((args) => args[0] === 'run');
    expect(runs.map(runFor)).toEqual([
      'nanoclaw-git-sandbox-topic-snapshot-wg-a',
      'nanoclaw-git-sandbox-topic-snapshot-wg-b',
    ]);
    for (const run of runs) {
      expect(run).toEqual(expect.arrayContaining(['--network', 'none', '--read-only', '--cap-drop', 'ALL']));
      expect(run.slice(run.indexOf('--entrypoint') + 1, run.indexOf('--entrypoint') + 5)).toEqual([
        'timeout',
        'example-agent-image:latest',
        '-s',
        'KILL',
      ]);
      expect(run).toContain(`TMPDIR=${stagedDir(run)}/tmp`);
    }
    const mountsOf = (run: string[]) => run.filter((arg) => arg.startsWith('type=bind,'));
    const own = (tree: string, workgroup: string) => {
      const source = path.join(data, tree, workgroup);
      return `type=bind,source=${source},target=${source},readonly`;
    };
    expect(mountsOf(runs[0]!)).toEqual(expect.arrayContaining([own('v2-topics', 'wg-a'), own('repositories', 'wg-a')]));
    expect(mountsOf(runs[1]!)).toContain(own('v2-topics', 'wg-b'));
    for (const run of runs) {
      expect(mountsOf(run).filter((mount) => mount.includes(`${data}/`))).toHaveLength(run === runs[0] ? 2 : 1);
      expect(mountsOf(run).filter((mount) => !mount.endsWith(',readonly'))).toEqual([
        `type=bind,source=${stagedDir(run)},target=${stagedDir(run)}`,
      ]);
    }
  });

  it('moves the staged output into place and appends the staged manifest lines', async () => {
    workgroups('wg-a');
    runtime.run = (args) => {
      const stage = stagedDir(args);
      fs.mkdirSync(path.join(stage, 'topics', 'topic-x'), { recursive: true });
      fs.writeFileSync(path.join(stage, 'topics', 'topic-x', 'app.patch.gz'), 'patch');
      fs.writeFileSync(path.join(stage, 'MANIFEST.part'), 'topic-x: captured\n');
      return `noise\n${result({ captured: 1 })}`;
    };
    fs.writeFileSync(options.manifestPath, 'earlier\n');

    const outcome = await snapshotTopics(options);

    expect(outcome).toMatchObject({ captured: 1, bundled: 0, failures: [] });
    expect(fs.readFileSync(path.join(options.outDir, 'topic-x', 'app.patch.gz'), 'utf8')).toBe('patch');
    expect(fs.readFileSync(options.manifestPath, 'utf8')).toBe('earlier\ntopic-x: captured\n');
    expect(fs.readdirSync(path.join(root, 'out')).filter((name) => name.startsWith('.topic-snapshot-stage-'))).toEqual(
      [],
    );
  });

  it("keeps every other workgroup's capture, and what the failed one staged as .partial, when one sandbox fails", async () => {
    workgroups('wg-a', 'wg-b');
    runtime.run = (args) => {
      const stage = stagedDir(args);
      const label = runFor(args).endsWith('wg-a') ? 'topic-a' : 'topic-b';
      fs.mkdirSync(path.join(stage, 'topics', label), { recursive: true });
      fs.writeFileSync(path.join(stage, 'MANIFEST.part'), `${label}: captured\n`);
      if (label === 'topic-a') throw new Error('killed after 1800s');
      return result({ captured: 1 });
    };

    const outcome = await snapshotTopics(options);

    expect(outcome.captured).toBe(1);
    expect(outcome.failures).toEqual(['wg-a: topic snapshot sandbox failed: killed after 1800s']);
    expect(fs.readdirSync(options.outDir).sort()).toEqual(['topic-a.partial', 'topic-b']);
    expect(fs.readFileSync(options.manifestPath, 'utf8')).toBe(
      'topic-a: captured\nwg-a: sandbox failed; kept as possibly incomplete: topic-a.partial\ntopic-b: captured\n',
    );
  });

  it("refuses a staged manifest that is a link, as that workgroup's failure, and still runs the next", async () => {
    workgroups('wg-a', 'wg-b');
    const secret = path.join(root, 'secret.txt');
    fs.writeFileSync(secret, 'host secret\n');
    runtime.run = (args) => {
      if (runFor(args).endsWith('wg-a')) fs.symlinkSync(secret, path.join(stagedDir(args), 'MANIFEST.part'));
      return result();
    };

    const outcome = await snapshotTopics(options);

    expect(outcome.failures).toEqual([
      expect.stringMatching(/^wg-a: staged output refused: .*(not a regular file|ELOOP)/),
    ]);
    expect(runtime.calls.filter((args) => args[0] === 'run')).toHaveLength(2);
    expect(fs.existsSync(options.manifestPath)).toBe(false);
  });

  it('refuses staged topics that are not a directory', async () => {
    workgroups('wg-a');
    runtime.run = (args) => {
      fs.symlinkSync(root, path.join(stagedDir(args), 'topics'));
      return result();
    };

    const outcome = await snapshotTopics(options);

    expect(outcome.failures).toEqual([
      expect.stringMatching(/^wg-a: staged output refused: staged topics is not a directory/),
    ]);
    expect(fs.existsSync(options.outDir)).toBe(false);
  });

  it('records a label staged twice as a failure, never overwriting the first', async () => {
    workgroups('wg-a', 'wg-b');
    runtime.run = (args) => {
      const dir = path.join(stagedDir(args), 'topics', 'topic-same');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'from'), runFor(args));
      return result();
    };

    const outcome = await snapshotTopics(options);

    expect(outcome.failures).toEqual(['topic-same: staged twice; the second copy was dropped']);
    expect(fs.readFileSync(path.join(options.outDir, 'topic-same', 'from'), 'utf8')).toBe(
      'nanoclaw-git-sandbox-topic-snapshot-wg-a',
    );
  });

  it('fails closed, starting no host git, when the sandbox cannot run', async () => {
    workgroups('wg-a');
    runtime.fail = new Error('Unable to find image locally');

    const outcome = await snapshotTopics(options);

    expect(outcome.failures).toEqual(['wg-a: topic snapshot sandbox failed: Unable to find image locally']);
    expect(fs.existsSync(options.outDir)).toBe(false);
  });

  it('reports a capture that crashed inside the sandbox as a failure', async () => {
    workgroups('wg-a');
    runtime.run = () => 'RESULT {"crash":"unparseable stash reflog line"}\n';

    const outcome = await snapshotTopics(options);

    expect(outcome.failures).toEqual(['wg-a: topic snapshot sandbox failed: unparseable stash reflog line']);
  });

  it.each([-1, 0.5, '1'])('refuses a forged match count of %j', async (count) => {
    workgroups('wg-a');
    runtime.run = () => result({ matchedByPattern: { [options.patterns[0]!]: count } });

    const outcome = await snapshotTopics(options);

    expect(outcome.failures).toEqual([
      'wg-a: topic snapshot sandbox failed: topic snapshot sandbox printed a malformed result',
    ]);
  });

  it('judges a pattern empty only across every workgroup', async () => {
    workgroups('wg-a', 'wg-b');
    runtime.run = (args) => result({}, runFor(args).endsWith('wg-a') ? 0 : 1);

    expect((await snapshotTopics(options)).failures).toEqual([]);

    runtime.run = () => result({}, 0);
    fs.rmSync(options.outDir, { recursive: true, force: true });
    expect((await snapshotTopics(options)).failures).toEqual([`pattern ${options.patterns[0]}: matched nothing`]);
  });

  it('fails a run with no workgroup at all, as a pattern that matched nothing', async () => {
    const outcome = await snapshotTopics(options);

    expect(outcome.failures).toEqual([`pattern ${options.patterns[0]}: matched nothing`]);
    expect(runtime.calls).toEqual([]);
  });

  it('lists a symlinked workgroup dir as unreadable instead of following or skipping it', async () => {
    workgroups('wg-a');
    fs.symlinkSync(path.join(data, 'v2-topics', 'wg-a'), path.join(data, 'v2-topics', 'wg-link'));
    runtime.run = () => result();

    const outcome = await snapshotTopics(options);

    expect(outcome.unreadable).toEqual([
      { kind: 'unreadable', checkout: path.join(data, 'v2-topics', 'wg-link'), reason: 'a symlink' },
    ]);
    expect(runtime.calls.filter((args) => args[0] === 'run').map(runFor)).toEqual([
      'nanoclaw-git-sandbox-topic-snapshot-wg-a',
    ]);
    expect(fs.readFileSync(options.manifestPath, 'utf8')).toContain(
      `topic workgroup not captured: ${JSON.stringify(path.join(data, 'v2-topics', 'wg-link'))}: a symlink`,
    );
  });

  it('names every workgroup the budget leaves uncaptured, and starts no sandbox for it', async () => {
    workgroups('wg-a');

    const outcome = await snapshotTopics({ ...options, budgetMs: 0 });

    expect(outcome.failures).toEqual(['wg-a: not captured; the topic snapshot budget ran out']);
    expect(runtime.calls).toEqual([]);
  });

  it('refuses a pattern outside data/v2-topics, which no workgroup sandbox would mount', async () => {
    await expect(snapshotTopics({ ...options, patterns: [path.join(data, 'elsewhere', '*')] })).rejects.toThrow(
      /is not under/,
    );
    expect(runtime.calls).toEqual([]);
  });

  it('refuses an output location under data/', async () => {
    await expect(snapshotTopics({ ...options, outDir: path.join(data, 'out') })).rejects.toThrow(
      /refusing to write under/,
    );
    expect(runtime.calls).toEqual([]);
  });
});
