/** SDK-free quota classification shared by native and CLI review rotation. */
const QUOTA_PATTERN_BODY =
  "You['’]?(re|ve) (out of (extra |daily |weekly )?usage|(hit|reached) your ((org['’]?s |team['’]?s |account['’]?s |individual |session |usage |weekly |daily |monthly |annual |spend(ing)? |token |credit )*)limit)\\b";

export const QUOTA_RESULT_RE = new RegExp(`^\\s*${QUOTA_PATTERN_BODY}`, 'i');
export const QUOTA_EMBEDDED_RE = new RegExp(QUOTA_PATTERN_BODY, 'i');
/** A limit of any name. Only for a call that failed without inference: a healthy agent can write such a sentence. */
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
export function isAccountRefusal(record: Record<string, unknown>, kind?: string): boolean {
  if (record.is_error !== true) return false;
  if (record.api_error_status === 402) return true;
  if (ACCOUNT_REFUSALS.has(kind) || ACCOUNT_REFUSALS.has(record.api_error_code)) return true;
  const text = record.result;
  return typeof text === 'string' && (SUBSCRIPTION_BLOCKED_RE.test(text) || ACCOUNT_REFUSED_RE.test(text));
}

/** Only known account-local failures with no inference are safe to rotate. */
export function isPreInferenceCredentialFailure(stdout: string): boolean {
  let result: unknown;
  try {
    result = JSON.parse(stdout);
  } catch {
    return false;
  }
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return false;
  return isPreInferenceCredentialResult(result as Record<string, unknown>);
}

export function isPreInferenceCredentialResult(record: Record<string, unknown>): boolean {
  if (record.is_error !== true || typeof record.result !== 'string') return false;
  const usage = record.usage;
  if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return false;
  const usageRecord = usage as Record<string, unknown>;
  const zeroUsageFields = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
  if (!zeroUsageFields.every((field) => usageRecord[field] === 0)) return false;
  if (!allNumbersZero(usageRecord.output_tokens_details) || !allNumbersZero(usageRecord.server_tool_use)) return false;
  if (!allNumbersZero(record.modelUsage)) return false;
  return (
    isCredentialRejection(record) ||
    isAccountRefusal(record) ||
    record.api_error === 'usage_limit_reached' ||
    QUOTA_RESULT_RE.test(record.result) ||
    NAMED_LIMIT_RE.test(record.result)
  );
}

function allNumbersZero(value: unknown, depth = 0): boolean {
  if (value === undefined || value === null) return true;
  if (depth > 5) return false;
  if (typeof value === 'number') return value === 0;
  if (Array.isArray(value)) return value.every((entry) => allNumbersZero(entry, depth + 1));
  if (typeof value !== 'object') return false;
  return Object.values(value).every((entry) => allNumbersZero(entry, depth + 1));
}
