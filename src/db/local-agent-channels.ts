/** `local_agent_channels`: the committed row is the reservation the router and the wiring guard both read. */
import { log } from '../log.js';
import { getDb } from './connection.js';

export interface LocalAgentChannel {
  platform_id: string;
  workgroup_id: string;
  poster: string;
  team_id: string;
  live: number;
  created_at: string;
  /** JSON array of Slack user ids that must be exactly the channel's members before each post; null for no check. */
  audience?: string | null;
}

/** A write that would give a reserved local-agents channel a messaging group, refused because it is reserved. */
export class ReservedChannelError extends Error {
  constructor(platformId: string) {
    super(`${platformId} is reserved as a read-only local-agents channel.`);
    this.name = 'ReservedChannelError';
  }
}

/** SQL true when the channel is reserved, for a single statement that must not write to a reserved channel. */
export const RESERVED_PLATFORM_SQL = 'EXISTS (SELECT 1 FROM local_agent_channels WHERE platform_id = @platform_id)';

let missingTableLogged = false;

/**
 * Runs a statement that reads the reservation table; with no table, `fallback` runs instead. No reservation can exist
 * without the table, and a schema fault here must not stop inbound routing on every platform. Any other error throws.
 */
export async function unlessReservationTableMissing<T>(run: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof Error) || !/no such table: local_agent_channels\b/.test(err.message)) throw err;
    if (!missingTableLogged) {
      missingTableLogged = true;
      log.error('local_agent_channels is missing: treating every channel as unreserved until it is migrated', {
        err: err.message,
      });
    }
    return fallback();
  }
}

export function isReservedLocalAgentChannel(platformId: string): Promise<boolean> {
  return unlessReservationTableMissing(
    async () =>
      (await getDb().get('SELECT 1 FROM local_agent_channels WHERE platform_id = ?', platformId)) !== undefined,
    async () => false,
  );
}

/** Whether the messaging group's channel is reserved, on any bot instance: the platform id names the channel. */
export function isReservedLocalAgentMessagingGroup(messagingGroupId: string): Promise<boolean> {
  return unlessReservationTableMissing(
    async () =>
      (await getDb().get(
        `SELECT 1 FROM local_agent_channels lac
           JOIN messaging_groups mg ON mg.platform_id = lac.platform_id
          WHERE mg.id = ?`,
        messagingGroupId,
      )) !== undefined,
    async () => false,
  );
}

export function getLocalAgentChannelByWorkgroup(workgroupId: string): Promise<LocalAgentChannel | undefined> {
  return getDb().get<LocalAgentChannel>('SELECT * FROM local_agent_channels WHERE workgroup_id = ?', workgroupId);
}

export function getLocalAgentChannel(platformId: string): Promise<LocalAgentChannel | undefined> {
  return getDb().get<LocalAgentChannel>('SELECT * FROM local_agent_channels WHERE platform_id = ?', platformId);
}

export async function insertLocalAgentChannel(row: LocalAgentChannel): Promise<void> {
  await getDb().run(
    `INSERT INTO local_agent_channels (platform_id, workgroup_id, poster, team_id, live, created_at)
       VALUES (@platform_id, @workgroup_id, @poster, @team_id, @live, @created_at)`,
    row,
  );
}

/** The updated row from the UPDATE itself, so a concurrent clear can never turn a success into an empty answer. */
export function setLocalAgentChannelLive(workgroupId: string, live: boolean): Promise<LocalAgentChannel | undefined> {
  return getDb().get<LocalAgentChannel>(
    'UPDATE local_agent_channels SET live = ? WHERE workgroup_id = ? RETURNING *',
    live ? 1 : 0,
    workgroupId,
  );
}

export async function setLocalAgentChannelAudience(workgroupId: string, userIds: string[] | null): Promise<boolean> {
  const result = await getDb().run(
    'UPDATE local_agent_channels SET audience = ? WHERE workgroup_id = ?',
    userIds ? JSON.stringify(userIds) : null,
    workgroupId,
  );
  return result.changes > 0;
}

export async function deleteLocalAgentChannel(workgroupId: string): Promise<boolean> {
  const result = await getDb().run('DELETE FROM local_agent_channels WHERE workgroup_id = ?', workgroupId);
  return result.changes > 0;
}

/** The workgroup whose approvals channel this is, if any: one channel is never both. */
export async function approvalsChannelHolder(platformId: string): Promise<string | undefined> {
  const row = await getDb().get<{ id: string }>(
    "SELECT id FROM workgroups WHERE json_extract(approvals_channel, '$.platformId') = ?",
    platformId,
  );
  return row?.id;
}

/** Wirings and pending registration cards on any messaging group for this channel, whatever its bot instance. */
export async function channelWiringFacts(platformId: string): Promise<{ wirings: number; pendingCards: number }> {
  const row = await getDb().get<{ wirings: number; pendingCards: number }>(
    `SELECT
       (SELECT COUNT(*) FROM messaging_group_agents mga
          JOIN messaging_groups mg ON mg.id = mga.messaging_group_id WHERE mg.platform_id = @p) AS wirings,
       (SELECT COUNT(*) FROM pending_channel_approvals pca
          JOIN messaging_groups mg ON mg.id = pca.messaging_group_id WHERE mg.platform_id = @p) AS pendingCards`,
    { p: platformId },
  );
  return row ?? { wirings: 0, pendingCards: 0 };
}
