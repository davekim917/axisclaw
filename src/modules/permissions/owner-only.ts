import { getKnownSlackBots } from '../../channels/slack-mentions.js';
import { ownerOnlyChannel, resolveOwnerOnlyPolicy } from '../../owner-only.js';
import { equivalentSlackUserIds } from '../../slack-user-identity.js';
import { isOwnerAsync } from './db/user-roles.js';

/**
 * A Slack bot this host runs, by namespaced id: the sender's own channel type or a same-workspace sibling's
 * (teamId-scoped by `equivalentSlackUserIds`), never a bare id that could belong to another workspace.
 */
function isOwnSlackBot(userId: string): boolean {
  const bots = getKnownSlackBots();
  return equivalentSlackUserIds(userId, bots).some((id) => {
    const sep = id.indexOf(':');
    return bots.get(id.slice(0, sep))?.userId === id.slice(sep + 1);
  });
}

/**
 * For an owner-only group in Slack, the whole admission verdict, replacing the access and sender-scope gates: the
 * owner and this install's own Slack bots are admitted, everyone else refused. Null elsewhere, where the usual gates
 * decide. No side effects, so the router can ask before any gate that cards or notifies.
 */
export async function ownerOnlyAdmission(
  userId: string | null,
  agentGroupId: string,
  channelType: string,
): Promise<'admit' | 'refuse' | null> {
  if (!ownerOnlyChannel(channelType)) return null;
  const { verdict } = await resolveOwnerOnlyPolicy(agentGroupId);
  if (verdict === 'off') return null;
  if (verdict === 'invalid' || !userId) return 'refuse';
  if (isOwnSlackBot(userId)) return 'admit';
  return (await isOwnerAsync(userId)) ? 'admit' : 'refuse';
}
