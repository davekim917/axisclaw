// codex itself answers (`hooks/list`), so feature flags, trust rows and TOML syntax are judged as codex judges them.
//
//   codex-hook-set.mjs <codex-home> [app-server config flags…]
//     prints the hooks codex dispatches under that home: source, home-relative key, handler hash.
//   codex-hook-set.mjs --discover <home> <bootstrap-checkout>
//     prints every Bootstrap marketplace entry the home lists: whether it is enabled, and whether config.toml sets
//     enabled = false for it (a person turned it off). That is the only opt-out codex leaves a record of: `codex
//     plugin remove` (0.177) deletes the plugin's config table and cache, so a removed plugin looks never installed.
//   codex-hook-set.mjs --refresh <home> <bootstrap-checkout> <plugin-names-json>
//     installs each named plugin from the checkout through codex's native install.
//   codex-hook-set.mjs --reviewed <home> <installed-plugin-ids-json>
//     updater mode: trusts each enabled, untrusted or modified hook of the named Bootstrap plugins in the home's
//     plugin cache. The updater names only plugins it verified byte-identical to canonical main and then refreshed.
//   codex-hook-set.mjs --sync <from-home> <to-home> [app-server config flags…]
//     trusts, under <to-home>, each user hooks.json or Bootstrap hook <from-home> already dispatches whose handler in <to-home> is enabled,
//     byte-identical (same hash) and untrusted only; prints the rows it trusted. It never trusts a hook <from-home>
//     does not, never enables one, and writes only <to-home>'s own hook trust rows, through codex's config write.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { listedMarketplace, pluginChoices, trustRows, userLayerVersion } from './codex-discovery.mjs';
import { assertHostCodexCredential } from './codex-home-guard.mjs';

const marketplace = 'davekim917-bootstrap';
const discovering = process.argv[2] === '--discover';
const refreshing = process.argv[2] === '--refresh';
const reviewed = process.argv[2] === '--reviewed';
const sync = reviewed || process.argv[2] === '--sync';
const [from, to] = reviewed
  ? [process.argv[3], process.argv[3]]
  : sync
    ? process.argv.slice(3, 5)
    : [process.argv[2], undefined];
const installed = reviewed ? new Set(JSON.parse(process.argv[4])) : null;
const flags = reviewed || refreshing || discovering ? [] : process.argv.slice(sync ? 5 : 3);
if (!from || (sync && !to)) {
  console.error('usage: codex-hook-set.mjs [--sync <from-home>] <codex-home> [app-server config flags…]');
  process.exit(2);
}

function appServer(home, requests) {
  assertHostCodexCredential(home);
  return new Promise((resolve, reject) => {
    const server = spawn(process.env.CODEX_REAL_BIN || 'codex', ['app-server', '--listen', 'stdio://', ...flags], {
      env: { ...process.env, CODEX_HOME: home },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const stop = (message) => {
      clearTimeout(timer);
      server.removeAllListeners('close');
      server.kill('SIGKILL');
      reject(new Error(message));
    };
    const timer = setTimeout(() => stop('no answer within 30s'), 30_000);
    server.on('error', (err) => stop(err.message));
    server.stdin.on('error', (err) => stop(err.message));
    server.on('close', (code) => stop(`app-server exited (${code}) before answering`));
    const send = (id, method, params) =>
      server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const results = [];
    readline.createInterface({ input: server.stdout }).on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof msg.id !== 'number' || msg.method) return;
      if (msg.error)
        return stop(`${msg.id === 1 ? 'initialize' : requests[msg.id - 2].method} failed: ${msg.error.message}`);
      if (msg.id > 1) results.push(msg.result);
      const next = requests[msg.id - 1];
      if (next) {
        send(msg.id + 1, next.method, next.params);
        return;
      }
      clearTimeout(timer);
      server.removeAllListeners('close');
      server.kill('SIGTERM');
      resolve(results);
    });
    send(1, 'initialize', { clientInfo: { name: 'codex-exec', version: '1.0.0' }, capabilities: {} });
  });
}

const dispatched = (hook) =>
  hook?.enabled === true && ['trusted', 'managed'].includes(String(hook.trustStatus).toLowerCase());

