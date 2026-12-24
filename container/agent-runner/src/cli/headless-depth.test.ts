import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'bun:test';

import { allowSubprocess } from '../test-hermeticity.js';

describe('a headless Claude inside headless runs', () => {
  beforeAll(() => allowSubprocess([path.basename(process.execPath)]));
  const eligible = (depth: string | undefined, ...argv: string[]) =>
    launch(depth ? { NANOCLAW_HEADLESS_DEPTH: depth } : {}, argv);
  const launch = (env: Record<string, string>, argv: string[]) => {
    const { status, stderr } = spawnSync(
      process.execPath,
      [path.join(import.meta.dir, 'claude-review.ts'), '--nanoclaw-review-eligible', ...argv],
      { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } },
    );
    return { status, refused: stderr.startsWith('claude: refused: ') };
  };

  it.each([[undefined], ['1']])('starts at depth %s', (depth) => {
    expect(eligible(depth, '-p', 'x')).toEqual({ status: 64, refused: false });
  });

  it('gets its account from the runner, where there is one to ask', () => {
    const runner = { NANOCLAW_CLAUDE_ACCOUNT_SOCKET: '/tmp/runner.sock' };
    expect(launch(runner, ['-p', 'x']).status).toBe(0);
    expect(launch(runner, ['--version']).status).toBe(64);
  });

  it('is refused at depth 2, where only questions about the CLI still go through', () => {
    expect(eligible('2', '-p', 'x')).toEqual({ status: 65, refused: true });
    expect(eligible('2', '--version')).toEqual({ status: 64, refused: false });
  });
});
