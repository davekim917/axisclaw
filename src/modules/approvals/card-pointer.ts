/**
 * A card posted into a thread is easy to miss, and a link to it can open only the channel, so the human who has to
 * answer it also gets a copy of the card in their DM, followed by where the original is. A copy that cannot be posted
 * falls back to the link alone. A card the asker can't answer goes to the workgroup's approvals channel instead, when
 * one is set, and to the DM when posting there fails. Every other person who can answer a card, a DM card included,
 * gets a copy of it too (copyToOtherAnswerers).
 */
import { deriveHumanRequesterId } from '../../caller-identity.js';
import { getChannelAdapter } from '../../channels/channel-registry.js';
import { getMessagingGroupByPlatform } from '../../db/messaging-groups.js';
import { getPendingApproval } from '../../db/sessions.js';
import { getDeliveryAdapter } from '../../delivery.js';
import { log } from '../../log.js';
import type { MessagingGroup, PendingApproval, Session } from '../../types.js';
import { equivalentSlackUserIds } from '../../slack-user-identity.js';
import { getUser } from '../permissions/db/users.js';
import { getOwners } from '../permissions/db/user-roles.js';
import { isOwnerOnly } from '../../owner-only.js';
import { resolveUserChannelType } from '../permissions/user-dm.js';
import { cardOverrun, cardTextBudget } from './card-budget.js';
import {
  cardCopies,
  closeLateCardCopy,
  recordCardCopy,
  recordOnceSettled,
  type ApprovalCardCopy,
} from './card-copies.js';
import { choiceApprovers, getChoiceHandler } from './choices.js';
import { approvalsChannelFor, sameWorkspace } from './approvals-channel.js';
import { headUnits, pickApprovalDelivery, pickApprover, type ApprovalBefore } from './primitive.js';
import { canAnswerApproval } from './response-handler.js';

export type CardPointerOutcome =
  | 'copied-requester'
  | 'copied-approver'
  | 'queued'
  | 'sent-requester'
  | 'sent-approver'
  | 'skipped-not-pending'
  | 'skipped-already-copied'
  | 'skipped-card-in-dm'
  | 'skipped-no-recipient'
  | 'failed';

const MAX_TITLE_UNITS = 150;

/**
 * Called once per posted card, so the pending_approvals row is the dedupe key. `before` is what was posted ahead of the
 * card; a copy that can be answered gets it too, or is not posted.
 */
export async function sendCardPointer(
  approvalId: string,
  session: Session,
  before?: ApprovalBefore,
): Promise<CardPointerOutcome> {
  try {
    return await pointAtCard(approvalId, session, before);
    // eslint-disable-next-line no-catch-all/no-catch-all -- fail-open is the contract: the card is already posted
  } catch (err) {
    log.warn('Card pointer DM failed', { approvalId, err });
    return 'failed';
  }
}

async function pointAtCard(
  approvalId: string,
  session: Session,
  before: ApprovalBefore | undefined,
): Promise<CardPointerOutcome> {
  const approval = await getPendingApproval(approvalId);
  if (!approval || approval.status !== 'pending' || !approval.channel_type || !approval.platform_id) {
    return 'skipped-not-pending';
  }
  if (cardCopies(approval).length > 0) return 'skipped-already-copied';
  const cardMg = await getMessagingGroupByPlatform(
    approval.channel_type,
    approval.platform_id,
    approval.instance ?? undefined,
  );
  if (cardMg?.is_group === 0) return 'skipped-card-in-dm';

  const requester = await deriveHumanRequesterId(session);
  const requesterAnswers = requester !== null && (await canAnswerApproval(approval, requester, true));
  const link = permalinkOf(approval, approval.channel_type, approval.platform_id);
  const askedBy =
    !requester || requesterAnswers || (await canAnswerApproval(approval, requester))
      ? null
      : `${(await getUser(requester))?.display_name || 'The person who asked'} asked, and can't answer this card.`;
  const original = link ?? (cardMg?.name ? `the card in ${cardMg.name}` : 'the card in the thread where it was asked');
  const where =
    link ?? (cardMg?.name ? `the card is in ${cardMg.name}.` : 'the card is in the thread where it was asked.');
  const words: DmWords = {
    note: [`This is a copy of ${original}; answering it anywhere closes it everywhere.`, askedBy]
      .filter(Boolean)
      .join('\n'),
    pointer: [`Your call is needed: ${headUnits(approval.title, MAX_TITLE_UNITS)} — ${where}`, askedBy]
      .filter(Boolean)
      .join('\n'),
  };

  const reached: string[] = [];
  try {
    return await firstCopy(approval, { requester, requesterAnswers, askedBy, link, cardMg, before, words, reached });
  } finally {
    await copyToOtherAnswerers(approvalId, reached, { before, words });
  }
}

