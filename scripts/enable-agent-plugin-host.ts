/**
 * Host half of /enable-agent-plugins: registers one plugin with the operator's own CLIs, and only the CLIs
 * `--host` names. Every CLI is planned before anything changes, then that plan is applied as one transaction: a
 * failure undoes what this run did, in reverse. Nothing here writes under `~/plugins`, the tree every container mounts.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  DEFAULT_DENY_PLUGINS,
  discoverPortableSkills,
  isWithinResolvedRoot,
  resolveRealPath,
  type DiscoveredSkill,
} from '../src/plugin-skill-discovery.js';

export const HOST_CLIS = ['claude', 'codex', 'agy'] as const;
export type HostCli = (typeof HOST_CLIS)[number];

export interface HostStep {
  cli: HostCli;
  done: string[];
  skipped: string[];
}

export interface HostPlugin {
  name: string;
  dir: string;
  pluginsRoot: string;
  /** True when this run generates the root Claude manifest, which a dry run has not written yet. */
  claudeManifestGenerated: boolean;
  /** What the container's own Codex planner registers for this repo; empty when it registers nothing. */
  codex: { entry: string; marketplace: string }[];
  codexReason: string | null;
  /** Runtimes the plugin's own `.nanoclaw-plugin.json` denies; a denied runtime's host CLI is skipped too. */
  denied: ReadonlySet<string>;
}

/** `undo` is set only when this run creates the registration; `removes` names it as the plan's `registered` does. */
type Action =
  | { kind: 'exec'; cmd: string; args: string[]; undo: { args: string[]; removes: string } | null }
  | { kind: 'write'; path: string; content: string }
  | { kind: 'link'; path: string; target: string }
  | { kind: 'unlink'; path: string };

interface Plan {
  cli: HostCli;
  actions: Action[];
  skipped: string[];
  /** What the CLI registers right now, as `marketplace <name>` and `plugin <id>`. Set when the plan runs commands. */
  registered?: () => Set<string>;
  /** What it registered when the plan was made, kept so Codex entries can be bound later without reading it again. */
  before?: Set<string>;
}

/** A host step that has passed every check and read. Made before the run writes anything; applied as it stands. */
export interface HostPlan {
  plugin: HostPlugin;
  plans: Plan[];
}

interface Undo {
  /** Set on a CLI removal, as `<cli> <registration>`. It can fail with nothing to remove, so the read-back judges it. */
  removes?: string;
  run: () => void;
}

function isInside(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function linkTarget(link: string): string | null {
  try {
    return path.resolve(path.dirname(link), fs.readlinkSync(link));
  } catch {
    return null;
  }
}

/**
 * Where `target` really is, or would be once its missing tail is created. A link that does not resolve is refused, not
 * read as missing: the plan is made before the run's own writes, and one of them could create the link's target.
 */
function realOrFuture(target: string): string {
  const tail: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    const real = resolveRealPath(current);
    if (real !== null) return path.join(real, ...tail);
    if (fs.lstatSync(current, { throwIfNoEntry: false }) !== undefined) {
      throw new Error(`${current} is a link that does not resolve; refusing to write host files through it`);
    }
    const parent = path.dirname(current);
    if (parent === current) return path.join(current, ...tail);
    tail.unshift(path.basename(current));
    current = parent;
  }
}

/** What the spawn loop in src/container-runner.ts can mount: every entry that is a directory, dot or link included. */
function mountedPluginDirs(pluginsRoot: string): string[] {
  const dirs: string[] = [];
  for (const entry of fs.readdirSync(pluginsRoot)) {
    const real = resolveRealPath(path.join(pluginsRoot, entry));
    if (real !== null && fs.statSync(real).isDirectory()) dirs.push(real);
  }
  return dirs;
}

/** Nothing the host step writes may land in what a container mounts: the plugins directory, or a directory it links to. */
function refuseMounted(pluginsRoot: string, real: string, shown: string): void {
  const mounted = [realOrFuture(pluginsRoot), ...mountedPluginDirs(pluginsRoot)];
  const hit = mounted.find((dir) => isInside(real, dir));
  if (hit !== undefined) {
    throw new Error(`${shown} resolves into ${hit}, which containers mount; refusing to write host files there`);
  }
}

function hostRoot(pluginsRoot: string, root: string): string {
  const realRoot = realOrFuture(root);
  refuseMounted(pluginsRoot, realRoot, root);
  return realRoot;
}

