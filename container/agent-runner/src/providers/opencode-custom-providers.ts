import TABLE from './opencode-models.json' with { type: 'json' };

/**
 * opencode-models.json is the one table of upstreams OpenCode's own catalog does not ship; the host renders their
 * endpoints and models from it. Each `package` must be one OpenCode bundles into its binary; any other is fetched from
 * npm when the provider loads.
 *
 * Why the table holds what it does:
 * - Bedrock output 32000: OpenCode requests min(limit.output, 32000) output tokens, and Bedrock reserves the requested
 *   amount against the account's quota on every call, so a larger declared limit would only skew compaction.
 * - subq-savant-latest moves to each new Savant version, whose limits and parameter rules may differ. No output cap is
 *   published (input and output share the 4M window); 32000 is the most OpenCode requests, and SubQ asks for more than
 *   16000 because reasoning spends from the same allowance.
 * - SubQ's chat completions take temperature 1 only and answer any other with a 400, so `temperature` is not among its
 *   request fields. Savant runs low, high and max and cannot turn reasoning off, so `none` stays unsent.
 */

/** What an upstream API accepts on every request, whichever model id or alias the request names. */
interface RequestRules {
  readonly chatCompletionFields: ReadonlySet<string>;
  /** NanoClaw effort to the `reasoning_effort` the API takes; any other value is never sent. */
  reasoningEffort: Readonly<Record<string, string>>;
}

const REQUEST_RULES: ReadonlyMap<string, RequestRules> = new Map(
  Object.entries(TABLE.providers).flatMap(([id, declared]) =>
    'requestRules' in declared
      ? [
          [
            id,
            {
              chatCompletionFields: new Set(declared.requestRules.chatCompletionFields),
              reasoningEffort: declared.requestRules.reasoningEffort,
            },
          ] as const,
        ]
      : [],
  ),
);

export const OPENCODE_INPUT_MODALITIES: readonly string[] = TABLE.inputModalities;

/** The rules of the provider a `<provider>/<model>` slug names, for any model id under it. */
export function openCodeRequestRules(slug: string | undefined): RequestRules | undefined {
  const i = slug ? slug.indexOf('/') : -1;
  return slug && i > 0 ? REQUEST_RULES.get(slug.slice(0, i)) : undefined;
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

/**
 * The provider's request rules, applied to the final options. OpenCode merges a project's agent options after the
 * model's own, and the SDK sends every option it does not know as a body field (`model`, `temperature`,
 * `reasoning` included), so only the mapped effort survives.
 */
export function constrainRegistryParams(providerID: string, options: Record<string, unknown>): void {
  const rules = REQUEST_RULES.get(providerID);
  if (!rules) return;
  const raw = options.reasoningEffort;
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  for (const name of Object.keys(options)) delete options[name];
  if (Object.hasOwn(rules.reasoningEffort, key)) options.reasoningEffort = rules.reasoningEffort[key];
}
