import { setLocalAgentChannelAudience } from '../../db/local-agent-channels.js';
import { deleteLocalAgentBinding, resetLocalAgentThread } from '../../db/local-agent-sessions.js';
import { requestLocalAgentBinding } from '../../local-agent-bindings.js';
import { kickLocalAgentPoster, parseLocalAgentEvent, recordLocalAgentEvent } from '../../local-agent-poster.js';
import {
  clearLocalAgentChannel,
  reserveLocalAgentChannel,
  setLocalAgentChannelLiveFor,
} from '../../local-agent-channels.js';
import { registerResource } from '../crud.js';

/** The event verb's flags, named as every ncl flag is, mapped onto the event's own field names. */
const EVENT_ARG_FIELDS = new Map<string, string>([
  ['claim_id', 'claimId'],
  ['scope', 'scope'],
  ['kind', 'kind'],
  ['status', 'status'],
  ['milestone_kind', 'milestoneKind'],
  ['links', 'links'],
  ['worker', 'worker'],
]);

const workgroupArg = {
  name: 'workgroup',
  type: 'string' as const,
  description: 'Workgroup id the channel belongs to.',
  required: true,
};

registerResource({
  name: 'local-agent',
  plural: 'local-agents',
  table: 'local_agent_channels',
  description: "Read-only Slack status for local agent sessions: each workgroup's reserved channel.",
  idColumn: 'platform_id',
  columns: [],
  operations: {},
  customOperations: {
    'channel set': {
      access: 'approval',
      hostOnly: true,
      description:
        "Reserve a private Slack channel as a workgroup's read-only local-agents channel. OPERATOR-ONLY. Invite only " +
        'the poster first: the poster must be able to read the channel, and no agent bot may be in it. From then on ' +
        'nothing posted there reaches an agent, and the channel cannot be wired. Refused for a public or archived ' +
        "channel, a poster outside the workgroup's Slack team, a wired channel, or one with a pending registration card.",
      args: [
        workgroupArg,
        {
          name: 'channel',
          type: 'string',
          description: 'Slack channel as slack:<channel-id>.',
          required: true,
        },
        {
          name: 'poster',
          type: 'string',
          description: 'Reserved OneCLI agent (approved-run-…) holding the posting token.',
          required: true,
        },
      ],
      examples: [
        'ncl local-agents channel set --workgroup acme --channel slack:C0EXAMPLE1 --poster approved-run-slack-status-acme',
      ],
      handler: async (args) =>
        reserveLocalAgentChannel({
          workgroupId: args.workgroup as string,
          platformId: args.channel as string,
          poster: args.poster as string,
        }),
    },
    'channel live': {
      access: 'approval',
      hostOnly: true,
      description: "Switch a workgroup's local-agents channel out of dry-run (--off switches it back). OPERATOR-ONLY.",
      args: [workgroupArg, { name: 'off', type: 'boolean', description: 'Back to dry-run.' }],
      handler: async (args) => setLocalAgentChannelLiveFor(args.workgroup as string, args.off !== true),
    },
    'channel audience': {
      access: 'approval',
      hostOnly: true,
      description:
        "Require a workgroup's local-agents channel to have exactly these members before every post (--users " +
        'U1,U2,…), or --clear the requirement. OPERATOR-ONLY. A post is withheld, and the owner told once, while the ' +
        "channel's members differ.",
      args: [
        workgroupArg,
        { name: 'users', type: 'string', description: 'Comma-separated Slack user ids, the poster included.' },
        { name: 'clear', type: 'boolean', description: 'Remove the requirement.' },
      ],
      handler: async (args) => {
        const workgroup = args.workgroup as string;
        if (args.clear === true) {
          if (args.users !== undefined) throw new Error('--clear takes no --users.');
          if (!(await setLocalAgentChannelAudience(workgroup, null)))
            throw new Error(`Workgroup ${workgroup} has no local-agents channel.`);
          return { workgroup, audience: null };
        }
        const users = String(args.users ?? '')
          .split(',')
          .map((u) => u.trim())
          .filter(Boolean);
        if (users.length === 0 || users.some((u) => !/^[UW][A-Z0-9]{6,}$/.test(u))) {
          throw new Error('--users takes Slack user ids such as U0EXAMPLE1, comma-separated; or --clear.');
        }
        if (!(await setLocalAgentChannelAudience(workgroup, users)))
          throw new Error(`Workgroup ${workgroup} has no local-agents channel.`);
        return { workgroup, audience: users };
      },
    },
    bind: {
      access: 'approval',
      hostOnly: true,
      description:
        "Ask the owner to let one claimed local session post to its workgroup's local-agents channel. OPERATOR-ONLY. " +
        'Posts an approval card to an owner or global admin; the binding exists only once it is approved. The claim id ' +
        "comes from the session's claim record, so another session claiming the same scope later is not bound.",
      args: [
        { name: 'claim', type: 'string', description: 'The claim id the session claimed with.', required: true },
        {
          name: 'scope',
          type: 'string',
          description: 'The claimed scope, workgroup:<id>[/<project>].',
          required: true,
        },
        workgroupArg,
        { name: 'label', type: 'string', description: 'How the session is shown on its root post.', required: true },
      ],
      examples: [
        'ncl local-agents bind --claim 0f3c9a2e-claim --scope workgroup:acme/ci --workgroup acme --label "CI lane"',
      ],
      handler: async (args) =>
        requestLocalAgentBinding({
          claimId: args.claim as string,
          scope: args.scope as string,
          workgroupId: args.workgroup as string,
          label: args.label as string,
        }),
    },
    unbind: {
      access: 'approval',
      hostOnly: true,
      description: 'Stop a claimed local session from posting. OPERATOR-ONLY. What it already posted stays.',
      args: [{ name: 'claim', type: 'string', description: 'The bound claim id.', required: true }],
      handler: async (args) => ({ claim: args.claim, unbound: await deleteLocalAgentBinding(args.claim as string) }),
    },
    event: {
      access: 'open',
      hostOnly: true,
      description:
        'Record one local-session event (--stdin-json): {claim_id, scope, kind: start|status|milestone|done, status?, ' +
        'milestone_kind?, links?, worker?}; claimId and milestoneKind are taken too. Any other field is refused. An ' +
        'unbound claim records nothing. Returns at once; posting happens on the host after it.',
      args: [
        {
          name: 'claim_id',
          type: 'string',
          description: "The session's claim id.",
          required: true,
          aliases: ['claimId'],
        },
        {
          name: 'scope',
          type: 'string',
          description: 'The claimed scope, workgroup:<id>[/<project>].',
          required: true,
        },
        { name: 'kind', type: 'string', description: 'start, status, milestone or done.', required: true },
        { name: 'status', type: 'string', description: 'For a status event: working, idle or waiting.' },
        {
          name: 'milestone_kind',
          type: 'string',
          description: 'For a milestone: RESULT, QUESTION or BLOCKED.',
          aliases: ['milestoneKind'],
        },
        { name: 'links', type: 'string', multiple: true, description: 'GitHub PR or issue links, at most 10.' },
        { name: 'worker', type: 'string', description: "The worker's name, for a worker's own thread." },
      ],
      handler: async (args) => {
        const fields = Object.fromEntries(
          Object.entries(args).flatMap(([k, v]) => (EVENT_ARG_FIELDS.has(k) ? [[EVENT_ARG_FIELDS.get(k), v]] : [])),
        );
        const outcome = await recordLocalAgentEvent(parseLocalAgentEvent(fields));
        if (outcome.accepted) kickLocalAgentPoster();
        return outcome;
      },
    },
    'thread reset': {
      access: 'approval',
      hostOnly: true,
      description:
        "Release a local session's thread held after a root post Slack never answered. OPERATOR-ONLY. Check the " +
        'channel first: the next pass posts a new root, so a root that did land stays as a second one.',
      args: [{ name: 'thread', type: 'string', description: 'The thread id the owner alert names.', required: true }],
      handler: async (args) => {
        const thread = args.thread as string;
        if (!(await resetLocalAgentThread(thread))) throw new Error(`No held local-agents thread: ${thread}`);
        kickLocalAgentPoster();
        return { thread, reset: true };
      },
    },
    'channel clear': {
      access: 'approval',
      hostOnly: true,
      description:
        "Release a workgroup's local-agents channel. OPERATOR-ONLY. The channel then routes, and can be wired, like any other.",
      args: [workgroupArg],
      handler: async (args) => ({
        workgroup: args.workgroup,
        cleared: await clearLocalAgentChannel(args.workgroup as string),
      }),
    },
  },
});
