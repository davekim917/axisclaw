import { threadPermalink } from '../../thread-links.js';
import {
  applySessionSteer,
  MAX_STEER_LABEL,
  MAX_STEER_TEXT,
  STEER_DEDUPE_WINDOW_MS,
  type SteerResult,
} from '../../thread-steer.js';
import {
  briefCommandRefusal,
  briefOpenedThread,
  openThreadFor,
  wiredChannelIdNamed,
  type ThreadBrief,
} from '../../open-thread.js';
import { MAX_THREAD_NAME_CHARS } from '../../channels/adapter.js';
import { renameSessionThread } from '../../thread-title.js';
import { registerResource } from '../crud.js';

/** Discord's message limit; the brief is posted as the thread's first message. */
const MAX_BRIEF = 2000;

const OPEN_THREAD_HINT = {
  agent_not_wired_to_channel:
    'the agent is not wired to that room; `ncl wirings list --agent-group-id <id>` shows where it is',
  channel_cannot_open_threads: "that room's channel adapter cannot open threads",
  thread_create_failed: 'the platform refused the post; see the host log',
  replies_miss_thread:
    "a reply in a new thread there would not reach the thread's session (the wiring is agent-shared or has threads " +
    'off); brief the agent in the room instead',
} as const;

const STEER_REFUSAL: Record<string, (body: Record<string, unknown>) => string> = {
  session_not_found: () => 'no such session',
  empty_message: () => '--text is empty',
  message_too_long: () => `--text is over ${MAX_STEER_TEXT} characters`,
  empty_label: () => '--by is empty',
  bad_label: () => `--by must be one line of at most ${MAX_STEER_LABEL} characters`,
  session_cannot_wake: (b) => `${String(b.reason)}, so the agent would never read it`,
  command_filtered: () => 'that slash command is never forwarded to an agent',
  command_denied: (b) => `${String(b.command)} is an admin command, and relayed words have no admin behind them`,
};

function steerOutcome(result: SteerResult): Record<string, unknown> {
  if (result.status === 202) return result.body;
  const error = String(result.body.error);
  throw new Error(`Not steered: ${STEER_REFUSAL[error]?.(result.body) ?? error}.`);
}

