import { createHash } from 'node:crypto';

import { ANTHROPIC_KEY_RE, OAUTH_KEY_RE } from './secret-env.js';

/**
 * Reads a container's Claude credential slots from env. Every OAuth ring comes from here; the provider's forward-only
 * API-key pool keeps its own reading. SDK-free: the `claude` launcher imports it without the SDK on its path. The host
 * forwards only a group's own set under these names, so a ring built from env cannot leave it.
 */
export interface CredentialSlot {
  name: string;
  value: string;
  envName: CredentialFamily;
}

type CredentialFamily = 'ANTHROPIC_API_KEY' | 'CLAUDE_CODE_OAUTH_TOKEN';

export function isCredentialFamily(name: unknown): name is CredentialFamily {
  return name === 'ANTHROPIC_API_KEY' || name === 'CLAUDE_CODE_OAUTH_TOKEN';
}

function slotsFor(env: NodeJS.ProcessEnv, family: CredentialFamily): CredentialSlot[] {
  const fallback = family === 'ANTHROPIC_API_KEY' ? /^ANTHROPIC_API_KEY_(\d+)$/ : /^CLAUDE_CODE_OAUTH_TOKEN_(\d+)$/;
  const slots = [
    { name: family, value: env[family] ?? '', envName: family },
    ...Object.entries(env)
      .filter(([name, value]) => fallback.test(name) && typeof value === 'string' && value.length > 0)
      .sort(([left], [right]) => Number(left.match(fallback)![1]) - Number(right.match(fallback)![1]))
      .map(([name, value]) => ({ name, value: value!, envName: family })),
  ];
  const seen = new Set<string>();
  return slots.filter((slot) => {
    // OneCLI uses placeholder as an intentional non-credential sentinel.
    if (!slot.value || slot.value === 'placeholder' || seen.has(slot.value)) return false;
    seen.add(slot.value);
    return true;
  });
}

/** Names an account without its token: refusals and the host's marks are kept under it, whatever slot it sits in. */
export function tokenFingerprint(slot: CredentialSlot): string {
  return createHash('sha256').update(slot.value).digest('hex');
}

/** The environment for a headless CLI that signs in with `slot` and holds no other Claude credential. */
export function envWithOnly(slot: CredentialSlot | null, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...source };
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ??= '1';
  if (!slot) return env;
  for (const name of Object.keys(env)) {
    if (ANTHROPIC_KEY_RE.test(name) || OAUTH_KEY_RE.test(name)) delete env[name];
  }
  env[slot.envName] = slot.value;
  return env;
}

/** Moves the workgroup's Claude logins out of `env`, so that nothing started with it inherits them. */
export function takeOauthLogins(env: NodeJS.ProcessEnv): Record<string, string> {
  const logins: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (!OAUTH_KEY_RE.test(name)) continue;
    if (value !== undefined) logins[name] = value;
    delete env[name];
  }
  return logins;
}

export function oauthCredentialRing(env: NodeJS.ProcessEnv): CredentialSlot[] {
  return slotsFor(env, 'CLAUDE_CODE_OAUTH_TOKEN');
}

/** The ring the CLI would authenticate from: a set API key wins over OAuth. */
export function activeCredentialRing(env: NodeJS.ProcessEnv): CredentialSlot[] {
  if (env.ANTHROPIC_API_KEY) return slotsFor(env, 'ANTHROPIC_API_KEY');
  return env.CLAUDE_CODE_OAUTH_TOKEN ? slotsFor(env, 'CLAUDE_CODE_OAUTH_TOKEN') : [];
}