/** The approvals channel post, or the DM copy for whoever the card is first for; `reached` gets who that DM went to. */
async function firstCopy(
  approval: PendingApproval,
  ctx: {
    requester: string | null;
    requesterAnswers: boolean;
    askedBy: string | null;
    link: string | null;
    cardMg: MessagingGroup | undefined;
    before: ApprovalBefore | undefined;
    words: DmWords;
    reached: string[];
  },
): Promise<CardPointerOutcome> {
  const { requester, requesterAnswers, askedBy, link, cardMg, before, words } = ctx;
  const approvalId = approval.approval_id;
  const adapter = getDeliveryAdapter();
  const answerers = requesterAnswers && requester ? [requester] : await answerersOf(approval);
  if (!requesterAnswers && answerers.length > 0 && adapter) {
    const queue = await approvalsChannelFor(approval.agent_group_id, approval.channel_type!);
    const answersThere = (bot: string) =>
      answerers.some((a) => equivalentSlackUserIds(a).some((id) => id.startsWith(`${bot}:`)));
    if (queue && queue.platformId !== approval.platform_id && answersThere(queue.channelType)) {
      const from = link ?? (cardMg?.name ? `the thread in ${cardMg.name}` : 'the thread where it was asked');
      const send = (content: Record<string, unknown>, files?: ApprovalBefore['files']) =>
        adapter.deliver(
          queue.channelType,
          queue.platformId,
          null,
          'chat-sdk',
          JSON.stringify(content),
          files,
          queue.channelType,
        );
      const question = [approval.question, `From ${from}.`, askedBy].filter(Boolean).join('\n\n');
      const at = { channel_type: queue.channelType, platform_id: queue.platformId, instance: queue.channelType };
      if (await postCopy(approval, at, send, { question, queue: true, before })) {
        log.info('Card posted to the approvals channel', { approvalId });
        return 'queued';
      }
      log.warn('Approvals channel post failed; sending the DM copy instead', { approvalId });
    }
  }

  const target = await pickApprovalDelivery(answerers, approval.channel_type!, {
    instance: approval.instance ?? undefined,
  });
  if (!target || target.messagingGroup.platform_id === approval.platform_id) {
    log.info('Card pointer DM not sent: no reachable DM for anyone who can answer the card', {
      approvalId,
      requesterAnswers,
    });
    return 'skipped-no-recipient';
  }
  if (!adapter) {
    log.warn('Card pointer DM not sent: delivery adapter unavailable', { approvalId });
    return 'failed';
  }
  ctx.reached.push(target.userId);
  const recipient = requesterAnswers ? 'requester' : 'approver';
  const posted = await copyIntoDm(approval, target.messagingGroup, before, words);
  log.info(posted === 'copied' ? 'Card copy DM sent' : 'Card pointer DM sent', { approvalId, recipient });
  if (posted === 'copied') return requesterAnswers ? 'copied-requester' : 'copied-approver';
  return requesterAnswers ? 'sent-requester' : 'sent-approver';
}

/** What goes with a DM copy: a note after it, and the text sent instead when the copy cannot be posted. */
interface DmWords {
  note?: string;
  pointer?: string;
}

/** Posts the card into one DM, then its note, or the pointer alone when the copy cannot be posted. */
async function copyIntoDm(
  approval: PendingApproval,
  dm: MessagingGroup,
  before: ApprovalBefore | undefined,
  words: DmWords,
): Promise<'copied' | 'sent' | 'none'> {
  const adapter = getDeliveryAdapter();
  if (!adapter) return 'none';
  const send = (content: Record<string, unknown>, files?: ApprovalBefore['files']) =>
    adapter.deliver(
      dm.channel_type,
      dm.platform_id,
      null,
      'chat-sdk',
      JSON.stringify(content),
      files,
      dm.instance ?? dm.channel_type,
    );
  if (await postCopy(approval, { ...dm, instance: dm.instance ?? null }, send, { before })) {
    if (words.note) {
      await send({ text: words.note }).catch((err: unknown) =>
        log.warn('Card copy posted, but its note did not send', { approvalId: approval.approval_id, err }),
      );
    }
    return 'copied';
  }
  if (!words.pointer) return 'none';
  await send({ text: words.pointer });
  return 'sent';
}

