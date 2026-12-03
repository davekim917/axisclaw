import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { log } from './log.js';

/**
 * The runner's model registry is the one declaration of each `-m` alias; the host reads the same file, since the Bun
 * runner package cannot be imported here. Read once per process, like the runner snapshot the host boots with.
 */
const OPENCODE_REGISTRY_MODELS_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'container/agent-runner/src/providers/opencode-custom-models.json',
);

type RegistryModels = Record<string, Record<string, { alias?: unknown }>>;

/** Each alias word to the `<provider>/<model>` slug of the last registry entry that declares it. */
export function aliasesFromRegistry(registry: RegistryModels): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const [provider, models] of Object.entries(registry)) {
    for (const [modelId, model] of Object.entries(models)) {
      if (typeof model.alias === 'string' && model.alias) aliases[model.alias.toLowerCase()] = `${provider}/${modelId}`;
    }
  }
  return aliases;
}

let cached: Readonly<Record<string, string>> | undefined;

export function openCodeModelAliases(): Readonly<Record<string, string>> {
  if (cached) return cached;
  try {
    cached = Object.freeze(aliasesFromRegistry(JSON.parse(fs.readFileSync(OPENCODE_REGISTRY_MODELS_FILE, 'utf8'))));
  } catch (err) {
    log.error('OpenCode model aliases unreadable; -m aliases are refused', {
      file: OPENCODE_REGISTRY_MODELS_FILE,
      err: err instanceof Error ? err.message : String(err),
    });
    cached = Object.freeze({});
  }
  return cached;
}

export function resolveOpenCodeModelAlias(model: string): string {
  const aliases = openCodeModelAliases();
  const key = model.trim().toLowerCase();
  return Object.hasOwn(aliases, key) ? aliases[key] : model;
}
