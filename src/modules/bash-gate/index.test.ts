import { createHash } from 'crypto';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, initMigratedTestDb } from '../../db/index.js';
import { getRawDb } from '../../db/connection.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { createMessagingGroup } from '../../db/messaging-groups.js';
import { createSession, getSession } from '../../db/sessions.js';
import { initSessionFolder } from '../../session-manager.js';
import type Database from 'better-sqlite3';

import { openInboundDb as openInboundDbAt } from '../../modules/mailbox/openers.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { getDeliveryAction, type DeliveryActionHandler } from '../../delivery.js';
import { recordCardCopy } from '../approvals/card-copies.js';
import { editApprovalCardResolution } from '../approvals/primitive.js';
import {
  createPendingApproval,
  getApprovalByRequestId,
  getPendingApprovalByRequestId,
  getPendingApprovalsByAction,
  transitionPendingApprovalStatus,
} from '../../db/sessions.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import {
  _dropGateTimersForTesting,
  offerGateWithdraw,
  expireOverdueGates,
  gateReceipt,
  openGateDeadlineMs,
  cardBodyBudget,
  CARD_NEEDS_COMMAND,
  sessionHasActiveGates,
} from './index.js';
import { finalizeReject } from '../approvals/finalize.js';
import { handleApprovalsResponse, resolveApprovalFromHost } from '../approvals/response-handler.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { __resetArchiveConnectionForTest, archiveMessage } from '../../message-archive.js';

// `session-manager`'s ids-addressed inbound opener went away with the mailbox
// seam's raw wrappers (PR 7). Production code opens sessions through the seam;
// this fixture still wants a plain handle on a named session's file, which is
// the module's own path-addressed funnel plus the layout helper.
function openInboundDb(agentGroupId: string, sessionId: string): Database.Database {
  return openInboundDbAt(inboundDbPath(agentGroupId, sessionId));
}

const mocks = vi.hoisted(() => ({
  deliver: vi.fn(),
  wakeContainer: vi.fn(),
  failedMailboxWrites: 0,
  beforeMailboxWrite: null as (() => void) | null,
  containerName: null as string | null,
  pendingAdoption: false,
  duringAdminCheck: null as (() => void) | null,
}));

vi.mock('../permissions/db/user-roles.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../permissions/db/user-roles.js')>();
  return {
    ...actual,
    hasAdminPrivilege: (...args: Parameters<typeof actual.hasAdminPrivilege>) => {
      mocks.duringAdminCheck?.();
      return actual.hasAdminPrivilege(...args);
    },
  };
});

vi.mock('../../session-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../session-manager.js')>();
  return {
    ...actual,
    withExistingMailboxSession: ((...args: Parameters<typeof actual.withExistingMailboxSession>) => {
      mocks.beforeMailboxWrite?.();
      if (mocks.failedMailboxWrites > 0) {
        mocks.failedMailboxWrites--;
        throw new Error('SQLITE_BUSY: database is locked');
      }
      return actual.withExistingMailboxSession(...args);
    }) as typeof actual.withExistingMailboxSession,
  };
});

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: TEST_DIR, GROUPS_DIR: `${TEST_DIR}/groups` };
});

// Its own mailbox read would take a failure `failedMailboxWrites` injects for the gate; card-pointer.test.ts covers it.
vi.mock('../approvals/card-pointer.js', () => ({
  sendCardPointer: vi.fn().mockResolvedValue('skipped-no-recipient'),
  copyToOtherAnswerers: vi.fn().mockResolvedValue(0),
}));

vi.mock('../../container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runner.js')>()),
  wakeContainer: mocks.wakeContainer,
  getContainerIdentity: () => mocks.containerName,
  hasPendingAdoption: () => mocks.pendingAdoption,
}));

vi.mock('../../delivery.js', async () => {
  const actual = await vi.importActual<typeof import('../../delivery.js')>('../../delivery.js');
  return {
    ...actual,
    getDeliveryAdapter: () => ({
      deliver: mocks.deliver,
    }),
  };
});

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-bash-gate') }));

