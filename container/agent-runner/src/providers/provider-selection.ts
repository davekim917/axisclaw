const ISOLATED_PROVIDER = 'opencode2';

function isIsolatedProvider(provider: string | null | undefined): boolean {
  return provider?.trim().toLowerCase() === ISOLATED_PROVIDER;
}

export function eligibleFallback<T extends { provider: string }>(fallback: T | undefined): T | undefined {
  return isIsolatedProvider(fallback?.provider) ? undefined : fallback;
}
