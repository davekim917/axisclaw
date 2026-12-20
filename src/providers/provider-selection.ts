const NO_FALLBACK_PROVIDERS: ReadonlySet<string> = new Set(['opencode2', 'opencode']);

function isNoFallbackProvider(provider: string | null | undefined): boolean {
  return NO_FALLBACK_PROVIDERS.has(provider?.trim().toLowerCase() ?? '');
}

export function eligibleFallback<T extends { provider: string }>(fallback: T | undefined): T | undefined {
  return isNoFallbackProvider(fallback?.provider) ? undefined : fallback;
}

/** An OpenCode 2 spawn reads its model from the group file, not the fallback decision, and needs the group's MCP grant entry. */
export function assertEligibleFallback(provider: string | null | undefined): void {
  const retired = retiredProviderRefusal(provider);
  if (retired) throw new Error(retired);
  if (isNoFallbackProvider(provider)) {
    throw new Error(`Provider '${provider?.trim().toLowerCase()}' cannot be a providerFallback.`);
  }
}

/** Retired providers and their replacements: a group already on one keeps running, but none can newly select it. */
const RETIRED_PROVIDERS: ReadonlyMap<string, string> = new Map([['opencode', 'opencode2']]);

export function retiredProviderRefusal(provider: string | null | undefined): string | null {
  const name = provider?.trim().toLowerCase();
  const replacement = name ? RETIRED_PROVIDERS.get(name) : undefined;
  if (!replacement) return null;
  return `Provider '${name}' (OpenCode 1.x) can no longer be selected; use '${replacement}'. A group already on '${name}' keeps running.`;
}

export function assertSelectableProvider(provider: string | null | undefined): void {
  const refusal = retiredProviderRefusal(provider);
  if (refusal) throw new Error(refusal);
}
