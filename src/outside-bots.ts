/**
 * Discord bots NanoClaw does not run but admits as senders (`data/outside-bots.json`, managed by `ncl outside-bots`).
 * A listed bot is treated as a person, under the name listed here: each channel's unknown-sender policy and each
 * wiring's sender scope and engage rules judge it as they judge anyone, so a gated channel needs it to be a member and a
 * public one admits it. Every other bot stays dropped at the adapter.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from './config.js';
import { writeFileAtomic } from './fs-safety.js';
import { log } from './log.js';

export interface OutsideBot {
  /** The bot's Discord user id (a snowflake), not namespaced. */
  userId: string;
  /** The sender name agents see; the name the bot gives itself is the bot's to change. */
  displayName: string;
}

const MAX_DISPLAY_NAME = 80;

export function outsideBotsPath(): string {
  return path.join(DATA_DIR, 'outside-bots.json');
}

function fail(message: string): never {
  throw new Error(`Invalid outside bots at ${outsideBotsPath()}: ${message}`);
}

export function validateOutsideBot(raw: unknown): OutsideBot {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('each bot must be an object');
  const bot = raw as Record<string, unknown>;
  for (const key of Object.keys(bot)) {
    if (key !== 'userId' && key !== 'displayName') fail(`unsupported field ${JSON.stringify(key)}`);
  }
  if (typeof bot.userId !== 'string' || !/^\d+$/.test(bot.userId)) fail('userId must be the numeric Discord user id');
  const name = typeof bot.displayName === 'string' ? bot.displayName.trim() : '';
  if (!name || name.length > MAX_DISPLAY_NAME || /[\r\n]/.test(name)) {
    fail(`displayName must be one line of 1-${MAX_DISPLAY_NAME} characters`);
  }
  return { userId: bot.userId, displayName: name };
}

function validateList(bots: unknown[]): OutsideBot[] {
  const validated = bots.map(validateOutsideBot);
  const ids = validated.map((bot) => bot.userId);
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice) fail(`${twice} is listed twice`);
  return validated;
}

/** A missing file admits no bot; a malformed one throws. */
export function readOutsideBots(): OutsideBot[] {
  let contents: string;
  try {
    contents = fs.readFileSync(outsideBotsPath(), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(contents);
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: every parse failure is rethrown as an invalid file
  } catch (error) {
    fail(`JSON parse failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('top level must be an object');
  const file = raw as Record<string, unknown>;
  if (file.version !== 1) fail('version must be 1');
  if (Object.keys(file).some((key) => key !== 'version' && key !== 'bots')) {
    fail('only version and bots are allowed at the top level');
  }
  if (!Array.isArray(file.bots)) fail('bots must be an array');
  return validateList(file.bots);
}

export function updateOutsideBots(mutate: (bots: OutsideBot[]) => OutsideBot[]): OutsideBot[] {
  const bots = validateList(mutate(readOutsideBots()));
  fs.mkdirSync(path.dirname(outsideBotsPath()), { recursive: true });
  writeFileAtomic(outsideBotsPath(), JSON.stringify({ version: 1, bots }, null, 2) + '\n');
  cache = null;
  return bots;
}

let cache: { signature: string; bots: OutsideBot[] } | null = null;

/**
 * The inbound filter's read, on every bot message: re-parsed only when the file changes. A malformed file admits no
 * bot, which drops their messages exactly as before the list existed, and logs once per file version.
 */
function currentOutsideBots(): OutsideBot[] {
  let signature: string;
  try {
    const stat = fs.statSync(outsideBotsPath());
    signature = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unreadable list admits no outside bot, and says so
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    log.error('Outside bots file unreadable; admitting no outside bot', { path: outsideBotsPath(), err: error });
    return [];
  }
  if (cache?.signature === signature) return cache.bots;
  let bots: OutsideBot[] = [];
  try {
    bots = readOutsideBots();
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an invalid list admits no outside bot, and says so
  } catch (error) {
    log.error('Outside bots file invalid; admitting no outside bot until it is fixed', {
      path: outsideBotsPath(),
      err: error instanceof Error ? error.message : String(error),
    });
  }
  cache = { signature, bots };
  return bots;
}

export function admittedOutsideBot(discordUserId: string | undefined): OutsideBot | null {
  if (!discordUserId) return null;
  return currentOutsideBots().find((bot) => bot.userId === discordUserId) ?? null;
}
