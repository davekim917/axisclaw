import { describe, it, expect } from 'bun:test';

import {
  AGENT_API_ERROR_TERMINATION_RE,
  AGENT_API_RATE_LIMIT_SUFFIX_RE,
  QUOTA_EMBEDDED_RE,
  QUOTA_RESULT_RE,
  SUBSCRIPTION_BLOCKED_EMBEDDED_RE,
  SUBSCRIPTION_BLOCKED_RE,
  TRANSIENT_OVERLOAD_EMBEDDED_RE,
  TRANSIENT_OVERLOAD_RESULT_RE,
  classifySubagentQuotaText,
  subagentQuotaFromTaskNotification,
} from './claude.js';

// Every real wording enumerated in the claude.ts comment block, plus the
// curly-apostrophe variant. The anchored form guards the top-level `result`
// path; the unanchored form guards a subagent's failure notice, where the same
// prose arrives buried mid-string. Both are derived from ONE pattern body, and
// this table is the check that they stay in lockstep — the historical failure
// is a wording that keeps rotating on one surface and silently stops on the
// other.
const QUOTA_WORDINGS = [
  // weekly / extra usage cap
  "You're out of extra usage · resets 3pm",
  'You’re out of extra usage · resets 3pm',
  "You're out of usage · resets later",
  "You're out of weekly usage",
  // 5-hour session-window cap
  "You've hit your session limit · resets 10:30pm (America/New_York)",
  'You’ve hit your session limit · resets 10:30pm',
  "You've reached your session limit",
  "You've hit your usage limit · resets soon",
  // org / credit monthly spend cap (2026-06-11 incident wording)
  "You've hit your org's monthly spend limit · ask your admin to raise it at claude.ai/settings/usage",
  'You’ve hit your org’s monthly spend limit · resets July 1',
  "You've reached your account's monthly credit limit",
  "You've hit your team's daily token limit",
  // per-seat spend cap (2026-09-02 20:18 UTC incident wording) — "individual"
  // was missing from the qualifier class, so this whole sentence scored null
  // on BOTH surfaces and rotation never fired.
  "You've hit your individual spend limit · ask your admin to raise it at claude.ai/settings/usage",
  "You've reached your individual limit",
];

const BLOCKED_WORDINGS = [
  'Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access',
  'Your organization has disabled Claude Code access',
  'Your admin has disabled Claude access for your team',
  'Your team has disabled Claude subscription access',
  "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)",
  "Claude Code can't use your Claude subscription, usually because your organization's payment is past due, its plan has ended, or you don't have a seat that includes Claude Code",
  "Claude Code isn't included in your plan · Upgrade to Pro to keep going: https://claude.ai/upgrade (if you just paid, try again shortly)",
];

/** How a quota message actually reaches us from a subagent: buried mid-string. */
function embed(wording: string): string {
  return [
    'Subagent report',
    '',
    'I started reviewing the diff and then the run stopped.',
    wording,
    '',
    'Nothing else was completed.',
  ].join('\n');
}

describe('quota patterns: anchored and embedded stay in lockstep', () => {
  it('matches every real quota wording in result position AND embedded position', () => {
    for (const wording of QUOTA_WORDINGS) {
      expect(QUOTA_RESULT_RE.test(wording)).toBe(true);
      expect(QUOTA_EMBEDDED_RE.test(wording)).toBe(true);
      // The whole point of the unanchored twin: mid-string still matches,
      // where the anchored form (correctly) does not.
      expect(QUOTA_EMBEDDED_RE.test(embed(wording))).toBe(true);
      expect(QUOTA_RESULT_RE.test(embed(wording))).toBe(false);
    }
  });

  it('matches every org-disabled wording in result position AND embedded position', () => {
    for (const wording of BLOCKED_WORDINGS) {
      expect(SUBSCRIPTION_BLOCKED_RE.test(wording)).toBe(true);
      expect(SUBSCRIPTION_BLOCKED_EMBEDDED_RE.test(wording)).toBe(true);
      expect(SUBSCRIPTION_BLOCKED_EMBEDDED_RE.test(embed(wording))).toBe(true);
      expect(SUBSCRIPTION_BLOCKED_RE.test(embed(wording))).toBe(false);
    }
  });

  it('keeps the anchored forms rejecting benign prose (unchanged behavior)', () => {
    expect(QUOTA_RESULT_RE.test('Your usage of the API looks healthy.')).toBe(false);
    expect(QUOTA_RESULT_RE.test("You've hit a snag with the retry limit downstream.")).toBe(false);
    expect(SUBSCRIPTION_BLOCKED_RE.test('Your organization has disabled SSO for this app.')).toBe(false);
  });
});

