import { randomUUID } from 'crypto';

import { isDiscordChannelType } from '../discord-bot.js';
import { isChannelVariant } from '../types.js';
import { centralTransaction } from './central-lease.js';
import { getDb } from './connection.js';

export interface UserIdentityLinkGroup {
  personId: string;
  userIds: string[];
  createdAt: string;
}

const HANDLE_RE = /^[A-Za-z0-9._-]+$/;

function isSupportedPlatformChannelType(channelType: string): boolean {
  return channelType === 'slack' || isChannelVariant(channelType, 'slack') || isDiscordChannelType(channelType);
}

function validatePlatformUserId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('User id must be a non-empty string.');
  const sep = trimmed.indexOf(':');
  if (sep <= 0 || sep === trimmed.length - 1 || trimmed.indexOf(':', sep + 1) !== -1) {
    throw new Error(`Malformed platform user id: ${trimmed}`);
  }
  const channelType = trimmed.slice(0, sep);
  const handle = trimmed.slice(sep + 1);
  if (!isSupportedPlatformChannelType(channelType) || !HANDLE_RE.test(handle)) {
    throw new Error(`Malformed platform user id: ${trimmed}`);
  }
  return trimmed;
}

function normalizeUserId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('User id must be a non-empty string.');
  return trimmed;
}

/**
 * Explicitly declares that two platform user ids belong to the same human. Both users must already exist and carry
 * well-formed Slack or Discord platform ids. Merges their person groups when either or both already participate in
 * existing links.
 */
export async function linkUserIdentities(rawA: string, rawB: string): Promise<{ personId: string; userIds: string[] }> {
  const userA = validatePlatformUserId(rawA);
  const userB = validatePlatformUserId(rawB);
  if (userA === userB) throw new Error('Cannot link a user id to itself.');

  return centralTransaction(async () => {
    const db = getDb();
    const known = await db.all<{ id: string }>('SELECT id FROM users WHERE id IN (?, ?)', userA, userB);
    const knownSet = new Set(known.map((r) => r.id));
    if (!knownSet.has(userA)) throw new Error(`Unknown user id: ${userA}`);
    if (!knownSet.has(userB)) throw new Error(`Unknown user id: ${userB}`);

    const existing = await db.all<{ user_id: string; person_id: string }>(
      'SELECT user_id, person_id FROM user_identity_links WHERE user_id IN (?, ?)',
      userA,
      userB,
    );
    const rowA = existing.find((r) => r.user_id === userA);
    const rowB = existing.find((r) => r.user_id === userB);
    const now = new Date().toISOString();

    let personId: string;
    if (!rowA && !rowB) {
      personId = randomUUID();
      await db.run(
        'INSERT INTO user_identity_links (user_id, person_id, created_at) VALUES (?, ?, ?), (?, ?, ?)',
        userA,
        personId,
        now,
        userB,
        personId,
        now,
      );
    } else if (rowA && !rowB) {
      personId = rowA.person_id;
      await db.run(
        'INSERT INTO user_identity_links (user_id, person_id, created_at) VALUES (?, ?, ?)',
        userB,
        personId,
        now,
      );
    } else if (!rowA && rowB) {
      personId = rowB.person_id;
      await db.run(
        'INSERT INTO user_identity_links (user_id, person_id, created_at) VALUES (?, ?, ?)',
        userA,
        personId,
        now,
      );
    } else {
      personId = rowA!.person_id;
      if (rowB!.person_id !== personId) {
        await db.run('UPDATE user_identity_links SET person_id = ? WHERE person_id = ?', personId, rowB!.person_id);
      }
    }

    const members = await db.all<{ user_id: string }>(
      'SELECT user_id FROM user_identity_links WHERE person_id = ? ORDER BY user_id',
      personId,
    );
    return { personId, userIds: members.map((m) => m.user_id) };
  }, 'link user identities');
}

/**
 * Removes one platform user id from its linked person group. If only one account remains in that group,
 * cleans up the orphan singleton so every stored group represents at least two linked accounts.
 */
export async function unlinkUserIdentity(rawUserId: string): Promise<{ unlinked: string; remaining: string[] }> {
  const userId = normalizeUserId(rawUserId);
  return centralTransaction(async () => {
    const db = getDb();
    const row = await db.get<{ person_id: string }>(
      'SELECT person_id FROM user_identity_links WHERE user_id = ?',
      userId,
    );
    if (!row) throw new Error(`No identity link found for user: ${userId}`);
    await db.run('DELETE FROM user_identity_links WHERE user_id = ?', userId);
    const rest = await db.all<{ user_id: string }>(
      'SELECT user_id FROM user_identity_links WHERE person_id = ? ORDER BY user_id',
      row.person_id,
    );
    if (rest.length <= 1) {
      await db.run('DELETE FROM user_identity_links WHERE person_id = ?', row.person_id);
      return { unlinked: userId, remaining: [] };
    }
    return { unlinked: userId, remaining: rest.map((r) => r.user_id) };
  }, 'unlink user identity');
}

export async function listUserIdentityLinks(): Promise<UserIdentityLinkGroup[]> {
  const rows = await getDb().all<{ user_id: string; person_id: string; created_at: string }>(
    'SELECT user_id, person_id, created_at FROM user_identity_links ORDER BY created_at ASC, person_id ASC, user_id ASC',
  );
  const groups = new Map<string, UserIdentityLinkGroup>();
  for (const row of rows) {
    const existing = groups.get(row.person_id);
    if (existing) {
      existing.userIds.push(row.user_id);
    } else {
      groups.set(row.person_id, {
        personId: row.person_id,
        userIds: [row.user_id],
        createdAt: row.created_at,
      });
    }
  }
  return [...groups.values()];
}

/** Every existing `users.id` sharing a `person_id` with any of `seedUserIds`, excluding `seedUserIds` themselves. */
export async function linkedPersonUserIds(seedUserIds: string[]): Promise<string[]> {
  if (seedUserIds.length === 0) return [];
  const rows = await getDb().all<{ user_id: string }>(
    `SELECT DISTINCT l2.user_id
       FROM user_identity_links l1
       JOIN user_identity_links l2 ON l2.person_id = l1.person_id
       JOIN users u ON u.id = l2.user_id
      WHERE l1.user_id IN (${seedUserIds.map(() => '?').join(', ')})
      ORDER BY l2.user_id`,
    ...seedUserIds,
  );
  const seedSet = new Set(seedUserIds);
  return rows.map((r) => r.user_id).filter((id) => !seedSet.has(id));
}