function now(): string {
  return new Date().toISOString();
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

async function seedSession(): Promise<void> {
  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'slack-example-labs',
    platform_id: 'slack:C123',
    instance: 'slack-example-labs',
    name: '#support',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  await createSession({
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: 'mg-1',
    thread_id: 'slack:C123:1790000000.000300',
    agent_provider: null,
    status: 'active',
    container_status: 'running',
    last_active: now(),
    created_at: now(),
  });
  initSessionFolder('ag-1', 'sess-1');
}

/** A delivery action fed what a current hook files: the instant its wait ends, unless the case names its own. */
function currentHookAction(action: string): DeliveryActionHandler | undefined {
  const handler = getDeliveryAction(action);
  return (
    handler &&
    ((content, session) =>
      handler('deadlineAt' in content ? content : { ...content, deadlineAt: Number.MAX_SAFE_INTEGER }, session))
  );
}

async function runDestructiveGate(
  label: string,
  requestId: string,
  command?: string,
  summary?: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const handler = getDeliveryAction('request_destructive_gate');
  const session = await getSession('sess-1');
  expect(handler).toBeDefined();
  expect(session).toBeDefined();
  // Two arguments: the handler opens its own mailbox session now, and the
  // delivery loop holds none while it runs (plan §4.5b).
  await handler!(
    {
      requestId,
      label,
      summary: summary ?? 'The agent wants to run a destructive command.',
      command:
        command ??
        'CREATE OR REPLACE PROCEDURE HOOLI_PLATFORM.MASTER._LONG_TEST_SP() RETURNS STRING LANGUAGE SQL AS $ SELECT 1; $',
      // A current hook files the instant its wait ends; this one ends no sooner than any window the host allows.
      deadlineAt: Number.MAX_SAFE_INTEGER,
      ...extra,
    },
    session!,
  );
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await initMigratedTestDb();
  await seedSession();
  mocks.deliver.mockReset();
  mocks.wakeContainer.mockReset();
  mocks.failedMailboxWrites = 0;
  mocks.containerName = 'nanoclaw-v2-agent-1';
  mocks.pendingAdoption = false;
  mocks.wakeContainer.mockResolvedValue(undefined);
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('bash destructive gate delivery', () => {
  it('caps long destructive gate titles before Slack Block Kit delivery', async () => {
    mocks.deliver.mockResolvedValue('slack-msg-1');

    await runDestructiveGate(
      'Destructive Snowflake SQL detected (CREATE OR REPLACE) — CREATE OR REPLACE PROCEDURE HOOLI_PLATFORM.MASTER._VERY_LONG_PROCEDURE_NAME_FOR_APPROVAL_CARD_LIMIT_REGRESSION() RETURNS STRING LANGUAGE SQL AS $$',
      'gate-long-title',
    );

    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    const content = JSON.parse(mocks.deliver.mock.calls[0][4] as string) as { title: string };
    expect(Array.from(content.title).length).toBeLessThanOrEqual(140);
    expect(content.title).toMatch(/…$/);

    const pending = getRawDb()
      .prepare('SELECT title, platform_message_id FROM pending_approvals WHERE request_id = ?')
      .get('gate-long-title') as { title: string; platform_message_id: string } | undefined;
    expect(pending?.title).toBe(content.title);
    expect(pending?.platform_message_id).toBe('slack-msg-1');
  });

  it('caps destructive gate titles without splitting emoji code points', async () => {
    mocks.deliver.mockResolvedValue('slack-msg-emoji');

    await runDestructiveGate(`${'A'.repeat(135)}🚨 tail`, 'gate-emoji-title');

    const content = JSON.parse(mocks.deliver.mock.calls[0][4] as string) as { title: string };
    const codePoints = Array.from(content.title);
    expect(codePoints.length).toBeLessThanOrEqual(140);
    expect(codePoints.at(-2)).toBe('🚨');
    expect(codePoints.at(-1)).toBe('…');
    expect(hasLoneSurrogate(content.title)).toBe(false);
  });

  it('retains the full command for audit while showing both ends of a long command on the card', async () => {
    mocks.deliver.mockResolvedValue('slack-msg-command');
    const command = `terraform apply -var='opening=${'a'.repeat(4000)}' -auto-approve --target=module.production`;

    await runDestructiveGate('Terraform apply', 'gate-long-command', command);

    const content = JSON.parse(mocks.deliver.mock.calls[0][4] as string) as { question: string };
    expect(content.question).toContain("terraform apply -var='opening=");
    expect(content.question).toContain('--target=module.production');
    expect(content.question).toContain('…[middle omitted; full command retained in the approval record]…');

    const pending = getRawDb()
      .prepare('SELECT payload FROM pending_approvals WHERE request_id = ?')
      .get('gate-long-command') as { payload: string } | undefined;
    expect(JSON.parse(pending!.payload).command).toBe(command);
  });

  it("keeps the card body inside Slack's 3000-unit section limit, footer and command tail included", async () => {
    mocks.deliver.mockResolvedValue('slack-msg-budget');
    const summary = `Rebuild 🧪 model\n\n> ${'🚨'.repeat(600)}`;
    const command = `psql -c "select '${'🔥'.repeat(900)}'" --set ON_ERROR_STOP=1 --dbname production`;

    await runDestructiveGate('Emoji-heavy gate', 'gate-budget', command, summary);

    const { question } = JSON.parse(mocks.deliver.mock.calls[0][4] as string) as { question: string };
    expect(question.length).toBeLessThanOrEqual(3000);
    expect(question).toContain('--dbname production');
    expect(question).toMatch(/cancels the destructive command\._$/);
    expect(hasLoneSurrogate(question)).toBe(false);
  });

  it("fits a Discord card, title included, in the Discord adapter's 1900-unit message", async () => {
    getRawDb()
      .prepare("UPDATE messaging_groups SET channel_type = 'discord', platform_id = 'discord:G1:C1' WHERE id = 'mg-1'")
      .run();
    mocks.deliver.mockResolvedValue('discord-msg-budget');
    const command = `psql -c "delete from t where id in (${'1,'.repeat(1050)}1)" --dbname production`;

    await runDestructiveGate('Delete rows', 'gate-discord-budget', command);

    const { title, question } = JSON.parse(mocks.deliver.mock.calls[0][4] as string) as {
      title: string;
      question: string;
    };
    expect(`**${title}**\n\n${question}`.length).toBeLessThanOrEqual(1900);
    expect(question).toContain('--dbname production');
    expect(question).toMatch(/cancels the destructive command\._$/);
  });

  it('keeps the command tail and the resolution line when the card is edited after a decision', async () => {
    const command = `terraform apply -var='opening=${'a'.repeat(4000)}' -auto-approve --target=module.production`;
    for (const [platform, limit] of [
      ['slack:C123', 2800],
      ['discord:G1:C1', 1900],
    ] as const) {
      getRawDb().prepare('UPDATE messaging_groups SET platform_id = ? WHERE id = ?').run(platform, 'mg-1');
      mocks.deliver.mockReset();
      mocks.deliver.mockResolvedValue(`msg-${platform}`);
      const requestId = `gate-edit-${platform}`;

      await runDestructiveGate('Terraform apply', requestId, command);
      const pending = await getPendingApprovalByRequestId(requestId);
      await editApprovalCardResolution(pending!, 'approve', '');

      const edit = JSON.parse(mocks.deliver.mock.calls.at(-1)![4] as string) as { operation: string; text: string };
      expect(edit.operation).toBe('edit');
      expect(edit.text.length).toBeLessThanOrEqual(limit);
      expect(edit.text).toContain('--target=module.production');
      expect(edit.text).toMatch(/cancels the destructive command\._\n\n\S/);
    }
  });

  it('keeps the approver line, clipped, when a long display name approves a full-budget card', async () => {
    const command = `terraform apply -var='opening=${'a'.repeat(4000)}' -auto-approve --target=module.production`;
    const longName = '𝐀𝐥𝐞𝐱𝐚𝐧𝐝𝐫𝐚 '.repeat(30);
    await upsertUser({ id: 'slack:U-LONG', kind: 'slack', display_name: longName, created_at: now() });
    for (const [platform, limit] of [
      ['slack:C123', 2800],
      ['discord:G1:C1', 1900],
    ] as const) {
      getRawDb().prepare('UPDATE messaging_groups SET platform_id = ? WHERE id = ?').run(platform, 'mg-1');
      mocks.deliver.mockReset();
      mocks.deliver.mockResolvedValue(`msg-long-${platform}`);
      const requestId = `gate-long-name-${platform}`;

      await runDestructiveGate('Terraform apply', requestId, command);
      const pending = await getPendingApprovalByRequestId(requestId);
      await editApprovalCardResolution(pending!, 'approve', 'slack:U-LONG');

      const edit = JSON.parse(mocks.deliver.mock.calls.at(-1)![4] as string) as { text: string };
      expect(edit.text.length).toBeLessThanOrEqual(limit);
      expect(edit.text).toContain('--target=module.production');
      expect(edit.text).toMatch(/cancels the destructive command\._\n\n.+ — 𝐀𝐥𝐞𝐱𝐚𝐧𝐝𝐫𝐚 .*…$/u);
      expect(hasLoneSurrogate(edit.text)).toBe(false);
    }
  });

  it('does not split an emoji where the command tail is cut', async () => {
    mocks.deliver.mockResolvedValue('slack-msg-tail');
    const command = `echo ${'🔥'.repeat(1500)} --tail-marker`;

    for (const summary of ['s', 'ss']) {
      mocks.deliver.mockClear();
      await runDestructiveGate('Emoji tail', `gate-tail-${summary}`, command, summary);
      const { question } = JSON.parse(mocks.deliver.mock.calls[0][4] as string) as { question: string };
      expect(question).toContain('--tail-marker');
      expect(hasLoneSurrogate(question)).toBe(false);
    }
  });

  it('gives a long summary the room a short command leaves', async () => {
    mocks.deliver.mockResolvedValue('slack-msg-short');

    await runDestructiveGate('Short command', 'gate-short', 'rm -rf /tmp/x', 'y'.repeat(2400));

    const { question } = JSON.parse(mocks.deliver.mock.calls[0][4] as string) as { question: string };
    expect(question).toContain('y'.repeat(2400));
  });

  it('cuts an oversized summary before the command preview', async () => {
    mocks.deliver.mockResolvedValue('slack-msg-summary');
    const command = `terraform destroy ${'-target=module.x '.repeat(40)}-target=module.production`;

    await runDestructiveGate('Long summary', 'gate-summary', command, 'x'.repeat(5000));

    const { question } = JSON.parse(mocks.deliver.mock.calls[0][4] as string) as { question: string };
    expect(question.length).toBeLessThanOrEqual(3000);
    expect(question).toContain('-target=module.production');
    expect(question).toMatch(/cancels the destructive command\._$/);
  });

  it('fails the gate ack immediately when approval-card delivery throws', async () => {
    mocks.deliver.mockRejectedValue(new Error('An API error occurred: invalid_blocks'));

    await runDestructiveGate(
      'Destructive Snowflake SQL detected (CREATE OR REPLACE) — CREATE OR REPLACE PROCEDURE HOOLI_PLATFORM.MASTER._VERY_LONG_PROCEDURE_NAME_FOR_APPROVAL_CARD_LIMIT_REGRESSION() RETURNS STRING LANGUAGE SQL AS $$',
      'gate-delivery-fail',
    );

    const pendingCount = (
      getRawDb()
        .prepare('SELECT COUNT(*) AS count FROM pending_approvals WHERE request_id = ?')
        .get('gate-delivery-fail') as { count: number }
    ).count;
    expect(pendingCount).toBe(0);

    const inDb = openInboundDb('ag-1', 'sess-1');
    try {
      const ack = inDb
        .prepare('SELECT status, error FROM delivered WHERE message_out_id = ?')
        .get('gate-delivery-fail') as { status: string; error: string } | undefined;
      expect(ack).toEqual({
        status: 'failed',
        error: 'destructive-gate delivery failed: approval request could not be posted.',
      });
    } finally {
      inDb.close();
    }
  });
});

describe('an email card for a send that runs alone', () => {
  const COMMAND = [
    'export GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE=/home/node/.config/gws/accounts/example-co.json',
    "BODY=$(cat <<'EOF'",
    'Hi Pat,',
    '',
    "Can you confirm the file works? It's the one in our folder.",
    'EOF',
    ')',
    'gws gmail +reply --message-id 18f0aa11bb22cc33 --cc "lee@example.com" --body "$BODY"',
  ].join('\n');
  const SUMMARY = [
    'From: example-co',
    'To: the original sender (or its Reply-To address)',
    'Cc: lee@example.com',
    'Subject: Re: the original subject',
    'In reply to: Gmail message `18f0aa11bb22cc33`, quoted under the reply',
    '',
    'Message:',
    '> Hi Pat,',
    '> ',
    "> Can you confirm the file works? It's the one in our folder.",
  ].join('\n');
  const FOOTER =
    '_Reject, or no answer within 72 hours, cancels the email. If the agent has stopped waiting when you approve, it can send exactly this email, once, within 24 hours._';

  async function postEmailCard(action: string, requestId: string, extra: Record<string, unknown>): Promise<string> {
    mocks.deliver.mockReset();
    mocks.deliver.mockResolvedValue(`msg-${requestId}`);
    await currentHookAction(action)!(
      { requestId, label: 'Email reply', summary: SUMMARY, command: COMMAND, ...extra },
      (await getSession('sess-1'))!,
    );
    return (JSON.parse(mocks.deliver.mock.calls[0][4] as string) as { question: string }).question;
  }

  it('a pure send shows the email and no command, and keeps the command on record', async () => {
    expect(await postEmailCard('request_bash_gate', 'gate-email-pure', { pureSend: true })).toBe(
      `${SUMMARY}\n\n${FOOTER}`,
    );
    const pending = getRawDb()
      .prepare('SELECT payload FROM pending_approvals WHERE request_id = ?')
      .get('gate-email-pure') as { payload: string };
    expect(JSON.parse(pending.payload).command).toBe(COMMAND);
  });

  const CASES_WITHOUT_A_STANDALONE_CARD: Array<[string, Record<string, unknown>]> = [
    ['no mark', {}],
    ['a string', { pureSend: 'true' }],
    ['a number', { pureSend: 1 }],
    ['a summary too long to stand alone', { pureSend: true, summary: `${SUMMARY}\n> ${'x'.repeat(2800)}` }],
    ['a whole email that is not a string', { fullSummary: ['x'] }],
    ['an empty whole email', { fullSummary: '' }],
    ['a whole email of whitespace only', { fullSummary: ' \n\t ' }],
    [
      'a whole email too long for the card, with only whitespace to post beside it',
      { fullSummary: `${SUMMARY}\n${'x'.repeat(2800)}`, wholeEmail: ' \n ' },
    ],
    [
      'a whole email too long for the card, with nothing to post beside it',
      { fullSummary: `${SUMMARY}\n${'x'.repeat(2800)}` },
    ],
  ];

  async function refusedBeforeAnyCard(
    requestId: string,
    extra: Record<string, unknown>,
    action = 'request_bash_gate',
  ): Promise<[number, number, string]> {
    mocks.deliver.mockReset();
    mocks.deliver.mockResolvedValue(`msg-${requestId}`);
    await currentHookAction(action)!(
      { requestId, label: 'Email reply', summary: SUMMARY, command: COMMAND, ...extra },
      (await getSession('sess-1'))!,
    );
    const pending = getRawDb()
      .prepare('SELECT COUNT(*) AS count FROM pending_approvals WHERE request_id = ?')
      .get(requestId) as { count: number };
    const inDb = openInboundDb('ag-1', 'sess-1');
    try {
      const ack = inDb.prepare('SELECT status FROM delivered WHERE message_out_id = ?').get(requestId) as {
        status: string;
      };
      return [mocks.deliver.mock.calls.length, pending.count, ack.status];
    } finally {
      inDb.close();
    }
  }

  it('an email card never shows the command: a request it could not show without one is refused before any card', async () => {
    for (const [i, [name, extra]] of CASES_WITHOUT_A_STANDALONE_CARD.entries()) {
      expect([name, ...(await refusedBeforeAnyCard(`gate-email-refused-${i}`, extra))]).toEqual([name, 0, 0, 'failed']);
    }
  });

  it('tells the agent the refusal and how to send again', async () => {
    await refusedBeforeAnyCard('gate-email-refused-told', {});
    const inDb = openInboundDb('ag-1', 'sess-1');
    try {
      expect(
        inDb.prepare('SELECT status, error FROM delivered WHERE message_out_id = ?').get('gate-email-refused-told'),
      ).toEqual({ status: 'failed', error: CARD_NEEDS_COMMAND });
      expect(CARD_NEEDS_COMMAND).toMatch(
        /^Email send refused before any card: .+ communication skill's email\.md gives/,
      );
    } finally {
      inDb.close();
    }
  });

  it("a native email tool's request names no shell command, so its card is the summary alone", async () => {
    const question = await postEmailCard('request_bash_gate', 'gate-email-native', {
      command: 'tool:gmail_send_email',
      summary: 'Tool: gmail_send_email\nTo: pat@example.com',
    });
    expect(question).toBe(
      'Tool: gmail_send_email\nTo: pat@example.com\n\n_Reject, or no answer within 60 min, cancels the command._',
    );
  });

  async function postCard(requestId: string, extra: Record<string, unknown>): Promise<string | undefined> {
    mocks.deliver.mockReset();
    mocks.deliver.mockResolvedValue(`msg-${requestId}`);
    await currentHookAction('request_send_gate')!(
      { requestId, label: 'Slack post', summary: SUMMARY, command: COMMAND, ...extra },
      (await getSession('sess-1'))!,
    );
    return (await getPendingApprovalByRequestId(requestId))?.question;
  }

  it("a post card in a person's name never shows the command either: a post the hook did not mark whole is its summary alone", async () => {
    for (const [i, [name, extra]] of CASES_WITHOUT_A_STANDALONE_CARD.entries()) {
      const card = await postCard(`gate-post-unmarked-${i}`, extra);
      expect([name, card?.includes('From: example-co'), card?.includes('gws gmail +reply')]).toEqual([
        name,
        true,
        false,
      ]);
    }
  });

  it('an email marked whole with no summary of its own, or a native email tool with a blank summary, is still refused before any card', async () => {
    for (const [i, request] of [
      { pureSend: true, summary: undefined },
      { command: 'tool:gmail_send_email', summary: ' \n ' },
    ].entries()) {
      expect([i, ...(await refusedBeforeAnyCard(`gate-unshown-${i}`, request))]).toEqual([i, 0, 0, 'failed']);
    }
  });

  it('a post with no summary of its own, or one naming a native tool, keeps its card, with no command', async () => {
    for (const [i, [request, shows]] of (
      [
        [{ pureSend: true, summary: undefined }, 'The agent wants to post as you.'],
        [{ pureSend: true, summary: '  ' }, 'The agent wants to post as you.'],
        [{ command: 'tool:slack_post_message' }, 'From: example-co'],
      ] as Array<[Record<string, unknown>, string]>
    ).entries()) {
      const card = await postCard(`gate-post-unshown-${i}`, request);
      expect([i, card?.includes(shows), card?.includes('gws gmail +reply'), card?.includes('tool:')]).toEqual([
        i,
        true,
        false,
        false,
      ]);
    }
  });

  it('a post card the hook marks whole is the summary alone', async () => {
    const question = await postEmailCard('request_send_gate', 'gate-post-pure', { pureSend: true });
    expect(question).toBe(
      `${SUMMARY}\n\n_Reject, or no answer within 60 min, cancels the post. Only an owner or admin of this agent can approve._`,
    );
  });

  // A formatted send whose message is too long for the plugin's 1300-character summary: the plugin sends the cut
  // summary for a card beside the command, and the whole email for a card without it.
  const WHOLE_EMAIL = [
    'From: team@example.com',
    'To: toni@example.org,max@example.org',
    'Cc: lee@example.com',
    'Subject: Plant swap: choose your table',
    'Attachments: `/workspace/agent/send/Plant swap - floor plan.xlsx`',
    '',
    'Message (formatted):',
    '```',
    'Hi Toni, Max,',
    '',
    'The plant swap is on the lawn, so every table has moved. '.repeat(10).trim(),
    '',
    '- Tables. ' + 'The floor plan numbers every table and marks the ones that stay in the shade. '.repeat(5).trim(),
    '- Extras. ' + 'Chairs, plant labels, soil bags and one hose are free to borrow. '.repeat(5).trim(),
    '',
    'Two favourites are plenty.',
    '```',
  ].join('\n');

  it('a whole email that fits is the card without the command, and the command stays on record', async () => {
    expect(WHOLE_EMAIL.length).toBeGreaterThan(1300);
    for (const [action, footer] of [
      [
        'request_bash_gate',
        '_Reject, or no answer within 60 min, cancels the email. An attached file could change later, so this card closes when the agent stops waiting._',
      ],
      [
        'request_send_gate',
        '_Reject, or no answer within 60 min, cancels the post. Only an owner or admin of this agent can approve._',
      ],
    ]) {
      const requestId = `gate-email-whole-${action}`;
      const question = await postEmailCard(action, requestId, {
        summary: `${WHOLE_EMAIL.slice(0, 1200)}…`,
        fullSummary: WHOLE_EMAIL,
      });
      expect([action, question]).toEqual([action, `${WHOLE_EMAIL}\n\n${footer}`]);
      const pending = getRawDb()
        .prepare('SELECT payload FROM pending_approvals WHERE request_id = ?')
        .get(requestId) as { payload: string };
      expect(JSON.parse(pending.payload).command).toBe(COMMAND);
    }
  });

  // What the plugin sends when its summary cut the message: every line, with the body exactly as the send carries it.
  const EXACT = WHOLE_EMAIL.replace('Message (formatted):\n```', 'Message, exactly as sent:').replace(/\n```$/, '');
  const CUT = `Body cut: showing 1,180 of ${WHOLE_EMAIL.length.toLocaleString('en-US')} characters.\n${SUMMARY}`;
  const LONG_COMMAND = `${COMMAND}\n${'# a long send whose preview drops its middle\n'.repeat(80)}`;

  async function fileGate(action: string, requestId: string, extra: Record<string, unknown>): Promise<void> {
    await currentHookAction(action)!(
      {
        requestId,
        label: 'Email reply',
        summary: CUT,
        command: LONG_COMMAND,
        fullSummary: `${WHOLE_EMAIL}\n${'More of the message. '.repeat(150)}`,
        wholeEmail: EXACT,
        ...extra,
      },
      (await getSession('sess-1'))!,
    );
  }

  it('a whole email too long for the card is the cut summary with the whole email posted as a file just before it, and no command', async () => {
    mocks.deliver.mockReset();
    mocks.deliver.mockResolvedValue('msg-whole');
    await fileGate('request_bash_gate', 'gate-email-file', {});
    expect(mocks.deliver).toHaveBeenCalledTimes(2);
    const [file, card] = mocks.deliver.mock.calls;
    expect(file.slice(0, 4)).toEqual(card.slice(0, 4));
    expect(file[6]).toBe(card[6]);
    expect(JSON.parse(file[4] as string)).toEqual({
      text: '📎 The whole email, exactly as it will be sent, for the approval card that follows.',
      requireCompleteDelivery: true,
    });
    const files = file[5] as Array<{ filename: string; data: Buffer }>;
    expect(files.map((f) => [f.filename, f.data.toString('utf8')])).toEqual([['email-gate-email-file.txt', EXACT]]);
    const { question } = JSON.parse(card[4] as string) as { question: string };
    expect(question.split('\n\n')[0]).toBe(
      '📎 The whole email is in the file `email-gate-email-file.txt` posted here with this card.',
    );
    expect(question).toContain(CUT);
    expect(question).not.toContain('gws gmail');
    expect(question).not.toContain('```\nexport');
    expect(question.length).toBeLessThanOrEqual(cardBodyBudget('slack:C123', '⚠️ Email reply'));
  });

  it('a post whose text goes in a file has the file posted with its card, even when the summary fits alone', async () => {
    mocks.deliver.mockReset();
    mocks.deliver.mockResolvedValue('msg-in-file');
    const text = 'Destination: the channel `C1`.\n\nRun:\n```\nmake\n```';
    await currentHookAction('request_send_gate')!(
      {
        requestId: 'gate-post-in-file',
        label: 'Slack post',
        summary: 'Post to C1; the text is in the file beside this card.',
        command: 'curl …',
        textInFile: true,
        wholeEmail: text,
      },
      (await getSession('sess-1'))!,
    );
    expect(mocks.deliver).toHaveBeenCalledTimes(2);
    const [file, card] = mocks.deliver.mock.calls;
    const files = file[5] as Array<{ filename: string; data: Buffer }>;
    expect(files.map((f) => [f.filename, f.data.toString('utf8')])).toEqual([['post-gate-post-in-file.txt', text]]);
    const { question } = JSON.parse(card[4] as string) as { question: string };
    expect(question.split('\n\n')[0]).toBe(
      '📎 The whole post is in the file `post-gate-post-in-file.txt` posted here with this card.',
    );
    expect(question).toContain('Post to C1; the text is in the file beside this card.');
    expect(question).not.toContain('curl');
  });

  it('a text-in-file post with no file text is its summary alone, and one too long is cut with its file beside it', async () => {
    for (const [i, [extra, file]] of (
      [
        [{ textInFile: true }, false],
        [{ textInFile: true, wholeEmail: '  ' }, false],
        [{ textInFile: true, wholeEmail: 'x', summary: 'y'.repeat(5000) }, true],
      ] as Array<[Record<string, unknown>, boolean]>
    ).entries()) {
      mocks.deliver.mockReset();
      mocks.deliver.mockResolvedValue('msg');
      const id = `gate-in-file-bad-${i}`;
      await currentHookAction('request_send_gate')!(
        { requestId: id, label: 'Slack post', summary: 's', command: 'curl …', ...extra },
        (await getSession('sess-1'))!,
      );
      const card = (await getPendingApprovalByRequestId(id))?.question;
      expect([
        i,
        card === undefined,
        card?.includes('curl'),
        card?.includes('📎 The whole post is in the file'),
      ]).toEqual([i, false, false, file]);
    }
  });

  it('names the file after the request id with only safe characters, and no longer than the card can carry', async () => {
    mocks.deliver.mockReset();
    mocks.deliver.mockResolvedValue('msg-whole');
    await fileGate('request_bash_gate', `gate-\`odd/../${'x'.repeat(100)}`, {});
    const filename = (mocks.deliver.mock.calls[0][5] as Array<{ filename: string }>)[0].filename;
    expect(filename).toBe(`email-gate--odd-..-${'x'.repeat(51)}.txt`);
  });

  it('posts no card when the whole email cannot be posted, and tells the agent why', async () => {
    for (const [i, fails] of [
      () => mocks.deliver.mockRejectedValueOnce(new Error('files.uploadV2 failed')),
      () => mocks.deliver.mockResolvedValueOnce(undefined),
    ].entries()) {
      const requestId = `gate-email-file-fail-${i}`;
      mocks.deliver.mockReset();
      mocks.deliver.mockResolvedValue('msg-card');
      fails();
      await fileGate('request_bash_gate', requestId, {});
      expect(mocks.deliver).toHaveBeenCalledTimes(1);
      const pending = getRawDb()
        .prepare('SELECT COUNT(*) AS count FROM pending_approvals WHERE request_id = ?')
        .get(requestId) as { count: number };
      expect(pending.count).toBe(0);
      const inDb = openInboundDb('ag-1', 'sess-1');
      try {
        const ack = inDb.prepare('SELECT status FROM delivered WHERE message_out_id = ?').get(requestId) as {
          status: string;
        };
        expect(ack.status).toBe('failed');
        const told = inDb
          .prepare('SELECT content FROM messages_in WHERE content LIKE ?')
          .all(`%email-${requestId}.txt could not be posted%`) as Array<{ content: string }>;
        expect(told).toHaveLength(1);
        expect(told[0].content).toContain('so no card was posted');
      } finally {
        inDb.close();
      }
    }
  });

  it('a post whose file cannot be posted keeps its card, describing the post rather than copying it', async () => {
    const long = 'word '.repeat(1200).trim();
    for (const [i, [request, shows]] of (
      [
        [
          {
            textInFile: true,
            sendParts: ['`````\n**approved** {{emoji:rocket}}', 'channel=CEXAMPLE1'],
            wholeEmail: 'x',
            postFields: { text: '`````\n**approved** {{emoji:rocket}}', channel: 'CEXAMPLE1' },
          },
          '> \u200b`\u200b`\u200b`\u200b`\u200b`\n> \u200b*\u200b*approved\u200b*\u200b* \u200b{\u200b{emoji:rocket\u200b}\u200b}',
        ],
        [
          {
            textInFile: true,
            sendParts: [long, 'channel=CEXAMPLE1'],
            wholeEmail: long,
            postFields: { text: long, channel: 'CEXAMPLE1' },
          },
          '(5,699 more characters not shown)',
        ],
        [
          {
            fullSummary: `Post to #general:\n\n${long}`,
            sendParts: [long, 'channel=CEXAMPLE1'],
            wholeEmail: long,
            postFields: { text: long, channel: 'CEXAMPLE1' },
          },
          '(5,699 more characters not shown)',
        ],
      ] as Array<[Record<string, unknown>, string]>
    ).entries()) {
      const requestId = `gate-post-file-fail-${i}`;
      mocks.deliver.mockReset();
      mocks.deliver.mockResolvedValue('msg-card');
      mocks.deliver.mockRejectedValueOnce(new Error('files.uploadV2 failed'));
      await currentHookAction('request_send_gate')!(
        {
          requestId,
          label: 'Slack post',
          summary: 'Post to #general.\n\nMessage text: in the file beside this card, exactly as it will post.',
          command: 'curl -d @/workspace/payload.json https://slack.com/api/chat.postMessage',
          ...request,
        },
        (await getSession('sess-1'))!,
      );
      expect(mocks.deliver).toHaveBeenCalledTimes(2);
      const card = (await getPendingApprovalByRequestId(requestId))!.question;
      expect([
        i,
        card.includes(shows),
        card.includes('```'),
        card.includes('file'),
        card.includes('whole post'),
      ]).toEqual([i, true, false, false, false]);
      expect(card).toContain(
        'characters with Slack formatting, not previewable on this card. It is sent exactly as the agent wrote it.',
      );
      expect(card).not.toContain('curl');
      const inDb = openInboundDb('ag-1', 'sess-1');
      try {
        const told = inDb
          .prepare('SELECT content FROM messages_in WHERE content LIKE ?')
          .all(`%post-${requestId}.txt could not be posted%`);
        expect(told).toHaveLength(0);
      } finally {
        inDb.close();
      }
    }
  });

  it('posts no file when the card shows the whole email, or for a gate that never stands for an email', async () => {
    for (const [action, extra] of [
      ['request_bash_gate', { fullSummary: WHOLE_EMAIL }],
      ['request_destructive_gate', {}],
    ] as const) {
      mocks.deliver.mockReset();
      mocks.deliver.mockResolvedValue('msg-one');
      await fileGate(action, `gate-email-nofile-${action}`, extra);
      expect([action, mocks.deliver.mock.calls.length, mocks.deliver.mock.calls[0][5]]).toEqual([action, 1, undefined]);
    }
  });

  it('a destructive card never leaves its command off, whatever the request carries', async () => {
    for (const extra of [{ fullSummary: SUMMARY }]) {
      const question = await postEmailCard('request_destructive_gate', 'gate-destructive-whole', extra);
      expect(question).toContain('gws gmail +reply');
    }
    const question = await postEmailCard('request_destructive_gate', 'gate-destructive-pure', { pureSend: true });
    expect(question).toContain('```');
    expect(question).toContain('gws gmail +reply');
  });
});

describe('rejecting a gate', () => {
  function gateAck(requestId: string): unknown {
    const inDb = openInboundDb('ag-1', 'sess-1');
    try {
      return inDb.prepare('SELECT status, error FROM delivered WHERE message_out_id = ?').get(requestId);
    } finally {
      inDb.close();
    }
  }

  async function rejectGate(requestId: string): Promise<void> {
    const approval = await getPendingApprovalByRequestId(requestId);
    expect(approval).toBeDefined();
    expect(await resolveApprovalFromHost(approval!.approval_id, 'reject', 'slack:admin-1')).toEqual({ resolved: true });
  }

  it('keeps the session marked while a sibling gate is still open', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    await runDestructiveGate('Drop table', 'gate-a');
    await runDestructiveGate('Drop schema', 'gate-b');

    await rejectGate('gate-a');
    expect(gateAck('gate-a')).toEqual({ status: 'failed', error: 'Rejected by an approver.' });
    expect(sessionHasActiveGates('sess-1')).toBe(true);

    await rejectGate('gate-b');
    expect(sessionHasActiveGates('sess-1')).toBe(false);
  });

  it('leaves the timeout armed when the reject cannot be written, so the gate still fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      mocks.deliver.mockResolvedValue('pm-1');
      await runDestructiveGate('Drop table', 'gate-c');

      mocks.failedMailboxWrites = 1;
      await rejectGate('gate-c');
      expect(gateAck('gate-c')).toEqual({ status: 'pending', error: null });

      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(gateAck('gate-c')).toEqual({ status: 'failed', error: 'Destructive gate timed out after 60 minutes.' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a gate whose container restarted', () => {
  const MINUTE = 60 * 1000;
  const at = (minutesAgo: number): number => Date.now() - minutesAgo * MINUTE;
  const container = (startedMinutesAgo: number): string => `nanoclaw-v2-agent-${at(startedMinutesAgo)}`;
  const request = (askedMinutesAgo: number, tag: string): string => `gate-${at(askedMinutesAgo)}-${tag}`;

  function gateAck(requestId: string): unknown {
    const inDb = openInboundDb('ag-1', 'sess-1');
    try {
      return inDb.prepare('SELECT status, error FROM delivered WHERE message_out_id = ?').get(requestId);
    } finally {
      inDb.close();
    }
  }

  it('closes the dead container’s card when its replacement asks again, and counts only the live gate', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    mocks.containerName = container(40);
    const oldId = request(35, 'aa');
    await runDestructiveGate('Drop database', oldId);
    expect(await getPendingApprovalByRequestId(oldId)).toBeDefined();

    mocks.containerName = container(3);
    expect(await openGateDeadlineMs('sess-1')).toBeNull();
    const newId = request(1, 'bb');
    await runDestructiveGate('Drop database', newId);

    expect(await getPendingApprovalByRequestId(oldId)).toBeUndefined();
    expect(await getPendingApprovalByRequestId(newId)).toBeDefined();
    expect(await openGateDeadlineMs('sess-1')).toBe(Number(newId.split('-')[1]) + 62 * MINUTE);
  });

  it('refuses a card copy that lands while the dead container’s card is being closed, so the copy closes itself', async () => {
    mocks.containerName = container(40);
    const oldId = request(35, 'cc');
    mocks.deliver.mockResolvedValue('pm-1');
    await runDestructiveGate('Drop database', oldId);
    const old = (await getPendingApprovalByRequestId(oldId))!;
    const recordedDuringClose: boolean[] = [];
    mocks.deliver.mockImplementation(async (...args: unknown[]) => {
      if ((JSON.parse(args[4] as string) as { operation?: string }).operation === 'edit') {
        recordedDuringClose.push(
          await recordCardCopy(old.approval_id, {
            channel_type: 'slack',
            platform_id: 'slack:D0LATE',
            instance: null,
            platform_message_id: 'pm-late',
          }),
        );
      }
      return 'pm-2';
    });

    mocks.containerName = container(3);
    await runDestructiveGate('Drop database', request(1, 'ff'));

    expect(recordedDuringClose).toEqual([false]);
  });

  it('leaves a gate being superseded to its replacement when the sweep runs mid-close: one ack, one edit', async () => {
    mocks.containerName = container(40);
    const oldId = request(35, 'gg');
    mocks.deliver.mockResolvedValue('pm-1');
    await runDestructiveGate('Drop database', oldId);
    let sweeping = false;
    let swept = -1;
    const edits: string[] = [];
    mocks.deliver.mockImplementation(async (...args: unknown[]) => {
      const content = JSON.parse(args[4] as string) as { operation?: string; text?: string };
      if (content.operation === 'edit') {
        edits.push(content.text ?? '');
        if (!sweeping) {
          sweeping = true;
          swept = await expireOverdueGates();
        }
      }
      return 'pm-2';
    });

    mocks.containerName = container(3);
    await runDestructiveGate('Drop database', request(1, 'hh'));

    expect(swept).toBe(0);
    expect(edits.filter((t) => t.includes('timed out'))).toEqual([]);
    expect(gateAck(oldId)).toEqual({ status: 'failed', error: 'Superseded: the agent restarted and asked again.' });
  });

  it('an answer to the dead container’s card after its replacement asked again neither acks it nor tells the agent', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    mocks.containerName = container(40);
    const staleId = request(35, 'dd');
    await runDestructiveGate('Drop database', staleId);
    const stale = await getPendingApprovalByRequestId(staleId);
    mocks.containerName = container(3);
    await runDestructiveGate('Drop database', request(1, 'ee'));

    expect(await resolveApprovalFromHost(stale!.approval_id, 'approve', 'slack:admin-1')).toEqual({
      resolved: false,
      error: `No pending approval ${stale!.approval_id}`,
    });
    expect(gateAck(staleId)).toEqual({
      status: 'failed',
      error: 'Superseded: the agent restarted and asked again.',
    });
    const inDb = openInboundDb('ag-1', 'sess-1');
    try {
      expect(inDb.prepare("SELECT COUNT(*) AS n FROM messages_in WHERE content LIKE '%gate approved%'").get()).toEqual({
        n: 0,
      });
    } finally {
      inDb.close();
    }
  });

  it('refuses a request its container wrote before being replaced, without posting a card', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    mocks.containerName = container(3);
    const id = request(5, 'cc');
    await runDestructiveGate('Drop database', id);

    expect(await getPendingApprovalByRequestId(id)).toBeUndefined();
    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(gateAck(id)).toEqual({
      status: 'failed',
      error: 'The agent stopped before this approval request was posted.',
    });
    expect(await openGateDeadlineMs('sess-1')).toBeNull();
  });

  it('refuses a request drained after its container exited and before any replacement owns the session', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    mocks.containerName = null;
    const id = request(5, 'hh');
    await runDestructiveGate('Drop database', id);

    expect(await getPendingApprovalByRequestId(id)).toBeUndefined();
    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(gateAck(id)).toEqual({
      status: 'failed',
      error: 'The agent stopped before this approval request was posted.',
    });
  });

  it('times out a late-posted request when its own hour ends, not an hour after posting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      mocks.deliver.mockResolvedValue('pm-1');
      mocks.containerName = container(90);
      const id = request(50, 'tt');
      await runDestructiveGate('Drop database', id);

      await vi.advanceTimersByTimeAsync(9 * MINUTE);
      expect(gateAck(id)).toEqual({ status: 'pending', error: null });
      await vi.advanceTimersByTimeAsync(MINUTE + 1000);
      expect(gateAck(id)).toEqual({ status: 'failed', error: 'Destructive gate timed out after 60 minutes.' });
    } finally {
      vi.useRealTimers();
    }
  });

  describe('the window the hook names', () => {
    const HOUR = 60 * MINUTE;
    const postedQuestion = (): string =>
      (JSON.parse(mocks.deliver.mock.calls[0][4] as string) as { question: string }).question;

    it('keeps the card open as long as the hook waits, up to an hour, and says so', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        mocks.deliver.mockResolvedValue('pm-1');
        mocks.containerName = container(3);
        const id = request(0, 'w4');
        await runDestructiveGate('Drop database', id, undefined, undefined, { waitMs: HOUR });

        expect(postedQuestion()).toContain('_Reject, or no answer within 60 min, cancels the destructive command._');
        expect(await openGateDeadlineMs('sess-1')).toBe(Number(id.split('-')[1]) + HOUR + 2 * MINUTE);
        await vi.advanceTimersByTimeAsync(45 * MINUTE);
        expect(gateAck(id)).toEqual({ status: 'pending', error: null });
        await vi.advanceTimersByTimeAsync(15 * MINUTE + 1000);
        expect(gateAck(id)).toEqual({ status: 'failed', error: 'Destructive gate timed out after 60 minutes.' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('states the time a request has left when it reaches the host late, not its whole window', async () => {
      mocks.deliver.mockResolvedValue('pm-1');
      mocks.containerName = container(30);
      const id = request(20, 'wd');
      await runDestructiveGate('Drop database', id, undefined, undefined, { waitMs: HOUR });
      expect(postedQuestion()).toMatch(/no answer within (39|40) min, cancels/);
    });

    it.each([
      ['no wait', {}, 62],
      ['a wait of zero', { waitMs: 0 }, 62],
      ['a wait given as text', { waitMs: '1800000' }, 62],
      ['a wait shorter than the hour', { waitMs: 30 * MINUTE }, 32],
      ['a wait past the hour', { waitMs: 24 * HOUR }, 62],
    ])('dates a request naming %s by the window the host allows it', async (_what, extra, minutes) => {
      mocks.deliver.mockResolvedValue('pm-1');
      mocks.containerName = container(3);
      const id = request(0, 'wx');
      await runDestructiveGate('Drop database', id, undefined, undefined, extra);
      expect(await openGateDeadlineMs('sess-1')).toBe(Number(id.split('-')[1]) + minutes * MINUTE);
    });

    it.each([
      ['an earlier deadline closes the card then', -30 * MINUTE, -30 * MINUTE],
      ['a later one cannot lengthen the window', 30 * MINUTE, 0],
    ])('the deadline a hook files with its request: %s', async (_what, offsetMs, expectedOffsetMs) => {
      mocks.deliver.mockResolvedValue('pm-1');
      mocks.containerName = container(3);
      const id = request(0, 'wf');
      const asked = Number(id.split('-')[1]);
      await runDestructiveGate('Drop database', id, undefined, undefined, {
        waitMs: HOUR,
        deadlineAt: asked + HOUR + offsetMs,
      });
      const card = await getPendingApprovalByRequestId(id);
      expect(Date.parse(card!.expires_at!) - asked).toBe(HOUR + expectedOffsetMs);
    });

    it('keeps an approved card holding its container awake until the answer is written', async () => {
      mocks.deliver.mockResolvedValue('pm-1');
      mocks.containerName = container(50);
      const id = request(40, 'wa');
      await runDestructiveGate('Drop database', id, undefined, undefined, { waitMs: HOUR });
      const card = await getPendingApprovalByRequestId(id);
      expect(await transitionPendingApprovalStatus(card!.approval_id, 'pending', 'approved')).toBe(true);

      expect(await openGateDeadlineMs('sess-1')).toBe(Number(id.split('-')[1]) + HOUR + 2 * MINUTE);
    });

    it('refuses an approval that lands after the window, when a restart dropped its timer', async () => {
      mocks.deliver.mockResolvedValue('pm-1');
      mocks.containerName = container(3);
      const id = request(0, 'wl');
      await runDestructiveGate('Drop database', id, undefined, undefined, { waitMs: HOUR });
      _dropGateTimersForTesting();
      const card = await getPendingApprovalByRequestId(id);
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Date.now() + HOUR + MINUTE);
        await resolveApprovalFromHost(card!.approval_id, 'approve', 'slack:admin-1');
        expect(gateAck(id)).toEqual({ status: 'failed', error: 'Destructive gate timed out after 60 minutes.' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('takes a fractional wait, as the plugin core derives it from Bun’s process clock, as the window it names', async () => {
      mocks.deliver.mockResolvedValue('pm-1');
      mocks.containerName = container(3);
      const id = request(0, 'wf');
      const waitMs = performance.timeOrigin + HOUR - Date.now();
      expect(Number.isInteger(waitMs)).toBe(false);
      await runDestructiveGate('Drop database', id, undefined, undefined, { waitMs });
      expect(await openGateDeadlineMs('sess-1')).toBe(Number(id.split('-')[1]) + Math.floor(waitMs) + 2 * MINUTE);
    });

    it('after a host restart, expires a card at the shorter deadline its hook filed', async () => {
      mocks.deliver.mockResolvedValue('pm-1');
      mocks.containerName = container(3);
      const id = request(0, 'ws');
      const asked = Number(id.split('-')[1]);
      await runDestructiveGate('Drop database', id, undefined, undefined, {
        waitMs: HOUR,
        deadlineAt: asked + HOUR - 30 * MINUTE,
      });
      _dropGateTimersForTesting();

      expect(await expireOverdueGates(asked + HOUR - 31 * MINUTE)).toBe(0);
      expect(await expireOverdueGates(asked + HOUR - 29 * MINUTE)).toBe(1);
    });

    it('expires a card after a host restart only when its hour is up', async () => {
      mocks.deliver.mockResolvedValue('pm-1');
      mocks.containerName = container(3);
      const id = request(0, 'wr');
      await runDestructiveGate('Drop database', id, undefined, undefined, { waitMs: HOUR });
      _dropGateTimersForTesting();

      expect(await expireOverdueGates(Date.now() + 30 * MINUTE)).toBe(0);
      expect(gateAck(id)).toEqual({ status: 'pending', error: null });
      expect(await expireOverdueGates(Date.now() + HOUR + MINUTE)).toBe(1);
      expect(gateAck(id)).toEqual({ status: 'failed', error: 'Destructive gate timed out after 60 minutes.' });
    });
  });

  it('never dates a gate’s deadline later than an hour past when the host posted it', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    mocks.containerName = container(3);
    const forged = `gate-${Date.now() + 365 * 24 * 60 * MINUTE}-ff`;
    await runDestructiveGate('Drop database', forged);
    const card = await getPendingApprovalByRequestId(forged);
    // The card's stored deadline is fixed just before its row is written, so it may be a moment earlier.
    const deadline = (await openGateDeadlineMs('sess-1'))!;
    expect(deadline).toBeLessThanOrEqual(Date.parse(card!.created_at) + 62 * MINUTE);
    expect(deadline).toBeGreaterThan(Date.parse(card!.created_at) + 62 * MINUTE - 1000);
  });

  for (const [when, afterFiling] of [
    ['no container owns the session, or its replacement is still spawning', () => (mocks.containerName = null)],
    ['a replacement started but has not asked yet', () => (mocks.containerName = container(1))],
  ] as const) {
    it(`an approve clicked after the filing container stopped runs nothing and says so (${when})`, async () => {
      mocks.deliver.mockResolvedValue('pm-1');
      mocks.containerName = container(40);
      const id = request(35, 'kk');
      await runDestructiveGate('Rename schemas', id);
      const card = await getPendingApprovalByRequestId(id);
      afterFiling();

      expect(await resolveApprovalFromHost(card!.approval_id, 'approve', 'slack:admin-1')).toEqual({
        resolved: true,
        declined:
          '⏭️ The agent stopped before this was answered, so nothing ran. It will ask again if it still needs this.',
      });

      expect(gateAck(id)).toEqual({ status: 'failed', error: 'The agent stopped before this approval was answered.' });
      expect(await getPendingApprovalByRequestId(id)).toBeUndefined();
      expect(sessionHasActiveGates('sess-1')).toBe(false);
      const edit = JSON.parse(mocks.deliver.mock.calls.at(-1)![4] as string) as { operation: string; text: string };
      expect(edit.operation).toBe('edit');
      expect(edit.text).toContain('nothing ran');
      const inDb = openInboundDb('ag-1', 'sess-1');
      try {
        expect(inDb.prepare("SELECT COUNT(*) AS n FROM messages_in WHERE content LIKE '%approved%'").get()).toEqual({
          n: 0,
        });
      } finally {
        inDb.close();
      }
    });
  }

  it('still declines, and says nothing ran, when the stopped gate’s ack cannot be written', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    mocks.containerName = container(40);
    const id = request(35, 'mm');
    await runDestructiveGate('Rename schemas', id);
    const card = await getPendingApprovalByRequestId(id);
    mocks.containerName = null;
    mocks.failedMailboxWrites = 1;

    expect(await resolveApprovalFromHost(card!.approval_id, 'approve', 'slack:admin-1')).toEqual({
      resolved: true,
      declined:
        '⏭️ The agent stopped before this was answered, so nothing ran. It will ask again if it still needs this.',
    });

    expect(await getPendingApprovalByRequestId(id)).toBeUndefined();
    const edit = JSON.parse(mocks.deliver.mock.calls.at(-1)![4] as string) as { operation: string; text: string };
    expect(edit.text).toContain('nothing ran');
    expect(gateAck(id)).toEqual({ status: 'pending', error: null });
  });

  it('an approve while the filing container still waits is applied', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    mocks.containerName = container(40);
    const id = request(35, 'll');
    await runDestructiveGate('Rename schemas', id);
    const card = await getPendingApprovalByRequestId(id);

    expect(await resolveApprovalFromHost(card!.approval_id, 'approve', 'slack:admin-1')).toEqual({ resolved: true });
    expect(gateAck(id)).toEqual({ status: 'delivered', error: null });
  });

  it('posts and applies a gate from an adopted survivor whose name the runtime could not report', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    mocks.containerName = null;
    mocks.pendingAdoption = true;
    const id = request(5, 'nn');
    await runDestructiveGate('Rename schemas', id);
    const card = await getPendingApprovalByRequestId(id);
    expect(card).toBeDefined();

    expect(await resolveApprovalFromHost(card!.approval_id, 'approve', 'slack:admin-1')).toEqual({ resolved: true });
    expect(gateAck(id)).toEqual({ status: 'delivered', error: null });
  });

  it('expires a gate whose timer a host restart dropped, once its hour from the ask has passed', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    const orphaned = request(59, 'pp');
    await runDestructiveGate('Drop database', orphaned);
    _dropGateTimersForTesting();
    const armed = request(59, 'qq');
    await runDestructiveGate('Drop database', armed);

    expect(await expireOverdueGates()).toBe(0);
    expect(await expireOverdueGates(Date.now() + 2 * MINUTE)).toBe(1);

    expect(gateAck(orphaned)).toEqual({ status: 'failed', error: 'Destructive gate timed out after 60 minutes.' });
    expect(await getPendingApprovalByRequestId(orphaned)).toBeUndefined();
    const edit = JSON.parse(mocks.deliver.mock.calls.at(-1)![4] as string) as { operation: string; text: string };
    expect(edit.operation).toBe('edit');
    expect(edit.text).toContain('timed out');
    expect(await getPendingApprovalByRequestId(armed)).toBeDefined();
    expect(sessionHasActiveGates('sess-1')).toBe(true);
    _dropGateTimersForTesting();
  });

  it('an approve that lands while the gate is being timed out runs nothing', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    const id = request(59, 'rr');
    await runDestructiveGate('Drop database', id);
    const card = await getPendingApprovalByRequestId(id);
    expect(await transitionPendingApprovalStatus(card!.approval_id, 'pending', 'expired')).toBe(true);

    expect(await resolveApprovalFromHost(card!.approval_id, 'approve', 'slack:admin-1')).toEqual({
      resolved: false,
      error: `Approval ${card!.approval_id} was already answered by someone else.`,
    });
    expect(gateAck(id)).toEqual({ status: 'pending', error: null });
    _dropGateTimersForTesting();
  });

  it('a timer that fires after an approve claimed the gate writes no timeout over it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      mocks.deliver.mockResolvedValue('pm-1');
      const id = request(59, 'ss');
      await runDestructiveGate('Drop database', id);
      const card = await getPendingApprovalByRequestId(id);
      expect(await transitionPendingApprovalStatus(card!.approval_id, 'pending', 'approved')).toBe(true);

      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(gateAck(id)).toEqual({ status: 'pending', error: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('finishes an expiry whose ack write failed after the gate was claimed', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    const id = request(59, 'uu');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await runDestructiveGate('Drop database', id);
      mocks.failedMailboxWrites = 1;
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
    } finally {
      vi.useRealTimers();
    }
    expect((await getApprovalByRequestId(id, 'sess-1', 'destructive-gate'))?.status).toBe('expired');
    expect(gateAck(id)).toEqual({ status: 'pending', error: null });

    expect(await expireOverdueGates()).toBe(1);
    expect(gateAck(id)).toEqual({ status: 'failed', error: 'Destructive gate timed out after 60 minutes.' });
    expect(await getApprovalByRequestId(id, 'sess-1', 'destructive-gate')).toBeUndefined();
  });

  it('times out only its own gate when another approval reuses its request id', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      mocks.deliver.mockResolvedValue('pm-1');
      const id = request(59, 'vv');
      await createPendingApproval({
        approval_id: 'appr-other-kind',
        session_id: 'sess-1',
        request_id: id,
        action: 'some-other-action',
        payload: '{}',
        created_at: new Date().toISOString(),
        title: 'Other',
        options_json: '[]',
      });
      await runDestructiveGate('Drop database', id);
      await vi.advanceTimersByTimeAsync(2 * MINUTE);

      expect(gateAck(id)).toEqual({ status: 'failed', error: 'Destructive gate timed out after 60 minutes.' });
      expect(await getApprovalByRequestId(id, 'sess-1', 'destructive-gate')).toBeUndefined();
      expect((await getApprovalByRequestId(id, 'sess-1', 'some-other-action'))?.status).toBe('pending');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the expiry sweep writes no timeout over a gate approved while it was working', async () => {
    const b = request(59, 'wb');
    mocks.deliver.mockResolvedValue('pm-1');
    await runDestructiveGate('Drop database', request(59, 'wa'));
    await runDestructiveGate('Drop database', b);
    _dropGateTimersForTesting();
    const cardB = await getPendingApprovalByRequestId(b);
    let approvedB = false;
    mocks.deliver.mockImplementation(async () => {
      if (!approvedB) {
        approvedB = true;
        await resolveApprovalFromHost(cardB!.approval_id, 'approve', 'slack:admin-1');
      }
      return 'pm-1';
    });

    expect(await expireOverdueGates(Date.now() + 2 * MINUTE)).toBe(1);

    expect(gateAck(b)).toEqual({ status: 'delivered', error: null });
  });

  it('closes a gate whose answer a dead host claimed but never finished, once the hook has stopped waiting', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    const id = request(59, 'za');
    await runDestructiveGate('Drop database', id);
    _dropGateTimersForTesting();
    const card = await getPendingApprovalByRequestId(id);
    expect(await transitionPendingApprovalStatus(card!.approval_id, 'pending', 'approved')).toBe(true);

    expect(await expireOverdueGates(Date.now() + 2 * MINUTE)).toBe(0);
    expect(await expireOverdueGates(Date.now() + 4 * MINUTE)).toBe(1);

    expect(await getApprovalByRequestId(id, 'sess-1', 'destructive-gate')).toBeUndefined();
    expect(gateAck(id)).toEqual({ status: 'pending', error: null });
    const edit = JSON.parse(mocks.deliver.mock.calls.at(-1)![4] as string) as { operation: string; text: string };
    expect(edit.text).toContain('Check the agent');
  });

  it('a gate whose reject was claimed but never finished still fails at its timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      mocks.deliver.mockResolvedValue('pm-1');
      const id = request(59, 'zr');
      await runDestructiveGate('Drop database', id);
      const card = await getPendingApprovalByRequestId(id);
      expect(await transitionPendingApprovalStatus(card!.approval_id, 'pending', 'rejected')).toBe(true);

      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(gateAck(id)).toEqual({ status: 'failed', error: 'Destructive gate timed out after 60 minutes.' });
      expect((await getApprovalByRequestId(id, 'sess-1', 'destructive-gate'))?.status).toBe('rejected');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stores the card its own deadline, and an Approve after it runs nothing, however recently the card was posted', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    const id = request(10, 'sd');
    await runDestructiveGate('Drop database', id);
    const card = await getPendingApprovalByRequestId(id);
    expect(Date.parse(card!.expires_at!)).toBe(Number(id.split('-')[1]) + 60 * MINUTE);
    getRawDb()
      .prepare('UPDATE pending_approvals SET expires_at = ? WHERE approval_id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), card!.approval_id);
    await resolveApprovalFromHost(card!.approval_id, 'approve', 'slack:admin-1');
    expect(gateAck(id)).not.toEqual({ status: 'delivered', error: null });
  });

  it('writes no approval once opening the mailbox has carried the answer past the deadline', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    const id = request(59, 'mb');
    await runDestructiveGate('Drop database', id);
    const card = await getPendingApprovalByRequestId(id);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      mocks.beforeMailboxWrite = () => vi.setSystemTime(Date.parse(card!.expires_at!) + 1000);
      await resolveApprovalFromHost(card!.approval_id, 'approve', 'slack:admin-1');
    } finally {
      mocks.beforeMailboxWrite = null;
      vi.useRealTimers();
    }
    expect(gateAck(id)).toEqual({ status: 'failed', error: 'Destructive gate timed out after 60 minutes.' });
  });

  it.each([
    [
      'a request from an older hook, which files no deadline, is refused with the reason',
      { deadlineAt: undefined },
      false,
    ],
    ['a request that filed its deadline is approved', {}, true],
  ])('approved before its deadline: %s', async (_what, extra, allowed) => {
    mocks.deliver.mockResolvedValue('pm-1');
    const id = request(10, 'lg');
    await runDestructiveGate('Drop database', id, undefined, undefined, extra);
    const card = await getPendingApprovalByRequestId(id);
    await resolveApprovalFromHost(card!.approval_id, 'approve', 'slack:admin-1');
    if (allowed) expect(gateAck(id)).toEqual({ status: 'delivered', error: null });
    else
      expect(gateAck(id)).toEqual({
        status: 'failed',
        error:
          'Destructive gate not approved: the request came from a gate hook older than this release, which cannot be approved safely. Nothing ran. Run the action again; it files a fresh card.',
      });
  });

  it('refuses a request whose hour ran out before the host posted it, and dates a late card from the request', async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    mocks.containerName = container(90);
    const expired = request(61, 'ff');
    await runDestructiveGate('Drop database', expired);
    expect(await getPendingApprovalByRequestId(expired)).toBeUndefined();
    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(gateAck(expired)).toEqual({
      status: 'failed',
      error: 'The approval window ran out before this request was posted.',
    });

    const late = request(50, 'gg');
    await runDestructiveGate('Drop database', late);
    expect(await getPendingApprovalByRequestId(late)).toBeDefined();
    expect(await openGateDeadlineMs('sess-1')).toBe(Number(late.split('-')[1]) + 62 * MINUTE);
  });
});