/**
 * Copies the card into the DM of each other person who can answer it: one copy per person, and only in the card's own
 * Slack team. One human holds a separate, unlinked user row per platform, so a copy outside the team would reach the
 * same person again, or carry the card into another tenant; a non-Slack bot can span tenants (one Discord bot is in
 * many guilds) and its members are not known here, so a non-Slack card gets no copies. Authority is checked again just
 * before each copy, since a role can be revoked while earlier copies post.
 * `reached` already hold the card. Copies go one at a time: each is recorded by a read-modify-write of the row.
 */
export async function copyToOtherAnswerers(
  approvalId: string,
  reached: readonly string[],
  { before, words = {}, ownersOnly = false }: { before?: ApprovalBefore; words?: DmWords; ownersOnly?: boolean } = {},
): Promise<number> {
  const approval = await getPendingApproval(approvalId);
  if (!approval || approval.status !== 'pending' || !approval.channel_type || !approval.platform_id) return 0;
  const cardType = approval.channel_type;
  const done = new Set(reached.flatMap((id) => equivalentSlackUserIds(id)));
  const people: Array<{ ids: Set<string>; forms: Array<{ id: string; sameBot: boolean }> }> = [];
  const owners = ownersOnly ? new Set((await getOwners()).map((r) => r.user_id)) : null;
  for (const id of await everyAnswerer(approval)) {
    if (owners && !owners.has(id)) continue;
    const ids = equivalentSlackUserIds(id);
    if (ids.some((x) => done.has(x))) continue;
    const type = await resolveUserChannelType(id);
    if (!type || !sameWorkspace(type, cardType)) continue;
    let person = people.find((p) => ids.some((x) => p.ids.has(x)));
    if (!person) {
      person = { ids: new Set(), forms: [] };
      people.push(person);
    }
    for (const x of ids) person.ids.add(x);
    person.forms.push({ id, sameBot: type === cardType });
  }

  const taken = new Set([approval.platform_id, ...cardCopies(approval).map((c) => c.platform_id)]);
  let copied = 0;
  for (const person of people) {
    if ((await getPendingApproval(approvalId))?.status !== 'pending') break;
    const forms = [...person.forms.filter((f) => f.sameBot), ...person.forms.filter((f) => !f.sameBot)];
    for (const form of forms) {
      const reachable = form.sameBot
        ? await pickApprovalDelivery([form.id], cardType, {
            sameChannelTypeOnly: true,
            instance: approval.instance ?? undefined,
          })
        : await pickApprovalDelivery([form.id], '');
      if (!reachable) continue;
      const dm = reachable.messagingGroup;
      const live = await getPendingApproval(approvalId);
      if (live?.status !== 'pending' || !(await canAnswerApproval(live, form.id))) break;
      if (!taken.has(dm.platform_id)) {
        taken.add(dm.platform_id);
        try {
          if ((await copyIntoDm(approval, dm, before, words)) === 'copied') copied++;
          // eslint-disable-next-line no-catch-all/no-catch-all -- one person's failed DM must not keep the card from the rest
        } catch (err) {
          log.warn('Card copy to another answerer failed', { approvalId, err });
        }
      }
      break;
    }
  }
  if (copied > 0) log.info('Card copied to other answerers', { approvalId, copies: copied });
  return copied;
}

/**
 * Posts the card itself into a DM or the approvals channel and records it, so a click there counts. A copy on a
 * platform that shows less than the card's own (a Slack card in a Discord DM) is posted only when it fits there. A
 * copy that lands while an answer holds the card waits for it: it is kept if the card opens again, and closed once the
 * card is answered or gone, since the answer's edit may have missed it.
 */
