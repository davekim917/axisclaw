/**
 * `owner_only` (container.json): in Slack, only the owner and this install's own Slack agent bots reach the group,
 * and it is wired only to the owner's DM or to a room listed in `owner_only_rooms`. Other platforms are untouched.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { DATA_DIR, GROUPS_DIR } from './config.js';
import { getAgentGroup } from './db/agent-groups.js';
import { getDb, hasTable } from './db/connection.js';
import { getContainerConfig } from './db/container-configs.js';
import { log } from './log.js';
import { isChannelVariant, type MessagingGroup } from './types.js';
import { isOwnerAsync } from './modules/permissions/db/user-roles.js';

type OwnerOnlyVerdict = 'off' | 'on' | 'invalid';

export interface OwnerOnlyPolicy {
  verdict: OwnerOnlyVerdict;
  rooms: readonly string[];
}

const OFF: OwnerOnlyPolicy = { verdict: 'off', rooms: [] };
const INVALID: OwnerOnlyPolicy = { verdict: 'invalid', rooms: [] };

class OwnerOnlyWiringError extends Error {}

/** The platforms `owner_only` governs: Slack, where the owner shares workspaces with other people. */
export function ownerOnlyChannel(channelType: string): boolean {
  return channelType === 'slack' || channelType.startsWith('slack-');
}

/**
 * THE resolver. A group the store has recorded as protected stays protected until its file says `"owner_only": false`:
 * a file recreated without the key keeps it on, and a missing or unreadable file makes it `invalid`, which admits
 * nobody, spawns nothing and allows no Slack wiring. So does a non-boolean `owner_only`. A group with no stored verdict
 * and an unreadable file behaves as it always has (`off`).
 */
export async function resolveOwnerOnlyPolicy(agentGroupId: string): Promise<OwnerOnlyPolicy> {
  const group = await getAgentGroup(agentGroupId);
  if (!group) return OFF;
  const storedOn = () => storedProtected(agentGroupId);
  const file = path.join(GROUPS_DIR, group.folder, 'container.json');
  if (!pathPresent(file)) return (await storedOn()) ? refuse(agentGroupId, 'container.json is missing') : OFF;
  // Lazy: this module sits on the wiring write seam, which must not pull the config reader's import graph.
  const { OwnerOnlyConfigError, readOwnerOnlyKeys } = await import('./container-config.js');
  let flag: boolean | undefined;
  let rooms: readonly string[];
  try {
    const keys = readOwnerOnlyKeys(group.folder);
    flag = keys.owner_only;
    rooms = keys.owner_only_rooms ?? [];
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    if (err instanceof OwnerOnlyConfigError || (await storedOn())) return refuse(agentGroupId, why);
    return OFF;
  }
  await recordOwnerOnlyFlag(agentGroupId, flag);
  if (flag === true) return { verdict: 'on', rooms };
  if (flag === false) return OFF;
  return (await storedOn()) ? { verdict: 'on', rooms: [] } : OFF;
}

/** Records what a read of container.json found: true stores the protected verdict, an explicit false clears it. */
export async function recordOwnerOnlyFlag(agentGroupId: string, flag: boolean | undefined): Promise<void> {
  if (flag === true && !(await storedProtected(agentGroupId))) await storeVerdict(agentGroupId);
  if (flag === false) {
    await getDb().run(
      'UPDATE container_configs SET owner_only = 0 WHERE agent_group_id = ? AND owner_only = 1',
      agentGroupId,
    );
  }
}

async function storedProtected(agentGroupId: string): Promise<boolean> {
  try {
    return (await getContainerConfig(agentGroupId))?.owner_only === 1;
  } catch (err) {
    // A schema with no projection table has never stored a verdict; any other read failure is real.
    if (!(await hasTable(getDb(), 'container_configs'))) return false;
    throw err;
  }
}

/**
 * Whether a spawn must read container.json strictly: a protected group never boots from defaults standing in for a
 * file that is missing, malformed or a link, so a file lost while a wake waited refuses the spawn.
 */
export async function spawnReadsConfigStrictly(agentGroupId: string): Promise<boolean> {
  return storedProtected(agentGroupId);
}

export async function isOwnerOnly(agentGroupId: string): Promise<boolean> {
  return (await resolveOwnerOnlyPolicy(agentGroupId)).verdict !== 'off';
}

