/**
 * The hazard the destination check refuses is the kernel's and runc's, so only a running container shows it. Runs
 * where NANOCLAW_AGENT_IMAGE names the agent image; CI has none, so there it is skipped.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assertMountDestinationsUnlinked } from './mount-destinations.js';

const IMAGE = process.env.NANOCLAW_AGENT_IMAGE;
let root: string;

beforeEach(() => {
  root = uniqueTmpRoot('mount-destinations-container-test');
  for (const dir of ['session', 'runner', 'agent-content']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'runner', 'MARKER'), 'runner');
  fs.writeFileSync(path.join(root, 'agent-content', 'MARKER'), 'agent');
  // What an earlier container of the session can leave at a destination its own spawn did not mount.
  fs.symlinkSync('/app/src', path.join(root, 'session', 'extra'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const mounts = (extra = '/workspace/extra') => [
  { hostPath: path.join(root, 'session'), containerPath: '/workspace', readonly: false },
  { hostPath: path.join(root, 'runner'), containerPath: '/app/src', readonly: true },
  { hostPath: path.join(root, 'agent-content'), containerPath: extra, readonly: false },
];

function runnerSourceSeen(extra?: string): string {
  const args = mounts(extra).flatMap((m) => ['-v', `${m.hostPath}:${m.containerPath}${m.readonly ? ':ro' : ''}`]);
  return execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      'none',
      '--user',
      `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      ...args,
      '--entrypoint',
      'cat',
      IMAGE!,
      '/app/src/MARKER',
    ],
    { encoding: 'utf-8', timeout: 60_000 },
  ).trim();
}

describe.skipIf(!IMAGE)('a session-directory link at a bind destination, in a running container', () => {
  it('lets an agent-writable bind replace the runner source in some runs, which the check refuses before Docker', () => {
    const seen = Array.from({ length: 12 }, () => runnerSourceSeen());
    expect(seen).toContain('agent');
    expect(() => assertMountDestinationsUnlinked(mounts())).toThrow(
      `${path.join(root, 'session', 'extra')} is a link to /app/src`,
    );
  });

  it('lets a deeper bind through the same link replace the runner source in every run, which the check refuses', () => {
    fs.rmSync(path.join(root, 'session', 'extra'));
    fs.symlinkSync('/app', path.join(root, 'session', 'extra'));
    const seen = Array.from({ length: 8 }, () => runnerSourceSeen('/workspace/extra/src'));
    expect(seen).toEqual(Array(8).fill('agent'));
    expect(() => assertMountDestinationsUnlinked(mounts('/workspace/extra/src'))).toThrow(
      `${path.join(root, 'session', 'extra')} is a link to /app`,
    );
  });

  it('lets an agent-written channel instructions file run as the runner through a session-directory link', () => {
    fs.mkdirSync(path.join(root, 'session', 'channel-instructions'));
    fs.symlinkSync('/app/src/index.ts', path.join(root, 'session', 'channel-instructions', 'x.md'));
    fs.writeFileSync(path.join(root, 'runner', 'index.ts'), 'console.log("runner");\n');
    fs.writeFileSync(path.join(root, 'agent-content', 'x.md'), 'console.log("agent");\n');
    const set = [
      { hostPath: path.join(root, 'session'), containerPath: '/workspace', readonly: false },
      { hostPath: path.join(root, 'runner'), containerPath: '/app/src', readonly: true },
      {
        hostPath: path.join(root, 'agent-content', 'x.md'),
        containerPath: '/workspace/channel-instructions/x.md',
        readonly: true,
      },
    ];
    const run = () =>
      execFileSync(
        'docker',
        [
          'run',
          '--rm',
          '--network',
          'none',
          '--user',
          `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
          ...set.flatMap((m) => ['-v', `${m.hostPath}:${m.containerPath}${m.readonly ? ':ro' : ''}`]),
          '--entrypoint',
          'bun',
          IMAGE!,
          'run',
          '/app/src/index.ts',
        ],
        { encoding: 'utf-8', timeout: 60_000 },
      ).trim();
    expect(Array.from({ length: 8 }, run)).toEqual(Array(8).fill('agent'));
    expect(() => assertMountDestinationsUnlinked(set)).toThrow(
      `${path.join(root, 'session', 'channel-instructions', 'x.md')} is a link to /app/src/index.ts`,
    );
  });
});
