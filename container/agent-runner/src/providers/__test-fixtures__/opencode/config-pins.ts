import path from 'node:path';

import { buildOpenCodeConfig } from '../../opencode.js';

const SOURCE_ROOT = path.resolve(import.meta.dir, '../../..');

const VARS = [
  'OPENCODE_MODEL',
  'OPENCODE_SMALL_MODEL',
  'OPENCODE_PROVIDER',
  'OPENCODE_EFFORT',
  'OPENCODE_BEDROCK_REGION',
  'OPENCODE_MODEL_CONTEXT_LIMIT',
  'OPENCODE_MODEL_OUTPUT_LIMIT',
  'OPENCODE_MODEL_INPUT_MODALITIES',
  'OPENCODE_ALLOW_UNGUARDED',
  'NANOCLAW_OPENCODE_MODEL_ALIASES',
  'NANOCLAW_TASK_LIST',
  'NO_PROXY',
  'no_proxy',
];

const GO = 'opencode-go/deepseek-v4.1-flash';
const CASES: Record<string, { env: Record<string, string>; turn?: { model?: string; effort?: string } }> = {
  'opencode-go default': { env: { OPENCODE_MODEL: GO, OPENCODE_EFFORT: 'high' } },
  'opencode-go with declared limits and modalities': {
    env: {
      OPENCODE_MODEL: GO,
      OPENCODE_EFFORT: 'high',
      OPENCODE_MODEL_CONTEXT_LIMIT: '500000',
      OPENCODE_MODEL_OUTPUT_LIMIT: '32000',
      OPENCODE_MODEL_INPUT_MODALITIES: 'image,pdf',
    },
  },
  'subq savant': { env: { OPENCODE_MODEL: 'subq/subq-savant-latest', OPENCODE_EFFORT: 'medium' } },
  'bedrock default region': { env: { OPENCODE_MODEL: 'bedrock-runtime/global.amazon.ergo-1.0', OPENCODE_EFFORT: 'high' } },
  'bedrock eu-west-1': {
    env: { OPENCODE_MODEL: 'bedrock-runtime/us.amazon.ergo-1.0', OPENCODE_EFFORT: 'max', OPENCODE_BEDROCK_REGION: 'eu-west-1' },
  },
  'turn alias savant': { env: { OPENCODE_MODEL: GO, OPENCODE_EFFORT: 'high' }, turn: { model: 'savant', effort: 'xhigh' } },
  'turn alias ergo with small model': {
    env: { OPENCODE_MODEL: GO, OPENCODE_SMALL_MODEL: 'opencode-go/glm-5' },
    turn: { model: 'ergo', effort: 'low' },
  },
};

/** The 1.x OPENCODE_CONFIG_CONTENT each case gives, with `aliases` as the host passes them and the checkout as `<src>`. */
export function captureOpenCodeConfigs(aliases: Readonly<Record<string, string>>): Record<string, string> {
  const saved = Object.fromEntries(VARS.map((name) => [name, process.env[name]]));
  try {
    return Object.fromEntries(
      Object.entries(CASES).map(([name, { env, turn }]) => {
        for (const variable of VARS) delete process.env[variable];
        Object.assign(process.env, { OPENCODE_ALLOW_UNGUARDED: '1', NANOCLAW_OPENCODE_MODEL_ALIASES: JSON.stringify(aliases) }, env);
        return [name, JSON.stringify(buildOpenCodeConfig({}, turn ?? {})).replaceAll(SOURCE_ROOT, '<src>')];
      }),
    );
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
