export interface CodexLayer {
  name: { type: string; file?: string; profile?: string | null };
  version?: unknown;
  config?: unknown;
}
export interface ListedPlugin {
  id: string;
  name: string;
  enabled: boolean;
  source: { type: string; path: string };
}
export class MalformedCodexAnswer extends Error {}
export function userLayerVersion(config: unknown, home: string): string;
export function trustRows(config: unknown, home: string): Map<string, { hash: string; contentHash?: string }>;
export function userLayer(config: unknown, home: string): CodexLayer;
export function userConfig(config: unknown, home: string): Record<string, unknown>;
export function pluginChoices(config: unknown, home: string): Map<string, boolean>;
export function listedMarketplace(
  answer: unknown,
  marketplace: string,
): { path: string; plugins: ListedPlugin[] } | null;
