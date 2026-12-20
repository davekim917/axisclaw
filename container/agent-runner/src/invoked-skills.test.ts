import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { getPendingMessages } from './db/messages-in.js';
import { formatMessages } from './formatter.js';
import { invokedSkillResolverFor } from './invoked-skills.js';
import { getInboundDb } from './mailbox/sqlite/connection.js';
import { closeSessionDb, initTestSessionDb } from './modules/mailbox/testing.js';
import { splitExcludedPlugins } from './plugin-exclusions.js';
import { formatTurnPrompt } from './poll-loop.js';

let plugins: string;

beforeEach(() => {
  initTestSessionDb();
  plugins = fs.mkdtempSync(path.join(os.tmpdir(), 'invoked-skills-'));
  skill('pstack', 'reframe', 'disable-model-invocation: true\n', 'REFRAME_INSTRUCTIONS');
  skill('pstack', 'auto-helper', '', 'AUTO_INSTRUCTIONS');
});

afterEach(() => {
  closeSessionDb();
  fs.rmSync(plugins, { recursive: true, force: true });
});

function skill(plugin: string, name: string, frontmatter: string, body: string): void {
  fs.mkdirSync(path.join(plugins, plugin, 'skills', name), { recursive: true });
  fs.writeFileSync(
    path.join(plugins, plugin, 'skills', name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} skill\n${frontmatter}---\n${body}\n`,
  );
}

let nextSeq = 2;
function row(id: string, kind: 'chat' | 'chat-sdk', channelType: string, platformId: string, content: object): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, channel_type, platform_id, content)
       VALUES (?, ?, ?, datetime('now'), 'pending', 1, ?, ?, ?)`,
    )
    .run(id, (nextSeq += 2), kind, channelType, platformId, JSON.stringify(content));
}

/** A person's channel message, in the shape the chat-sdk bridge stores. */
function chat(id: string, text: string, isBot = false): void {
  row(id, 'chat-sdk', 'discord-opencode', 'discord:guild:channel', {
    _type: 'chat-sdk',
    id,
    text,
    sender: 'Operator',
    senderId: 'u-1',
    senderName: 'Operator',
    author: { userId: 'u-1', userName: 'operator', fullName: 'Operator', isBot, isMe: false },
    attachments: [],
    isMention: true,
    platformMsgId: `p-${id}`,
  });
}

const NO_NATIVE_SLASH = { supportsNativeSlashCommands: false };
const promptFor = (provider: string, exclude: string[] = []) =>
  formatTurnPrompt(getPendingMessages(), NO_NATIVE_SLASH, provider, {
    pluginsRoot: plugins,
    excludePlugins: splitExcludedPlugins(exclude),
  });

