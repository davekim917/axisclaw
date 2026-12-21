/**
 * Bot loop governor: two bots in one thread can answer each other forever, and every turn is a container wake.
 * Upstream's `SLACK_A2A_MAX_HOPS` idea ported standalone, WITHOUT upstream's default drop of bot-authored inbound:
 * siblings talking in ordinary channels is a feature here. Deviations: only the bots a channel names count (third-party
 * app traffic is bot-authored but never part of a loop); counters are per thread, not per room, so one runaway cannot
 * mute other threads; the default is 24, not 6, because real sibling handoffs run longer.
 * Any human message resets the thread's counter, as does a quiet spell when the channel sets one; `0` disables the
 * governor.
 */
import { readEnvFile } from '../env.js';
import { log } from '../log.js';

export const DEFAULT_MAX_BOT_HOPS = 24;

/** Re-read at most this often so a hop-limit env change applies without a restart. */
const CONFIG_TTL_MS = 30_000;

/**
 * Capped and evicted in insertion order; a wrongly evicted counter only restores ungoverned behavior for that thread.
 */
const MAX_TRACKED_THREADS = 1000;

export function parseMaxBotHops(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_BOT_HOPS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_MAX_BOT_HOPS;
}

/** The limit named by one env key, re-read at most every `CONFIG_TTL_MS`. */
export function maxBotHopsFromEnv(envKey: string): () => number {
  let cached: { at: number; maxHops: number } | null = null;
  return () => {
    const now = Date.now();
    if (cached && now - cached.at < CONFIG_TTL_MS) return cached.maxHops;
    cached = { at: now, maxHops: parseMaxBotHops(readEnvFile([envKey])[envKey]) };
    return cached.maxHops;
  };
}

interface HopInbound {
  threadId: string;
  /** Authored by a bot this channel's governor counts. */
  countsAsHop: boolean;
  /** Only a human resets the counter. */
  isHuman: boolean;
}

export interface BotHopGovernor {
  /** False ⇒ drop. Never false for a human or an uncounted bot. */
  admit(inbound: HopInbound): boolean;
  hops(threadId: string): number;
}

export interface BotHopGovernorOptions {
  /** A thread whose last counted hop is at least this old starts again from zero. */
  quietResetMs?: number;
  now?: () => number;
}

export function createBotHopGovernor(
  instanceKey: string,
  getMaxHops: () => number,
  { quietResetMs, now = Date.now }: BotHopGovernorOptions = {},
): BotHopGovernor {
  const hops = new Map<string, { count: number; at: number }>();
  /** So a runaway logs once, not per message. */
  const muted = new Set<string>();

  const forget = (threadId: string): void => {
    hops.delete(threadId);
    muted.delete(threadId);
  };

  const bump = (threadId: string, count: number): void => {
    hops.delete(threadId);
    hops.set(threadId, { count, at: now() });
    if (hops.size <= MAX_TRACKED_THREADS) return;
    const oldest = hops.keys().next();
    if (!oldest.done) forget(oldest.value);
  };

  const current = (threadId: string): number => {
    const entry = hops.get(threadId);
    if (!entry) return 0;
    if (quietResetMs !== undefined && now() - entry.at >= quietResetMs) {
      forget(threadId);
      return 0;
    }
    return entry.count;
  };

  return {
    admit(inbound: HopInbound): boolean {
      if (inbound.isHuman) {
        forget(inbound.threadId);
        return true;
      }
      // Uncounted bots are the access gate's business, not this governor's.
      if (!inbound.countsAsHop) return true;

      const maxHops = getMaxHops();
      if (maxHops === 0) return true;

      const count = current(inbound.threadId);
      if (count >= maxHops) {
        // A refused hop is still activity: a loop that never goes quiet must never earn the quiet reset. Refreshed in
        // place, so a muted thread keeps its eviction position.
        const entry = hops.get(inbound.threadId);
        if (entry) entry.at = now();
        // Warn on the transition only.
        if (!muted.has(inbound.threadId)) {
          muted.add(inbound.threadId);
          log.warn('Bot hop limit reached — dropping counted bot messages until a human speaks', {
            instanceKey,
            threadId: inbound.threadId,
            maxHops,
          });
        }
        return false;
      }
      bump(inbound.threadId, count + 1);
      return true;
    },
    hops(threadId: string): number {
      return current(threadId);
    },
  };
}