// The CLI's session-limit failure message, with a placeholder request id:
const INCIDENT_SUMMARY =
  'Agent "Wave 2A pricing web pages" failed: Agent terminated early due to an API error: ' +
  "You've hit your session limit · resets 12am (America/New_York) (error type rate_limit, HTTP 429, " +
  'request id req_011EXAMPLE00000000000001, model sent to the API: claude-sonnet-5)';

describe('classifySubagentQuotaText', () => {
  it('classifies the incident summary as quota exhaustion', () => {
    expect(classifySubagentQuotaText(INCIDENT_SUMMARY)).toBe('subscription_quota_exhausted');
  });

  it('classifies an org block as access disabled', () => {
    expect(
      classifySubagentQuotaText(
        'Agent "docs sweep" failed: Your organization has disabled Claude subscription access for Claude Code',
      ),
    ).toBe('subscription_access_disabled');
  });

  it('returns null for benign text and for the empty string', () => {
    expect(classifySubagentQuotaText('Reviewed the diff; two findings in src/router.ts.')).toBe(null);
    expect(classifySubagentQuotaText('')).toBe(null);
  });

  it('classifies every real wording buried mid-string', () => {
    for (const wording of QUOTA_WORDINGS)
      expect(classifySubagentQuotaText(embed(wording))).toBe('subscription_quota_exhausted');
    for (const wording of BLOCKED_WORDINGS)
      expect(classifySubagentQuotaText(embed(wording))).toBe('subscription_access_disabled');
  });
});

describe('subagentQuotaFromTaskNotification', () => {
  it('detects the incident notification and marks it for rotation', () => {
    const marked = subagentQuotaFromTaskNotification({ status: 'failed', summary: INCIDENT_SUMMARY }, 'Agent');
    expect(marked).not.toBe(null);
    expect(marked!.startsWith('subscription_quota_exhausted: ')).toBe(true);
    expect(marked!.length).toBeLessThanOrEqual('subscription_quota_exhausted: '.length + 300);
  });

  it('detects an org block on the same surface', () => {
    const marked = subagentQuotaFromTaskNotification(
      { status: 'failed', summary: 'Agent "x" failed: Your organization has disabled Claude Code access' },
      'Task',
    );
    expect(marked?.startsWith('subscription_access_disabled: ')).toBe(true);
  });

  it('treats an absent tool_use_id (unclassifiable planned task) as a subagent', () => {
    // shouldForwardTaskNotification's documented default: an unknown tool is
    // the planned-task case the feature was built for, so it is NOT suppressed.
    expect(subagentQuotaFromTaskNotification({ status: 'failed', summary: INCIDENT_SUMMARY }, undefined)).not.toBe(
      null,
    );
  });

  it('ignores a COMPLETED notification whose summary quotes the exact quota string', () => {
    expect(subagentQuotaFromTaskNotification({ status: 'completed', summary: INCIDENT_SUMMARY }, 'Task')).toBe(null);
    expect(
      subagentQuotaFromTaskNotification(
        { status: 'completed', summary: 'Documented the retry path for "You\'ve hit your session limit".' },
        'Task',
      ),
    ).toBe(null);
  });

  it('ignores a STOPPED notification, including the no-completion-record wording', () => {
    expect(
      subagentQuotaFromTaskNotification(
        { status: 'stopped', summary: 'No completion record was found for this agent.' },
        'Task',
      ),
    ).toBe(null);
    expect(subagentQuotaFromTaskNotification({ status: 'stopped', summary: INCIDENT_SUMMARY }, 'Task')).toBe(null);
  });

  it('ignores a FAILED notification whose error is not a quota error', () => {
    expect(
      subagentQuotaFromTaskNotification(
        {
          status: 'failed',
          summary: 'Agent "x" failed: Agent terminated early due to an API error: 500 internal server error',
        },
        'Task',
      ),
    ).toBe(null);
  });

  it('ignores a backgrounded Bash task, whose summary is raw command text', () => {
    expect(subagentQuotaFromTaskNotification({ status: 'failed', summary: INCIDENT_SUMMARY }, 'Bash')).toBe(null);
    expect(subagentQuotaFromTaskNotification({ status: 'failed', summary: INCIDENT_SUMMARY }, 'WebFetch')).toBe(null);
  });

  it('ignores a missing status or a missing summary', () => {
    expect(subagentQuotaFromTaskNotification({ summary: INCIDENT_SUMMARY }, 'Task')).toBe(null);
    expect(subagentQuotaFromTaskNotification({ status: 'failed' }, 'Task')).toBe(null);
    expect(subagentQuotaFromTaskNotification({ status: 'failed', summary: undefined }, 'Task')).toBe(null);
  });
});

