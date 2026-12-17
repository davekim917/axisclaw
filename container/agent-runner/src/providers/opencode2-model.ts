import { clampOpenCodeEffort } from './opencode-custom-providers.js';
import { skipsGateway } from './opencode-subprocess-proxy.js';
import { ProviderRequestRejectedError } from './types.js';

type Listed = {
  providerID: string;
  id: string;
  variants: readonly { id: string }[];
  settings?: { readonly [key: string]: unknown };
};
export type ModelClient = {
  model: {
    list(
      input: { location: { directory: string } },
      options: { signal: AbortSignal },
    ): Promise<{ data: readonly Listed[] }>;
  };
};

export function openCode2Effort(requested: string | undefined, slug: string) {
  const variant = clampOpenCodeEffort(requested, undefined);
  return { variant, effort: variant && clampOpenCodeEffort(variant, slug) };
}

function endpointHost(settings: Listed['settings']) {
  if (typeof settings?.baseURL !== 'string' || !URL.canParse(settings.baseURL)) return undefined;
  return new URL(settings.baseURL).hostname.toLowerCase();
}

/** OpenCode fails a turn whose variant the model does not define, and a model's variants are its reasoning levels. */
export async function selectOpenCode2Model(
  client: ModelClient,
  directory: string,
  slug: string,
  requested: string | undefined,
  serverEnv: NodeJS.ProcessEnv,
  signal: AbortSignal,
) {
  const slash = slug.indexOf('/');
  const providerID = slug.slice(0, slash);
  const id = slug.slice(slash + 1);
  const { data } = await client.model.list({ location: { directory } }, { signal });
  const listed = data.find((model) => model.providerID === providerID && model.id === id);
  if (!listed) {
    const providers = [...new Set(data.map((model) => model.providerID))].sort().join(', ');
    throw new ProviderRequestRejectedError(
      `OpenCode 2 has no model ${slug} in this group's managed config, which offers the providers ${providers}. ` +
        'Another provider needs the group model set to it.',
    );
  }
  const host = endpointHost(listed.settings);
  if (host && skipsGateway(serverEnv, host))
    throw new ProviderRequestRejectedError(
      `OpenCode 2 cannot authenticate ${slug}: NO_PROXY sends ${host} past the OneCLI gateway, so the request would ` +
        'carry the placeholder key. Pick a model on another provider.',
    );
  const { variant, effort } = openCode2Effort(requested, slug);
  if (!variant || !listed.variants.length) return { model: { providerID, id }, effort: null };
  if (!listed.variants.some((entry) => entry.id === variant))
    throw new ProviderRequestRejectedError(
      `OpenCode 2 model ${slug} has no ${variant} effort; it offers ${listed.variants.map((entry) => entry.id).join(', ')}.`,
    );
  return { model: { providerID, id, variant }, effort };
}
