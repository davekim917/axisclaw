import REGISTRY_MODELS from './opencode-custom-models.json' with { type: 'json' };

/**
 * Upstreams OpenCode's own catalog does not ship, so OpenCode needs their SDK package and endpoint in its config. Each
 * `npm` must be one OpenCode bundles into its binary; any other package is fetched from npm when the provider loads.
 * The models live in opencode-custom-models.json, which the host reads too: it passes their `-m` aliases to the
 * runner as NANOCLAW_OPENCODE_MODEL_ALIASES.
 */
interface CustomModel {
  limit: { context: number; output: number };
  /** A short `-m` word for the model, read by the host; the last entry declaring a word is the one it names. */
  alias?: string;
}

/** What an upstream API accepts on every request, whichever model id or alias the request names. */
interface RequestRules {
  readonly chatCompletionFields: ReadonlySet<string>;
  /** No temperature is ever sent: the upstream fixes its own. */
  temperature: false;
  /** NanoClaw effort to the `reasoning_effort` the API takes; any other value is never sent. */
  reasoningEffort: Readonly<Record<string, string>>;
}

interface CustomProvider {
  npm: string;
  name: string;
  baseURL(env: NodeJS.ProcessEnv): string;
  models: Readonly<Record<string, CustomModel>>;
  requestRules?: RequestRules;
}

const DEFAULT_BEDROCK_REGION = 'us-east-2';
const AWS_REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

/** Throws on a malformed value rather than falling back: the region becomes part of the hostname. */
function bedrockRegion(env: NodeJS.ProcessEnv): string {
  const raw = env.OPENCODE_BEDROCK_REGION?.trim();
  if (!raw) return DEFAULT_BEDROCK_REGION;
  if (!AWS_REGION_RE.test(raw)) {
    throw new Error(`OPENCODE_BEDROCK_REGION "${raw}" is not an AWS region name (e.g. us-east-1)`);
  }
  return raw;
}

const SUBQ_RULES: RequestRules = {
  chatCompletionFields: new Set([
    'model',
    'messages',
    'tools',
    'tool_choice',
    'stream',
    'stream_options',
    'max_tokens',
    'max_completion_tokens',
  ]),
  // SubQ's chat completions take temperature 1 only and answer any other with a 400; OpenCode's title agent asks for 0.5.
  temperature: false,
  // Savant runs low, high and max; it cannot turn reasoning off, so `none` stays unsent.
  reasoningEffort: { minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'max', max: 'max' },
};

const OPENCODE_CUSTOM_PROVIDERS: Readonly<Record<string, CustomProvider>> = {
  'bedrock-runtime': {
    npm: '@ai-sdk/openai-compatible',
    name: 'Amazon Bedrock',
    baseURL: (env) => `https://bedrock-runtime.${bedrockRegion(env)}.amazonaws.com/openai/v1`,
    // Output 32000: OpenCode requests min(limit.output, 32000) output tokens, and Bedrock reserves the requested amount
    // against the account's quota on every call, so a larger declared limit would only skew compaction.
    models: REGISTRY_MODELS['bedrock-runtime'],
  },
  subq: {
    npm: '@ai-sdk/openai-compatible',
    name: 'SubQ',
    baseURL: () => 'https://api.subq.ai/v1',
    // subq-savant-latest moves to each new Savant version, whose limits and parameter rules may differ from these. No
    // output cap is published (input and output share the 4M window); 32000 is the most OpenCode requests, and SubQ
    // asks for more than 16000 because reasoning spends from the same allowance.
    models: REGISTRY_MODELS.subq,
    requestRules: SUBQ_RULES,
  },
};

export function customOpenCodeProvider(providerId: string): CustomProvider | undefined {
  return Object.hasOwn(OPENCODE_CUSTOM_PROVIDERS, providerId) ? OPENCODE_CUSTOM_PROVIDERS[providerId] : undefined;
}

function splitSlug(slug: string | undefined): { provider: string; modelId: string } | undefined {
  const i = slug ? slug.indexOf('/') : -1;
  return slug && i > 0 ? { provider: slug.slice(0, i), modelId: slug.slice(i + 1) } : undefined;
}

function registeredOpenCodeModel(slug: string | undefined): CustomModel | undefined {
  const split = splitSlug(slug);
  const models = split ? customOpenCodeProvider(split.provider)?.models : undefined;
  return split && models && Object.hasOwn(models, split.modelId) ? models[split.modelId] : undefined;
}

/** The rules of the provider a `<provider>/<model>` slug names, for any model id under it. */
export function openCodeRequestRules(slug: string | undefined): RequestRules | undefined {
  const split = splitSlug(slug);
  return split ? customOpenCodeProvider(split.provider)?.requestRules : undefined;
}

const OPENCODE_EFFORT_CLAMP_MAP: Readonly<Record<string, string>> = {
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'max',
};

/**
 * The `reasoning_effort` an OpenCode turn sends: `minimal` -> `low`, `xhigh` -> `high`, unknown -> `null` (inject
 * nothing; `thinking.budgetTokens` 400s on non-Anthropic upstreams). `max` passes through so a model without it fails
 * loudly. A registry provider with its own request rules uses its effort map instead, for any model under it.
 */
export function clampOpenCodeEffort(raw: string | undefined, model: string | undefined): string | null {
  const efforts = openCodeRequestRules(model)?.reasoningEffort ?? OPENCODE_EFFORT_CLAMP_MAP;
  const key = (raw ?? '').trim().toLowerCase();
  return Object.hasOwn(efforts, key) ? efforts[key] : null;
}

export function registeredModelLimit(slug: string | undefined): { context: number; output: number } | undefined {
  const limit = registeredOpenCodeModel(slug)?.limit;
  return limit ? { ...limit } : undefined;
}

export type ChatParamsInput = { model?: { providerID?: string } };
export type ChatParamsOutput = { temperature?: number; options?: Record<string, unknown> };

/**
 * The provider's request rules, applied to the final params. OpenCode merges a project's agent options after the
 * model's own, and the SDK sends every option it does not know as a body field (`model`, `temperature`,
 * `reasoning` included), so only the mapped effort survives.
 */
export function constrainRegistryParams(input: ChatParamsInput, output: ChatParamsOutput): void {
  const providerID = input.model?.providerID;
  const rules = providerID ? customOpenCodeProvider(providerID)?.requestRules : undefined;
  if (!rules) return;
  output.temperature = undefined;
  const options = output.options ?? {};
  const raw = options.reasoningEffort;
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  for (const name of Object.keys(options)) delete options[name];
  if (Object.hasOwn(rules.reasoningEffort, key)) options.reasoningEffort = rules.reasoningEffort[key];
}