// ── Tier 2: the CLI's structured termination template ──
//
// The CLI's termination template, with a placeholder request id. A `worker-high` subagent
// on claude-opus-5 died; the parent got this as a task_notification (status
// 'failed', tool 'Agent'). classifySubagentQuotaText returned null, because
// "individual" was absent from the tier-1 qualifier class. Rotation had
// headroom (slot _2 at 24% utilization); instead the parent relayed "ask your
// admin to raise it" and an admin raised an org spend cap that was not the
// problem. Fourth wording to break rotation this way — hence tier 2.
const INDIVIDUAL_SPEND_SUMMARY =
  'Agent "Patch tracking-plan generator design + mutation tests" failed: Agent terminated early ' +
  "due to an API error: You've hit your individual spend limit · ask your admin to raise it at " +
  'claude.ai/settings/usage?from=cc_cli_limit_message · your session limit resets 6pm ' +
  '(America/New_York) (error type rate_limit, HTTP 429, request id req_011EXAMPLE00000000000002, ' +
  'model sent to the API: claude-opus-5)';

/**
 * How the CLI wraps EVERY subagent API death (verified against the claude
 * 2.1.259 binary's AgentApiErrorTerminationError constructor): the prose slot
 * varies, the wrapper and the parenthesized field list do not.
 */
function terminationTemplate(prose: string, fields: string): string {
  return `Agent "x" failed: Agent terminated early due to an API error: ${prose} (${fields})`;
}

const RATE_LIMIT_FIELDS = 'error type rate_limit, HTTP 429, request id r, model sent to the API: claude-opus-5';

