const ISOLATED_PROVIDER = 'opencode2';

function isIsolatedProvider(provider: string | null | undefined): boolean {
  return provider?.trim().toLowerCase() === ISOLATED_PROVIDER;
}

export function eligibleFallback<T extends { provider: string }>(fallback: T | undefined): T | undefined {
  return isIsolatedProvider(fallback?.provider) ? undefined : fallback;
}

export const TEST_ONLY_AGENT_PROVIDERS: ReadonlySet<string> = new Set(['mock', ISOLATED_PROVIDER]);

export function assertProductionProvider(provider: string | null | undefined): void {
  if (isIsolatedProvider(provider)) {
    throw new Error(`Provider '${ISOLATED_PROVIDER}' is available only for isolated tests and cannot run a group.`);
  }
}
