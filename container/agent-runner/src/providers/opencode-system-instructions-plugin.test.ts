import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  destroySharedRuntime,
  ensureSharedRuntime,
  OPENCODE_SYSTEM_INSTRUCTIONS_FILE_ENV,
} from './opencode.js';
import { writeOpenCodeSystemInstructionsFile } from './opencode-system-instructions-file.js';
import { SystemInstructions } from './opencode-system-instructions-plugin.js';

const savedInstructionsFile = process.env[OPENCODE_SYSTEM_INSTRUCTIONS_FILE_ENV];
const savedReceipts = process.env.NANOCLAW_OPENCODE_PLUGIN_RECEIPTS;

beforeEach(async () => {
  // Isolate module-scoped cachedInstructions across tests regardless of test order.
  delete process.env.NANOCLAW_OPENCODE_PLUGIN_RECEIPTS;
  process.env[OPENCODE_SYSTEM_INSTRUCTIONS_FILE_ENV] = '';
  await SystemInstructions();
});

afterEach(() => {
  if (savedInstructionsFile === undefined) delete process.env[OPENCODE_SYSTEM_INSTRUCTIONS_FILE_ENV];
  else process.env[OPENCODE_SYSTEM_INSTRUCTIONS_FILE_ENV] = savedInstructionsFile;
  if (savedReceipts === undefined) delete process.env.NANOCLAW_OPENCODE_PLUGIN_RECEIPTS;
  else process.env.NANOCLAW_OPENCODE_PLUGIN_RECEIPTS = savedReceipts;
});

