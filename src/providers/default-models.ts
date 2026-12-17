import { CODEX_FAMILY_DEFAULTS, DEFAULT_OPUS_MODEL, FAMILY_DEFAULTS, modelVocabularyProvider } from '../flag-parser.js';
import { openCodeModelAliases } from '../opencode-model-aliases.js';

export const DEFAULT_OPENCODE_MODEL = 'opencode-go/deepseek-v4.1-flash';
/** What the runner's agy adapter boots when nothing names a model; default-models.test.ts holds the two equal. */
const RUNNER_DEFAULT_AGY_MODEL = 'gemini-4-neon';

/** Per provider, the model it runs when nothing pins one (`default`) and what each family or alias word resolves to today. */
const INSTALL_DEFAULTS: Readonly<Record<string, () => Record<string, string>>> = {
  claude: () => ({ default: DEFAULT_OPUS_MODEL, ...FAMILY_DEFAULTS }),
  codex: () => ({ default: CODEX_FAMILY_DEFAULTS.sol, ...CODEX_FAMILY_DEFAULTS }),
  opencode: () => ({ default: DEFAULT_OPENCODE_MODEL, ...openCodeModelAliases() }),
  agy: () => ({ default: RUNNER_DEFAULT_AGY_MODEL }),
};

/** The host env var a provider's adapter takes as its install-wide model, where it has one. */
export const HOST_MODEL_ENV: Readonly<Record<string, string>> = { codex: 'CODEX_MODEL' };

/** Providers the host knows a model vocabulary and defaults for; a deny entry naming any other would never match. */
export function knownModelProviders(): string[] {
  return Object.keys(INSTALL_DEFAULTS);
}

export function installDefaultModels(runtime: string): Record<string, string> {
  const provider = modelVocabularyProvider(runtime);
  return Object.hasOwn(INSTALL_DEFAULTS, provider) ? INSTALL_DEFAULTS[provider]() : {};
}
