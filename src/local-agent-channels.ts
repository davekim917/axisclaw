/** Reserving a Slack channel as a workgroup's read-only local-agents status channel. */
import { getKnownSlackBots } from './channels/slack-mentions.js';
import { centralTransaction } from './db/central-lease.js';
import { getDb } from './db/connection.js';
import { workgroupExists } from './db/agent-groups.js';
import {
  approvalsChannelHolder,
  channelWiringFacts,
  deleteLocalAgentChannel,
  getLocalAgentChannel,
  getLocalAgentChannelByWorkgroup,
  insertLocalAgentChannel,
  setLocalAgentChannelLive,
  type LocalAgentChannel,
} from './db/local-agent-channels.js';
import { isReservedAgent } from './reserved-secrets.js';
import { slackUserApiFor, type SlackUserApi } from './slack-user-api.js';

const PLATFORM_ID_RE = /^slack:([CG][A-Z0-9]{6,})$/;

let apiFor: (onecliAgent: string) => Promise<Pick<SlackUserApi, 'authTest' | 'conversationInfo'>> = slackUserApiFor;
export function _setLocalAgentSlackApiForTest(
  fn: ((onecliAgent: string) => Promise<Pick<SlackUserApi, 'authTest' | 'conversationInfo'>>) | null,
): void {
  apiFor = fn ?? slackUserApiFor;
}

/** Slack teams of the Slack bots wired anywhere in the workgroup, from the running bots' identities. */
async function workgroupSlackTeams(workgroupId: string): Promise<Set<string>> {
  const rows = await getDb().all<{ channel_type: string }>(
    `SELECT DISTINCT mg.channel_type
       FROM messaging_groups mg
       JOIN messaging_group_agents mga ON mga.messaging_group_id = mg.id
       JOIN agent_groups ag ON ag.id = mga.agent_group_id
      WHERE ag.workgroup_id = ?`,
    workgroupId,
  );
  const bots = getKnownSlackBots();
  const teams = new Set<string>();
  for (const { channel_type } of rows) {
    const team = bots.get(channel_type)?.teamId;
    if (team) teams.add(team);
  }
  return teams;
}

export async function reserveLocalAgentChannel(input: {
  workgroupId: string;
  poster: string;
  platformId: string;
}): Promise<LocalAgentChannel> {
  const { workgroupId, poster, platformId } = input;
  const channelId = PLATFORM_ID_RE.exec(platformId)?.[1];
  if (!channelId) throw new Error('--channel takes a Slack channel id as slack:<channel-id>, e.g. slack:C0EXAMPLE1.');
  if (!isReservedAgent(poster)) {
    throw new Error('--poster must be a reserved OneCLI agent (approved-run-…) that holds the posting token.');
  }
  if (!(await workgroupExists(workgroupId))) throw new Error(`No workgroup: ${workgroupId}`);

  const api = await apiFor(poster);
  const auth = await api.authTest();
  if (!auth.ok || !auth.teamId)
    throw new Error(`The poster's token did not answer auth.test (${auth.error ?? 'no team'}).`);
  const teams = await workgroupSlackTeams(workgroupId);
  if (teams.size === 0) {
    throw new Error(`Workgroup ${workgroupId} has no running Slack bot wired, so the poster's team cannot be checked.`);
  }
  if (teams.size !== 1 || !teams.has(auth.teamId)) {
    throw new Error(
      `The poster is in Slack team ${auth.teamId}, not the team of workgroup ${workgroupId}'s Slack bots.`,
    );
  }
  const info = await api.conversationInfo(channelId);
  if (!info.ok || !info.conversation) {
    throw new Error(
      `The poster cannot read ${platformId} (${info.error ?? 'no channel'}): invite it to the channel first.`,
    );
  }
  if (info.conversation.id !== channelId)
    throw new Error(`Slack answered for ${info.conversation.id}, not ${channelId}.`);
  if (!info.conversation.isPrivate) throw new Error(`${platformId} is public; a local-agents channel must be private.`);
  if (info.conversation.isArchived) throw new Error(`${platformId} is archived.`);

  const row: LocalAgentChannel = {
    platform_id: platformId,
    workgroup_id: workgroupId,
    poster,
    team_id: auth.teamId,
    live: 0,
    created_at: new Date().toISOString(),
  };
  await centralTransaction(async () => {
    const holder = await getLocalAgentChannel(platformId);
    if (holder) throw new Error(`${platformId} is already reserved for workgroup ${holder.workgroup_id}.`);
    const own = await getLocalAgentChannelByWorkgroup(workgroupId);
    if (own) throw new Error(`Workgroup ${workgroupId} already has a local-agents channel, ${own.platform_id}.`);
    const approvals = await approvalsChannelHolder(platformId);
    if (approvals)
      throw new Error(`${platformId} is the approvals channel of workgroup ${approvals}; it cannot be read-only.`);
    const teamsNow = await workgroupSlackTeams(workgroupId);
    if (teamsNow.size !== 1 || !teamsNow.has(auth.teamId!)) {
      throw new Error(`Workgroup ${workgroupId}'s Slack team changed while Slack answered; run set again.`);
    }
    const facts = await channelWiringFacts(platformId);
    if (facts.wirings > 0) {
      throw new Error(`${platformId} is wired to an agent group; a channel an agent works in cannot be read-only.`);
    }
    if (facts.pendingCards > 0) {
      throw new Error(
        `${platformId} has a pending channel-registration card; resolve it before reserving the channel.`,
      );
    }
    await insertLocalAgentChannel(row);
  }, 'reserve local-agents channel');
  return row;
}

export async function setLocalAgentChannelLiveFor(workgroupId: string, live: boolean): Promise<LocalAgentChannel> {
  const row = await setLocalAgentChannelLive(workgroupId, live);
  if (!row) throw new Error(`Workgroup ${workgroupId} has no local-agents channel.`);
  return row;
}

export async function clearLocalAgentChannel(workgroupId: string): Promise<boolean> {
  return deleteLocalAgentChannel(workgroupId);
}