/** The one check every host file passes before it is planned: not mounted, and no directory on the way is a link. */
function hostDest(pluginsRoot: string, root: string, ...segments: string[]): string {
  const realRoot = hostRoot(pluginsRoot, root);
  const dest = path.join(root, ...segments);
  const parent = path.dirname(dest);
  if (realOrFuture(parent) !== path.join(realRoot, path.relative(root, parent))) {
    throw new Error(`${parent} is reached through a link; refusing to write host files through it`);
  }
  refuseMounted(pluginsRoot, path.join(realRoot, ...segments), dest);
  return dest;
}

function runCli(cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    const detail = e.code === 'ENOENT' ? `${cmd} is not on PATH` : (e.stderr || e.stdout || e.message).trim();
    throw new Error(`\`${[cmd, ...args].join(' ')}\` failed: ${detail}`, { cause: err });
  }
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Entries whose local source is missing are left out, so a sparse checkout installs only what it has. */
function readClaudeMarketplace(dir: string): { name: string; plugins: string[] } | null {
  const parsed = readJson(path.join(dir, '.claude-plugin', 'marketplace.json'));
  const name = nonEmptyString(parsed?.name);
  if (!name || !Array.isArray(parsed?.plugins)) return null;
  const plugins: string[] = [];
  for (const entry of parsed.plugins as Array<{ name?: unknown; source?: unknown } | null>) {
    const pluginName = nonEmptyString(entry?.name);
    if (!pluginName) continue;
    if (typeof entry?.source === 'string' && !fs.existsSync(path.resolve(dir, entry.source))) continue;
    plugins.push(pluginName);
  }
  return { name, plugins };
}

/** Every row a Claude Code `--json` listing prints. */
function claudeListed(args: string[]): Record<string, unknown>[] {
  const out = runCli('claude', [...args, '--json']);
  const rows: unknown = JSON.parse(out.slice(out.indexOf('[')));
  if (!Array.isArray(rows)) throw new Error(`\`claude ${args.join(' ')} --json\` did not print a list`);
  return rows as Record<string, unknown>[];
}

/**
 * `claude plugin install` and `uninstall` act on the user scope, so only a user-scope row is this plugin "already
 * installed": a project or local row of the same id must not stop the undo of a user install this run makes.
 */
function claudeRegistered(): Set<string> {
  const plugins = claudeListed(['plugin', 'list']).filter((row) => row.scope === undefined || row.scope === 'user');
  return new Set([
    ...claudeListed(['plugin', 'marketplace', 'list']).map((row) => `marketplace ${String(row.name)}`),
    ...plugins.map((row) => `plugin ${String(row.id)}`),
  ]);
}

/** A registration command, undone only when `before` shows this run is the one creating it. */
function registration(cmd: string, args: string[], before: Set<string>, removes: string, undoArgs: string[]): Action {
  return { kind: 'exec', cmd, args, undo: before.has(removes) ? null : { args: undoArgs, removes } };
}

/**
 * Claude Code reads a directory marketplace in place, so a later `git pull` needs no re-run. A repo that ships no
 * marketplace gets one outside the clone, listing the clone through a link.
 */
