/**
 * The one Slack writer that posts in the owner's name: the reserved OneCLI agent holding a workgroup's posting token,
 * and the client that sends through it. The agent's `post_as_owner` and the host's own owner posts both use it.
 */
import { hasHostRelayMark } from '../../channels/slack-host-relay.js';
import { isHostOwnerRelay } from '../../db/host-owner-relays.js';
import { secretsHeldBy } from '../../onecli-secrets.js';
import { isReservedAgent, reservedTokenName } from '../../reserved-secrets.js';
import { MISSING_SCOPE, slackUserApiFor, type SlackResult, type SlackUserApi } from '../../slack-user-api.js';

/**
 * Containers get a read-only token, so this reserved agent, which no container may run as, is the only holder of one
 * that can write. A workgroup id the reserved pattern can't hold verbatim names no agent: 51 characters can't encode
 * every valid id, so any shortened form could hand one workgroup another's token.
 */
export function ownerPostAgent(workgroupId: string | null | undefined): string | null {
  const agent = `approved-run-slack-owner-${workgroupId}`;
  return workgroupId && isReservedAgent(agent) ? agent : null;
}

/**
 * The workgroup's owner-posting agent, only when the vault holds its token: a valid name alone is not an identity, and
 * an agent with no token would send unauthenticated. Throws when the vault cannot be read.
 */
export async function ownerPostingIdentity(workgroupId: string | null | undefined): Promise<string | null> {
  const agent = ownerPostAgent(workgroupId);
  if (!agent) return null;
  const held = await heldBy(agent);
  return held.some((secret) => secret.name === reservedTokenName(agent)) ? agent : null;
}

let heldBy: (agent: string) => Promise<Array<{ name: string }>> = secretsHeldBy;
export function _setOwnerSecretsHeldForTest(fn: ((agent: string) => Promise<Array<{ name: string }>>) | null): void {
  heldBy = fn ?? secretsHeldBy;
}

let apiFor: (onecliAgent: string) => Promise<SlackUserApi> = slackUserApiFor;
/**
 * The owner's client, whose edits leave a host relay alone: Slack drops a message's blocks when an edit sends text
 * alone, so an edited relay would lose its mark and read as the owner's own words.
 */
export async function ownerApiFor(onecliAgent: string): Promise<SlackUserApi> {
  const api = await apiFor(onecliAgent);
  return { ...api, updateMessage: (channel, ts, text) => updateUnlessHostRelay(onecliAgent, api, channel, ts, text) };
}

const RELAY_REFUSED: SlackResult = {
  ok: false,
  error: 'that message is a relay the host posted, which is never edited in the owner name',
  local: true,
};

async function updateUnlessHostRelay(
  onecliAgent: string,
  api: SlackUserApi,
  channel: string,
  ts: string,
  text: string,
): Promise<SlackResult> {
  let recorded: boolean;
  try {
    recorded = await isHostOwnerRelay(onecliAgent, channel, ts);
    // eslint-disable-next-line no-catch-all/no-catch-all -- an unreadable record edits nothing; the requester is told why
  } catch (err) {
    return {
      ok: false,
      error: `the host's relay record could not be read (${err instanceof Error ? err.message : String(err)})`,
      local: true,
    };
  }
  if (recorded) return RELAY_REFUSED;
  const target = await api.messageBlockIds(channel, ts);
  // A token that cannot read the conversation cannot see a mark, and every relay Slack answered for is recorded above.
  if (!target.ok && target.error === MISSING_SCOPE) return api.updateMessage(channel, ts, text);
  if (!target.ok) {
    return {
      ok: false,
      error: `the message could not be read to rule out a host relay (${target.error})`,
      local: true,
    };
  }
  if (hasHostRelayMark(target.blockIds)) return RELAY_REFUSED;
  return api.updateMessage(channel, ts, text);
}

export function _setSlackOwnerApiForTest(fn: ((onecliAgent: string) => Promise<SlackUserApi>) | null): void {
  apiFor = fn ?? slackUserApiFor;
}
