import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Passes system instructions through a 0o400 file in a 0o700 temp directory instead of an env var value, avoiding
 * Linux's 128 KiB per-string `MAX_ARG_STRLEN` (`E2BIG`) exec limit on oversized channel profiles.
 */
export function writeOpenCodeSystemInstructionsFile(instructions: string): { dir: string; filePath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-sys-inst-'));
  try {
    fs.chmodSync(dir, 0o700);
    const filePath = path.join(dir, 'instructions.txt');
    fs.writeFileSync(filePath, instructions, { encoding: 'utf8', mode: 0o400 });
    return { dir, filePath };
  } catch (err) {
    cleanupOpenCodeSystemInstructionsDir(dir);
    throw err;
  }
}

export function cleanupOpenCodeSystemInstructionsDir(dir: string | undefined): void {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: a failed removal leaves a 0o700 temp dir for the OS to clear; the caller keeps its own result or error
  } catch {
    /* best effort */
  }
}