function planClaude(plugin: HostPlugin): Plan {
  const plan: Plan = { cli: 'claude', actions: [], skipped: [] };
  if (plugin.denied.has('claude')) {
    plan.skipped.push('denied for Claude (.nanoclaw-plugin.json)');
    return plan;
  }
  hostRoot(plugin.pluginsRoot, process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
  const before = claudeRegistered();
  plan.registered = claudeRegistered;
  let marketplaceDir = plugin.dir;
  let marketplace = readClaudeMarketplace(plugin.dir);
  if (marketplace === null) {
    if (fs.existsSync(path.join(plugin.dir, '.claude-plugin', 'marketplace.json'))) {
      plan.skipped.push('.claude-plugin/marketplace.json has no name or plugin list');
      return plan;
    }
    const manifestName =
      nonEmptyString(readJson(path.join(plugin.dir, '.claude-plugin', 'plugin.json'))?.name) ??
      (plugin.claudeManifestGenerated ? plugin.name : null);
    if (manifestName === null) {
      plan.skipped.push('no .claude-plugin/plugin.json at the repo root to list in a marketplace');
      return plan;
    }
    marketplace = { name: plugin.name, plugins: [manifestName] };
    const root = path.join(os.homedir(), '.local', 'share', 'nanoclaw', 'host-marketplaces', 'claude');
    marketplaceDir = hostDest(plugin.pluginsRoot, root, plugin.name);
    const catalog = {
      name: plugin.name,
      owner: { name: 'nanoclaw' },
      plugins: [{ name: manifestName, source: './plugin' }],
    };
    plan.actions.push({
      kind: 'write',
      path: hostDest(plugin.pluginsRoot, root, plugin.name, '.claude-plugin', 'marketplace.json'),
      content: JSON.stringify(catalog, null, 2) + '\n',
    });
    const link = hostDest(plugin.pluginsRoot, root, plugin.name, 'plugin');
    if (linkTarget(link) !== plugin.dir) plan.actions.push({ kind: 'link', path: link, target: plugin.dir });
  }
  if (marketplace.plugins.length === 0) {
    plan.skipped.push('marketplace lists no plugin present on disk');
    return { ...plan, actions: [] };
  }
  plan.actions.push(
    registration(
      'claude',
      ['plugin', 'marketplace', 'add', marketplaceDir],
      before,
      `marketplace ${marketplace.name}`,
      ['plugin', 'marketplace', 'remove', marketplace.name],
    ),
  );
  for (const name of marketplace.plugins) {
    const id = `${name}@${marketplace.name}`;
    plan.actions.push(
      registration('claude', ['plugin', 'install', id], before, `plugin ${id}`, ['plugin', 'uninstall', id]),
    );
  }
  return plan;
}

/**
 * The marketplaces and plugins the host Codex config registers, parsed as TOML by Bun, which the enabler already
 * needs. A config that cannot be read fails the plan: an undo must never guess what was there.
 */
const codexHome = (): string => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

function codexRegistered(): Set<string> {
  const file = path.join(codexHome(), 'config.toml');
  const script =
    "const c = Bun.TOML.parse(require('fs').readFileSync(process.env.CODEX_CONFIG, 'utf8'));" +
    'console.log(JSON.stringify([Object.keys(c.marketplaces ?? {}), Object.keys(c.plugins ?? {})]));';
  let out: string;
  try {
    // Only a config that is not there counts as empty; one that cannot be reached is a failure.
    if (fs.statSync(file, { throwIfNoEntry: false }) === undefined) return new Set();
    out = execFileSync('bun', ['-e', script], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CODEX_CONFIG: file },
    });
  } catch (err) {
    throw new Error(`cannot read ${file} to see what Codex registers`, { cause: err });
  }
  const [marketplaces, plugins] = JSON.parse(out) as [string[], string[]];
  return new Set([...marketplaces.map((name) => `marketplace ${name}`), ...plugins.map((id) => `plugin ${id}`)]);
}

/** The Codex commands for `entries`, judged against the snapshot the plan holds. Reads nothing, so it cannot refuse. */
function bindCodex(plan: Plan, dir: string, entries: HostPlugin['codex'], reason: string | null): void {
  const before = plan.before ?? new Set<string>();
  plan.actions = [];
  plan.skipped = entries.length === 0 ? [`not registerable with Codex${reason ? `: ${reason}` : ''}`] : [];
  for (const marketplace of new Set(entries.map((entry) => entry.marketplace))) {
    plan.actions.push(
      registration('codex', ['plugin', 'marketplace', 'add', dir], before, `marketplace ${marketplace}`, [
        'plugin',
        'marketplace',
        'remove',
        marketplace,
      ]),
    );
  }
  for (const { entry, marketplace } of entries) {
    const id = `${entry}@${marketplace}`;
    plan.actions.push(registration('codex', ['plugin', 'add', id], before, `plugin ${id}`, ['plugin', 'remove', id]));
  }
}

/** Codex copies the plugin into its cache. The nanoclaw-codex-sync service usually re-copies it after a pull; else re-run. */
function planCodex(plugin: HostPlugin): Plan {
  const plan: Plan = { cli: 'codex', actions: [], skipped: [] };
  if (plugin.denied.has('codex')) {
    plan.skipped.push('denied for Codex (.nanoclaw-plugin.json)');
    return plan;
  }
  // The CLI writes its own config there, so it gets the same refusal as a file this script writes.
  hostRoot(plugin.pluginsRoot, codexHome());
  // The registered state comes from the config file, which says nothing about whether the CLI itself can run.
  runCli('codex', ['--version']);
  plan.before = codexRegistered();
  plan.registered = codexRegistered;
  bindCodex(plan, plugin.dir, plugin.codex, plugin.codexReason);
  return plan;
}

/** A skill name becomes a folder name under the CLI's skills dir, so it must be one plain path segment. */
function isSafeSkillName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
}

