import { getDb } from '../../db/connection.js';
import { linkedPersonUserIds } from '../../db/user-identity-links.js';
import { equivalentSlackUserIds } from '../../slack-user-identity.js';
import { rawUserId, userPlatform } from '../voice-call/group/place.js';

/** A raw Slack id means nothing in another workspace, so only a bot of the person's own one can vouch for them. */
export const inOwnWorkspace = (userId: string, channelType: string) =>
  userPlatform(userId) !== 'slack' || equivalentSlackUserIds(userId).includes(`${channelType}:${rawUserId(userId)}`);

/** The text after the first colon, as `rawUserId` reads it: this decides who someone is, so it never goes by a pattern. */
const RAW_ID_SQL = `SELECT id FROM users WHERE substr(id, instr(id, ':') + 1) = ?`;

/**
 * Every id the host holds for the person behind this one, which is theirs first: each bot records people under its
 * own channel type. Slack ids are scoped to a workspace, so those go by registered teamId; a Discord id is global.
 */
export async function identitiesOf(userId: string): Promise<string[]> {
  const candidates =
    userPlatform(userId) === 'discord'
      ? (await getDb().all<{ id: string }>(RAW_ID_SQL, rawUserId(userId)))
          .map(({ id }) => id)
          .filter((id) => userPlatform(id) === 'discord')
      : equivalentSlackUserIds(userId);
  const siblings = candidates.filter((id) => id !== userId);
  if (siblings.length === 0) return [userId];
  const known = await getDb().all<{ id: string }>(
    `SELECT id FROM users WHERE id IN (${siblings.map(() => '?').join(', ')})`,
    ...siblings,
  );
  return [userId, ...known.map(({ id }) => id)];
}

/**
 * Fixpoint closure over same-workspace sibling-bot aliases (`identitiesOf`) and explicit `user_identity_links`:
 * whichever account in the linked component is paired, every reachable account is discovered identically. Returns
 * `pairedId` first followed by one representative per distinct alias group (so distinct linked accounts on the same
 * platform, e.g. two Discord accounts, stay separate while sibling-bot aliases for one Slack user collapse).
 */
export async function linkedAccountsOf(pairedId: string): Promise<string[]> {
  const visited = new Set<string>();
  const frontier: string[] = [pairedId];
  const representatives: string[] = [];
  const coveredAliasGroups = new Set<string>();

  while (frontier.length > 0) {
    const batch = frontier.splice(0);
    const newlyExpanded: string[] = [];
    for (const id of batch) {
      if (visited.has(id)) continue;
      const aliases = await identitiesOf(id);
      if (!coveredAliasGroups.has(id)) {
        representatives.push(id);
        for (const alias of aliases) coveredAliasGroups.add(alias);
      }
      for (const alias of aliases) {
        if (!visited.has(alias)) {
          visited.add(alias);
          newlyExpanded.push(alias);
        }
      }
    }
    if (newlyExpanded.length === 0) break;
    for (const nextId of await linkedPersonUserIds(newlyExpanded)) {
      if (!visited.has(nextId)) frontier.push(nextId);
    }
  }
  return representatives;
}

/** Union of all same-workspace sibling ids across `pairedId` and its explicitly linked accounts. */
export async function allLinkedIdentitiesOf(pairedId: string): Promise<string[]> {
  const accounts = await linkedAccountsOf(pairedId);
  const seen = new Set<string>();
  for (const account of accounts) {
    for (const id of await identitiesOf(account)) seen.add(id);
  }
  return [...seen];
}