async function postCopy(
  approval: PendingApproval,
  at: Pick<ApprovalCardCopy, 'channel_type' | 'platform_id' | 'instance'>,
  send: (content: Record<string, unknown>, files?: ApprovalBefore['files']) => Promise<string | undefined>,
  options: { question?: string; queue?: true; before?: ApprovalBefore } = {},
): Promise<boolean> {
  const question = options.question ?? approval.question;
  const smaller = cardTextBudget(at.channel_type) < cardTextBudget(approval.channel_type);
  if (smaller && cardOverrun(at.channel_type, approval.title, question) > 0) {
    log.info('Card copy not posted: it would not show whole there', {
      approvalId: approval.approval_id,
      channelType: at.channel_type,
    });
    return false;
  }
  if (options.before) {
    let beforeId: string | undefined;
    try {
      beforeId = await send({ text: options.before.text, requireCompleteDelivery: true }, options.before.files);
      // eslint-disable-next-line no-catch-all/no-catch-all -- without what goes before it the copy is not posted, and the pointer is sent instead
    } catch (err) {
      log.warn('What goes before a card copy failed to post', { approvalId: approval.approval_id, err });
    }
    if (!beforeId) return false;
  }
  // What goes before it can take long enough to post that the card's deadline passes: a copy then is not posted.
  if (approval.expires_at !== null && Date.parse(approval.expires_at) <= Date.now()) return false;
  let messageId: string | undefined;
  try {
    messageId = await send({
      type: 'ask_question',
      questionId: approval.approval_id,
      title: approval.title,
      question,
      options: JSON.parse(approval.options_json) as unknown,
    });
    // eslint-disable-next-line no-catch-all/no-catch-all -- a copy that fails to post falls back to the next surface
  } catch (err) {
    log.warn('Card copy failed to post', { approvalId: approval.approval_id, platformId: at.platform_id, err });
    return false;
  }
  if (!messageId) {
    log.warn('Card copy gave no message id', { approvalId: approval.approval_id, platformId: at.platform_id });
    return false;
  }
  const copy: ApprovalCardCopy = {
    channel_type: at.channel_type,
    platform_id: at.platform_id,
    instance: at.instance,
    platform_message_id: messageId,
    ...(options.queue ? { queue: true as const } : {}),
  };
  let kept = false;
  try {
    kept = (await recordCardCopy(approval.approval_id, copy)) || (await recordOnceSettled(approval.approval_id, copy));
    // eslint-disable-next-line no-catch-all/no-catch-all -- a copy that cannot be recorded is closed below, never left live
  } catch (err) {
    log.warn('Card copy could not be recorded; closing it', { approvalId: approval.approval_id, err });
  }
  if (!kept) {
    await closeLateCardCopy(
      approval.approval_id,
      copy,
      `${[approval.title, approval.question].filter(Boolean).join('\n\n')}\n\nNo longer open.`,
      'No longer open.',
    ).catch((err: unknown) => log.warn('Could not close a late card copy', { approvalId: approval.approval_id, err }));
  }
  return true;
}

/** An owner-only group's card goes to its owners whoever it names, since only an owner's answer counts there. */
async function answerersOf(approval: PendingApproval): Promise<string[]> {
  const ownerOnly = !!approval.agent_group_id && (await isOwnerOnly(approval.agent_group_id));
  const named = ownerOnly
    ? undefined
    : approval.approver_user_id
      ? [approval.approver_user_id]
      : getChoiceHandler(approval.action)
        ? choiceApprovers(approval)
        : undefined;
  const answerers: string[] = [];
  for (const userId of named ?? (await pickApprover(approval.agent_group_id))) {
    if (await canAnswerApproval(approval, userId)) answerers.push(userId);
  }
  return answerers;
}

/** Everyone whose answer counts: whoever the card names, the admin chain, and the owner, whose answer counts on most named cards too. */
async function everyAnswerer(approval: PendingApproval): Promise<string[]> {
  const named = approval.approver_user_id
    ? [approval.approver_user_id]
    : getChoiceHandler(approval.action)
      ? (choiceApprovers(approval) ?? [])
      : [];
  const answerers: string[] = [];
  for (const userId of new Set([...named, ...(await pickApprover(approval.agent_group_id))])) {
    if (await canAnswerApproval(approval, userId)) answerers.push(userId);
  }
  return answerers;
}

function permalinkOf(approval: PendingApproval, channelType: string, platformId: string): string | null {
  const adapter = getChannelAdapter(approval.instance ?? channelType);
  return approval.platform_message_id
    ? (adapter?.messagePermalink?.(platformId, approval.thread_id, approval.platform_message_id) ?? null)
    : null;
}