/**
 * One directory per skill, each child a link into the clone, so a `git pull` updates it in place. Only links that
 * already point into this clone are ever removed or repointed; anything else in the directory is the operator's.
 */
function planAgySkill(plan: Plan, plugin: HostPlugin, skill: DiscoveredSkill, skillsDir: string): void {
  const target = path.join(skillsDir, skill.name);
  const targetStat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (targetStat !== undefined) {
    const owner = linkTarget(path.join(target, 'SKILL.md'));
    if (targetStat.isSymbolicLink() || owner === null || !isInside(owner, plugin.dir)) {
      plan.skipped.push(`${skill.name}: ${target} exists and is not this plugin's`);
      return;
    }
  }
  const cloneReal = resolveRealPath(plugin.dir);
  // A single-skill repo's skill dir is the repo root, so dot entries (.git, generated manifests) stay out.
  const children = fs.readdirSync(skill.skillDir).filter((child) => !child.startsWith('.'));
  for (const entry of targetStat === undefined ? [] : fs.readdirSync(target)) {
    const points = linkTarget(path.join(target, entry));
    if (points !== null && isInside(points, plugin.dir) && !children.includes(entry)) {
      plan.actions.push({ kind: 'unlink', path: hostDest(plugin.pluginsRoot, skillsDir, skill.name, entry) });
    }
  }
  for (const child of children) {
    const link = hostDest(plugin.pluginsRoot, skillsDir, skill.name, child);
    const source = path.join(skill.skillDir, child);
    const real = resolveRealPath(source);
    const points = linkTarget(link);
    const ours = points !== null && isInside(points, plugin.dir);
    if (cloneReal === null || real === null || !isWithinResolvedRoot(real, cloneReal)) {
      // A link made on an earlier run would keep serving the child after a pull repointed it out of the clone.
      if (ours) plan.actions.push({ kind: 'unlink', path: link });
      plan.skipped.push(`${skill.name}/${child}: resolves outside the plugin clone`);
    } else if (fs.lstatSync(link, { throwIfNoEntry: false }) !== undefined && !ours) {
      plan.skipped.push(`${skill.name}/${child}: your own entry of that name was kept`);
    } else if (points !== source) {
      plan.actions.push({ kind: 'link', path: link, target: source });
    }
  }
}

/** agy honors `disable-model-invocation`, so invoke-only skills are linked too and stay hidden from the model. */
function planAgy(plugin: HostPlugin): Plan {
  const plan: Plan = { cli: 'agy', actions: [], skipped: [] };
  if (plugin.denied.has('agy')) {
    plan.skipped.push('denied for agy (.nanoclaw-plugin.json)');
    return plan;
  }
  const skillsDir = path.join(os.homedir(), '.gemini', 'config', 'skills');
  hostRoot(plugin.pluginsRoot, skillsDir);
  const skills = discoverPortableSkills(plugin.pluginsRoot, {
    runtime: 'agy',
    delivery: { nativePluginLoading: false, mirrorIsSoleDelivery: true, ignoresModelInvocationFlag: false },
    denyPlugins: DEFAULT_DENY_PLUGINS,
  }).filter((skill) => skill.plugin === plugin.name);
  if (skills.length === 0) plan.skipped.push('no skills to link');
  for (const skill of skills) {
    if (isSafeSkillName(skill.name)) planAgySkill(plan, plugin, skill, skillsDir);
    else plan.skipped.push(`${JSON.stringify(skill.name)}: not a plain folder name`);
  }
  return plan;
}

const PLANNERS: Record<HostCli, (plugin: HostPlugin) => Plan> = {
  claude: planClaude,
  codex: planCodex,
  agy: planAgy,
};

function describe(action: Action, dryRun: boolean): string {
  if (action.kind === 'exec') return `${dryRun ? 'would run' : 'ran'}: ${[action.cmd, ...action.args].join(' ')}`;
  const verb = {
    write: ['would write', 'wrote'],
    link: ['would link', 'linked'],
    unlink: ['would unlink', 'unlinked'],
  };
  return `${verb[action.kind][dryRun ? 0 : 1]} ${action.path}`;
}

/** Puts back whatever was at `file`: a link, a regular file's bytes, or nothing. */
function restorer(file: string): () => void {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  const link = stat?.isSymbolicLink() ? fs.readlinkSync(file) : null;
  const bytes = stat?.isFile() ? fs.readFileSync(file) : null;
  return () => {
    fs.rmSync(file, { force: true });
    if (link !== null) fs.symlinkSync(link, file);
    else if (bytes !== null) fs.writeFileSync(file, bytes);
  };
}

