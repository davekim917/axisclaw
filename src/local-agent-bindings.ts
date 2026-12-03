/** Binding one claimed local session to a workgroup: requested by the host, approved by the owner on a card. */
import { workgroupExists } from './db/agent-groups.js';
import { getLocalAgentBinding, insertLocalAgentBinding } from './db/local-agent-sessions.js';
import { getDeliveryAdapter } from './delivery.js';
import { postHostApprovalCard, registerHostApprovalHandler } from './modules/approvals/primitive.js';

export const LOCAL_AGENTS_BIND_ACTION = 'local_agents_bind';

const CLAIM_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const SCOPE_RE = /^workgroup:([a-z][a-z0-9-]*)(?:\/[a-z0-9][a-z0-9.-]{0,63})?$/;
/** Shown verbatim on every root, so nothing Slack would format, link or mention. */
const LABEL_RE = /^[A-Za-z0-9 .,:()/-]{1,60}$/;
const BIND_CARD_TTL_MS = 24 * 60 * 60 * 1000;

interface BindRequest {
  claimId: string;
  scope: string;
  workgroupId: string;
  label: string;
}

async function validate(req: BindRequest): Promise<void> {
  if (!CLAIM_ID_RE.test(req.claimId)) throw new Error('--claim must be the claim id the session claimed with.');
  const scopeWorkgroup = SCOPE_RE.exec(req.scope)?.[1];
  if (!scopeWorkgroup) throw new Error('--scope must be workgroup:<id>[/<project>].');
  if (scopeWorkgroup !== req.workgroupId) {
    throw new Error(`--scope names workgroup ${scopeWorkgroup}, not ${req.workgroupId}.`);
  }
  if (!(await workgroupExists(req.workgroupId))) throw new Error(`No workgroup: ${req.workgroupId}`);
  if (!LABEL_RE.test(req.label)) {
    throw new Error('--label is at most 60 characters of letters, digits, spaces and . , : ( ) / -');
  }
}

/** Posts the owner's card; the binding exists only once it is approved. */
export async function requestLocalAgentBinding(req: BindRequest): Promise<{ card: 'posted'; approver: string }> {
  await validate(req);
  const existing = await getLocalAgentBinding(req.claimId);
  if (existing) throw new Error(`Claim ${req.claimId} is already bound to ${existing.workgroup_id}; unbind it first.`);
  if (!getDeliveryAdapter()) throw new Error('No delivery adapter is running, so no approval card can be posted.');
  const posted = await postHostApprovalCard(
    {
      approvalId: `lb-${Math.random().toString(36).slice(2, 10)}`,
      action: LOCAL_AGENTS_BIND_ACTION,
      requestId: req.claimId,
      agentGroupId: null,
      title: 'Show a local session in Slack',
      question: () =>
        [
          `*Session claim:* ${req.claimId}`,
          `*Scope:* ${req.scope}`,
          `*Workgroup:* ${req.workgroupId}`,
          `*Shown as:* ${req.label}`,
          "Approving lets this session's status, milestone labels and its workgroup's PR links appear in the workgroup's local-agents channel.",
        ].join('\n'),
      options: [
        { label: 'Approve', selectedLabel: '✅ Approved', value: 'approve', style: 'primary' },
        { label: 'Reject', selectedLabel: '❌ Rejected', value: 'reject', style: 'danger' },
      ],
      payload: () => ({ ...req }),
      expiresAt: new Date(Date.now() + BIND_CARD_TTL_MS).toISOString(),
      logLabel: 'Local-agents bind',
    },
    getDeliveryAdapter,
  );
  if (!posted.posted) {
    throw new Error(
      posted.reason === 'no-approver'
        ? 'No owner or global admin is configured to approve it.'
        : posted.reason === 'no-dm'
          ? 'No owner or global admin has a reachable DM for the card.'
          : 'The approval card could not be delivered.',
    );
  }
  return { card: 'posted', approver: posted.approverUserId };
}

registerHostApprovalHandler(
  LOCAL_AGENTS_BIND_ACTION,
  async ({ payload, userId }) => {
    const req = payload as unknown as BindRequest;
    await validate(req);
    const bound = await insertLocalAgentBinding({
      claim_id: req.claimId,
      scope: req.scope,
      workgroup_id: req.workgroupId,
      label: req.label,
      approved_by: userId,
      approved_at: new Date().toISOString(),
    });
    return bound ? undefined : { declined: 'That session claim is already bound; nothing changed.' };
  },
  { clickOnly: true },
);
