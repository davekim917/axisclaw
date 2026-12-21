import { outsideBotsPath, readOutsideBots, updateOutsideBots, validateOutsideBot } from '../../outside-bots.js';
import { register } from '../registry.js';

function requiredString(raw: Record<string, unknown>, key: string): string {
  const value = raw[key] ?? raw[key.replace(/_/g, '-')];
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`--${key.replace(/_/g, '-')} is required`);
  return value.trim();
}

register({
  name: 'outside-bots-list',
  action: 'outside-bots.list',
  description: 'List the Discord bots NanoClaw does not run that are admitted as senders. OPERATOR-ONLY.',
  access: 'open',
  hostOnly: true,
  parseArgs: () => ({}),
  handler: async () => ({ path: outsideBotsPath(), bots: readOutsideBots() }),
});

register({
  name: 'outside-bots-add',
  action: 'outside-bots.add',
  description:
    'Admit a Discord bot NanoClaw does not run, or rename it. OPERATOR-ONLY: --user-id <Discord user id> ' +
    '--display-name <name>. It is treated as a person: channels and wirings admit it as they admit anyone, so a ' +
    'gated channel needs it as a member (ncl members add) and a public one admits it. Takes effect on its next ' +
    'message, no restart.',
  access: 'open',
  hostOnly: true,
  parseArgs: (raw) =>
    validateOutsideBot({ userId: requiredString(raw, 'user_id'), displayName: requiredString(raw, 'display_name') }),
  handler: async (bot) => {
    const bots = updateOutsideBots((current) => [...current.filter((b) => b.userId !== bot.userId), bot]);
    return { added: bot, path: outsideBotsPath(), bots };
  },
});

register({
  name: 'outside-bots-remove',
  action: 'outside-bots.remove',
  description:
    'Stop admitting an outside bot: its messages are dropped again from its next one. OPERATOR-ONLY: --user-id ' +
    '<Discord user id>. Its group memberships stay; remove them with ncl members remove.',
  access: 'open',
  hostOnly: true,
  parseArgs: (raw) => ({ userId: requiredString(raw, 'user_id') }),
  handler: async ({ userId }) => {
    let found = false;
    const bots = updateOutsideBots((current) =>
      current.filter((b) => {
        found ||= b.userId === userId;
        return b.userId !== userId;
      }),
    );
    if (!found) throw new Error(`no outside bot ${userId}`);
    return { removed: { userId }, path: outsideBotsPath(), bots };
  },
});
