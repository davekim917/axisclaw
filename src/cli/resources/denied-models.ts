import {
  addDeniedModel,
  canonicalModelId,
  denialWouldMatch,
  isConcreteModelId,
  isValidDenial,
  getDeniedModel,
  listDeniedModels,
  removeDeniedModel,
} from '../../db/denied-models.js';
import { installDefaultModels, knownModelProviders } from '../../providers/default-models.js';
import { registerResource } from '../crud.js';

/** Lowercased and checked against the providers the host knows, so an entry cannot be stored under a key no lookup uses. */
function knownProvider(raw: unknown): string {
  const provider = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!provider) throw new Error('--provider is required');
  if (!knownModelProviders().includes(provider)) {
    throw new Error(`Unknown provider "${String(raw)}": one of ${knownModelProviders().join(', ')}`);
  }
  return provider;
}

function requiredSlug(raw: unknown): string {
  const slug = typeof raw === 'string' ? raw.trim() : '';
  if (!slug) throw new Error('--slug is required');
  return slug;
}

/**
 * Operator blocklist of (provider, slug) pairs subtracted from the live model set. The composite key does not fit the
 * generic single-`id` verbs, hence customOperations.
 */
registerResource({
  name: 'denied-model',
  plural: 'denied-models',
  table: 'denied_models',
  description:
    'Blocklist of model slugs the agent must never use. Refused wherever a model is set (groups config update, change_model, chat -m/-m1, task pins, channel defaults) and filtered out of list_models; a stored setting that names one is dropped at spawn and per turn, with an ERROR log. Empty by default — operator adds entries to forbid specific slugs (e.g. anthropic/claude-opus-4-7 to prevent wrong-subscription bills).',
  idColumn: 'slug',
  columns: [
    {
      name: 'provider',
      type: 'string',
      description: 'Matches container_configs.provider (e.g. opencode, codex, claude).',
    },
    {
      name: 'slug',
      type: 'string',
      description:
        'Runtime model identifier WITH prefix, exactly as the container would set it (e.g. anthropic/claude-opus-4-7, opencode-go/kimi-k2.6).',
    },
    { name: 'reason', type: 'string', description: 'Operator note shown in the error when denied.' },
    { name: 'created_at', type: 'string', description: 'Auto-set.' },
  ],
  operations: { get: 'open' },
  customOperations: {
    list: {
      access: 'open',
      description:
        'List every deny-list entry. An entry marked invalid names no single concrete model (an alias or family word, or an unknown provider) and matches nothing: remove it and add the concrete id.',
      handler: async () => (await listDeniedModels()).map((row) => ({ ...row, invalid: !isValidDenial(row) })),
    },
    add: {
      access: 'approval',
      description:
        'Add a slug to the deny list. Use --provider <name> --slug <slug> [--reason <text>]. Reason is shown to whoever tries to use the slug.',
      handler: async (args) => {
        const provider = knownProvider(args.provider);
        const typed = requiredSlug(args.slug);
        const slug = canonicalModelId(provider, typed);
        if (!isConcreteModelId(provider, slug)) {
          throw new Error(
            `Refused: "${typed}" is not a concrete ${provider} model id (it resolves to "${slug}"). Deny the exact id ` +
              'a family word or alias points to, so a later default bump cannot move the denial.',
          );
        }

        if (await getDeniedModel(provider, slug)) {
          throw new Error(`Already denied: ${provider} / ${slug}`);
        }
        const defaults = Object.entries(installDefaultModels(provider)).filter(([, model]) =>
          denialWouldMatch(provider, model, slug),
        );
        if (defaults.length > 0) {
          throw new Error(
            `Refused: ${provider} ${defaults.map(([word]) => `"${word}"`).join(', ')} resolves to ${slug} today, so ` +
              'denying it would leave the install default denied. Move the default or alias off it first (model-bump).',
          );
        }

        await addDeniedModel(provider, slug, (args.reason as string | undefined) ?? null);
        return {
          added: { provider, slug, reason: (args.reason as string | undefined) ?? null },
          note:
            'New settings naming this model are refused from now on. Running sessions keep the model they spawned ' +
            'with until their next spawn; it is dropped then, with an ERROR log.',
        };
      },
    },
    remove: {
      access: 'approval',
      description: 'Remove a slug from the deny list. Use --provider <name> --slug <slug>.',
      handler: async (args) => {
        const typed = requiredSlug(args.slug);
        const rawProvider = typeof args.provider === 'string' ? args.provider.trim() : '';
        if (!rawProvider) throw new Error('--provider is required');
        const provider = rawProvider.toLowerCase();
        // Delete only the first match: the stored key exactly as typed, then the lowercased provider with the literal
        // slug, then the canonical id, so a row the boot canonicalization could not pin can still be removed by its own key.
        for (const key of [
          { provider: rawProvider, slug: typed },
          { provider, slug: typed },
        ]) {
          if (await getDeniedModel(key.provider, key.slug)) {
            await removeDeniedModel(key.provider, key.slug);
            return { removed: key };
          }
        }
        knownProvider(provider);
        const slug = canonicalModelId(provider, typed);
        if (!(await getDeniedModel(provider, slug))) throw new Error(`Not denied: ${rawProvider} / ${typed}`);

        await removeDeniedModel(provider, slug);
        return { removed: { provider, slug } };
      },
    },
    'list-by-provider': {
      access: 'open',
      description: 'List denials for a specific provider. Use --provider <name>.',
      handler: async (args) => {
        const provider = knownProvider(args.provider);
        const denied = await listDeniedModels(provider);
        return { provider, count: denied.length, denied };
      },
    },
  },
});
