import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import { log } from './log.js';

/**
 * The runner's opencode-models.json is the one table of OpenCode's registry providers, models, `-m` aliases and limits.
 * The host reads the same file, since the Bun runner package cannot be imported here. Read once per process, like the
 * runner snapshot the host boots with.
 */
const OPENCODE_MODEL_TABLE_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'container/agent-runner/src/providers/opencode-models.json',
);

const tableSchema = z.object({
  inputModalities: z.array(z.string()),
  providers: z.record(
    z.string(),
    z.object({
      name: z.string(),
      package: z.string(),
      baseURL: z.string().url(),
      region: z.strictObject({ env: z.string(), default: z.string(), pattern: z.string() }).optional(),
      models: z.record(
        z.string(),
        z.object({
          alias: z.string().optional(),
          limit: z.strictObject({ context: z.number().int().positive(), output: z.number().int().positive() }),
        }),
      ),
    }),
  ),
});

export type OpenCodeModelTable = z.infer<typeof tableSchema>;

let table: OpenCodeModelTable | undefined;

export function openCodeModelTable(): OpenCodeModelTable {
  table ??= tableSchema.parse(JSON.parse(fs.readFileSync(OPENCODE_MODEL_TABLE_FILE, 'utf8')));
  return table;
}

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
    const { providers } = openCodeModelTable();
    cached = Object.freeze(
      aliasesFromRegistry(Object.fromEntries(Object.entries(providers).map(([id, { models }]) => [id, models]))),
    );
  } catch (err) {
    log.error('OpenCode model aliases unreadable; -m aliases are refused', {
      file: OPENCODE_MODEL_TABLE_FILE,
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
