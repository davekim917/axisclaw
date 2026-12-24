/** SDK-free quota classification shared by native and CLI review rotation. */
const QUOTA_PATTERN_BODY =
  "You['’]?(re|ve) (out of (extra |daily |weekly )?usage|(hit|reached) your ((org['’]?s |team['’]?s |account['’]?s |individual |session |usage |weekly |daily |monthly |annual |spend(ing)? |token |credit )*)limit)\\b";

export const QUOTA_RESULT_RE = new RegExp(`^\\s*${QUOTA_PATTERN_BODY}`, 'i');
export const QUOTA_EMBEDDED_RE = new RegExp(QUOTA_PATTERN_BODY, 'i');
/** A limit of any name. Only for a call the API refused: a healthy agent can write such a sentence. */
const NAMED_LIMIT_RE = /^\s*You['’]ve (?:hit|reached) your [^.\n·]{1,60}\blimit\b/i;

const SUBSCRIPTION_BLOCKED_PATTERN_BODY =
  '(Your (organization|org|team|admin|account) has disabled Claude( Code)?( subscription)? access' +
  "|Claude Code (can['’]t use your Claude subscription|isn['’]t included in your plan))\\b";

export const SUBSCRIPTION_BLOCKED_RE = new RegExp(`^\\s*${SUBSCRIPTION_BLOCKED_PATTERN_BODY}`, 'i');
export const SUBSCRIPTION_BLOCKED_EMBEDDED_RE = new RegExp(SUBSCRIPTION_BLOCKED_PATTERN_BODY, 'i');

/** The API refused the credential itself. The CLI renders this as a result, so it never arrives as a thrown error. */
export function isCredentialRejection(record: {
  is_error?: unknown;
  api_error_status?: unknown;
  api_error?: unknown;
}): boolean {
  return record.is_error === true && (record.api_error_status === 401 || record.api_error === 'token_revoked');
}

/**
 * Refusals of the account itself, which another account may not hit. The CLI puts its own name for one on the
 * assistant record and in a subagent's failure; its result record carries only the API's code.
 */
export const ACCOUNT_REFUSALS: ReadonlySet<unknown> = new Set([
  'oauth_org_not_allowed',
  'oauth_not_allowed_for_organization',
  'account_on_hold',
  'verification_required',
  'billing_error',
]);

/** Refusals a result can carry as text alone. Only for a failed call: a healthy answer can open with the same words. */
const ACCOUNT_REFUSED_RE =
  /^\s*(?:API Error: \d{3} )?(?:Credit balance is too low|Your account is on hold|This organization has been disabled)\b/i;

/** `kind` is the `error` of the assistant record before the result, for callers that see one. */
export function isAccountRefusal(record: Record<string, unknown>, kind?: unknown): boolean {
  if (record.is_error !== true) return false;
  if (record.api_error_status === 402) return true;
  if (ACCOUNT_REFUSALS.has(kind) || ACCOUNT_REFUSALS.has(record.api_error_code)) return true;
  const text = record.result;
  return typeof text === 'string' && (SUBSCRIPTION_BLOCKED_RE.test(text) || ACCOUNT_REFUSED_RE.test(text));
}

/** Whether a finished run did no inference, so that running it again repeats nothing. */
export function didNothing(result: Record<string, unknown>): boolean {
  const usage = result.usage;
  if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return false;
  const usageRecord = usage as Record<string, unknown>;
  const zeroUsageFields = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
  if (!zeroUsageFields.every((field) => usageRecord[field] === 0)) return false;
  if (!allNumbersZero(usageRecord.output_tokens_details) || !allNumbersZero(usageRecord.server_tool_use)) return false;
  return allNumbersZero(result.modelUsage);
}

function allNumbersZero(value: unknown, depth = 0): boolean {
  if (value === undefined || value === null) return true;
  if (depth > 5) return false;
  if (typeof value === 'number') return value === 0;
  if (Array.isArray(value)) return value.every((entry) => allNumbersZero(entry, depth + 1));
  if (typeof value !== 'object') return false;
  return Object.values(value).every((entry) => allNumbersZero(entry, depth + 1));
}

export interface SdkRateLimitInfo {
  status?: string;
  resetsAt?: number;
  rateLimitType?: string;
  utilization?: number;
  errorCode?: string;
  overageDisabledReason?: string;
  /** SDK-internal: read only through `unifiedWindowsToSamples`, which feature-detects the shape. */
  unifiedWindows?: unknown;
}

/**
 * The SDK reports `resetsAt` in epoch seconds or epoch ms (observed both).
 */
export function resetsAtIso(resetsAt: number | undefined): string | null {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt)) return null;
  const ms = resetsAt < 1e12 ? resetsAt * 1000 : resetsAt;
  return new Date(ms).toISOString();
}

