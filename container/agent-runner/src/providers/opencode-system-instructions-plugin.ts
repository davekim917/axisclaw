import { readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';

type SystemTransformOutput = { system?: string[] };

const SYSTEM_INSTRUCTIONS_FILE_ENV = 'NANOCLAW_OPENCODE_SYSTEM_INSTRUCTIONS_FILE';
let cachedInstructions = '';

// OpenCode calls every export of a plugin file as a plugin, so this file exports the plugin alone.
export const SystemInstructions = async () => {
  const filePath = process.env[SYSTEM_INSTRUCTIONS_FILE_ENV];
  if (filePath !== undefined) {
    delete process.env[SYSTEM_INSTRUCTIONS_FILE_ENV];
    if (filePath) {
      try {
        cachedInstructions = readFileSync(filePath, 'utf8');
      } finally {
        try {
          unlinkSync(filePath);
        } catch {
          /* best-effort cleanup */
        }
        try {
          rmdirSync(dirname(filePath));
        } catch {
          /* best-effort cleanup */
        }
      }
    } else {
      cachedInstructions = '';
    }
  }
  const instructions = cachedInstructions;
  const receipts = process.env.NANOCLAW_OPENCODE_PLUGIN_RECEIPTS;
  if (receipts) writeFileSync(join(receipts, 'system-instructions'), new Date().toISOString());
  return {
    'experimental.chat.system.transform': async (_input: unknown, output: SystemTransformOutput) => {
      if (!instructions || !Array.isArray(output?.system)) return;
      if (!output.system.includes(instructions)) output.system.push(instructions);
    },
  };
};