describe('who may answer a gate card posted in the work thread', () => {
  function gateAck(requestId: string): unknown {
    const inDb = openInboundDb('ag-1', 'sess-1');
    try {
      return inDb.prepare('SELECT status, error FROM delivered WHERE message_out_id = ?').get(requestId);
    } finally {
      inDb.close();
    }
  }

  async function fileGate(action: string, requestId: string): Promise<void> {
    await currentHookAction(action)!(
      {
        requestId,
        label: 'Run a one-off job',
        summary: 'Runs a job on a service.',
        command: 'render jobs create srv-x',
      },
      (await getSession('sess-1'))!,
    );
  }

  async function clickApprove(requestId: string, user: string): Promise<void> {
    const card = await getPendingApprovalByRequestId(requestId);
    expect(card).toBeDefined();
    await handleApprovalsResponse({
      questionId: card!.approval_id,
      value: 'approve',
      userId: user,
      channelType: 'slack-example-labs',
      platformId: 'slack:C123',
      threadId: 'slack:C123:1790000000.000300',
      messageId: 'pm-1',
    });
  }

  beforeEach(async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    for (const id of ['member', 'admin']) {
      await upsertUser({ id: `slack-example-labs:${id}`, kind: 'slack', display_name: id, created_at: now() });
    }
    await grantRole({
      user_id: 'slack-example-labs:admin',
      role: 'admin',
      agent_group_id: 'ag-1',
      granted_by: null,
      granted_at: now(),
    });
  });

  it('a production gate ignores a thread member without a role and runs on an admin click', async () => {
    await fileGate('request_prod_gate', 'gate-prod');

    await clickApprove('gate-prod', 'member');
    expect(gateAck('gate-prod')).toEqual({ status: 'pending', error: null });
    expect(await getPendingApprovalByRequestId('gate-prod')).toBeDefined();

    await clickApprove('gate-prod', 'admin');
    expect(gateAck('gate-prod')).toEqual({ status: 'delivered', error: null });
  });

  it('a gate that also holds dev deletes never calls its card production', async () => {
    mocks.deliver.mockResolvedValue('slack-msg-prod');
    await currentHookAction('request_prod_gate')!(
      { requestId: 'gate-dev-delete', command: 'render postgres delete dpg-example' },
      (await getSession('sess-1'))!,
    );

    const content = JSON.parse(mocks.deliver.mock.calls[0][4] as string) as { title: string; question: string };
    expect(content.question).toContain('cancels the change. Only an owner or admin of this agent can approve.');
    expect(`${content.title} ${content.question}`).not.toMatch(/production/i);
  });

  const MEMBER = 'slack-example-labs:member';
  const ADMIN = 'slack-example-labs:admin';

  async function withdrawCard(gateRequestId: string, sender: string) {
    const gate = await getApprovalByRequestId(gateRequestId, 'sess-1', 'prod-gate');
    return getApprovalByRequestId(`withdraw:${gate!.approval_id}:${sender}`, 'sess-1', 'gate-withdraw');
  }

  async function press(approvalId: string, user: string): Promise<void> {
    await handleApprovalsResponse({
      questionId: approvalId,
      value: 'approve',
      userId: user.split(':')[1],
      channelType: 'slack-example-labs',
      platformId: 'slack:C123',
      threadId: 'slack:C123:1790000000.000300',
      messageId: 'pm-1',
    });
  }

  it('a message from someone who can answer the gate leaves it open, and Approve then runs it', async () => {
    await fileGate('request_destructive_gate', 'gate-destructive');
    await offerGateWithdraw('sess-1', MEMBER);
    expect((await getPendingApprovalByRequestId('gate-destructive'))?.status).toBe('pending');
    await clickApprove('gate-destructive', 'member');
    expect(gateAck('gate-destructive')).toEqual({ status: 'delivered', error: null });

    await fileGate('request_prod_gate', 'gate-prod');
    await offerGateWithdraw('sess-1', ADMIN);
    expect((await getPendingApprovalByRequestId('gate-prod'))?.status).toBe('pending');
    await clickApprove('gate-prod', 'admin');
    expect(gateAck('gate-prod')).toEqual({ status: 'delivered', error: null });

    expect(await getPendingApprovalsByAction('gate-withdraw')).toEqual([]);
  });

  it('writes the approval before closing a Withdraw offer, so a slow close cannot outlast the waiting hook', async () => {
    await fileGate('request_prod_gate', 'gate-prod');
    await offerGateWithdraw('sess-1', MEMBER);
    expect(await getPendingApprovalsByAction('gate-withdraw')).toHaveLength(1);
    let ackWhenOfferClosed: unknown = 'offer never closed';
    mocks.deliver.mockImplementation(async (...args: unknown[]) => {
      if (String(args[4]).includes('nothing to withdraw')) ackWhenOfferClosed = gateAck('gate-prod');
      return 'pm-edit';
    });
    await clickApprove('gate-prod', 'admin');
    expect(ackWhenOfferClosed).toEqual({ status: 'delivered', error: null });
  });

  it('offers someone who cannot answer the gate one Withdraw only they can press, which ends the gate like Reject', async () => {
    await fileGate('request_prod_gate', 'gate-prod');

    await offerGateWithdraw('sess-1', MEMBER);
    await offerGateWithdraw('sess-1', MEMBER);

    const offers = await getPendingApprovalsByAction('gate-withdraw');
    expect(offers).toHaveLength(1);
    expect(offers[0].approver_user_id).toBe(MEMBER);
    await press(offers[0].approval_id, ADMIN);
    expect(gateAck('gate-prod')).toEqual({ status: 'pending', error: null });

    await press(offers[0].approval_id, MEMBER);
    expect(gateAck('gate-prod')).toEqual({ status: 'failed', error: 'Withdrawn by member.' });
    expect(await getPendingApprovalByRequestId('gate-prod')).toBeUndefined();
    expect(sessionHasActiveGates('sess-1')).toBe(false);
    const edits = mocks.deliver.mock.calls.map((c) => JSON.parse(c[4] as string) as { text?: string });
    expect(
      edits.some((e) => e.text?.includes('— withdrawn\n\nmember withdrew it before anyone answered. Nothing ran.')),
    ).toBe(true);
  });

  it.each([
    ['approved', async () => clickApprove('gate-prod', 'admin')],
    ['timed out', async () => expect(await expireOverdueGates(Date.now() + 61 * 60 * 1000)).toBe(1)],
  ])('closes the Withdraw card when its gate is %s instead', async (_how, settle) => {
    await fileGate('request_prod_gate', 'gate-prod');
    _dropGateTimersForTesting();
    await offerGateWithdraw('sess-1', MEMBER);
    expect(await getPendingApprovalsByAction('gate-withdraw')).toHaveLength(1);

    await settle();

    expect(await getPendingApprovalsByAction('gate-withdraw')).toEqual([]);
    const edits = mocks.deliver.mock.calls.map((c) => JSON.parse(c[4] as string) as { text?: string });
    expect(
      edits.some((e) => e.text?.includes('The card above is no longer waiting, so there is nothing to withdraw.')),
    ).toBe(true);
  });

  it('closes a Withdraw card whose gate was answered before the card was stored', async () => {
    await fileGate('request_prod_gate', 'gate-prod');
    const gate = await getPendingApprovalByRequestId('gate-prod');
    mocks.duringAdminCheck = () => {
      mocks.duringAdminCheck = null;
      getRawDb()
        .prepare("UPDATE pending_approvals SET status = 'approved' WHERE approval_id = ?")
        .run(gate!.approval_id);
    };

    await offerGateWithdraw('sess-1', MEMBER);

    expect(await getPendingApprovalsByAction('gate-withdraw')).toEqual([]);
  });

  it('two quick messages from one sender post one Withdraw card', async () => {
    await fileGate('request_prod_gate', 'gate-prod');
    await Promise.all([offerGateWithdraw('sess-1', MEMBER), offerGateWithdraw('sess-1', MEMBER)]);
    expect(await getPendingApprovalsByAction('gate-withdraw')).toHaveLength(1);
  });

  it('a Withdraw and an approve landing during it decide the gate once', async () => {
    await fileGate('request_prod_gate', 'gate-prod');
    await offerGateWithdraw('sess-1', MEMBER);
    const offer = await withdrawCard('gate-prod', MEMBER);
    const gate = await getPendingApprovalByRequestId('gate-prod');
    let approveResult: unknown;
    let clicked = false;
    mocks.deliver.mockImplementation(async () => {
      if (!clicked) {
        clicked = true;
        approveResult = await resolveApprovalFromHost(gate!.approval_id, 'approve', ADMIN);
      }
      return 'pm-1';
    });

    await press(offer!.approval_id, MEMBER);

    expect(gateAck('gate-prod')).toEqual({ status: 'failed', error: 'Withdrawn by member.' });
    expect(approveResult).toEqual({
      resolved: false,
      error: `Approval ${gate!.approval_id} was already answered by someone else.`,
    });
  });

  it('a Withdraw whose decision cannot be written leaves the gate to its timeout', async () => {
    const MINUTE = 60 * 1000;
    const id = `gate-${Date.now() - 59 * MINUTE}-yc`;
    await fileGate('request_prod_gate', id);
    _dropGateTimersForTesting();
    await offerGateWithdraw('sess-1', MEMBER);
    const offer = await withdrawCard(id, MEMBER);
    mocks.failedMailboxWrites = 1;

    await press(offer!.approval_id, MEMBER);
    expect((await getPendingApprovalByRequestId(id))?.status).toBe('pending');
    expect(sessionHasActiveGates('sess-1')).toBe(true);

    expect(await expireOverdueGates(Date.now() + 2 * MINUTE)).toBe(1);
    expect(gateAck(id)).toEqual({ status: 'failed', error: 'Owner-or-admin gate timed out after 60 minutes.' });
  });

  it('a destructive gate still runs on any thread member’s click', async () => {
    await fileGate('request_destructive_gate', 'gate-destructive');

    await clickApprove('gate-destructive', 'member');
    expect(gateAck('gate-destructive')).toEqual({ status: 'delivered', error: null });
  });
});