/** Does one action, then records its undo. A file or link is built beside its path and renamed into place. */
function applyAction(action: Action, undo: Undo[]): void {
  if (action.kind === 'exec') {
    const { cmd, args } = action;
    const removal = action.undo;
    // Recorded before the command runs: a command can register and still report failure.
    if (removal !== null) {
      undo.push({ removes: `${cmd} ${removal.removes}`, run: () => void runCli(cmd, removal.args) });
    }
    runCli(cmd, args);
    return;
  }
  if (action.kind === 'unlink') {
    const restore = restorer(action.path);
    fs.unlinkSync(action.path);
    undo.push({ run: restore });
    return;
  }
  const parent = path.dirname(action.path);
  const made = fs.mkdirSync(parent, { recursive: true });
  if (made !== undefined) undo.push({ run: () => fs.rmSync(made, { recursive: true, force: true }) });
  const restore = restorer(action.path);
  const staged = `${action.path}.nanoclaw-${process.pid}`;
  fs.rmSync(staged, { force: true });
  try {
    if (action.kind === 'write') fs.writeFileSync(staged, action.content);
    else fs.symlinkSync(action.target, staged);
    fs.renameSync(staged, action.path);
  } finally {
    fs.rmSync(staged, { force: true });
  }
  undo.push({ run: restore });
}

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function rollBack(undo: Undo[]): { files: string[]; removals: Map<string, string> } {
  const failed = { files: [] as string[], removals: new Map<string, string>() };
  for (const step of undo.reverse()) {
    try {
      step.run();
    } catch (err) {
      if (step.removes === undefined) failed.files.push(reasonOf(err));
      else failed.removals.set(step.removes, reasonOf(err));
    }
  }
  return failed;
}

/** Registrations these plans were to create that the CLIs still list, each with what its removal said if that failed. */
function leftRegistered(plans: Plan[], removals: Map<string, string>): string[] {
  const left: string[] = [];
  for (const plan of plans) {
    const created = plan.actions.flatMap((action) =>
      action.kind === 'exec' && action.undo ? [action.undo.removes] : [],
    );
    if (plan.registered === undefined || created.length === 0) continue;
    try {
      const now = plan.registered();
      for (const name of created.filter((made) => now.has(made))) {
        const why = removals.get(`${plan.cli} ${name}`);
        left.push(`${plan.cli} still registers ${name}${why === undefined ? '' : ` (${why})`}`);
      }
    } catch (err) {
      left.push(`could not read back what ${plan.cli} registers: ${reasonOf(err)}`);
    }
  }
  return left;
}

/** Every read, check and refusal of the host step. It changes nothing, so it runs before the run's first write. */
export function planHost(plugin: HostPlugin, clis: readonly HostCli[]): HostPlan {
  return { plugin, plans: clis.map((cli) => PLANNERS[cli](plugin)) };
}

export function describeHost({ plans }: HostPlan, dryRun: boolean): HostStep[] {
  return plans.map((plan) => ({
    cli: plan.cli,
    done: plan.actions.map((action) => describe(action, dryRun)),
    skipped: plan.skipped,
  }));
}

/**
 * Applies a plan as one transaction, without planning again. The Codex entries are the one input that exists only
 * after the run's manifests are written; they are bound to the snapshot the plan already took.
 */
export function applyHost(
  hostPlan: HostPlan,
  codex: { entries: HostPlugin['codex']; reason: string | null },
): HostStep[] {
  const { plans, plugin } = hostPlan;
  for (const plan of plans) {
    if (plan.cli === 'codex' && plan.before !== undefined) bindCodex(plan, plugin.dir, codex.entries, codex.reason);
  }
  const undo: Undo[] = [];
  let applied = 0;
  for (const [index, plan] of plans.entries()) {
    for (const action of plan.actions) {
      try {
        applyAction(action, undo);
        applied += 1;
      } catch (err) {
        const failed = rollBack(undo);
        const problems = [...failed.files, ...leftRegistered(plans.slice(0, index + 1), failed.removals)];
        const undone =
          problems.length === 0
            ? `undid the ${applied} step(s) this run had made`
            : `UNDO INCOMPLETE: ${problems.join('; ')}`;
        throw new Error(`host ${plan.cli}: ${reasonOf(err)}\n  ${undone}`, { cause: err });
      }
    }
  }
  return describeHost(hostPlan, false);
}
