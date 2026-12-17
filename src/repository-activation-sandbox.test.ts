import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ calls: [] as string[][], stdout: '' }));
vi.mock('./container-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-runtime.js')>()),
  runRuntime: async (args: string[]) => {
    runtime.calls.push(args);
    return args[0] === 'run' ? runtime.stdout : '';
  },
}));

import { runActivationInSandbox } from './repository-activation-sandbox.js';

let data: string;
let checkout: string;
let sibling: string;
const binds = () => runtime.calls.find((args) => args[0] === 'run')!.filter((arg) => arg.startsWith('type=bind,'));
const dataMounts = () => binds().filter((arg) => arg.includes(data));
const writable = () => binds().filter((arg) => !arg.endsWith(',readonly'));

beforeEach(() => {
  runtime.calls = [];
  data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'activation-sandbox-')));
  checkout = path.join(data, 'workgroups', 'wg', 'app');
  fs.mkdirSync(checkout, { recursive: true });
  sibling = path.join(data, 'workgroups', 'wg', 'app-topic');
  fs.mkdirSync(sibling, { recursive: true });
});

afterEach(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

describe('runActivationInSandbox', () => {
  it('classifies with the checkout read-only', async () => {
    runtime.stdout =
      'RESULT {"op":"classify","checkout":{"origin":null,"head":"","detached":false,"localOnlyCommits":0,"unpushedBranches":0,"dirtyPaths":[],"dirtyPathBytes":[],"reusable":false}}\n';
    await runActivationInSandbox({ op: 'classify', repo: 'app', path: checkout }, [data]);
    expect(dataMounts()).toEqual([`type=bind,source=${checkout},target=${checkout},readonly`]);
    expect(writable()).toEqual([]);
  });

  it('prepares with only the checkout writable', async () => {
    runtime.stdout = 'RESULT {"op":"prepare","refused":"shallow history","prepared":null}\n';
    await runActivationInSandbox(
      { op: 'prepare', path: checkout, preserved: ['YS50eHQ='], deleted: [], liveWorktrees: [sibling] },
      [data],
    );
    expect(writable()).toEqual([`type=bind,source=${checkout},target=${checkout}`]);
    expect(dataMounts()).toContain(`type=bind,source=${sibling},target=${sibling},readonly`);
  });

  it.each([
    [
      'a step that failed inside',
      'RESULT {"op":"failed","error":"reset failed"}\n',
      /failed in the sandbox: reset failed/,
    ],
    [
      'an answer to another operation',
      'RESULT {"op":"classify","checkout":{"origin":null,"head":"","detached":false,"localOnlyCommits":0,"unpushedBranches":0,"dirtyPaths":[],"dirtyPathBytes":[],"reusable":false}}\n',
      /answered classify to prepare/,
    ],
    ['a malformed answer', 'RESULT {"op":"prepare","refused":null,"prepared":{"detachedAt":1}}\n', /malformed result/],
    ['no result', 'nothing\n', /printed no result/],
  ])('throws on %s, so nothing is moved', async (_label, stdout, error) => {
    runtime.stdout = stdout;
    await expect(
      runActivationInSandbox({ op: 'prepare', path: checkout, preserved: [], deleted: [], liveWorktrees: [] }, [data]),
    ).rejects.toThrow(error);
  });

  it('refuses a path outside the data root without starting a sandbox', async () => {
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'activation-elsewhere-')));
    try {
      await expect(runActivationInSandbox({ op: 'classify', repo: 'app', path: elsewhere }, [data])).rejects.toThrow(
        /outside the data root/,
      );
      expect(runtime.calls).toEqual([]);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