describe('a send gate after the approver already said "send"', () => {
  it('still posts the card: a send word never stands in for it', async () => {
    const thread = 'slack:C123:1790000000.000300';
    const draft = 'Numbers are in: bookings up 4% week over week.';
    await upsertUser({ id: 'slack-example-labs:admin', kind: 'slack', display_name: 'admin', created_at: now() });
    await grantRole({
      user_id: 'slack-example-labs:admin',
      role: 'admin',
      agent_group_id: 'ag-1',
      granted_by: null,
      granted_at: now(),
    });
    __resetArchiveConnectionForTest();
    for (const [id, role, text, second] of [
      ['arch-draft', 'assistant', draft, 1],
      ['arch-send', 'user', 'send', 2],
    ] as const) {
      archiveMessage(
        {
          id,
          agentGroupId: 'ag-1',
          messagingGroupId: 'mg-1',
          channelType: 'slack-example-labs',
          channelName: '#support',
          platformId: 'slack:C123',
          threadId: thread,
          role,
          senderId: role === 'user' ? 'slack-example-labs:admin' : 'ag-1',
          senderName: role === 'user' ? 'admin' : 'assistant',
          senderIsBot: role === 'user' ? false : undefined,
          text,
          sentAt: new Date(Date.UTC(2026, 0, 1, 12, 0, second)).toISOString(),
        },
        { workgroupId: null },
      );
    }
    mocks.deliver.mockResolvedValue('pm-1');

    await currentHookAction('request_send_gate')!(
      {
        requestId: 'gate-send',
        label: 'Slack post',
        summary: 'post',
        command: 'curl …',
        sendParts: [draft],
        pureSend: true,
      },
      (await getSession('sess-1'))!,
    );

    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    expect(await getPendingApprovalByRequestId('gate-send')).toBeTruthy();
    __resetArchiveConnectionForTest();
  });
});

