import { AsyncLocalStorage } from 'node:async_hooks';
import { Database } from 'bun:sqlite';
import { readFileSync, unlinkSync } from 'node:fs';

import { approvedRunHint } from '../../approved-run-hint.js';
import { guardManagedGitCommandOrThrow } from '../../managed-git-guard.js';
import { subprocessProxy } from '../opencode-subprocess-proxy.js';
import {
  captureReply,
  captureAuxiliary,
  type AuxiliaryRequest,
  type PendingRequest,
  type Storage,
} from '../opencode2-auxiliary.js';
import { openCode2Database } from '../opencode2-host.js';
import { RUNNER_ID } from '../opencode2-plugins.js';
import {
  requireGatewayKey,
  shapeHttpRequest,
  shapeRequest,
  type HttpRequest,
  type RequestContext,
} from './requests.js';

type Json = Record<string, unknown>;
type Hook<T> = (event: T) => void | Promise<void>;
type ToolResult = { output?: unknown; content?: string | readonly unknown[] };
type After = { status: 'completed'; result: ToolResult } | { status: 'error'; error: { message: string } };
type Server = { type: string; environment?: Record<string, string> };
type SignInMethod = { type: string };

type Tool = {
  execute(
    input: unknown,
    context: { messageID: string; sessionID: string; codemode?: boolean },
  ): Promise<ToolResult & { metadata?: Json }>;
};
type Launch = { parent: string; step: string; wake?: string; child?: string; prompt?: string; ambiguous?: boolean };

interface Context {
  storage: Storage;
  tool: {
    transform(fn: (editor: { update(name: string, fn: (tool: Tool) => void): void }) => void): Promise<unknown>;
    hook(name: 'execute.before', fn: Hook<{ tool: string; input: unknown }>): Promise<unknown>;
    hook(name: 'execute.after', fn: Hook<After>): Promise<unknown>;
  };
  session: {
    hook(name: 'experimental.model.resolve', fn: Hook<{ sessionID: string }>): Promise<unknown>;
    hook(name: 'prompt', fn: Hook<{ sessionID: string; messageID: string; metadata?: Json }>): Promise<unknown>;
    hook(name: 'context' | 'compaction' | 'generate' | 'title', fn: Hook<RequestContext>): Promise<unknown>;
    hook(name: 'http.response', fn: Hook<HttpRequest & AuxiliaryRequest & { response: Response }>): Promise<unknown>;
    hook(name: 'http.request', fn: Hook<HttpRequest & AuxiliaryRequest>): Promise<unknown>;
  };
  shell: { hook(name: 'create.before', fn: Hook<{ env: Record<string, string | undefined> }>): Promise<unknown> };
  mcp: {
    transform(
      fn: Hook<{
        list(): readonly [string, Server][];
        update(name: string, fn: (entry: Server) => void): void;
      }>,
    ): Promise<unknown>;
  };
  integration: {
    transform(
      fn: Hook<{
        list(): readonly { id: string }[];
        method: {
          list(id: string): readonly SignInMethod[];
          remove(id: string, method: SignInMethod): void;
        };
      }>,
    ): Promise<unknown>;
  };
}

// Location reload re-evaluates the module after the one-shot file is gone. Each lease owns one server process.
const key = Symbol.for('nanoclaw.opencode2.instructions');
const lease = process as NodeJS.Process & { [key]?: string };

function takeInstructions(): string {
  const file = process.env.NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE;
  if (file !== undefined) {
    delete process.env.NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE;
    delete lease[key];
    const text = file ? readFileSync(file, 'utf8') : '';
    if (file) unlinkSync(file);
    lease[key] = text;
  }
  const text = lease[key];
  if (text === undefined) throw new Error('Missing OpenCode 2 instruction handoff');
  return text;
}

function addHint(event: After): void {
  try {
    if (event.status === 'error') {
      const hint = approvedRunHint(event.error.message);
      if (hint) event.error.message += `\n\n${hint}`;
      return;
    }
    const { output, content } = event.result;
    const hint = approvedRunHint([content, output]);
    if (!hint) return;
    const prior = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    const parts = prior?.length
      ? prior
      : output === undefined
        ? []
        : [{ type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output) }];
    event.result = { ...event.result, content: [...parts, { type: 'text', text: hint }] };
  } catch (error) {
    // Unlike a before-hook denial, rejecting an after hook can abort a completed step.
    console.warn('OpenCode 2 approved-run feedback failed', error);
  }
}

