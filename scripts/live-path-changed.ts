/**
 * The pull_request lane's provider live-path step. These tests take close to half of the lane, so here they run only
 * when the change touches something they can reach. ci-full.yml runs them whatever changed.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { changedPaths } from './lint-changed.js';

/**
 * Wide on purpose: all of container/ but the skills, and every file at the root but Markdown, though the tests reach
 * only part of it.
 * scripts/live-path-inputs-tripwire.test.ts fails when they reach a file this leaves out.
 */
const INPUTS = [
  /^container\/(?!skills\/)/,
  /^container\/skills\/pr-review-loop\//,
  /^src\/(?:codex-model-families|flag-parser|log|opencode-model-aliases)\.ts$/,
  /^scripts\/(?:lint-changed|live-path-changed)\.ts$/,
  /^\.github\//,
  /^[^/]+(?<!\.md)$/,
];

export function isLivePathInput(file: string): boolean {
  return INPUTS.some((input) => input.test(file));
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function runBun(args: string[]): number {
  const { status, error } = spawnSync('bun', args, {
    cwd: path.join(REPO_ROOT, 'container/agent-runner'),
    stdio: 'inherit',
  });
  if (error) throw error;
  return status ?? 1;
}

export function main(root = REPO_ROOT, bun = runBun): number {
  const changed = changedPaths(root);
  if (changed.length > 0 && !changed.some(isLivePathInput)) {
    console.log(`live-path-changed: not run, the tests reach none of the ${changed.length} changed file(s)`);
    return 0;
  }
  return bun(['scripts/provision-opencode2.ts']) || bun(['run', 'test:live-path']);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
