/**
 * Whether a Codex failure is about the account, so that another one may not hit it. One test for the runner's session
 * and for `codex exec`: codex-exec.sh loads this file by its path, so it imports nothing.
 */
export type CodexAccountRefusal = 'quota' | 'auth_invalidated';
export const CODEX_REFUSAL_KINDS: ReadonlySet<unknown> = new Set<CodexAccountRefusal>(['quota', 'auth_invalidated']);

/** Codex's own sentences for a limit reached, no credits left, a spend cap, and a plan that ended. */
const SPENT_ACCOUNT =
  "(?:You['’]ve hit your usage limit|Usage limit reached|Your workspace is out of credits|You['’]re out of credits|You hit your spend cap|To use Codex with your ChatGPT plan, upgrade|Quota exceeded\\. Check your plan)";
/** A failure starts with one. */
const SPENT_ACCOUNT_RE = new RegExp(`^${SPENT_ACCOUNT}`, 'i');
const LOGIN_REFUSED_RE = /^Your (?:access token|authentication session) could not be refreshed/;

/**
 * The same in prose that may only quote it. Stable phrases only, since the full messages embed a per-account reset date
 * and billing URL.
 */
const CODEX_QUOTA_RE = new RegExp(
  `${SPENT_ACCOUNT}|hit your usage limit|purchase more credits|workspace is out of credits`,
  'i',
);

export function isCodexQuotaText(text: string): boolean {
  return CODEX_QUOTA_RE.test(text);
}

/** `kind` is codex's structured error kind, where the failure carries one. */
export function codexAccountRefusal(message: string, kind?: string | null): CodexAccountRefusal | undefined {
  if (/^usage_?limit_?exceeded$/i.test(kind ?? '') || SPENT_ACCOUNT_RE.test(message)) return 'quota';
  return /^unauthorized$/i.test(kind ?? '') || LOGIN_REFUSED_RE.test(message) ? 'auth_invalidated' : undefined;
}