describe('a gate filed by a session with no conversation', () => {
  const MINUTE = 60 * 1000;
  const request = (tag: string): string => `gate-${Date.now()}-${tag}`;
  const BRIEF = 'You are the work owner for topic lb-example-1.';

  function gateAck(requestId: string): unknown {
    const inDb = openInboundDb('ag-1', 'sess-bg');
    try {
      return inDb.prepare('SELECT status, error FROM delivered WHERE message_out_id = ?').get(requestId) ?? null;
    } finally {
      inDb.close();
    }
  }

  function sendsAs(userId: string | null): void {
    fs.mkdirSync(`${TEST_DIR}/groups/agent`, { recursive: true });
    fs.writeFileSync(
      `${TEST_DIR}/groups/agent/container.json`,
      JSON.stringify(userId ? { sends_as_user_id: userId } : {}),
    );
  }

  async function file(
    action: string,
    requestId: string,
    command = 'curl -d @- https://slack.com/api/chat.postMessage',
  ): Promise<void> {
    await currentHookAction(action)!(
      {
        requestId,
        label: 'Slack post',
        summary: 'The agent wants to post this to Slack as you:\n\n> Ship it Friday.',
        command,
        sendParts: ['Ship it Friday.'],
        pureSend: true,
      },
      (await getSession('sess-bg'))!,
    );
  }

  async function click(requestId: string, user: string): Promise<void> {
    const card = await getPendingApprovalByRequestId(requestId);
    expect(card).toBeDefined();
    await handleApprovalsResponse({
      questionId: card!.approval_id,
      value: 'approve',
      userId: user,
      channelType: 'discord',
      platformId: 'discord:dm-pat',
      threadId: null,
      messageId: 'pm-1',
    });
  }

  beforeEach(async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    await createSession({
      id: 'sess-bg',
      agent_group_id: 'ag-1',
      messaging_group_id: null,
      thread_id: `system:tasks:dispatch-${'b'.repeat(64)}`,
      agent_provider: null,
      status: 'active',
      container_status: 'running',
      last_active: now(),
      created_at: now(),
    });
    initSessionFolder('ag-1', 'sess-bg');
    const inDb = openInboundDb('ag-1', 'sess-bg');
    try {
      inDb
        .prepare(
          `INSERT INTO messages_in (id, seq, timestamp, status, tries, kind, content)
           VALUES ('task-1', 2, ?, 'completed', 0, 'task', ?)`,
        )
        .run(now(), JSON.stringify({ prompt: `${BRIEF}\nRead the playbook first.`, originSessionId: null }));
    } finally {
      inDb.close();
    }
    for (const [id, role] of [
      ['discord:pat', 'owner'],
      ['discord:sam', 'owner'],
      ['slack-example-labs:admin', 'admin'],
    ] as const) {
      await upsertUser({ id, kind: id.split(':')[0], display_name: id, created_at: now() });
      await grantRole({
        user_id: id,
        role,
        agent_group_id: role === 'admin' ? 'ag-1' : null,
        granted_by: null,
        granted_at: now(),
      });
    }
    await createMessagingGroup({
      id: 'mg-dm-pat',
      channel_type: 'discord',
      platform_id: 'discord:dm-pat',
      name: 'pat',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    await upsertUserDm({
      user_id: 'discord:pat',
      channel_type: 'discord',
      messaging_group_id: 'mg-dm-pat',
      resolved_at: now(),
    });
    sendsAs('discord:pat');
  });

  afterEach(() => {
    _dropGateTimersForTesting();
  });

  it("puts a post's card in the DM of the person it posts as, with the text, and no line of the task's prompt or command", async () => {
    const id = request('dm');
    await file('request_send_gate', id);

    const card = await getPendingApprovalByRequestId(id);
    expect(card).toMatchObject({ platform_id: 'discord:dm-pat', approver_user_id: 'discord:pat' });
    // The prompt's first line can be the command itself, so no line of it is copied.
    expect(card!.question).not.toContain(BRIEF);
    expect(card!.question).toContain('_Asked by a background task with no conversation_');
    expect(card!.question).toContain('Ship it Friday.');
    expect(card!.question).not.toContain('curl');
    expect(card!.question).not.toContain('Read the playbook first.');
    expect(gateAck(id)).toEqual({ status: 'pending', error: null });
  });

  it("runs on that person's click and on no other owner's or admin's", async () => {
    const id = request('who');
    await file('request_send_gate', id);

    await click(id, 'discord:sam');
    await click(id, 'slack-example-labs:admin');
    expect(gateAck(id)).toEqual({ status: 'pending', error: null });

    await click(id, 'discord:pat');
    expect(gateAck(id)).toEqual({ status: 'delivered', error: null });
  });

  it('holds the session awake until the card can no longer be answered, then times it out', async () => {
    const id = request('wait');
    await file('request_send_gate', id);
    const deadline = await openGateDeadlineMs('sess-bg');
    expect(deadline).toBeGreaterThan(Date.now() + 59 * MINUTE);

    _dropGateTimersForTesting();
    expect(await expireOverdueGates(Date.now() + 61 * MINUTE)).toBe(1);
    expect(gateAck(id)).toEqual({ status: 'failed', error: 'Send gate timed out after 60 minutes.' });
    expect(await openGateDeadlineMs('sess-bg')).toBeNull();
  });

  it.each([
    ['nobody is configured', null],
    ['the configured person holds no role here', 'discord:stranger'],
  ])('refuses a post when %s, saying nobody is watching', async (_label, sender) => {
    if (sender === 'discord:stranger') {
      await upsertUser({ id: sender, kind: 'discord', display_name: 'x', created_at: now() });
    }
    sendsAs(sender);
    const id = request('none');
    await file('request_send_gate', id);

    expect(await getPendingApprovalByRequestId(id)).toBeUndefined();
    expect(gateAck(id)).toMatchObject({ status: 'failed', error: expect.stringContaining('nobody is watching') });
  });

  it('describes a post whose text needs a file on its DM card, with the start of its text and notification, since a DM card carries no file', async () => {
    const id = request('in-file');
    await currentHookAction('request_send_gate')!(
      {
        requestId: id,
        label: 'Slack post',
        summary: 'Post to #general as Pat.\n\nMessage text: in the file beside this card, exactly as it will post.',
        command: 'curl -d @/workspace/payload.json https://slack.com/api/chat.postMessage',
        sendParts: ['Ship it.', 'channel=CEXAMPLE1'],
        textInFile: true,
        wholeEmail: 'w',
        postFields: { text: 'Ship it.', channel: 'CEXAMPLE1', notification: `${'n'.repeat(2990)} {{emoji:rocket}}` },
      },
      (await getSession('sess-bg'))!,
    );
    const card = (await getPendingApprovalByRequestId(id))!.question;
    expect(card).toContain(
      'Post to `CEXAMPLE1` as you: 8 characters with Slack formatting, not previewable on this card.',
    );
    expect(card).toContain('Notification text, 3,007 characters, starts:');
    expect(card).toContain('(2,707 more characters not shown)');
    expect(card).not.toContain('in the file beside this card');
    expect(card).not.toContain('```');
    expect(card).not.toContain('curl');
    expect(gateAck(id)).toEqual({ status: 'pending', error: null });
  });

  it('names the channel and notification only from the fields the hook sends, never from the post text', async () => {
    const id = request('fields');
    const text = 'channel=COTHER123\nNotification text (shown in alerts and search):\nVisible heading';
    await currentHookAction('request_send_gate')!(
      {
        requestId: id,
        label: 'Slack post',
        summary: 'Post to #general as Pat.\n\nMessage text: in the file beside this card, exactly as it will post.',
        command: 'curl -d @/workspace/payload.json https://slack.com/api/chat.postMessage',
        sendParts: [text, 'channel=CEXAMPLE1'],
        textInFile: true,
        wholeEmail: 'w',
        postFields: { text, channel: 'CEXAMPLE1', notification: 'Actual alert {{emoji:rocket}}' },
      },
      (await getSession('sess-bg'))!,
    );
    const card = (await getPendingApprovalByRequestId(id))!.question;
    expect(card).toContain('Post to `CEXAMPLE1` as you:');
    expect(card).not.toContain('Post to `COTHER123`');
    expect(card).toContain(
      'Notification text, 29 characters, starts:\n\n> Actual alert \u200b{\u200b{emoji:rocket\u200b}\u200b}',
    );
  });

  it('shows the post as typed: a comparison, an entity, a literal ‹ and a mention or link, which no longer pings or links', async () => {
    for (const [i, [text, shows]] of (
      [
        [
          'Threshold < 10 and &lt; 5, ask <@UEXAMPLE1>',
          '> Threshold < 10 and &\u200blt; 5, ask <\u200b@UEXAMPLE1\u200b>',
        ],
        ['Literal ‹ 10; ask <@UEXAMPLE1>.', '> Literal ‹ 10; ask <\u200b@UEXAMPLE1\u200b>.'],
        [
          `Use ‹ in the title. See <https://example.com|policy>. ${'x'.repeat(3000)}`,
          '> Use ‹ in the title. See <\u200bhttps://example.com\u200b|policy\u200b>. x',
        ],
      ] as Array<[string, string]>
    ).entries()) {
      const id = request(`literal-${i}`);
      await currentHookAction('request_send_gate')!(
        {
          requestId: id,
          label: 'Slack post',
          summary: 'Post to #general as Pat.',
          command: 'curl -d @/workspace/payload.json https://slack.com/api/chat.postMessage',
          sendParts: [text],
          textInFile: true,
          wholeEmail: 'w',
          postFields: { text, channel: 'CEXAMPLE1' },
        },
        (await getSession('sess-bg'))!,
      );
      const card = (await getPendingApprovalByRequestId(id))!.question;
      expect([i, card.includes(shows), card.includes('stands for'), card.includes('Each ‹')]).toEqual([
        i,
        true,
        false,
        false,
      ]);
    }
  });

  it('describes a post whose whole summary does not fit a DM card, clipping a long notification and saying so, never refusing it', async () => {
    const id = request('long-notification');
    await currentHookAction('request_send_gate')!(
      {
        requestId: id,
        label: 'Slack post',
        summary: 'Post to #general as Pat:\n\nShip it.',
        command: 'curl -d @/workspace/payload.json https://slack.com/api/chat.postMessage',
        sendParts: ['Ship it.', 'channel=CEXAMPLE1'],
        fullSummary: `Post to #general as Pat:\n\nShip it.\n\nNotification text:\n${'n'.repeat(3000)}`,
        wholeEmail: 'w',
        postFields: { text: 'Ship it.', channel: 'CEXAMPLE1', notification: 'n'.repeat(3000) },
      },
      (await getSession('sess-bg'))!,
    );
    const card = (await getPendingApprovalByRequestId(id))!.question;
    expect(card).toContain(`> ${'n'.repeat(300)}\n\n(2,700 more characters not shown)`);
    expect(card).not.toContain('n'.repeat(301));
    expect(gateAck(id)).toEqual({ status: 'pending', error: null });
  });

  it('describes a post too long to show in full on a DM card, saying how much it leaves out, rather than refuse it', async () => {
    const id = request('long');
    await currentHookAction('request_send_gate')!(
      {
        requestId: id,
        label: 'Slack post',
        summary: `The agent wants to post this to Slack as you:\n\n> ${'y'.repeat(2000)}`,
        command: 'curl -d @/workspace/draft.json https://slack.com/api/chat.postMessage',
        sendParts: ['y'.repeat(2000)],
        postFields: { text: 'y'.repeat(2000) },
        pureSend: true,
      },
      (await getSession('sess-bg'))!,
    );

    const card = (await getPendingApprovalByRequestId(id))!.question;
    expect(card).toContain(`> ${'y'.repeat(300)}\n\n(1,700 more characters not shown)`);
    expect(gateAck(id)).toEqual({ status: 'pending', error: null });
  });

  it('shows a post once on a DM card when its summary already holds the whole text', async () => {
    const id = request('once');
    await currentHookAction('request_send_gate')!(
      {
        requestId: id,
        label: 'Slack post',
        summary: 'Post to #general as Pat:\n\n```\nShip it Friday.\n```',
        command: 'curl -d @- https://slack.com/api/chat.postMessage',
        sendParts: ['Ship it Friday.'],
        postFields: { text: 'Ship it Friday.' },
      },
      (await getSession('sess-bg'))!,
    );
    const card = await getPendingApprovalByRequestId(id);
    expect(card!.question).not.toContain('Text, exactly as it will post:');
    expect(card!.question.split('Ship it Friday.')).toHaveLength(2);
  });

  it('refuses a post whose text the hook could not read, since the card could not show it', async () => {
    const id = request('unread');
    await currentHookAction('request_send_gate')!(
      {
        requestId: id,
        label: 'Email',
        summary: 'Email to a client.',
        command: 'gws gmail send --body "$(cat draft.txt)"',
      },
      (await getSession('sess-bg'))!,
    );

    expect(await getPendingApprovalByRequestId(id)).toBeUndefined();
    expect(gateAck(id)).toMatchObject({ status: 'failed', error: expect.stringContaining('could not be read') });
  });

  const carried = 'w'.repeat(1000);
  const carrying = `curl -d '{"channel":"C1","text":"${carried}"}' https://slack.com/api/chat.postMessage`;
  async function fileLong(id: string, extra: Record<string, unknown> = { pureSend: true }): Promise<void> {
    await currentHookAction('request_send_gate')!(
      {
        requestId: id,
        label: 'Slack post',
        summary: `The agent wants to post this to Slack as you:\n\n> ${carried}`,
        command: carrying,
        sendParts: [carried],
        ...extra,
      },
      (await getSession('sess-bg'))!,
    );
  }

  it('a long command carrying a post that fits shows the post as the hook described it, and no command', async () => {
    const id = request('text-only');
    await fileLong(id);

    const card = await getPendingApprovalByRequestId(id);
    expect(card).toBeDefined();
    expect(card!.question).toContain(`> ${carried}`);
    expect(card!.question).not.toContain('curl');
  });

  it('shows the whole post the hook gave when its summary was cut', async () => {
    const id = request('whole');
    await fileLong(id, { summary: 'cut', fullSummary: 'The whole post: Ship it Friday, with every line.' });

    const card = await getPendingApprovalByRequestId(id);
    expect(card!.question).toContain('The whole post: Ship it Friday, with every line.');
    expect(card!.question).not.toContain('\ncut\n');
  });

  it("sizes the card to the approver's own DM platform", async () => {
    await createMessagingGroup({
      id: 'mg-dm-admin',
      channel_type: 'slack-example-labs',
      platform_id: 'slack:D1',
      instance: 'slack-example-labs',
      name: 'admin',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    await upsertUserDm({
      user_id: 'slack-example-labs:admin',
      channel_type: 'slack-example-labs',
      messaging_group_id: 'mg-dm-admin',
      resolved_at: now(),
    });
    sendsAs('slack-example-labs:admin');
    const id = request('slack-dm');
    await fileLong(id);

    const card = await getPendingApprovalByRequestId(id);
    expect(card).toMatchObject({ platform_id: 'slack:D1', approver_user_id: 'slack-example-labs:admin' });
    expect(card!.question).toContain(`> ${carried}`);
    expect(card!.question).not.toContain(carrying);
  });

  it.each(['request_destructive_gate', 'request_prod_gate', 'request_bash_gate'])(
    '%s stays refused, and tells the agent nobody is watching so it hands the step on',
    async (action) => {
      const id = request('other');
      await file(action, id, 'render services delete srv-x');

      expect(await getPendingApprovalByRequestId(id)).toBeUndefined();
      expect(mocks.deliver).not.toHaveBeenCalled();
      expect(gateAck(id)).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('Hand the step to a person'),
      });
    },
  );
});

describe('an approval names the exact request its card was rendered from', () => {
  const ADMIN = 'slack-example-labs:admin';

  function receiptOf(requestId: string): unknown {
    const inDb = openInboundDb('ag-1', 'sess-1');
    try {
      return inDb.prepare('SELECT status, gate_receipt FROM delivered WHERE message_out_id = ?').get(requestId);
    } finally {
      inDb.close();
    }
  }

  async function approve(requestId: string): Promise<void> {
    const card = await getPendingApprovalByRequestId(requestId);
    expect(card).toBeDefined();
    await handleApprovalsResponse({
      questionId: card!.approval_id,
      value: 'approve',
      userId: ADMIN,
      channelType: 'slack-example-labs',
      platformId: 'slack:C123',
      threadId: 'slack:C123:1790000000.000300',
      messageId: 'pm-1',
    });
  }

  beforeEach(async () => {
    mocks.deliver.mockResolvedValue('pm-1');
    await upsertUser({ id: ADMIN, kind: 'slack', display_name: 'admin', created_at: now() });
    await grantRole({ user_id: ADMIN, role: 'admin', agent_group_id: 'ag-1', granted_by: null, granted_at: now() });
  });

  for (const action of ['request_bash_gate', 'request_destructive_gate', 'request_prod_gate', 'request_send_gate']) {
    it(`${action}: the approval carries the receipt of the request the card showed`, async () => {
      const requestId = `gate-receipt-${action}`;
      const content = {
        action,
        requestId,
        label: 'Post the release note',
        summary: 'Posts the note.',
        sendParts: ['The note.'],
        command: "printf '%s' note | tee out.txt",
        ...(action === 'request_bash_gate' || action === 'request_send_gate' ? { pureSend: true } : {}),
        deadlineAt: Number.MAX_SAFE_INTEGER,
      };
      await currentHookAction(action)!(content, (await getSession('sess-1'))!);
      await approve(requestId);

      const expected = 'gate-v1:' + createHash('sha256').update(JSON.stringify(content)).digest('hex');
      expect(receiptOf(requestId)).toEqual({ status: 'delivered', gate_receipt: expected });
    });
  }

  it('a change to any field the card renders changes the receipt', () => {
    const base = {
      action: 'request_bash_gate',
      requestId: 'gate-1',
      label: 'L',
      summary: 'S',
      command: 'C',
      sendParts: ['P'],
      fullSummary: 'F',
      wholeEmail: 'W',
    };
    const variants: Record<string, unknown>[] = [
      { ...base, wholeEmail: 'W2' },
      { ...base, label: 'L2' },
      { ...base, summary: 'S2' },
      { ...base, command: 'C2' },
      { ...base, sendParts: ['P2'] },
      { ...base, fullSummary: 'F2' },
      { ...base, pureSend: true },
      { ...base, requestId: 'gate-2' },
    ];
    const receipts = new Set([gateReceipt(base), ...variants.map((v) => gateReceipt(v))]);
    expect(receipts.size).toBe(variants.length + 1);
  });

  it('matches the container hook on a fixed vector', () => {
    // The same vector and hex are pinned in the container's guard-contract test, against the plugin's receipt; a change on one side only fails both.
    expect(
      gateReceipt({
        action: 'request_bash_gate',
        requestId: 'gate-1700000000000-vector',
        label: 'Post to #general: "Hi 😀"',
        summary: '*To:* #general\n> line "two" \\ back \ud800',
        sendParts: ['Hi 😀\n'],
        pureSend: true,
        command: "printf '%s' 'Hi 😀' | tee out.txt",
      }),
    ).toBe('gate-v1:ab6f1696f669456151c7439d24167dec07a70e4153c9352f4acc9501416985b0');
  });

  it('the whole-email file and the receipt come from the same request', async () => {
    mocks.deliver.mockReset();
    mocks.deliver.mockResolvedValue('pm-1');
    const requestId = 'gate-receipt-whole-email';
    const content = {
      action: 'request_bash_gate',
      requestId,
      label: 'Email reply',
      summary: 'Body cut.',
      command: `printf body\n${'# a long send whose preview drops its middle\n'.repeat(80)}`,
      fullSummary: `The whole email. ${'More of it. '.repeat(300)}`,
      wholeEmail: 'The whole email, exactly as sent.',
      deadlineAt: Number.MAX_SAFE_INTEGER,
    };
    await currentHookAction('request_bash_gate')!(content, (await getSession('sess-1'))!);
    const files = mocks.deliver.mock.calls[0][5] as Array<{ data: Buffer }>;
    expect(files.map((f) => f.data.toString('utf8'))).toEqual([content.wholeEmail]);

    await approve(requestId);
    expect(receiptOf(requestId)).toEqual({ status: 'delivered', gate_receipt: gateReceipt(content) });
    expect(gateReceipt(content)).not.toBe(gateReceipt({ ...content, wholeEmail: 'Something else.' }));
  });

  it('a card posted before receipts existed approves with no receipt, which a current hook refuses', async () => {
    const requestId = 'gate-pre-receipt';
    await currentHookAction('request_destructive_gate')!(
      { requestId, label: 'Drop', summary: 'Drops.', command: 'drop' },
      (await getSession('sess-1'))!,
    );
    const card = await getPendingApprovalByRequestId(requestId);
    const payload = JSON.parse(card!.payload) as Record<string, unknown>;
    delete payload.receipt;
    getRawDb()
      .prepare('UPDATE pending_approvals SET payload = ? WHERE approval_id = ?')
      .run(JSON.stringify(payload), card!.approval_id);

    await approve(requestId);
    expect(receiptOf(requestId)).toEqual({ status: 'delivered', gate_receipt: null });
  });

  it('a reject clears any receipt', async () => {
    const requestId = 'gate-receipt-reject';
    await currentHookAction('request_destructive_gate')!(
      { requestId, label: 'Drop', summary: 'Drops.', command: 'drop' },
      (await getSession('sess-1'))!,
    );
    const card = await getPendingApprovalByRequestId(requestId);
    expect(await resolveApprovalFromHost(card!.approval_id, 'reject', ADMIN)).toEqual({ resolved: true });
    expect(receiptOf(requestId)).toEqual({ status: 'failed', gate_receipt: null });
  });
});

describe('an email card outlives the hook that filed it', () => {
  const HOUR = 60 * 60 * 1000;
  const LABEL = 'Email reply to pat@example.com: "Re: Garden plan"';
  type Mail = { to?: string; body?: string; original?: string; file?: string };

  function mail({ to = 'pat@example.com', body = 'See you Friday.', original = '18f0aa11bb22cc33', file }: Mail = {}) {
    return {
      action: 'request_bash_gate',
      label: LABEL,
      summary: [
        'From: sam@example.com',
        `To: ${to}`,
        `In reply to: Gmail message \`${original}\`.`,
        ...(file ? [`Attachments: \`${file}\``] : []),
        '',
        'Message:',
        body,
      ].join('\n'),
      command: `gws gmail +reply --message-id ${original} --body '${body}'${file ? ` -a ${file}` : ''}`,
      pureSend: true,
    };
  }

  let filed = 0;
  async function file(content: Record<string, unknown> = mail(), sessionId = 'sess-1', waitMs = HOUR): Promise<string> {
    const requestId = `gate-${Date.now()}-m${++filed}`;
    const action = content.action as string;
    await getDeliveryAction(action)!(
      { requestId, ...content, waitMs, deadlineAt: Date.now() + waitMs },
      (await getSession(sessionId))!,
    );
    return requestId;
  }

  function inbound<T>(sql: string, param: string[] = [], sessionId = 'sess-1'): T[] {
    const inDb = openInboundDb('ag-1', sessionId);
    try {
      return inDb.prepare(sql).all(...param) as T[];
    } finally {
      inDb.close();
    }
  }
  const status = (requestId: string, sessionId?: string) =>
    inbound<{ status: string }>('SELECT status FROM delivered WHERE message_out_id = ?', [requestId], sessionId)[0]
      ?.status;
  const receipt = (requestId: string) =>
    inbound<{ gate_receipt: string }>('SELECT gate_receipt FROM delivered WHERE message_out_id = ?', [requestId])[0]
      .gate_receipt;
  const told = () =>
    inbound<{ content: string }>("SELECT content FROM messages_in WHERE kind = 'chat' ORDER BY seq").map(
      (row) => (JSON.parse(row.content) as { text: string }).text,
    );
  const posts = () =>
    mocks.deliver.mock.calls.map(
      (c) => JSON.parse(c[4] as string) as { type?: string; operation?: string; question?: string; text?: string },
    );
  const cards = () => posts().filter((p) => p.type === 'ask_question');
  const edits = () => posts().filter((p) => p.operation === 'edit');

  async function answer(decision: 'approve' | 'reject'): Promise<void> {
    const open = (await getPendingApprovalsByAction('bash-gate')).filter((p) => p.status === 'pending');
    expect(open).toHaveLength(1);
    await resolveApprovalFromHost(open[0].approval_id, decision, 'slack:admin-1');
  }

  async function heard(messages: number): Promise<void> {
    while (told().length < messages) await new Promise((resolve) => setImmediate(resolve));
  }

  async function hookGivesUp(): Promise<void> {
    _dropGateTimersForTesting();
    vi.setSystemTime(Date.now() + HOUR + 1000);
    await expireOverdueGates();
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    mocks.deliver.mockResolvedValue('pm-1');
  });

  afterEach(() => {
    _dropGateTimersForTesting();
    vi.useRealTimers();
  });

  it('a yes after the hook gave up lets the same command through once, with no second card', async () => {
    const first = await file();
    await vi.advanceTimersByTimeAsync(HOUR + 1000);
    // The timer's own writes use the real filesystem, which fake timers do not wait for.
    await heard(1);
    expect(status(first)).toBe('failed');
    expect(told()).toEqual([
      expect.stringMatching(
        /^Nobody has answered your email card yet \(Email reply to pat@example\.com: "Re: Garden plan"\)\. The card stays open until .+ Don't send this email another way and don't ask again: you will get a message when it is answered\. You can end your turn\.$/,
      ),
    ]);

    await answer('approve');
    expect(told()).toHaveLength(2);
    expect(told()[1]).toContain('Run exactly the same command again before');
    expect(told()[1]).toContain(mail().command);
    expect(edits().at(-1)!.text).toMatch(/✅ Approved.* The agent can send it once, within 24 hours\.$/);

    const content = mail();
    const second = await file(content);
    expect(status(second)).toBe('delivered');
    expect(receipt(second)).toBe(
      gateReceipt({ requestId: second, ...content, waitMs: HOUR, deadlineAt: Date.now() + HOUR }),
    );
    expect(cards()).toHaveLength(1);

    const third = await file();
    expect(status(third)).toBe('pending');
    expect(cards()).toHaveLength(2);
  });

  it.each<[string, Mail]>([
    ['one character of the text', { body: 'See you friday.' }],
    ['a recipient', { to: 'pat@example.com, lee@example.com' }],
    ['the message it answers', { original: '18f0aa11bb22cc34' }],
  ])('a send that differs in %s asks again and leaves the yes unused', async (_what, change) => {
    await file();
    await hookGivesUp();
    await answer('approve');

    expect(status(await file(mail(change)))).toBe('pending');
    expect(cards()).toHaveLength(2);
    expect(status(await file())).toBe('delivered');
  });

  it('survives a host restart before the hook gives up, before the yes and before the send', async () => {
    const first = await file();
    _dropGateTimersForTesting();
    vi.setSystemTime(Date.now() + HOUR + 1000);
    await expireOverdueGates();
    await expireOverdueGates();
    expect(status(first)).toBe('failed');
    expect(told()).toHaveLength(1);

    await answer('approve');
    _dropGateTimersForTesting();
    await expireOverdueGates();
    expect(told()).toHaveLength(2);
    expect(status(await file())).toBe('delivered');
    expect(cards()).toHaveLength(1);
  });

  it('finishes a yes that a stopped host claimed but never applied', async () => {
    await file();
    await hookGivesUp();
    const [card] = await getPendingApprovalsByAction('bash-gate');
    await transitionPendingApprovalStatus(card.approval_id, 'pending', 'approved');

    await expireOverdueGates();
    await expireOverdueGates();
    await expireOverdueGates();
    expect(told()).toHaveLength(2);
    expect(told()[1]).toContain('Your email was approved');
    expect(status(await file())).toBe('delivered');
  });

  it('a yes after the container stopped is kept for the next container, and its other gates leave the card open', async () => {
    mocks.containerName = `nanoclaw-v2-agent-${Date.now() - 1000}`;
    await file();
    vi.setSystemTime(Date.now() + 5 * 60 * 1000);
    mocks.containerName = `nanoclaw-v2-agent-${Date.now() - 1000}`;
    expect(await openGateDeadlineMs('sess-1')).toBeNull();
    await runDestructiveGate('Drop table', `gate-${Date.now()}-drop`);

    await answer('approve');
    expect(told()).toEqual([expect.stringContaining('Your email was approved')]);
    expect(status(await file())).toBe('delivered');
  });

  it('a no after the hook gave up tells the agent which email, and lets nothing through', async () => {
    await file();
    await hookGivesUp();
    await answer('reject');
    expect(told()[1]).toBe(`Your request to send an email (${LABEL}) was rejected by admin.`);
    expect(told()).toHaveLength(2);

    expect(status(await file())).toBe('pending');
    expect(cards()).toHaveLength(2);
  });

  it('the same email filed again while its card is open waits on that card, and one yes answers only the newer hook', async () => {
    const first = await file();
    const second = await file();
    expect(status(first)).toBe('failed');
    expect(status(second)).toBe('pending');
    await hookGivesUp();
    const third = await file();
    expect(await openGateDeadlineMs('sess-1')).toBeGreaterThan(Date.now() + HOUR);
    expect(cards()).toHaveLength(1);

    await answer('approve');
    expect([first, second, third].map((id) => status(id))).toEqual(['failed', 'failed', 'delivered']);
    expect(await getPendingApprovalsByAction('bash-gate')).toEqual([]);
    await heard(2);
    expect(told()[1]).toBe(`Bash gate approved: ${LABEL}`);
  });

  it('two hooks that guard one tool call keep a card each, so neither answer refuses the call', async () => {
    const first = await file({ ...mail(), toolUseId: 'call-1' });
    const second = await file({ ...mail(), toolUseId: 'call-1' });
    expect([status(first), status(second)]).toEqual(['pending', 'pending']);
    expect(cards()).toHaveLength(2);

    await hookGivesUp();
    await file({ ...mail(), toolUseId: 'call-2' });
    await file({ ...mail(), toolUseId: 'call-2' });
    expect(cards()).toHaveLength(2);
  });

  it('a host that stopped while posting the card posts it again when the request comes back', async () => {
    const requestId = await file();
    getRawDb().prepare('UPDATE pending_approvals SET platform_message_id = NULL').run();
    const inDb = openInboundDb('ag-1', 'sess-1');
    inDb.prepare('DELETE FROM delivered').run();
    inDb.close();
    _dropGateTimersForTesting();

    const content = { ...mail(), requestId, waitMs: HOUR, deadlineAt: Date.now() + HOUR };
    await getDeliveryAction('request_bash_gate')!(content, (await getSession('sess-1'))!);
    expect(cards()).toHaveLength(2);
    await answer('approve');
    expect(status(requestId)).toBe('delivered');
    // The note to the agent is not awaited by the click; left running, it would land in the next test's session.
    await heard(1);
  });

  it('a yes that an identical send used while it was being recorded is not announced as unsent', async () => {
    await file();
    await hookGivesUp();
    const [card] = await getPendingApprovalsByAction('bash-gate');
    await createPendingApproval({
      approval_id: 'appr-offer',
      session_id: 'sess-1',
      request_id: 'withdraw:offer',
      action: 'gate-withdraw',
      payload: JSON.stringify({ gateApprovalId: card.approval_id }),
      created_at: now(),
      title: 'Withdraw',
      options_json: '[]',
      channel_type: 'slack-example-labs',
      platform_id: 'slack:C123',
      platform_message_id: 'pm-offer',
    });
    let meanwhile = '';
    mocks.deliver.mockImplementation(async (...args: unknown[]) => {
      if (String(args[4]).includes('nothing to withdraw')) meanwhile = await file();
      return 'pm-1';
    });
    await answer('approve');
    expect(status(meanwhile)).toBe('delivered');
    expect(told()).toEqual([expect.stringContaining('Nobody has answered')]);
    expect(edits().at(-1)!.text).not.toContain('can send it once');
  });

  it('tells the agent of a yes again when the first message could not be written', async () => {
    await file();
    await hookGivesUp();
    const [card] = await getPendingApprovalsByAction('bash-gate');
    await answer('approve');
    const inDb = openInboundDb('ag-1', 'sess-1');
    inDb.prepare("DELETE FROM messages_in WHERE kind = 'chat'").run();
    inDb.close();
    getRawDb()
      .prepare(
        "UPDATE pending_approvals SET payload = json_set(payload, '$.openEmail.yes', 'given') WHERE approval_id = ?",
      )
      .run(card.approval_id);

    await expireOverdueGates();
    await expireOverdueGates();
    await expireOverdueGates();
    await expireOverdueGates();
    expect(told()).toEqual([expect.stringContaining('Your email was approved')]);
    expect(status(await file())).toBe('delivered');
  });

  it('a no reaches the hook that joined the card after the click was read', async () => {
    await file();
    const [clicked] = await getPendingApprovalsByAction('bash-gate');
    const second = await file();
    await transitionPendingApprovalStatus(clicked.approval_id, 'pending', 'rejected');
    await finalizeReject(clicked, (await getSession('sess-1'))!, 'slack:admin-1');
    expect(status(second)).toBe('failed');
  });

  it('a card nobody waits on neither keeps the container awake nor offers a Withdraw', async () => {
    await file();
    expect(await openGateDeadlineMs('sess-1')).toBeGreaterThan(Date.now());
    await hookGivesUp();
    expect(await openGateDeadlineMs('sess-1')).toBeNull();
    expect(sessionHasActiveGates('sess-1')).toBe(false);
    await upsertUser({ id: 'slack:visitor', kind: 'slack', display_name: 'visitor', created_at: now() });
    getRawDb().prepare("UPDATE pending_approvals SET approver_user_id = 'slack:admin-1'").run();
    await offerGateWithdraw('sess-1', 'slack:visitor');
    expect(await getPendingApprovalsByAction('gate-withdraw')).toEqual([]);
  });

  it('closes an unanswered card after 72 hours with one edit and one message', async () => {
    await file();
    await hookGivesUp();
    vi.setSystemTime(Date.now() + 70.9 * HOUR);
    expect(await expireOverdueGates()).toBe(0);
    vi.setSystemTime(Date.now() + 0.2 * HOUR);
    expect(await expireOverdueGates()).toBe(1);
    expect(await expireOverdueGates()).toBe(0);

    expect(edits().map((e) => e.text)).toEqual([
      expect.stringMatching(/closed\n\nNobody answered within 72 hours\. The email was not sent\.$/),
    ]);
    expect(told()).toHaveLength(2);
    expect(told()[1]).toContain('nobody answered within 72 hours, so the email was not sent');
  });

  it('a hook still waiting when the card ends hears once that it closed', async () => {
    await file();
    await hookGivesUp();
    vi.setSystemTime(Date.now() + 70.5 * HOUR);
    const last = await file();
    await vi.advanceTimersByTimeAsync(HOUR);
    await expireOverdueGates();
    while (status(last) === 'pending') await new Promise((resolve) => setImmediate(resolve));
    expect(status(last)).toBe('failed');
    expect(told()).toHaveLength(2);
    expect(told()[1]).toContain('Your email card closed');
  });

  it('a yes clicked after the 72 hours, before the sweep closes the card, sends nothing', async () => {
    await file();
    await hookGivesUp();
    vi.setSystemTime(Date.now() + 72 * HOUR);
    await answer('approve');
    expect(edits().at(-1)!.text).toContain('This was answered after the card closed, so the email was not sent.');
    expect(status(await file())).toBe('pending');
  });

  it('a yes runs out 24 hours after it was given', async () => {
    await file();
    await hookGivesUp();
    vi.setSystemTime(Date.now() + 60 * HOUR);
    await answer('approve');
    vi.setSystemTime(Date.now() + 23.9 * HOUR);
    expect(await expireOverdueGates()).toBe(0);
    vi.setSystemTime(Date.now() + 0.2 * HOUR);

    expect(status(await file())).toBe('pending');
    expect(cards()).toHaveLength(2);
    expect(await expireOverdueGates()).toBe(1);
    expect(told().at(-1)).toContain('it was not sent within 24 hours of the yes');
    expect(edits().at(-1)!.text).toContain('It was approved, but the agent did not send it within 24 hours.');
  });

  it("another session's identical email gets its own card and leaves the yes unused", async () => {
    await createSession({
      ...(await getSession('sess-1'))!,
      id: 'sess-2',
      thread_id: 'slack:C123:1790000000.000400',
    });
    initSessionFolder('ag-1', 'sess-2');
    await file();
    await hookGivesUp();
    await answer('approve');

    expect(status(await file(mail(), 'sess-2'), 'sess-2')).toBe('pending');
    expect(cards()).toHaveLength(2);
    expect(status(await file())).toBe('delivered');
  });

  it('uses the yes up before it answers, so a failed answer asks again instead of sending twice', async () => {
    await file();
    await hookGivesUp();
    await answer('approve');

    mocks.failedMailboxWrites = 1;
    await expect(file()).rejects.toThrow('SQLITE_BUSY');
    expect(status(await file())).toBe('pending');
    expect(cards()).toHaveLength(2);
  });

  it('a send that reaches the host as its hook gives up keeps the yes and posts no card', async () => {
    await file();
    await hookGivesUp();
    await answer('approve');

    expect(status(await file(mail(), 'sess-1', 2000))).toBe('failed');
    expect(cards()).toHaveLength(1);
    expect(status(await file())).toBe('delivered');
  });

  it('a word of the text that looks like the start of a file option is no file', async () => {
    await file(mail({ body: 'Bring: -apples and --attachments.' }));
    expect(cards()[0].question).toContain('no answer within 72 hours, cancels the email.');
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      'an email with a file, whose contents the request does not hold',
      mail({ file: 'send/plan.pdf' }),
      'no answer within 60 min, cancels the email. An attached file could change later, so this card closes when the agent stops waiting.',
    ],
    [
      'an email with a file only its command names',
      { ...mail(), command: `${mail().command} --attach=send/plan.pdf` },
      'An attached file could change later',
    ],
    ['a native email tool, whose request does not hold its input', { ...mail(), command: 'tool:send_email' }, '60 min'],
    ['a destructive command', { ...mail(), action: 'request_destructive_gate' }, '60 min'],
    ['a production change', { ...mail(), action: 'request_prod_gate' }, '60 min'],
    ['a post in a person’s name', { ...mail(), action: 'request_send_gate' }, '60 min'],
  ])('%s closes with its hook, and asking again posts a new card', async (_what, content, footer) => {
    const first = await file(content);
    expect(cards()[0].question).toContain(footer);
    await hookGivesUp();
    expect(status(first)).toBe('failed');
    expect(edits()).toHaveLength(1);
    expect(edits()[0].text).toContain('timed out');

    expect(status(await file(content))).toBe('pending');
    expect(cards()).toHaveLength(2);
  });
});