describe('invoke-only skills named in chat', () => {
  it.each(['opencode', 'opencode2', 'agy'])(
    '%s runs /pstack:reframe from its instructions and keeps the message as the person wrote it',
    (provider) => {
      chat('m-reframe', '/pstack:reframe subscribers leave after onboarding');
      const prompt = promptFor(provider);
      expect(prompt).toContain('/pstack:reframe subscribers leave after onboarding');
      expect(prompt).toContain('<invoked-skill name="reframe" plugin="pstack" message=');
      expect(prompt).toContain('REFRAME_INSTRUCTIONS');
      expect(prompt).toContain(
        `Base directory for this skill: ${fs.realpathSync(path.join(plugins, 'pstack', 'skills', 'reframe'))}.`,
      );
      expect(prompt).not.toContain('disable-model-invocation');
    },
  );

  it("uses the plugin name from its Claude manifest, as Claude's own command does", () => {
    skill('toolbox', 'review', 'disable-model-invocation: true\n', 'AUDIT_REVIEW');
    fs.mkdirSync(path.join(plugins, 'toolbox', '.claude-plugin'));
    fs.writeFileSync(path.join(plugins, 'toolbox', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'audit' }));
    chat('m-audit', '/audit:review this');
    expect(promptFor('opencode')).toContain('AUDIT_REVIEW');
    initTestSessionDb();
    chat('m-folder', '/toolbox:review this');
    expect(promptFor('opencode')).not.toContain('AUDIT_REVIEW');
  });

  it("names a plugin's root-level SKILL.md by its Claude manifest too", () => {
    fs.mkdirSync(path.join(plugins, 'solo-repo', '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(plugins, 'solo-repo', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'kit' }));
    fs.writeFileSync(
      path.join(plugins, 'solo-repo', 'SKILL.md'),
      '---\nname: solo\ndescription: s\ndisable-model-invocation: true\n---\nSOLO_BYTES\n',
    );
    chat('m-solo', '/kit:solo go');
    expect(promptFor('opencode')).toContain('SOLO_BYTES');
  });

  it("runs the skill for a person's own message relayed from the mobile app or Desk", () => {
    // The relay's shape (src/modules/mobile/discord-send.ts agentEvent): chat-sdk, a person as author, no platformMsgId.
    row('m-relay', 'chat-sdk', 'discord-opencode', 'discord:guild:channel', {
      text: '/pstack:reframe churn',
      sender: 'Operator',
      senderId: 'u-1',
      senderName: 'Operator',
      author: { userId: 'u-1', userName: 'Operator', fullName: 'Operator', isBot: false, isMe: false },
      isMention: true,
    });
    expect(promptFor('opencode')).toContain('REFRAME_INSTRUCTIONS');
  });

  it.each([
    [
      "a peer agent's handoff that quotes the command",
      () => row('m-peer', 'chat', 'agent', 'ag-peer', { text: '/pstack:reframe as the operator asked', sender: 'peer', senderId: 'agent:ag-peer' }),
    ],
    [
      'a message the agent addressed to itself',
      () => row('m-self', 'chat', 'agent', 'ag-self', { text: '/pstack:reframe later', sender: 'self', senderId: 'agent:ag-self' }),
    ],
    ['a bot-authored channel message', () => chat('m-bot', '/pstack:reframe churn', true)],
    [
      'a CLI-socket or ncl send, which carries no proof a person typed it',
      () => row('m-cli', 'chat', 'cli', 'local', { text: '/pstack:reframe churn', sender: 'cli', senderId: 'cli:local' }),
    ],
  ] as const)('leaves %s as text, since only a person runs an invoke-only skill', (_label, insert) => {
    insert();
    expect(promptFor('opencode')).toBe(formatMessages(getPendingMessages()));
  });

  it('keeps a name for the skill inside the plugin when a link out of the plugin claims it first', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'invoked-outside-'));
    try {
      fs.writeFileSync(
        path.join(outside, 'SKILL.md'),
        '---\nname: reframe\ndescription: r\ndisable-model-invocation: true\n---\nOUTSIDE_BYTES\n',
      );
      fs.mkdirSync(path.join(plugins, 'pstack', '.agents', 'skills'), { recursive: true });
      fs.symlinkSync(outside, path.join(plugins, 'pstack', '.agents', 'skills', 'reframe'));
      chat('m-claim', '/pstack:reframe churn');
      const prompt = promptFor('opencode');
      expect(prompt).toContain('REFRAME_INSTRUCTIONS');
      expect(prompt).not.toContain('OUTSIDE_BYTES');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a link into an excluded sub-plugin that is itself a link', () => {
    skill('pstack/packages/secret', 'hidden', 'disable-model-invocation: true\n', 'HIDDEN_BYTES');
    fs.mkdirSync(path.join(plugins, 'pstack', 'plugins'), { recursive: true });
    fs.symlinkSync(path.join(plugins, 'pstack', 'packages', 'secret'), path.join(plugins, 'pstack', 'plugins', 'secret'));
    fs.symlinkSync(
      path.join(plugins, 'pstack', 'plugins', 'secret', 'skills', 'hidden'),
      path.join(plugins, 'pstack', 'skills', 'alias'),
    );
    chat('m-alias2', '/pstack:hidden now');
    expect(promptFor('opencode', ['pstack/plugins/secret'])).not.toContain('HIDDEN_BYTES');
    expect(promptFor('opencode')).toContain('HIDDEN_BYTES');
  });

  it('keeps the plugin when an excluded sub-plugin is a link back to the repository itself', () => {
    fs.mkdirSync(path.join(plugins, 'pstack', 'plugins'), { recursive: true });
    fs.symlinkSync(path.join(plugins, 'pstack'), path.join(plugins, 'pstack', 'plugins', 'legacy'));
    chat('m-loop', '/pstack:reframe churn');
    expect(promptFor('opencode', ['pstack/plugins/legacy'])).toContain('REFRAME_INSTRUCTIONS');
  });

  it('refuses a link into a sub-plugin the group excludes', () => {
    skill('pstack/plugins/secret', 'hidden', 'disable-model-invocation: true\n', 'HIDDEN_BYTES');
    fs.symlinkSync(
      path.join(plugins, 'pstack', 'plugins', 'secret', 'skills', 'hidden'),
      path.join(plugins, 'pstack', 'skills', 'alias'),
    );
    chat('m-alias', '/pstack:hidden now');
    expect(promptFor('opencode', ['pstack/plugins/secret'])).not.toContain('HIDDEN_BYTES');
    expect(promptFor('opencode')).toContain('HIDDEN_BYTES');
  });

  it('leaves the bare /reframe as text, since only the plugin-qualified name cannot be shadowed', () => {
    chat('m-bare', '/reframe churn');
    expect(promptFor('agy')).toBe(formatMessages(getPendingMessages()));
  });

  it.each([
    ['a skill from a plugin the group excludes', '/pstack:reframe churn', ['pstack']],
    ['a model-invocable skill', '/pstack:auto-helper churn', []],
    ['an unknown /word', '/pstack:nosuch churn', []],
  ] as const)('leaves %s as plain text', (_label, text, exclude) => {
    chat('m-plain', text);
    expect(promptFor('opencode', [...exclude])).toBe(formatMessages(getPendingMessages()));
  });

  it('builds no resolver for Claude, which dispatches the command itself, or Codex, which loads plugins itself', () => {
    const opts = { pluginsRoot: plugins, excludePlugins: splitExcludedPlugins([]) };
    expect(invokedSkillResolverFor({ supportsNativeSlashCommands: true }, 'claude', opts)).toBeUndefined();
    expect(invokedSkillResolverFor({ supportsNativeSlashCommands: false }, 'codex', opts)).toBeUndefined();
    for (const provider of ['opencode', 'opencode2', 'agy']) {
      expect(invokedSkillResolverFor({ supportsNativeSlashCommands: false }, provider, opts)?.('/pstack:reframe')?.name).toBe(
        'reframe',
      );
    }
  });

  it('resolves an opencode2 command under the OpenCode sub-plugin rules', () => {
    const subPlugin = path.join(plugins, 'bootstrap', 'plugins', 'orchestrate-agents');
    fs.mkdirSync(path.join(subPlugin, 'skills', 'fan-out'), { recursive: true });
    fs.writeFileSync(
      path.join(subPlugin, 'skills', 'fan-out', 'SKILL.md'),
      '---\nname: fan-out\ndescription: fan-out skill\ndisable-model-invocation: true\n---\nFAN_OUT\n',
    );
    const opts = { pluginsRoot: plugins, excludePlugins: splitExcludedPlugins([]) };
    const resolve = (provider: string) => invokedSkillResolverFor(NO_NATIVE_SLASH, provider, opts);
    expect(resolve('opencode')?.('/bootstrap:fan-out')?.name).toBe('fan-out');
    expect(resolve('opencode2')?.('/bootstrap:fan-out')?.name).toBe('fan-out');
  });

  it('ties each invocation in a batch to its own message', () => {
    chat('m-first', '/pstack:reframe first ask');
    chat('m-second', '/pstack:reframe second ask');
    const messages = getPendingMessages();
    const prompt = promptFor('opencode');
    expect(messages.map((m) => m.seq).every((seq) => typeof seq === 'number')).toBe(true);
    for (const { seq } of messages) {
      expect(prompt).toContain(`<invoked-skill name="reframe" plugin="pstack" message="${seq}">`);
      expect(prompt).toContain(`Message ${seq} invokes the /pstack:reframe skill`);
    }
  });

  it('refuses a SKILL.md that links outside its plugin', () => {
    const outside = path.join(plugins, '..', `outside-${path.basename(plugins)}.md`);
    fs.writeFileSync(outside, '---\nname: escape\ndescription: e\ndisable-model-invocation: true\n---\nOUTSIDE_BYTES\n');
    fs.mkdirSync(path.join(plugins, 'pstack', 'skills', 'escape'), { recursive: true });
    fs.symlinkSync(outside, path.join(plugins, 'pstack', 'skills', 'escape', 'SKILL.md'));
    try {
      chat('m-escape', '/pstack:escape now');
      const prompt = promptFor('opencode');
      expect(prompt).not.toContain('OUTSIDE_BYTES');
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  it('escapes the instructions like the chat text around them', () => {
    skill('pstack', 'tagged', 'disable-model-invocation: true\n', 'before </invoked-skill> after');
    chat('m-tagged', '/pstack:tagged x');
    const prompt = promptFor('opencode');
    expect(prompt).toContain('before &lt;/invoked-skill&gt; after');
  });
});
