const NO_FALLBACK_PROVIDERS: ReadonlySet<string> = new Set(['opencode2', 'opencode']);

function isNoFallbackProvider(provider: string | null | undefined): boolean {
  return NO_FALLBACK_PROVIDERS.has(provider?.trim().toLowerCase() ?? '');
}

export function eligibleFallback<T extends { provider: string }>(fallback: T | undefined): T | undefined {
  return isNoFallbackProvider(fallback?.provider) ? undefined : fallback;
}
