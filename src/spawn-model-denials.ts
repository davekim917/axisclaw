import type { ContainerConfig } from './container-config.js';
import { findDenial, isValidDenial, type DeniedModel } from './db/denied-models.js';
import { log } from './log.js';
import { HOST_MODEL_ENV, installDefaultModels } from './providers/default-models.js';

/** The one ERROR line for a stored model the deny list drops (or cannot drop) at spawn. */
export function logSpawnModelDenial(
  context: Record<string, unknown>,
  layer: string,
  model: string,
  denied: DeniedModel,
  outcome: string,
): void {
  log.error('Denied model configured for a spawning session', {
    ...context,
    layer,
    model,
    deniedSlug: denied.slug,
    reason: denied.reason,
    outcome,
  });
}

/** The spawn's deny snapshot as host and runner use it: rows naming one concrete model; any other row is reported. */
export function spawnDenySnapshot(rows: readonly DeniedModel[], logContext: Record<string, unknown>): DeniedModel[] {
  const invalid = rows.filter((row) => !isValidDenial(row));
  if (invalid.length > 0) {
    log.error('Deny-list entries that are not one concrete model id match nothing', {
      ...logContext,
      entries: invalid.map((row) => `${row.provider}/${row.slug}`),
    });
  }
  return rows.filter((row) => isValidDenial(row));
}

type SpawnModelConfig = Pick<ContainerConfig, 'model' | 'effort' | 'defaultModel' | 'defaultEffort' | 'providerConfig'>;

/**
 * The spawn half of the operator deny list, for a model stored before its entry was added or a family alias a bump
 * moved onto a denied id. `deniedModels` is the one snapshot a spawn takes before anything resolves a model; the same
 * rows become the container's projected `denied_models`, so host and runner drop the same layers. A denied layer is
 * cleared on the in-memory config, never written back, so the next layer or the provider default runs. Every drop is
 * an ERROR line, because this host log is the only durable record of it. A provider default that is itself denied
 * still runs: refusing to spawn would take the agent down over a model choice.
 */
export function dropDeniedConfigModels(
  provider: string,
  containerConfig: SpawnModelConfig,
  deniedModels: readonly DeniedModel[],
  logContext: Record<string, unknown>,
): void {
  const context = { ...logContext, provider };
  for (const layer of ['model', 'defaultModel'] as const) {
    const model = containerConfig[layer];
    const denied = model ? findDenial(deniedModels, provider, model) : undefined;
    if (!model || !denied) continue;
    logSpawnModelDenial(context, `container.json ${layer}`, model, denied, 'dropped; the next layer runs');
    containerConfig[layer] = undefined;
  }
  const { model: providerConfigModel, ...providerConfigRest } = containerConfig.providerConfig ?? {};
  const providerConfigDenied =
    typeof providerConfigModel === 'string' && providerConfigModel
      ? findDenial(deniedModels, provider, providerConfigModel)
      : undefined;
  if (typeof providerConfigModel === 'string' && providerConfigDenied) {
    logSpawnModelDenial(
      context,
      'container.json providerConfig.model',
      providerConfigModel,
      providerConfigDenied,
      'dropped; the next layer runs',
    );
    containerConfig.providerConfig = providerConfigRest;
  }
  const providerDefault = installDefaultModels(provider).default;
  const defaultDenied = providerDefault ? findDenial(deniedModels, provider, providerDefault) : undefined;
  if (providerDefault && defaultDenied) {
    logSpawnModelDenial(
      context,
      `${provider} default`,
      providerDefault,
      defaultDenied,
      'runs anyway when no layer pins a model',
    );
  }
}

/** The host env a provider contribution reads, minus an install-wide model env var naming a denied model (logged). */
export function withoutDeniedHostModelEnv(
  provider: string,
  hostEnv: NodeJS.ProcessEnv,
  deniedModels: readonly DeniedModel[],
  logContext: Record<string, unknown>,
): NodeJS.ProcessEnv {
  const key = Object.hasOwn(HOST_MODEL_ENV, provider) ? HOST_MODEL_ENV[provider] : undefined;
  const model = key ? hostEnv[key] : undefined;
  const denied = model ? findDenial(deniedModels, provider, model) : undefined;
  if (!key || !model || !denied) return hostEnv;
  logSpawnModelDenial(
    { ...logContext, provider },
    `host env ${key}`,
    model,
    denied,
    "dropped; the runner's default runs",
  );
  const { [key]: _dropped, ...rest } = hostEnv;
  return rest;
}

/** The wiring's default model, or null when it is denied (logged; the group's own layers run). */
export function dropDeniedChannelModel(
  provider: string,
  channelDefaultModel: string | null,
  deniedModels: readonly DeniedModel[],
  logContext: Record<string, unknown>,
): string | null {
  const denied = channelDefaultModel ? findDenial(deniedModels, provider, channelDefaultModel) : undefined;
  if (!channelDefaultModel || !denied) return channelDefaultModel;
  logSpawnModelDenial(
    { ...logContext, provider },
    'channel wiring default_model',
    channelDefaultModel,
    denied,
    'dropped; the next layer runs',
  );
  return null;
}
