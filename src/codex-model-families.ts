/**
 * Codex family aliases → newest model of that family, resolved at use like the Claude families. Codex has no
 * alias mechanism, so the runner receives this map as NANOCLAW_CODEX_MODEL_ALIASES.
 *
 * No imports: codex-exec.sh loads this file under plain `node`, whose type stripping does not map a `.js` import
 * onto its `.ts` source.
 */
export const CODEX_FAMILY_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  sol: 'gpt-6.2-sol',
  luna: 'gpt-6-luna',
  astra: 'gpt-6.2-astra',
  terra: 'gpt-5.6-terra',
});
