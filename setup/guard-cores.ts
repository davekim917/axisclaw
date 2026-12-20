/**
 * Records in .env whether setup found a bootstrap checkout (`NANOCLAW_GUARD_CORES`, read by src/config.ts), so a
 * checkout deleted later fails closed rather than reading as an install that never had one (src/guard-mode.ts). A
 * checkout that is there now always records `bootstrap`; otherwise a value already in .env is kept.
 */
import os from 'os';
import path from 'path';

import { readEnvFile } from '../src/env.js';
import { bootstrapEntryPresent } from '../src/guard-mode.js';
import { upsertEnvVar } from './set-env.js';

export function recordGuardCores(pluginsRoot = path.join(os.homedir(), 'plugins')): {
  value: string;
  recorded: boolean;
} {
  const existing = readEnvFile(['NANOCLAW_GUARD_CORES']).NANOCLAW_GUARD_CORES;
  const value = bootstrapEntryPresent(path.join(pluginsRoot, 'bootstrap')) ? 'bootstrap' : 'none';
  if (existing !== undefined && (existing === value || value === 'none')) return { value: existing, recorded: false };
  upsertEnvVar('NANOCLAW_GUARD_CORES', value);
  return { value, recorded: true };
}