registerResource({
  name: 'thread',
  plural: 'threads',
  table: 'sessions',
  description: 'Threads in the rooms agents are wired to.',
  idColumn: 'id',
  columns: [],
  operations: {},
  customOperations: {
    open: {
      access: 'open',
      hostOnly: true,
      description:
        'Start new work in a room: post a parent message saying who opened it, open a thread under it with the brief ' +
        "as its first message, and wake the agent on the brief in that thread's own session. The agent works it " +
        'like any thread it was asked in, and a reply in the thread continues the same session.',
      args: [
        { name: 'group', type: 'string', description: 'Agent group that will work the thread.', required: true },
        { name: 'channel', type: 'string', description: 'Room the agent is wired to, e.g. #eng.', required: true },
        {
          name: 'title',
          type: 'string',
          description: 'Short subject; names the parent post and the thread.',
          required: true,
        },
        {
          name: 'brief',
          type: 'string',
          description: `The task, posted verbatim and given to the agent (${MAX_BRIEF} characters at most).`,
          required: true,
        },
        { name: 'by', type: 'string', description: 'Who is opening it, shown on the parent post.', required: true },
      ],
      examples: [
        'ncl threads open --group ag-123 --channel "#eng" --title "Nightly export check" --brief "…" --by "Anderton for Avery"',
      ],
      handler: async (args) => {
        const group = args.group as string;
        const title = (args.title as string).trim();
        const brief = (args.brief as string).trim();
        const by = (args.by as string).trim();
        if (!title || !brief || !by) throw new Error('--title, --brief and --by must not be empty.');
        if (brief.length > MAX_BRIEF)
          throw new Error(`--brief is ${brief.length} characters; the limit is ${MAX_BRIEF}.`);

        const channel = args.channel as string;
        const refuse = (room: string, why: keyof typeof OPEN_THREAD_HINT): never => {
          throw new Error(`Could not open a thread in ${room}: ${OPEN_THREAD_HINT[why]}.`);
        };
        const channelId = await wiredChannelIdNamed(group, channel);
        if (!channelId) return refuse(channel, 'agent_not_wired_to_channel');
        const threadBrief: ThreadBrief = {
          from: by,
          via: 'ncl threads open',
          text:
            `This thread was opened for you by ${by}. The brief, verbatim:\n"""\n${brief}\n"""\n\n` +
            'If you cannot do it, say so here and name what blocks you.',
        };
        const command = await briefCommandRefusal(group, threadBrief);
        if (command) throw new Error(`--brief would run ${command}, which an opened thread's brief may not.`);

        const opened = await openThreadFor(group, channelId, `${title} — opened by ${by}`, title, brief);
        if ('error' in opened) return refuse(opened.channel, opened.error);
        const threadUrl = await threadPermalink(opened.threadId).catch(() => null);
        let sessionId: string;
        try {
          sessionId = (
            await briefOpenedThread({
              agentGroupId: group,
              messagingGroupId: opened.messagingGroupId,
              threadId: opened.threadId,
              brief: threadBrief,
            })
          ).id;
        } catch (err) {
          throw new Error(
            `Opened ${threadUrl ?? opened.threadId}, but the agent was not given the brief ` +
              `(${err instanceof Error ? err.message : String(err)}). Reply in the thread to start it.`,
            { cause: err },
          );
        }
        return { threadId: opened.threadId, threadUrl, sessionId };
      },
      formatHuman: (data) => {
        const { threadId, threadUrl } = data as { threadId: string; threadUrl: string | null };
        return `Opened ${threadUrl ?? threadId}; the agent is working the brief there.`;
      },
    },
    steer: {
      access: 'open',
      hostOnly: true,
      description:
        "Relay words into a thread an agent is already working: written as its session's next message under your " +
        '--by label, the agent woken, and the words echoed into the thread signed with the same label: in the ' +
        "owner's Slack name where the workgroup can post as the owner (no approval card; that copy never reaches an " +
        "agent as the owner's message), else as the thread's bot. The message " +
        "carries no person's identity: the agent sees a relay, so anything privileged it leads to waits for an " +
        'approver, and admin commands are refused. Runs only for a live session, and never creates one. The same ' +
        `words, label and session in the same fixed ${STEER_DEDUPE_WINDOW_MS / 60_000}-minute window (aligned to the clock, ` +
        'not to the first send) are one message, so a retry inside it is not delivered twice; a retry that crosses ' +
        'a window boundary can land twice. A refusal means nothing was sent. Any other error, a lost ' +
        'connection included, leaves the outcome unknown: read the thread before sending again.',
      args: [
        {
          name: 'session',
          type: 'string',
          description:
            "Session to steer (a thread's session id). A retry names the same session, so it is never re-aimed.",
          required: true,
        },
        {
          name: 'text',
          type: 'string',
          description: `What to say (${MAX_STEER_TEXT} characters at most). -m/-e/-f flags apply as in chat.`,
          required: true,
        },
        {
          name: 'by',
          type: 'string',
          description: `Who is relaying, shown on the message and the echo (one line, ${MAX_STEER_LABEL} characters at most).`,
          required: true,
        },
      ],
      examples: ['ncl threads steer --session sess-123 --by "Relay for Alice" --text "Ship the fix; Alice agreed."'],
      handler: async (args) => {
        for (const flag of ['group', 'agent_group_id', 'id'] as const) {
          if (args[flag] !== undefined) {
            throw new Error(`--${flag.replace(/_/g, '-')} is not accepted: --session is the whole target.`);
          }
        }
        const sessionId = args.session as string;
        let result: SteerResult;
        try {
          result = await applySessionSteer(sessionId, { text: args.text as string, by: args.by as string });
        } catch (err) {
          throw new Error(
            `Outcome unknown for ${sessionId}: ${err instanceof Error ? err.message : String(err)}. ` +
              `Read the thread before sending it again.`,
            { cause: err },
          );
        }
        return steerOutcome(result);
      },
      formatHuman: (data) => {
        const { session_id, echo_status, already_sent } = data as {
          session_id: string;
          echo_status?: string;
          already_sent?: boolean;
        };
        return already_sent
          ? `Already sent to ${session_id} in the last few minutes; not sent again.`
          : `Steered ${session_id}; echo: ${echo_status}.`;
      },
    },
    rename: {
      access: 'open',
      groupScopeVerb: true,
      description:
        'Run this when someone asks to rename this thread, typed or on a call. It names the thread you are in and takes ' +
        'no thread argument. The name stays: the automatic titles leave it alone from then on. Where threads have names ' +
        'it renames the real thread; elsewhere it changes the title in the app list only, and says so. If the platform ' +
        'refuses, the thread keeps its name and the error says why, so tell the person.',
      args: [
        {
          name: 'title',
          type: 'string',
          description: `The new name (${MAX_THREAD_NAME_CHARS} characters at most).`,
          required: true,
        },
      ],
      examples: ['ncl threads rename --title "Nightly export review"'],
      handler: async (args, ctx) => {
        if (ctx.caller !== 'agent') throw new Error('Only an agent session can rename its thread.');
        if (args.id !== undefined) throw new Error('This renames the thread you are in; it takes no thread argument.');
        return renameSessionThread(ctx.sessionId, args.title as string);
      },
      formatHuman: (data) => {
        const { title, appOnly } = data as { title: string; appOnly: boolean };
        return appOnly
          ? `Set the title to "${title}" in the app list only. Threads here have no name of their own to change.`
          : `Renamed this thread to "${title}".`;
      },
    },
  },
});