// OpenCode deletes the job on delivery. Its notification ID survives as the parent's synthetic message ID.
function notification(parent: string, child: string, prompt: string) {
  if (!parent) return;
  try {
    using db = new Database(process.env.OPENCODE_DB || openCode2Database, { readonly: true });
    db.exec('PRAGMA busy_timeout=0');
    const jobs = db
      .prepare<{ id: string; opening: string | null }, [string, string]>(
        `
      SELECT j.notification_id AS id, coalesce(
        (SELECT id FROM session_message WHERE session_id=j.child_session_id AND type IN ('user','synthetic')
          AND seq>coalesce((SELECT max(seq) FROM session_message WHERE session_id=j.child_session_id AND type='idle'),-1)
          ORDER BY seq LIMIT 1),
        (SELECT id FROM session_inbox WHERE session_id=j.child_session_id AND type IN ('user','synthetic')
          ORDER BY enqueued_seq LIMIT 1)
      ) AS opening
      FROM job j WHERE j.kind='subagent' AND j.status='running' AND j.session_id=? AND j.child_session_id=?
        AND j.id=j.child_session_id LIMIT 2`,
      )
      .all(parent, child);
    if (jobs.length === 1 && jobs[0].opening === prompt) return jobs[0].id;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses wake attribution and warns without retrying the dispatched tool
  } catch (error) {
    console.warn('OpenCode 2 could not capture the child notification', error);
    return undefined;
  }
}

export default {
  id: RUNNER_ID,
  async setup(ctx: Context) {
    const text = takeInstructions();
    const active = new AsyncLocalStorage<Launch>();
    // A fast child can deliver and delete its job before the native tool returns.
    const pending = new Set<Launch>();
    await ctx.session.hook('experimental.model.resolve', ({ sessionID }) => {
      for (const link of pending) {
        if (link.child === sessionID && link.prompt && !link.ambiguous && !link.wake)
          link.wake = notification(link.parent, sessionID, link.prompt);
      }
    });
    await ctx.tool.transform((editor) => {
      editor.update('subagent', (tool) => {
        const execute = tool.execute.bind(tool);
        tool.execute = async (input, context) => {
          if (context.codemode) return active.exit(() => execute(input, context));
          const link: Launch = { parent: context.sessionID, step: context.messageID };
          pending.add(link);
          let result;
          try {
            result = await active.run(link, () => execute(input, context));
          } finally {
            pending.delete(link);
          }
          if (!link.prompt || !link.child || link.ambiguous || link.child !== result.metadata?.sessionID) return result;
          const wake = link.wake ?? notification(context.sessionID, link.child, link.prompt);
          return {
            ...result,
            metadata: { ...result.metadata, nanoclawPrompt: link.prompt, ...(wake ? { nanoclawWake: wake } : {}) },
          };
        };
      });
    });
    await ctx.session.hook('prompt', (event) => {
      const link = active.getStore();
      if (!link) return;
      if (link.prompt) {
        if (link.child === event.sessionID) link.ambiguous = true;
        return;
      }
      link.child = event.sessionID;
      link.prompt = event.messageID;
      event.metadata = { ...event.metadata, nanoclawLaunch: link.step };
    });
    const proxy = subprocessProxy(process.env.NANOCLAW_OPENCODE2_SUBPROCESS_PROXY_ENV, 'v2');
    await ctx.tool.hook('execute.before', ({ tool, input }) => {
      if (tool !== 'shell') return;
      const command = (input as Json | null)?.command;
      if (typeof command !== 'string') throw new Error('Missing OpenCode shell command');
      guardManagedGitCommandOrThrow(command);
    });
    await ctx.tool.hook('execute.after', addHint);
    for (const name of ['context', 'compaction', 'generate', 'title'] as const) {
      await ctx.session.hook(name, (event) => shapeRequest(event, text));
    }
    // OpenCode refreshes a stored OAuth credential through its integration's OAuth method while resolving it, before
    // any request hook runs. A managed lease signs in to nothing, so no integration keeps one.
    await ctx.integration.transform((editor) => {
      for (const { id } of editor.list())
        for (const method of [...editor.method.list(id)]) if (method.type === 'oauth') editor.method.remove(id, method);
    });
    const file = process.env.OPENCODE_DB || openCode2Database;
    const requests = new WeakMap<Request, PendingRequest>();
    await ctx.session.hook('http.request', async (event) => {
      requireGatewayKey(event);
      await shapeHttpRequest(event);
      const attempt = await captureAuxiliary(file, ctx.storage, event);
      if (attempt) requests.set(event.request, attempt);
    });
    await ctx.session.hook('http.response', (event) => {
      const attempt = requests.get(event.request);
      if (!attempt) return;
      requests.delete(event.request);
      captureReply(file, ctx.storage, event, attempt);
    });
    await ctx.shell.hook('create.before', ({ env }) => {
      proxy.shell(env);
    });
    await ctx.mcp.transform((editor) => {
      for (const [name, entry] of editor.list()) {
        if (entry.type === 'local') editor.update(name, proxy.local);
      }
    });
  },
};