const configRequest = { method: 'config/read', params: { includeLayers: true } };

async function hooksOf(home, writable = false) {
  const requests = [{ method: 'hooks/list', params: {} }];
  if (writable) requests.unshift(configRequest);
  const results = await appServer(home, requests);
  const list = results.at(-1);
  const config = writable ? results[0] : undefined;
  const version = writable ? userLayerVersion(config, home) : undefined;
  if (!Array.isArray(list?.data)) throw new Error('hooks/list response has no data array');
  const prefixes = [home, fs.realpathSync(home)].map((dir) => `${dir.replace(/\/+$/, '')}/`);
  if (reviewed) {
    if (!list.data.length || list.data.some((g) => !Array.isArray(g.hooks))) throw new Error('incomplete hooks/list');
    const issues = list.data.flatMap((g) => [...(g.errors ?? []), ...(g.warnings ?? [])]);
    if (issues.length) throw new Error('hook discovery: ' + JSON.stringify(issues));
  }
  const entries = list.data
    .flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : []))
    .map((hook) => {
      const key = String(hook.key);
      const prefix = prefixes.find((p) => key.startsWith(p));
      return { hook, relativeKey: prefix ? key.slice(prefix.length) : key };
    });
  return { entries, version };
}

function inside(file, dir) {
  try {
    return fs.realpathSync(file).startsWith(fs.realpathSync(dir) + path.sep);
  } catch {
    return false;
  }
}

function syncSource(source, { hook, relativeKey }) {
  const user = hook.source === 'user' && hook.trustStatus === 'untrusted' && relativeKey.startsWith('hooks.json:');
  const plugin =
    hook.source === 'plugin' && hook.pluginId?.endsWith('@' + marketplace) && hook.key.startsWith(hook.pluginId + ':');
  if (!user && !plugin) return undefined;
  return source.find(
    (entry) =>
      entry.relativeKey === relativeKey &&
      entry.hook.source === hook.source &&
      entry.hook.currentHash &&
      entry.hook.currentHash === hook.currentHash,
  );
}

async function discover(home, repo) {
  const [config, answer] = await appServer(home, [
    configRequest,
    { method: 'plugin/list', params: { marketplaceKinds: ['local'] } },
  ]);
  const choices = pluginChoices(config, home);
  const market = listedMarketplace(answer, marketplace);
  if (!market) return [];
  if (market.path !== path.join(repo, '.agents/plugins/marketplace.json'))
    throw new Error('unexpected Bootstrap marketplace path');
  for (const plugin of market.plugins) {
    if (plugin.source.type !== 'local' || !plugin.source.path.startsWith(path.join(repo, 'plugins') + path.sep))
      throw new Error('unexpected Bootstrap source: ' + plugin.id);
  }
  return market.plugins.map((p) => ({
    name: p.name,
    id: p.id,
    directory: path.relative(repo, p.source.path),
    enabled: p.enabled,
    disabled: choices.get(p.id) === false,
  }));
}

async function refresh(home, repo, names) {
  // Reconcile alone keeps a stale cache at the same version. Codex's native install replaces it.
  const marketplacePath = path.join(repo, '.agents/plugins/marketplace.json');
  await appServer(
    home,
    names.map((pluginName) => ({ method: 'plugin/install', params: { marketplacePath, pluginName } })),
  );
  return '';
}

