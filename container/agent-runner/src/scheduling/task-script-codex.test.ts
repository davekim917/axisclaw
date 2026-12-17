import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { scriptEnv } from './task-script.js';

const savedVerdict = process.env.NANOCLAW_CODEX_VERDICT;
let shimDir = '';

beforeEach(() => {
  shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-script-codex-shim-'));
  fs.writeFileSync(path.join(shimDir, 'codex'), '#!/bin/sh\n', { mode: 0o755 });
});

afterEach(() => {
  if (savedVerdict === undefined) delete process.env.NANOCLAW_CODEX_VERDICT;
  else process.env.NANOCLAW_CODEX_VERDICT = savedVerdict;
  fs.rmSync(shimDir, { recursive: true, force: true });
});

it('a pre-task script reaches codex through the shim wherever Codex homes carry a registration verdict, Codex-primary included', () => {
  process.env.NANOCLAW_CODEX_VERDICT = '/app/src/codex-plugin-registration.ts';
  expect(scriptEnv(shimDir).PATH?.split(':')[0]).toBe(shimDir);
});

it('a pre-task script keeps its PATH where no launch gate is named', () => {
  delete process.env.NANOCLAW_CODEX_VERDICT;
  expect(scriptEnv(shimDir).PATH).toBe(process.env.PATH);
});