describe('tier 2: structured termination template', () => {
  it('classifies the 2026-09-02 individual-spend incident on both entry points', () => {
    expect(classifySubagentQuotaText(INDIVIDUAL_SPEND_SUMMARY)).toBe('subscription_quota_exhausted');
    const marked = subagentQuotaFromTaskNotification({ status: 'failed', summary: INDIVIDUAL_SPEND_SUMMARY }, 'Agent');
    expect(marked).not.toBe(null);
    expect(marked!.startsWith('subscription_quota_exhausted: ')).toBe(true);
  });

  it('repairs the top-level result path for the same wording', () => {
    // The bare sentence, as it would arrive as a top-level `result` on the
    // parent's own credential rather than a subagent's. Anchored form, so this
    // is the tier-1 fix and not tier 2 doing the work.
    const bare = "You've hit your individual spend limit · ask your admin to raise it at claude.ai/settings/usage";
    expect(QUOTA_RESULT_RE.test(bare)).toBe(true);
  });

  it('catches a wording tier 1 has never seen', () => {
    const summary = terminationTemplate("You've hit your galactic overdrive limit · resets 3pm", RATE_LIMIT_FIELDS);
    // Load-bearing: if tier 1 matched this, the test would not exercise tier 2.
    expect(QUOTA_EMBEDDED_RE.test(summary)).toBe(false);
    expect(SUBSCRIPTION_BLOCKED_EMBEDDED_RE.test(summary)).toBe(false);
    expect(classifySubagentQuotaText(summary)).toBe('subscription_quota_exhausted');
    expect(subagentQuotaFromTaskNotification({ status: 'failed', summary }, 'Agent')).not.toBe(null);
  });

  it.each([
    'error type oauth_org_not_allowed, HTTP 403, request id r, model sent to the API: claude-opus-5',
    'error type billing_error, HTTP 400, request id r, model sent to the API: claude-opus-5',
  ])('reads a refused account from the fields, whatever the wording: %s', (fields) => {
    const summary = terminationTemplate('A sentence nobody has seen yet', fields);
    expect(classifySubagentQuotaText(summary)).toBe('subscription_access_disabled');
    expect(classifySubagentQuotaText(`The log says (${fields})`)).toBe(null);
  });

  it('excludes transient server overload, which carries the same rate_limit/429 fields', () => {
    // Rotation is the WRONG cure for an overloaded server — another credential
    // hits the same server. This exclusion is why tier 2 is safe to widen.
    for (const prose of [
      'API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited',
      'API Error: Request rejected (429) · this may be a temporary cap',
    ]) {
      const summary = terminationTemplate(prose, RATE_LIMIT_FIELDS);
      // Both tier-2 conditions hold; only the transient exclusion saves it.
      expect(AGENT_API_ERROR_TERMINATION_RE.test(summary)).toBe(true);
      expect(AGENT_API_RATE_LIMIT_SUFFIX_RE.test(summary)).toBe(true);
      expect(classifySubagentQuotaText(summary)).toBe(null);
      expect(subagentQuotaFromTaskNotification({ status: 'failed', summary }, 'Agent')).toBe(null);
    }
  });

  it('ignores a subagent death that is not a rate limit', () => {
    for (const fields of [
      'error type api_error, HTTP 500, request id r, model sent to the API: claude-opus-5',
      'error type overloaded_error, HTTP 529, request id r, model sent to the API: claude-opus-5',
    ]) {
      const summary = terminationTemplate('The upstream service failed', fields);
      expect(AGENT_API_ERROR_TERMINATION_RE.test(summary)).toBe(true);
      expect(AGENT_API_RATE_LIMIT_SUFFIX_RE.test(summary)).toBe(false);
      expect(classifySubagentQuotaText(summary)).toBe(null);
      expect(subagentQuotaFromTaskNotification({ status: 'failed', summary }, 'Agent')).toBe(null);
    }
  });

  it('ignores prose that quotes the field words outside the template', () => {
    // Both conditions are required, so neither half alone can trip it.
    expect(classifySubagentQuotaText('The run stopped with error type rate_limit, HTTP 429 last night.')).toBe(null);
    expect(classifySubagentQuotaText('I saw (error type rate_limit, HTTP 429) in the logs and backed off.')).toBe(null);
    expect(classifySubagentQuotaText('Agent terminated early due to an API error: the sandbox ran out of disk.')).toBe(
      null,
    );
  });
});

// The transient pattern is now single-sourced the same way the quota pattern
// is. The anchored export keeps the top-level result path's exact semantics;
// the embedded twin is what the tier-2 exclusion runs.
describe('TRANSIENT_OVERLOAD anchored and embedded stay in lockstep', () => {
  const ANCHORED_FORMS = [
    'API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited',
    'API Error: Request rejected (429) · this may be a temporary cap',
  ];

  it('still matches every form the anchored pattern always matched', () => {
    for (const form of ANCHORED_FORMS) {
      expect(TRANSIENT_OVERLOAD_RESULT_RE.test(form)).toBe(true);
      expect(TRANSIENT_OVERLOAD_EMBEDDED_RE.test(form)).toBe(true);
    }
  });

  it('matches mid-string only on the embedded twin', () => {
    for (const form of ANCHORED_FORMS) {
      const wrapped = terminationTemplate(form, RATE_LIMIT_FIELDS);
      expect(TRANSIENT_OVERLOAD_RESULT_RE.test(wrapped)).toBe(false);
      expect(TRANSIENT_OVERLOAD_EMBEDDED_RE.test(wrapped)).toBe(true);
    }
  });

  it.each(['API Error: 529 Overloaded', 'API Error: Repeated 529 Overloaded errors. The API is at capacity.'])(
    'reads "%s" as an overload only in a subagent error, which carries no status',
    (form) => {
      expect(TRANSIENT_OVERLOAD_RESULT_RE.test(form)).toBe(false);
      expect(TRANSIENT_OVERLOAD_EMBEDDED_RE.test(terminationTemplate(form, RATE_LIMIT_FIELDS))).toBe(true);
    },
  );

  it('keeps rejecting quota prose and benign mentions on both forms', () => {
    for (const re of [TRANSIENT_OVERLOAD_RESULT_RE, TRANSIENT_OVERLOAD_EMBEDDED_RE]) {
      expect(re.test("You've hit your session limit · resets 10:30pm")).toBe(false);
      expect(re.test('The endpoint returned a 429, so I backed off.')).toBe(false);
      expect(re.test('I saw a server temporarily limiting requests earlier.')).toBe(false);
    }
  });
});