let writeAttempted = false;
async function writeTrust(home, hooks, expectedVersion, issues) {
  const trust = Object.fromEntries(
    hooks.map(({ key, currentHash }) => {
      const [trusted_hash, trusted_content_hash] = currentHash.split('/');
      return [key, { trusted_hash, trusted_content_hash }];
    }),
  );
  writeAttempted = true;
  let acknowledged = false;
  try {
    const [result] = await appServer(home, [
      {
        method: 'config/batchWrite',
        params: { expectedVersion, edits: [{ keyPath: 'hooks.state', mergeStrategy: 'upsert', value: trust }] },
      },
    ]);
    acknowledged = ['ok', 'okOverridden'].includes(result?.status);
    if (result?.status !== 'ok') issues.push('config/batchWrite returned ' + result?.status);
  } catch (err) {
    issues.push('config/batchWrite: ' + err.message);
  }
  let persisted = Object.keys(trust);
  if (!acknowledged) {
    try {
      const [config] = await appServer(home, [configRequest]);
      const rows = trustRows(config, home);
      persisted = Object.keys(trust).filter((key) => {
        const row = rows.get(key);
        return row?.hash === trust[key].trusted_hash && row?.contentHash === trust[key].trusted_content_hash;
      });
      issues.push('User-layer trust after write error: ' + (persisted.join(', ') || 'none'));
    } catch (err) {
      persisted = null;
      issues.push('Write outcome unknown: ' + err.message);
    }
  }

  const active = [];
  try {
    const after = (await hooksOf(home)).entries;
    for (const hook of hooks) {
      if (
        after.some(
          ({ hook: current }) =>
            current.key === hook.key && current.currentHash === hook.currentHash && dispatched(current),
        )
      )
        active.push(hook.key);
      else issues.push('not dispatching: ' + hook.key);
    }
  } catch (err) {
    issues.push((persisted?.length ? 'Trust persisted, dispatch unverified: ' : 'Dispatch unverified: ') + err.message);
  }
  return {
    changed: persisted === null ? null : persisted.length > 0,
    verified: persisted?.length === hooks.length && active.length === hooks.length,
    persisted,
    active,
    issues,
  };
}

async function main() {
  if (discovering) return JSON.stringify(await discover(process.argv[3], process.argv[4]));
  if (refreshing) return refresh(process.argv[3], process.argv[4], JSON.parse(process.argv[5]));
  if (!sync) {
    const rows = (await hooksOf(from)).entries
      .filter(({ hook }) => dispatched(hook))
      .map(({ hook, relativeKey }) => [hook.source ?? '', relativeKey, hook.currentHash ?? ''].join('\t'));
    return rows.length ? rows.join('\n') + '\n' : '';
  }
  const source = from === to ? [] : (await hooksOf(from)).entries.filter(({ hook }) => dispatched(hook));
  const { entries, version } = await hooksOf(to, reviewed);
  const issues = [];
  const approved = [];
  for (const entry of entries) {
    const { hook, relativeKey } = entry;
    if (hook.enabled !== true || dispatched(hook)) continue;
    const match = syncSource(source, entry);
    if (!reviewed) {
      if (match) approved.push(entry);
      continue;
    }
    const [name, market] = String(hook.pluginId).split('@');
    const root = path.join(to, 'plugins/cache', marketplace, name);
    if (
      hook.source !== 'plugin' ||
      market !== marketplace ||
      !installed.has(hook.pluginId) ||
      !hook.sourcePath?.startsWith(root + path.sep) ||
      !inside(hook.sourcePath, root) ||
      !hook.key.startsWith(hook.pluginId + ':')
    )
      issues.push(relativeKey + ': outside refreshed Bootstrap plugins (manual approval)');
    else if (
      !/^sha256:[a-f0-9]{64}\/sha256:[a-f0-9]{64}$/.test(hook.currentHash) ||
      hook.isManaged ||
      hook.environmentId != null ||
      !['modified', 'untrusted'].includes(hook.trustStatus)
    )
      issues.push(relativeKey + ': unexpected hook state or fingerprint');
    else approved.push(entry);
  }
  const result = approved.length
    ? await writeTrust(
        to,
        approved.map(({ hook }) => hook),
        version,
        issues,
      )
    : { changed: false, verified: true, persisted: [], active: [], issues };
  if (reviewed) return JSON.stringify(result);
  if (issues.length) console.error('codex-hook-set: ' + issues.join('\n'));
  if (!result.verified) throw new Error('incomplete hook trust sync');
  return approved.map(({ hook, relativeKey }) => [hook.source, relativeKey].join('\t') + '\n').join('');
}

main()
  .then((output) => process.stdout.write(output, () => process.exit(0)))
  .catch((err) => {
    if (reviewed && !writeAttempted) {
      fs.writeSync(
        1,
        JSON.stringify({ changed: false, issues: ['No write attempted: ' + err.message], verified: false, active: [] }),
      );
      process.exit(0);
    }
    console.error('codex-hook-set: ' + (refreshing || discovering ? process.argv[3] + ': ' : '') + err.message);
    process.exit(1);
  });
