import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import { expect, it, vi } from 'vitest';

import { refreshCodexHookTrust } from './plugin-updater.js';

async function checkFreshThread(cwd: string, pluginId: string) {
  const server = spawn(process.env.CODEX_REAL_BIN || 'codex', ['app-server', '--listen', 'stdio://'], {
    cwd,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = readline.createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method: string, params: object) {
    server.stdin.write(JSON.stringify({ id: ++id, method, params }) + '\n');
    for (;;) {
      const next = await lines.next();
      if (next.done) throw new Error('app-server exited during ' + method);
      const response = JSON.parse(next.value);
      if (response.id !== id) continue;
      if (response.error) throw new Error(response.error.message);
      return response.result;
    }
  }
  try {
    await rpc('initialize', {
      clientInfo: { name: 'trust-test', version: '1' },
      capabilities: { experimentalApi: true },
    });
    await rpc('plugin/reconcile', {});
    const { thread } = await rpc('thread/start', {
      cwd,
      ephemeral: true,
      approvalPolicy: 'never',
      sandbox: 'read-only',
    });
    const { data } = await rpc('hooks/list', { threadId: thread.id });
    const hooks = data[0].hooks.filter((h: { pluginId: string }) => h.pluginId === pluginId);
    expect(hooks).toHaveLength(2);
    for (const hook of hooks) expect(hook).toMatchObject({ enabled: true, trustStatus: 'trusted' });
  } finally {
    server.kill();
  }
}

const checkout = process.env.BOOTSTRAP_HOOK_PROBE;
it.runIf(checkout)(
  'preserves both hooks through native Codex refresh and a new app-server thread',
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-hook-probe-'));
    const home = path.join(root, '.codex');
    const repo = path.join(root, 'plugins/bootstrap');
    const id = 'bootstrap-workflow-agents@davekim917-bootstrap';
    try {
      fs.mkdirSync(home);
      vi.stubEnv('HOME', root);
      vi.stubEnv('CODEX_HOME', home);
      const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      execFileSync(git, ['clone', '-q', '--local', '--no-hardlinks', checkout!, repo]);
      const sha = execFileSync(git, ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      fs.writeFileSync(
        path.join(root, 'git'),
        `#!/bin/sh
if [ "$1" = ls-remote ]; then printf '%s\\trefs/heads/main\\n' '${sha}'; else exec "${git}" "$@"; fi
`,
        { mode: 0o755 },
      );
      vi.stubEnv('PATH', root + path.delimiter + process.env.PATH);
      const config = path.join(home, 'config.toml');
      fs.writeFileSync(
        config,
        `[features]
hooks = true
[marketplaces.davekim917-bootstrap]
source_type = "local"
source = "${repo}"
[plugins."${id}"]
enabled = true
` +
          ['session_start', 'pre_tool_use']
            .map(
              (event) => `
[hooks.state."${id}:hooks/workflow-hooks.json:${event}:0:0"]
trusted_hash = "sha256:${'0'.repeat(64)}"
trusted_content_hash = "sha256:${'1'.repeat(64)}"
`,
            )
            .join(''),
      );
      // Every other plugin the checkout's marketplace lists is installed on the first run.
      const others = (
        JSON.parse(fs.readFileSync(path.join(repo, '.agents/plugins/marketplace.json'), 'utf8')) as {
          plugins: Array<{ name: string }>;
        }
      ).plugins
        .map((p) => p.name + '@davekim917-bootstrap')
        .filter((plugin) => plugin !== id);
      const run = await refreshCodexHookTrust();
      expect(run).toEqual([
        { plugin: 'Codex hook trust .codex', changed: true, error: undefined },
        { plugin: 'Codex plugin install', changed: false, error: undefined },
        ...others.map((plugin) => ({ plugin: 'Codex plugin install .codex ' + plugin, changed: true })),
        { plugin: 'Codex Bootstrap plugin checks', changed: false, error: undefined },
      ]);
      const plugin = path.join(home, 'plugins/cache/davekim917-bootstrap/bootstrap-workflow-agents');
      const version = JSON.parse(
        fs.readFileSync(path.join(repo, 'plugins/workflow-agents/.codex-plugin/plugin.json'), 'utf8'),
      ).version;
      const installed = path.join(plugin, version, 'hooks');
      expect(fs.existsSync(path.join(installed, 'node_modules'))).toBe(false);
      const guard = path.join(installed, 'codex-guard.sh');
      const input = JSON.stringify({ tool_name: 'exec_command', tool_input: { command: 'git status' } });
      expect(JSON.parse(execFileSync('bash', [guard, 'PreToolUse'], { input, encoding: 'utf8', cwd: root }))).toEqual({
        continue: true,
      });
      const first = fs.readFileSync(config, 'utf8');
      expect(first).not.toContain('sha256:' + '1'.repeat(64));
      expect(first).not.toContain('sha256:' + '0'.repeat(64));
      fs.writeFileSync(guard, 'stale');
      expect(await refreshCodexHookTrust()).toEqual([
        { plugin: 'Codex hook trust .codex', changed: false, error: undefined },
        { plugin: 'Codex plugin install', changed: false, error: undefined },
        { plugin: 'Codex Bootstrap plugin checks', changed: false, error: undefined },
      ]);
      expect(fs.readFileSync(guard, 'utf8')).not.toBe('stale');
      await checkFreshThread(root, id);
      expect(fs.readFileSync(config, 'utf8')).toBe(first);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  90000,
);
