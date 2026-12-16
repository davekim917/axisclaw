import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = 'plugins/bootstrap/plugins/workflow-agents/hooks/guards/guard-core.mjs';
const ACCEPTED = [
  "export const evaluateBashCommand = (c) => ({ action: c === 'rm -rf /' ? 'block' : 'allow' });",
  'export const consumeGateApproval = () => false;',
  "export const runNanoclawGate = () => 'denied';",
  'export const IS_NANOCLAW = false;',
  'export const checkEditProtection = () => null;',
  'export const EDIT_TOOLS = new Set();',
  "export const evaluateEmailSend = () => ({ action: 'allow' });",
].join('\n');

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-bundle-gate-'));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function gate(): { status: number | null; output: string } {
  const run = spawnSync(path.join(root, 'node_modules/.bin/tsx'), ['scripts/check-guard-bundle.ts'], {
    cwd: root,
    env: { HOME: home, PATH: process.env.PATH },
    encoding: 'utf-8',
    timeout: 60_000,
  });
  return { status: run.status, output: run.stdout + run.stderr };
}

function bundle(source: string): void {
  fs.mkdirSync(path.dirname(path.join(home, BUNDLE)), { recursive: true });
  fs.writeFileSync(path.join(home, BUNDLE), source);
}

describe('the deploy guard-bundle gate', () => {
  it('refuses without a bootstrap checkout', () => {
    const { status, output } = gate();
    expect(status).toBe(1);
    expect(output).toContain('guard bundle: check could not run: no bootstrap checkout');
  });

  it('refuses a bundle that lets rm -rf / through', () => {
    bundle(ACCEPTED.replace("c === 'rm -rf /' ? 'block' : 'allow'", "'allow'"));
    const { status, output } = gate();
    expect(status).toBe(1);
    expect(output).toMatch(/guard bundle: bundle failed: .*rm -rf \/ got/);
  });

  it('passes a bundle the runner accepts', () => {
    bundle(ACCEPTED);
    expect(gate()).toEqual({ status: 0, output: 'guard bundle: loads, blocks rm -rf / and allows git status\n' });
  });

  it('runs after the build and before the restart, and a refusal fails the deploy', () => {
    const script = fs.readFileSync(path.join(root, 'scripts', 'deploy.sh'), 'utf-8');
    const at = script.indexOf('if ! node_modules/.bin/tsx scripts/check-guard-bundle.ts');
    expect(at).toBeGreaterThan(script.indexOf('if ! pnpm run build'));
    expect(at).toBeLessThan(script.indexOf('Build complete, restarting'));
    expect(script.slice(at, script.indexOf('fi', at))).toContain('exit 1');
  });
});
