import { readFileSync, unlinkSync } from 'node:fs';

import { approvedRunHint } from '../../approved-run-hint.js';
import { guardManagedGitCommandOrThrow } from '../../managed-git-guard.js';
import { subprocessProxy } from '../opencode-subprocess-proxy.js';
import { RUNNER_ID } from '../opencode2-plugins.js';
import { shapeHttpRequest, shapeRequest, type HttpRequest, type RequestContext } from './requests.js';

type Json = Record<string, unknown>;
type Hook<T> = (event: T) => void | Promise<void>;
type ToolResult = { output?: unknown; content?: string | readonly unknown[] };
type After = { status: 'completed'; result: ToolResult } | { status: 'error'; error: { message: string } };
type Server = { type: string; environment?: Record<string, string> };

interface Context {
  tool: {
    hook(name: 'execute.before', fn: Hook<{ tool: string; input: unknown }>): Promise<unknown>;
    hook(name: 'execute.after', fn: Hook<After>): Promise<unknown>;
  };
  session: {
    hook(name: 'context' | 'compaction' | 'generate' | 'title', fn: Hook<RequestContext>): Promise<unknown>;
    hook(name: 'http.request', fn: Hook<HttpRequest>): Promise<unknown>;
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

export default {
  id: RUNNER_ID,
  async setup(ctx: Context) {
    const text = takeInstructions();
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
    await ctx.session.hook('http.request', shapeHttpRequest);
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