/** lstat, not existsSync: a dangling link or an unreadable directory is present, and fails the strict read. */
function pathPresent(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

function refuse(agentGroupId: string, why: string): OwnerOnlyPolicy {
  log.warn('owner_only: policy unreadable, the group admits nobody until container.json is fixed', {
    agentGroupId,
    why,
  });
  return INVALID;
}

async function storeVerdict(agentGroupId: string): Promise<void> {
  await getDb().run(
    `INSERT INTO container_configs (agent_group_id, owner_only, updated_at) VALUES (?, 1, ?)
       ON CONFLICT (agent_group_id) DO UPDATE SET owner_only = 1`,
    agentGroupId,
    new Date().toISOString(),
  );
}

/** Whose 1:1 DM this conversation is. Empty for a room, and for a conversation the host never saw flagged as a DM. */
export async function getUsersOfDm(messagingGroupId: string): Promise<string[]> {
  const rows = await getDb().all<{ user_id: string }>(
    'SELECT user_id FROM user_dms WHERE messaging_group_id = ?',
    messagingGroupId,
  );
  return rows.map((row) => row.user_id);
}

/**
 * Whether an owner-only group's card may show in a conversation, beside its copy in the owner's DM: an owner's own DM,
 * or a Discord channel, where membership is the access decision. A Slack room, even a listed one, can hold people who
 * are not the owner; another 1:1 conversation (the CLI's, a non-owner's DM) gets no copy and may not show a card.
 */
export async function ownerOnlyCardMayShowIn(
  mg: Pick<MessagingGroup, 'id' | 'channel_type' | 'is_group'>,
): Promise<boolean> {
  const discord = mg.channel_type === 'discord' || isChannelVariant(mg.channel_type, 'discord');
  return (mg.is_group === 1 && discord) || (await isOwnerDm(mg.id));
}

async function isOwnerDm(messagingGroupId: string): Promise<boolean> {
  for (const userId of await getUsersOfDm(messagingGroupId)) if (await isOwnerAsync(userId)) return true;
  return false;
}

/** Why this group may not be wired to (or send to) this conversation, or null when it may. */
async function ownerOnlyRoomRefusal(agentGroupId: string, messagingGroupId: string): Promise<string | null> {
  const mg = await getDb().get<{ channel_type: string }>(
    'SELECT channel_type FROM messaging_groups WHERE id = ?',
    messagingGroupId,
  );
  if (!mg || !ownerOnlyChannel(mg.channel_type)) return null;
  const policy = await resolveOwnerOnlyPolicy(agentGroupId);
  if (policy.verdict === 'off') return null;
  if (policy.verdict === 'invalid') return `agent group ${agentGroupId} has an unreadable owner_only policy`;
  if (policy.rooms.includes(messagingGroupId) || (await isOwnerDm(messagingGroupId))) return null;
  return (
    `agent group ${agentGroupId} is owner_only: messaging group ${messagingGroupId} is neither the owner's DM nor ` +
    'listed in its owner_only_rooms'
  );
}

/** Runs inside every wiring write's transaction (`assertWiringAllowed`), so the verdict is the one the row lands under. */
export async function assertOwnerOnlyWiring(messagingGroupId: string, agentGroupId: string): Promise<void> {
  const refusal = await ownerOnlyRoomRefusal(agentGroupId, messagingGroupId);
  if (refusal) throw new OwnerOnlyWiringError(`Cannot wire: ${refusal}`);
}

/**
 * A destination is a send grant. An owner-only group may send only to conversations it may be wired to, and only
 * another owner-only group may send to one: a sibling facing other people could otherwise relay their requests.
 */
export async function assertOwnerOnlyDestination(
  agentGroupId: string,
  targetType: string,
  targetId: string,
): Promise<void> {
  if (targetType === 'channel') {
    const refusal = await ownerOnlyRoomRefusal(agentGroupId, targetId);
    if (refusal) throw new OwnerOnlyWiringError(`Cannot add destination: ${refusal}`);
    return;
  }
  if ((await isOwnerOnly(targetId)) && !(await isOwnerOnly(agentGroupId))) {
    throw new OwnerOnlyWiringError(
      `Cannot add destination: agent group ${targetId} is owner_only and ${agentGroupId} is not`,
    );
  }
}

/** Every existing wiring or destination of an owner-only group that the write-time checks would refuse today. */
export async function findOwnerOnlyViolations(): Promise<string[]> {
  const groups = await getDb().all<{ id: string }>('SELECT id FROM agent_groups ORDER BY id');
  const violations: string[] = [];
  const destinations = await hasTable(getDb(), 'agent_destinations');
  for (const { id } of groups) {
    if (!(await isOwnerOnly(id))) continue;
    const wirings = await getDb().all<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM messaging_group_agents WHERE agent_group_id = ? ORDER BY messaging_group_id',
      id,
    );
    for (const w of wirings) {
      const refusal = await ownerOnlyRoomRefusal(id, w.messaging_group_id);
      if (refusal) violations.push(`wiring: ${refusal}`);
    }
    if (!destinations) continue;
    const channels = await getDb().all<{ target_id: string }>(
      "SELECT target_id FROM agent_destinations WHERE agent_group_id = ? AND target_type = 'channel' ORDER BY target_id",
      id,
    );
    for (const d of channels) {
      const refusal = await ownerOnlyRoomRefusal(id, d.target_id);
      if (refusal) violations.push(`destination: ${refusal}`);
    }
    const senders = await getDb().all<{ agent_group_id: string }>(
      "SELECT agent_group_id FROM agent_destinations WHERE target_type = 'agent' AND target_id = ? ORDER BY agent_group_id",
      id,
    );
    for (const s of senders) {
      if (!(await isOwnerOnly(s.agent_group_id))) {
        violations.push(`destination: agent group ${s.agent_group_id} may send to owner_only group ${id}`);
      }
    }
  }
  return violations;
}

/** Boot: DM the owner once per distinct set of violations. Seeds every protected group's stored verdict on the way. */
export async function reportOwnerOnlyViolations(): Promise<void> {
  const violations = await findOwnerOnlyViolations();
  if (violations.length === 0) return;
  const stamp = path.join(DATA_DIR, 'owner-only-violations.sha256');
  const digest = crypto.createHash('sha256').update(violations.join('\n')).digest('hex');
  try {
    if (fs.readFileSync(stamp, 'utf8').trim() === digest) return;
  } catch {
    /* no stamp yet */
  }
  log.warn('owner_only: existing wirings or destinations break the invariant', { violations });
  const { notifyOwner } = await import('./notify-owner.js');
  const result = await notifyOwner({
    title: 'owner_only: wirings outside your rooms',
    body:
      'These predate the owner_only check. Non-owners are still dropped there, but list each Slack room in the ' +
      "group's owner_only_rooms or remove it:\n" +
      violations.map((v) => `• ${v}`).join('\n'),
    dmOnly: true,
  });
  if (result.code === 0) {
    fs.mkdirSync(path.dirname(stamp), { recursive: true });
    fs.writeFileSync(stamp, digest + '\n');
  } else {
    log.warn('owner_only: could not DM the owner about violations', { message: result.message });
  }
}