/**
 * Rate-limit events are telemetry unless the SDK explicitly rejects the request.
 */
export function classifyRateLimitEvent(
  info: SdkRateLimitInfo | undefined,
): { message: string; classification: 'rate_limit' | 'quota'; resetAt: string | null } | null {
  if (info?.status !== 'rejected') return null;
  const outOfCredits = info.errorCode === 'credits_required' || info.overageDisabledReason === 'out_of_credits';
  const iso = resetsAtIso(info.resetsAt);
  const detail = iso ? ` (resets ${iso})` : '';
  const window = info.rateLimitType ? ` [${info.rateLimitType}]` : '';
  return {
    message: `${outOfCredits ? 'Out of credits' : 'Rate limit'}${window}${detail}`,
    classification: outOfCredits ? 'quota' : 'rate_limit',
    resetAt: iso,
  };
}

export const CREDENTIAL_REJECTED = 'credential_rejected';
export const ACCOUNT_REFUSED = 'account_refused';
export const REFUSAL_KINDS: ReadonlySet<unknown> = new Set([
  'rate_limit',
  'quota',
  CREDENTIAL_REJECTED,
  ACCOUNT_REFUSED,
]);

/** Why an account did not serve a call: what the runner's session and a headless run both report to its memory. */
export interface AccountRefusal {
  classification?: string;
  resetAt?: string | null;
  /** The limit's window; only an account-wide one says that the whole account is spent. */
  window?: string | null;
  /** The provider's own sentence, when it turned the account away. */
  refusal?: string;
}

/** The records a finished `claude -p` printed: one json object, an array under `--verbose`, or a line each. */
export function cliRecords(output: string): Record<string, unknown>[] {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const parse = (text: string): unknown[] => {
    try {
      const parsed: unknown = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return [];
    }
  };
  const whole = parse(output);
  return (whole.length > 0 ? whole : output.split('\n').flatMap(parse)).filter(isRecord);
}

export function resultRecord(records: readonly Record<string, unknown>[]): Record<string, unknown> | undefined {
  return records.filter((record) => record.type === 'result').at(-1);
}

/** Why the account of a finished `claude -p` refused it, or null when it did not. */
export function headlessRefusal(output: string): AccountRefusal | null {
  const records = cliRecords(output);
  const result = resultRecord(records);
  if (result?.is_error !== true || typeof result.result !== 'string') return null;
  // Once the run did work, its text can be the agent's own words: only a status the API gave counts.
  if (!didNothing(result) && typeof result.api_error_status !== 'number') return null;
  if (isCredentialRejection(result)) return { classification: CREDENTIAL_REJECTED };
  const kind = records.filter((record) => record.type === 'assistant').at(-1)?.error;
  if (isAccountRefusal(result, kind)) return { classification: ACCOUNT_REFUSED, refusal: result.result };
  if (
    result.api_error !== 'usage_limit_reached' &&
    !QUOTA_RESULT_RE.test(result.result) &&
    !NAMED_LIMIT_RE.test(result.result)
  ) {
    return null;
  }
  const limits = records.flatMap((record): AccountRefusal[] => {
    const info = record.type === 'rate_limit_event' ? (record.rate_limit_info as SdkRateLimitInfo) : undefined;
    const blocked = classifyRateLimitEvent(info);
    if (!blocked) return [];
    return [{ classification: blocked.classification, resetAt: blocked.resetAt, window: info?.rateLimitType ?? null }];
  });
  return limits.at(-1) ?? { classification: 'rate_limit' };
}