describe('OpenCode SystemInstructions plugin', () => {
  it('captures instructions from a 0o400 file in a 0o700 dir, unlinks it and deletes the env var, writes its receipt, and injects on normal and post-compaction requests', async () => {
    const receiptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-sys-inst-receipt-'));
    const instructions = [
      'Channel rules: stay concise.',
      'Credential guidance: never run interactive logins.',
      '## Active Runtime\nThis turn is running on provider "opencode", model "opencode-go/test-model", and reasoning effort "high".',
      'Memory guidance: recall lives in canonical files.',
    ].join('\n\n');

    const { dir, filePath } = writeOpenCodeSystemInstructionsFile(instructions);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o400);

    process.env[OPENCODE_SYSTEM_INSTRUCTIONS_FILE_ENV] = filePath;
    process.env.NANOCLAW_OPENCODE_PLUGIN_RECEIPTS = receiptDir;
    try {
      const hooks = await SystemInstructions();
      // Env var deleted and temp file + dir unlinked immediately at load so bash tool calls never see them.
      expect(process.env[OPENCODE_SYSTEM_INSTRUCTIONS_FILE_ENV]).toBeUndefined();
      expect(fs.existsSync(filePath)).toBe(false);
      expect(fs.existsSync(dir)).toBe(false);
      expect(fs.existsSync(path.join(receiptDir, 'system-instructions'))).toBe(true);

      const transform = hooks['experimental.chat.system.transform'];

      // Normal request with existing base system prompt.
      const normalOutput = { system: ['base opencode system prompt'] };
      await transform({}, normalOutput);
      expect(normalOutput.system).toEqual(['base opencode system prompt', instructions]);

      // Idempotent if already present.
      await transform({}, normalOutput);
      expect(normalOutput.system).toEqual(['base opencode system prompt', instructions]);

      // Post-compaction synthetic continuation request where OpenCode starts without user.system.
      const postCompactionOutput = { system: [] as string[] };
      await transform({}, postCompactionOutput);
      expect(postCompactionOutput.system).toEqual([instructions]);
      expect(postCompactionOutput.system[0]).toContain('Channel rules: stay concise.');
      expect(postCompactionOutput.system[0]).toContain('Credential guidance: never run interactive logins.');
      expect(postCompactionOutput.system[0]).toContain('## Active Runtime');
      expect(postCompactionOutput.system[0]).toContain('Memory guidance: recall lives in canonical files.');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(receiptDir, { recursive: true, force: true });
    }
  });

  it('handles an oversized (>200 KiB) channel profile via tiny file-path env var and preserves it across same-process plugin reloads', async () => {
    const oversizedProfile = `CHANNEL_RULES_HEADER\n${'x'.repeat(210 * 1024)}\nCHANNEL_RULES_FOOTER`;
    expect(Buffer.byteLength(oversizedProfile, 'utf8')).toBeGreaterThan(200 * 1024);

    const { dir, filePath } = writeOpenCodeSystemInstructionsFile(oversizedProfile);
    // Env var carries only the short path (~70 bytes), well below Linux's 128 KiB MAX_ARG_STRLEN (E2BIG).
    expect(Buffer.byteLength(filePath, 'utf8')).toBeLessThan(256);

    process.env[OPENCODE_SYSTEM_INSTRUCTIONS_FILE_ENV] = filePath;
    try {
      const firstHooks = await SystemInstructions();
      expect(process.env[OPENCODE_SYSTEM_INSTRUCTIONS_FILE_ENV]).toBeUndefined();
      expect(fs.existsSync(filePath)).toBe(false);
      expect(fs.existsSync(dir)).toBe(false);

      const firstOutput = { system: ['base'] };
      await firstHooks['experimental.chat.system.transform']({}, firstOutput);
      expect(firstOutput.system).toEqual(['base', oversizedProfile]);

      // OpenCode rebuilds plugin hooks inside the same server process after config updates.
      const rebuiltHooks = await SystemInstructions();
      expect(process.env[OPENCODE_SYSTEM_INSTRUCTIONS_FILE_ENV]).toBeUndefined();

      const rebuiltOutput = { system: ['base-after-reload'] };
      await rebuiltHooks['experimental.chat.system.transform']({}, rebuiltOutput);
      expect(rebuiltOutput.system).toEqual(['base-after-reload', oversizedProfile]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is a no-op when NANOCLAW_OPENCODE_SYSTEM_INSTRUCTIONS_FILE is unset', async () => {
    delete process.env[OPENCODE_SYSTEM_INSTRUCTIONS_FILE_ENV];

    const hooks = await SystemInstructions();
    const output = { system: ['base'] };
    await hooks['experimental.chat.system.transform']({}, output);
    expect(output.system).toEqual(['base']);
  });

  it('removes the temp dir and leaves sharedInit unpoisoned so a retry succeeds after a failed instructions file write', async () => {
    const savedAllowUnguarded = process.env.OPENCODE_ALLOW_UNGUARDED;
    const savedModel = process.env.OPENCODE_MODEL;
    process.env.OPENCODE_ALLOW_UNGUARDED = '1';
    process.env.OPENCODE_MODEL = 'nvidia/test-model';

    const createdDirs: string[] = [];
    const createdReceipts: string[] = [];
    const realMkdtempSync = fs.mkdtempSync;
    const realWriteFileSync = fs.writeFileSync;

    const mkdtempSpy = spyOn(fs, 'mkdtempSync').mockImplementation((prefix: string) => {
      const dir = realMkdtempSync(prefix);
      if (prefix.includes('opencode-sys-inst-')) createdDirs.push(dir);
      if (prefix.includes('opencode-plugin-receipts-')) createdReceipts.push(dir);
      return dir;
    });

    let failFirstWrite = true;
    const writeSpy = spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (failFirstWrite && String(file).endsWith('instructions.txt')) {
        failFirstWrite = false;
        throw new Error('ENOSPC: simulated instructions write failure');
      }
      return realWriteFileSync(file, data, options);
    });

    let connectedInstructions: string | undefined;
    let connectCalls = 0;
    const fakeConnect = async (
      _config: Record<string, unknown>,
      _cwd: string | undefined,
      _receipts: string,
      systemInstructionsFile: string | undefined,
    ) => {
      connectCalls += 1;
      connectedInstructions = systemInstructionsFile ? fs.readFileSync(systemInstructionsFile, 'utf8') : undefined;
      return {
        proc: { kill() {} } as unknown as ChildProcess,
        client: {} as never,
        questionClient: {} as never,
        stream: (async function* () {})(),
        streamRelease() {},
      };
    };

    try {
      destroySharedRuntime();
      // Attempt 1 fails synchronously inside writeOpenCodeSystemInstructionsFile before the first await.
      await expect(
        ensureSharedRuntime({}, undefined, { systemInstructions: 'Channel rules: retry test.' }, fakeConnect),
      ).rejects.toThrow('ENOSPC: simulated instructions write failure');
      expect(connectCalls).toBe(0);
      expect(createdDirs).toHaveLength(1);
      // Failed write cleaned up its temp dir immediately (no leak).
      expect(fs.existsSync(createdDirs[0]!)).toBe(false);

      // Attempt 2 must NOT replay the cached rejection from sharedInit; it retries cleanly and succeeds.
      const runtime = await ensureSharedRuntime(
        {},
        undefined,
        { systemInstructions: 'Channel rules: retry test.' },
        fakeConnect,
      );
      expect(runtime).toBeDefined();
      expect(connectCalls).toBe(1);
      expect(connectedInstructions).toBe('Channel rules: retry test.');
      expect(createdDirs).toHaveLength(2);
      expect(fs.existsSync(createdDirs[1]!)).toBe(false);
    } finally {
      mkdtempSpy.mockRestore();
      writeSpy.mockRestore();
      destroySharedRuntime();
      for (const dir of [...createdDirs, ...createdReceipts]) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      if (savedAllowUnguarded === undefined) delete process.env.OPENCODE_ALLOW_UNGUARDED;
      else process.env.OPENCODE_ALLOW_UNGUARDED = savedAllowUnguarded;
      if (savedModel === undefined) delete process.env.OPENCODE_MODEL;
      else process.env.OPENCODE_MODEL = savedModel;
    }
  });
});
