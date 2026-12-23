/**
 * `--host` on scripts/enable-agent-plugin.ts: host CLIs are opt-in, one by one. Driven as a subprocess against a fixture
 * HOME with stand-in `claude` and `codex` binaries on PATH, because the script calls main() at module scope.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('./enable-agent-plugin.ts', import.meta.url));
const STUB = fileURLToPath(new URL('./enable-agent-plugin-host.stub-cli.mjs', import.meta.url));

let home: string;
let pluginDir: string;

function writeFile(file: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode === undefined ? {} : { mode });
}

interface StubOptions {
  failOn?: string[];
  lateFailOn?: string[];
  writeOn?: [string, string];
}

/** Puts a stand-in `claude` or `codex` on the fixture PATH; a bare string is one `failOn` entry. See the stub file. */
function stubCli(name: 'claude' | 'codex', options: string | StubOptions = {}): void {
  const opts = typeof options === 'string' ? { failOn: [options] } : options;
  writeFile(
    path.join(home, 'bin', name),
    `#!/bin/sh\nexec node '${STUB}' ${name} '${JSON.stringify(opts)}' "$@"\n`,
    0o755,
  );
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-enabler-host-'));
  pluginDir = path.join(home, 'plugins', 'demo');
  writeFile(
    path.join(pluginDir, 'skills', 'auto', 'SKILL.md'),
    '---\nname: auto\ndescription: Runs on its own.\n---\nAUTO BODY\n',
  );
  writeFile(
    path.join(pluginDir, 'skills', 'manual', 'SKILL.md'),
    '---\nname: manual\ndescription: "Only when asked."\ndisable-model-invocation: true\n---\nMANUAL BODY\n',
  );
  writeFile(path.join(pluginDir, 'skills', 'manual', 'notes.md'), 'notes\n');
  writeFile(path.join(pluginDir, 'skills', 'manual', '.cache', 'state'), 'local\n');
  stubCli('claude');
  stubCli('codex');
  writeFile(path.join(home, 'install', 'data', 'v2.db'), '');
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const TSX = path.resolve('node_modules/.bin/tsx');

function enable(...args: string[]): { status: number | null; out: string } {
  return runScript(SCRIPT, ['demo', ...args], path.join(home, 'install'));
}

function runScript(script: string, args: string[], cwd: string): { status: number | null; out: string } {
  const result = spawnSync(TSX, [script, ...args], {
    cwd,
    timeout: 60_000,
    encoding: 'utf-8',
    env: {
      ...process.env,
      HOME: home,
      // Pinned so neither the enabler nor a stand-in CLI can reach the real Codex config through an inherited value.
      CODEX_HOME: path.join(home, '.codex'),
      PATH: `${path.join(home, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
    },
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

function cliLog(): string[] {
  const file = path.join(home, 'cli.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8').trim().split('\n') : [];
}

const agySkills = () => path.join(home, '.gemini', 'config', 'skills');
const claudeWrapper = () => path.join(home, '.local', 'share', 'nanoclaw', 'host-marketplaces', 'claude', 'demo');
const codexConfig = () => path.join(home, '.codex', 'config.toml');
const claudeState = (what: 'marketplaces' | 'plugins') =>
  JSON.parse(fs.readFileSync(path.join(home, `claude-${what}.json`), 'utf-8')) as unknown[];

/** Every file under the clone, so a test can prove a host step wrote nothing a container would mount. */
function cloneFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(pluginDir, full));
    }
  };
  walk(pluginDir);
  return out.sort();
}

describe('a script that copies plugin content, run from a checkout', () => {
  it.each([
    ['enable-agent-plugin.ts', ['demo']],
    ['sync-codex-subagents.ts', []],
    ['sync-opencode-subagents.ts', []],
    ['../src/codex-sync-watcher.ts', []],
  ])("%s refuses and writes nothing, since the plugin scopes are the install's", (script, args) => {
    writeFile(path.join(pluginDir, 'agents', 'helper.md'), '---\nname: helper\ndescription: Helps.\n---\nHELP\n');
    fs.mkdirSync(path.join(home, '.codex'));
    fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    const checkout = path.join(home, 'checkout');
    writeFile(path.join(checkout, 'data', 'systemd', 'example.service'), '');
    const before = fs.readdirSync(home, { recursive: true }).sort();

    const { status, out } = runScript(path.join(path.dirname(SCRIPT), script), args, checkout);

    expect(out).toContain('run this from the install root');
    expect(status).not.toBe(0);
    expect(fs.readdirSync(home, { recursive: true }).sort()).toEqual(before);
  });
});

describe('enable-agent-plugin --host', () => {
  it('touches no host CLI unless --host names one', () => {
    expect(enable().status).toBe(0);
    expect(cliLog()).toEqual([]);
    expect(fs.existsSync(agySkills())).toBe(false);
    expect(fs.existsSync(claudeWrapper())).toBe(false);
  });

  it('registers with Claude Code through a marketplace kept outside the clone', () => {
    expect(enable().status).toBe(0);
    const containerView = cloneFiles();
    expect(enable('--host', 'claude').status).toBe(0);
    expect(cliLog()).toEqual([`claude plugin marketplace add ${claudeWrapper()}`, 'claude plugin install demo@demo']);
    expect(
      JSON.parse(fs.readFileSync(path.join(claudeWrapper(), '.claude-plugin', 'marketplace.json'), 'utf-8')),
    ).toMatchObject({
      name: 'demo',
      plugins: [{ name: 'demo', source: './plugin' }],
    });
    expect(fs.realpathSync(path.join(claudeWrapper(), 'plugin'))).toBe(fs.realpathSync(pluginDir));
    // The clone is what containers mount: a host-only file there can change what a container registers.
    expect(cloneFiles()).toEqual(containerView);
    expect(fs.existsSync(agySkills())).toBe(false);
  });

  it('uses the marketplace a repo ships, in place', () => {
    writeFile(
      path.join(pluginDir, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({
        name: 'shipped',
        plugins: [
          { name: 'one', source: './skills' },
          { name: 'gone', source: './missing' },
        ],
      }),
    );
    expect(enable('--host', 'claude').status).toBe(0);
    expect(cliLog()).toEqual([`claude plugin marketplace add ${pluginDir}`, 'claude plugin install one@shipped']);
    expect(fs.existsSync(claudeWrapper())).toBe(false);
  });

  it('registers with Codex by the names its manifests declare, not the folder name', () => {
    writeFile(
      path.join(pluginDir, '.codex-plugin', 'plugin.json'),
      JSON.stringify({ name: 'entry-name', version: '1.0.0', skills: './skills/' }),
    );
    writeFile(
      path.join(pluginDir, '.agents', 'plugins', 'marketplace.json'),
      JSON.stringify({
        name: 'market-name',
        plugins: [{ name: 'entry-name', source: { source: 'local', path: './' } }],
      }),
    );
    expect(enable('--host', 'codex').status).toBe(0);
    expect(cliLog()).toEqual([`codex plugin marketplace add ${pluginDir}`, 'codex plugin add entry-name@market-name']);
    expect(fs.existsSync(claudeWrapper())).toBe(false);
  });

  it.each(['claude', 'codex'])('skips host %s for a plugin denied for that runtime', (cli) => {
    writeFile(
      path.join(pluginDir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'demo', version: '1.0.0' }),
    );
    const { status, out } = enable('--deny', cli, '--host', cli);
    expect(status).toBe(0);
    expect(cliLog()).toEqual([]);
    expect(out).toMatch(new RegExp(`host ${cli}:\\n\\s+SKIPPED`));
  });

  it('links each skill into agy in place, invoke-only included, and leaves a skill it does not own alone', () => {
    writeFile(path.join(agySkills(), 'auto', 'SKILL.md'), 'HAND WRITTEN\n');
    const { status, out } = enable('--host', 'agy');
    expect(status).toBe(0);
    const skillsRoot = path.join(pluginDir, 'skills');
    expect(fs.realpathSync(path.join(agySkills(), 'manual', 'SKILL.md'))).toBe(
      fs.realpathSync(path.join(skillsRoot, 'manual', 'SKILL.md')),
    );
    expect(fs.readFileSync(path.join(agySkills(), 'manual', 'notes.md'), 'utf-8')).toBe('notes\n');
    expect(fs.readdirSync(path.join(agySkills(), 'manual')).sort()).toEqual(['SKILL.md', 'notes.md']);
    expect(fs.readFileSync(path.join(agySkills(), 'auto', 'SKILL.md'), 'utf-8')).toBe('HAND WRITTEN\n');
    expect(out).toMatch(/SKIPPED auto: .* is not this plugin's/);
    expect(cliLog()).toEqual([]);
  });

  it('on a re-run keeps a link the operator added, even when the plugin later ships that name', () => {
    expect(enable('--host', 'agy').status).toBe(0);
    const mine = path.join(home, 'my-notes.md');
    writeFile(mine, 'MINE\n');
    fs.symlinkSync(mine, path.join(agySkills(), 'manual', 'extra.md'));
    writeFile(path.join(pluginDir, 'skills', 'manual', 'extra.md'), 'PLUGIN\n');
    const { status, out } = enable('--host', 'agy');
    expect(status).toBe(0);
    expect(fs.readFileSync(path.join(agySkills(), 'manual', 'extra.md'), 'utf-8')).toBe('MINE\n');
    expect(out).toContain('manual/extra.md: your own entry of that name was kept');
  });

  it('never links a skill child that resolves outside the clone', () => {
    const outside = path.join(home, 'outside.md');
    writeFile(outside, 'OUTSIDE\n');
    fs.symlinkSync(outside, path.join(pluginDir, 'skills', 'manual', 'leak.md'));
    const { status, out } = enable('--host', 'agy');
    expect(status).toBe(0);
    expect(fs.existsSync(path.join(agySkills(), 'manual', 'leak.md'))).toBe(false);
    expect(out).toContain('manual/leak.md: resolves outside the plugin clone');
  });

  it('drops its own link when a pull turns that child into a link out of the clone', () => {
    expect(enable('--host', 'agy').status).toBe(0);
    const outside = path.join(home, 'outside.md');
    writeFile(outside, 'OUTSIDE\n');
    fs.rmSync(path.join(pluginDir, 'skills', 'manual', 'notes.md'));
    fs.symlinkSync(outside, path.join(pluginDir, 'skills', 'manual', 'notes.md'));
    const { status, out } = enable('--host', 'agy');
    expect(status).toBe(0);
    expect(fs.lstatSync(path.join(agySkills(), 'manual', 'notes.md'), { throwIfNoEntry: false })).toBeUndefined();
    expect(out).toContain('manual/notes.md: resolves outside the plugin clone');
  });

  it('replaces its Claude marketplace file instead of writing through a link left there', () => {
    const mine = path.join(home, 'my-catalog.json');
    writeFile(mine, 'MINE\n');
    writeFile(path.join(claudeWrapper(), '.claude-plugin', '.keep'), '');
    fs.symlinkSync(mine, path.join(claudeWrapper(), '.claude-plugin', 'marketplace.json'));
    expect(enable('--host', 'claude').status).toBe(0);
    expect(fs.readFileSync(mine, 'utf-8')).toBe('MINE\n');
    expect(fs.lstatSync(path.join(claudeWrapper(), '.claude-plugin', 'marketplace.json')).isSymbolicLink()).toBe(false);
  });

  it('refuses a skill whose name is not a plain folder name', () => {
    writeFile(
      path.join(pluginDir, 'skills', 'sneaky', 'SKILL.md'),
      '---\nname: ../../escaped\ndescription: Tries to leave the skills folder.\n---\nBODY\n',
    );
    const { status, out } = enable('--host', 'agy');
    expect(status).toBe(0);
    expect(fs.existsSync(path.join(home, '.gemini', 'escaped'))).toBe(false);
    expect(fs.readdirSync(agySkills()).sort()).toEqual(['auto', 'manual']);
    expect(out).toContain('not a plain folder name');
  });

  it('runs and writes nothing on a dry run, and says what it would do', () => {
    const { status, out } = enable('--host', 'all', '--dry-run');
    expect(status).toBe(0);
    expect(cliLog()).toEqual([]);
    expect(fs.existsSync(agySkills())).toBe(false);
    expect(fs.existsSync(claudeWrapper())).toBe(false);
    expect(out).toContain('would run: claude plugin install demo@demo');
    expect(out).toContain('would run: codex plugin add demo@demo');
  });

  it('rejects a host CLI it does not know', () => {
    const { status, out } = enable('--host', 'cursor');
    expect(status).not.toBe(0);
    expect(out).toContain('invalid value for --host: cursor');
    expect(cliLog()).toEqual([]);
  });

  it('undoes the marketplace it added when the install after it fails', () => {
    stubCli('claude', 'plugin install');
    const { status, out } = enable('--host', 'claude');
    expect(status).not.toBe(0);
    expect(cliLog()).toEqual([
      `claude plugin marketplace add ${claudeWrapper()}`,
      'claude plugin install demo@demo',
      'claude plugin uninstall demo@demo',
      'claude plugin marketplace remove demo',
    ]);
    expect(fs.existsSync(claudeWrapper())).toBe(false);
    expect(claudeState('marketplaces')).toEqual([]);
    expect(out).toContain('undid the');
    // The uninstall of a plugin that never installed fails too; that alone is not a registration left behind.
    expect(out).not.toContain('UNDO INCOMPLETE');
  });

  it('reports an incomplete undo, naming the registration, when a CLI registered it and then will not remove it', () => {
    stubCli('claude', { lateFailOn: ['plugin install'], failOn: ['plugin uninstall'] });
    const { status, out } = enable('--host', 'claude');
    expect(status).not.toBe(0);
    expect(claudeState('plugins')).toEqual([{ id: 'demo@demo', scope: 'user' }]);
    expect(out).toContain('UNDO INCOMPLETE: claude still registers plugin demo@demo');
    expect(out).not.toContain('undid the');
  });

  it('undoes its own user install when the same plugin is already installed for a project', () => {
    const project = { id: 'demo@demo', scope: 'project' };
    writeFile(path.join(home, 'claude-plugins.json'), JSON.stringify([project]));
    stubCli('codex', 'plugin add');
    expect(enable('--host', 'claude,codex').status).not.toBe(0);
    expect(cliLog()).toContain('claude plugin uninstall demo@demo');
    expect(claudeState('plugins')).toEqual([project]);
  });

  it('names only the registration left behind, not a removal that had nothing to remove', () => {
    stubCli('claude', { failOn: ['plugin install', 'marketplace remove'] });
    const { status, out } = enable('--host', 'claude');
    expect(status).not.toBe(0);
    expect(out).toContain('UNDO INCOMPLETE: claude still registers marketplace demo');
    expect(out).not.toContain('plugin uninstall');
  });

  it('removes its staged link and undoes the earlier CLI when the link cannot be put in place', () => {
    // A folder that appears at the link's path after planning: the rename over it fails mid-run.
    const theirs = path.join(claudeWrapper(), 'plugin', 'theirs.txt');
    stubCli('codex', { writeOn: ['plugin add', theirs] });
    const { status, out } = enable('--host', 'codex,claude');
    expect(status).not.toBe(0);
    expect(fs.readdirSync(claudeWrapper())).toEqual(['plugin']);
    expect(fs.readFileSync(theirs, 'utf-8')).toBe('theirs\n');
    expect(fs.readFileSync(codexConfig(), 'utf-8')).not.toContain('demo');
    expect(out).toContain('undid the');
  });

  it('never removes a registration that was there before the run', () => {
    writeFile(path.join(home, 'claude-marketplaces.json'), JSON.stringify([{ name: 'demo' }]));
    stubCli('claude', 'plugin install');
    expect(enable('--host', 'claude').status).not.toBe(0);
    expect(cliLog()).not.toContain('claude plugin marketplace remove demo');
  });

  it('undoes an earlier CLI when a later one fails, files included', () => {
    stubCli('codex', 'plugin add');
    const { status } = enable('--host', 'agy,claude,codex');
    expect(status).not.toBe(0);
    expect(fs.existsSync(agySkills())).toBe(false);
    expect(fs.existsSync(claudeWrapper())).toBe(false);
    expect(claudeState('marketplaces')).toEqual([]);
    expect(claudeState('plugins')).toEqual([]);
    expect(fs.readFileSync(codexConfig(), 'utf-8')).not.toContain('demo');
    expect(cliLog().slice(-5)).toEqual([
      'codex plugin add demo@demo',
      'codex plugin remove demo@demo',
      'codex plugin marketplace remove demo',
      'claude plugin uninstall demo@demo',
      'claude plugin marketplace remove demo',
    ]);
  });

  it('leaves a Codex registration from the config alone when it rolls back', () => {
    writeFile(
      path.join(home, '.codex', 'config.toml'),
      '[marketplaces.demo]\nsource = "x"\n\n[plugins."demo@demo"]\nenabled = true\n',
    );
    stubCli('codex', 'plugin add');
    expect(enable('--host', 'codex').status).not.toBe(0);
    expect(cliLog()).toEqual([`codex plugin marketplace add ${pluginDir}`, 'codex plugin add demo@demo']);
  });

  it.each([
    ['the agy skills folder', () => agySkills(), 'agy'],
    ['the Claude marketplace folder', () => claudeWrapper(), 'claude'],
    ['the Codex home, which its CLI writes', () => path.join(home, '.codex'), 'codex'],
    ["Claude Code's config folder, which its CLI writes", () => path.join(home, '.claude'), 'claude'],
  ])('refuses to write when %s is a link into the plugins tree, before changing anything', (_label, dest, cli) => {
    expect(enable().status).toBe(0);
    const containerView = cloneFiles();
    fs.mkdirSync(path.dirname(dest()), { recursive: true });
    fs.symlinkSync(pluginDir, dest());
    const { status, out } = enable('--host', `codex,${cli}`);
    expect(status).not.toBe(0);
    expect(out).toMatch(/which containers mount|reached through a link/);
    expect(cloneFiles()).toEqual(containerView);
    expect(cliLog()).toEqual([]);
  });

  it('reads the Codex config as TOML, so a header with a comment still counts as registered', () => {
    writeFile(
      path.join(home, '.codex', 'config.toml'),
      '[marketplaces.demo] # mine\nsource = "x"\n\n[plugins."demo@demo"] # local plugin\nenabled = true\n',
    );
    stubCli('codex', 'plugin add');
    expect(enable('--host', 'codex').status).not.toBe(0);
    expect(cliLog()).toEqual([`codex plugin marketplace add ${pluginDir}`, 'codex plugin add demo@demo']);
  });

  it('changes nothing, the container side included, when the Codex config cannot be parsed', () => {
    writeFile(codexConfig(), '[plugins."demo@demo"\nenabled = \n');
    const containerView = cloneFiles();
    const { status, out } = enable('--host', 'agy,codex');
    expect(status).not.toBe(0);
    expect(out).toContain('nothing was changed');
    expect(cliLog()).toEqual([]);
    expect(fs.existsSync(agySkills())).toBe(false);
    expect(cloneFiles()).toEqual(containerView);
    expect(fs.existsSync(path.join(home, '.config', 'opencode'))).toBe(false);
  });

  it('stops before any write when the codex CLI will not run', () => {
    stubCli('codex', '--version');
    const containerView = cloneFiles();
    const { status, out } = enable('--host', 'codex');
    expect(status).not.toBe(0);
    expect(out).toContain('nothing was changed');
    expect(cloneFiles()).toEqual(containerView);
    expect(cliLog()).toEqual([]);
  });

  it('checks the Codex config up front even when Codex only becomes registerable once the manifests are written', () => {
    // A marketplace with no entry for the repo itself: nothing registers until this run generates the root manifest.
    writeFile(
      path.join(pluginDir, '.agents', 'plugins', 'marketplace.json'),
      JSON.stringify({
        name: 'market',
        plugins: [{ name: 'sub', source: { source: 'local', path: './plugins/sub' } }],
      }),
    );
    writeFile(codexConfig(), '[plugins."demo@demo"\nenabled = \n');
    const containerView = cloneFiles();
    const { status, out } = enable('--host', 'codex');
    expect(status).not.toBe(0);
    expect(out).toContain('nothing was changed');
    expect(cloneFiles()).toEqual(containerView);
  });

  // chmod does not stop root, so the folder would stay readable.
  it.skipIf(process.getuid?.() === 0)(
    'refuses, instead of assuming no config, when the Codex folder cannot be read',
    () => {
      writeFile(codexConfig(), '[marketplaces.other]\nstub = true\n');
      fs.chmodSync(path.dirname(codexConfig()), 0o000);
      try {
        const { status, out } = enable('--host', 'codex');
        expect(status).not.toBe(0);
        expect(out).toContain('nothing was changed');
        expect(cliLog()).toEqual([]);
      } finally {
        fs.chmodSync(path.dirname(codexConfig()), 0o755);
      }
    },
  );

  it('refuses a host folder that is a link to a folder this run itself would create in the clone', () => {
    // Dangling when the host step is planned; generating the Claude manifest is what would make it resolve.
    fs.mkdirSync(path.dirname(agySkills()), { recursive: true });
    fs.symlinkSync(path.join(pluginDir, '.claude-plugin'), agySkills());
    const containerView = cloneFiles();
    const { status, out } = enable('--host', 'agy');
    expect(status).not.toBe(0);
    expect(out).toContain('nothing was changed');
    expect(out).toContain('is a link that does not resolve');
    expect(cloneFiles()).toEqual(containerView);
    expect(fs.existsSync(path.join(pluginDir, '.claude-plugin'))).toBe(false);
  });

  it('refuses a host file whose own folder a ~/plugins entry links to', () => {
    fs.mkdirSync(claudeWrapper(), { recursive: true });
    fs.symlinkSync(claudeWrapper(), path.join(home, 'plugins', '.shared'));
    const { status, out } = enable('--host', 'claude');
    expect(status).not.toBe(0);
    expect(out).toContain('which containers mount');
    expect(fs.readdirSync(claudeWrapper())).toEqual([]);
    expect(cliLog()).toEqual([]);
  });

  it.each([
    ['a checkout ~/plugins links to from elsewhere', 'demo', 'skills'],
    ['a folder a dot-prefixed link under ~/plugins points at', '.shared', 'skills'],
    ['a folder of a linked checkout whose name starts with two dots', 'demo', '..skills'],
  ])('refuses a host folder that resolves into %s', (_label, entry, sub) => {
    const checkout = path.join(home, 'src', entry);
    const mounted = path.join(home, 'plugins', entry);
    if (fs.existsSync(mounted)) {
      fs.mkdirSync(path.dirname(checkout), { recursive: true });
      fs.renameSync(mounted, checkout);
    } else {
      writeFile(path.join(checkout, sub, 'theirs', 'SKILL.md'), 'THEIRS\n');
    }
    fs.symlinkSync(checkout, mounted);
    fs.mkdirSync(path.join(checkout, sub), { recursive: true });
    fs.mkdirSync(path.dirname(agySkills()), { recursive: true });
    fs.symlinkSync(path.join(checkout, sub), agySkills());
    const before = fs.readdirSync(path.join(checkout, sub)).sort();
    const { status, out } = enable('--host', 'agy');
    expect(status).not.toBe(0);
    expect(out).toContain('which containers mount');
    expect(fs.readdirSync(path.join(checkout, sub)).sort()).toEqual(before);
  });

  it('fails the run when a host CLI refuses the registration', () => {
    stubCli('codex', 'marketplace add');
    const { status, out } = enable('--host', 'codex');
    expect(status).not.toBe(0);
    expect(out).toContain('codex plugin marketplace add');
    expect(out).toContain('failed');
    expect(out).toContain('the container side of this run stays applied');
    expect(fs.existsSync(path.join(pluginDir, '.codex-plugin', 'plugin.json'))).toBe(true);
  });
});
