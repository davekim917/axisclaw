import { expect, it, spyOn } from 'bun:test';
import * as fs from 'fs';

import { writeOpenCodeSystemInstructionsFile } from './opencode-system-instructions-file.js';

it('hands over oversized instructions in a 0o400 file in a 0o700 directory, by a short path', () => {
  const oversized = `CHANNEL_RULES_HEADER\n${'x'.repeat(210 * 1024)}\nCHANNEL_RULES_FOOTER`;
  const { dir, filePath } = writeOpenCodeSystemInstructionsFile(oversized);
  try {
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o400);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(oversized);
    // The env var carries only the path, well below Linux's 128 KiB MAX_ARG_STRLEN (E2BIG).
    expect(Buffer.byteLength(filePath, 'utf8')).toBeLessThan(256);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('removes its directory when the write fails', () => {
  let created: string | undefined;
  const makeDirectory = fs.mkdtempSync;
  const mkdtemp = spyOn(fs, 'mkdtempSync').mockImplementation((prefix: string) => (created = makeDirectory(prefix)));
  const write = spyOn(fs, 'writeFileSync').mockImplementation(() => {
    throw new Error('ENOSPC: simulated');
  });
  try {
    expect(() => writeOpenCodeSystemInstructionsFile('rules')).toThrow('ENOSPC: simulated');
    expect(created).toBeDefined();
    expect(fs.existsSync(created!)).toBe(false);
  } finally {
    mkdtemp.mockRestore();
    write.mockRestore();
  }
});
