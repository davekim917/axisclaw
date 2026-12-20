// Turns codex's config/read and plugin/list answers into exactly the values discovery uses, or throws. Nothing in
// here defaults or skips: an answer that is not the shape codex sends fails, so a malformed one can never read as
// "no opt-out".
import path from 'node:path';

export class MalformedCodexAnswer extends Error {}

function fail(what) {
  throw new MalformedCodexAnswer('malformed codex answer: ' + what);
}
const table = (value, what) =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value : fail(what + ' is not a table');
const list = (value, what) => (Array.isArray(value) ? value : fail(what + ' is not a list'));
const text = (value, what) => (typeof value === 'string' ? value : fail(what + ' is not a string'));
const flag = (value, what) => (typeof value === 'boolean' ? value : fail(what + ' is not a boolean'));
const has = (object, key) => Object.hasOwn(object, key);

/** The one layer read from <home>/config.toml with no profile. Every layer must be well formed to be passed over. */
export function userLayer(config, home) {
  const file = path.join(home, 'config.toml');
  const layers = list(table(config, 'config/read').layers, 'config/read layers');
  const matches = layers.filter((layer, i) => {
    const name = table(table(layer, 'layer ' + i).name, 'layer ' + i + ' name');
    if (text(name.type, 'layer ' + i + ' type') !== 'user') return false;
    const profile =
      has(name, 'profile') && name.profile !== null ? text(name.profile, 'layer ' + i + ' profile') : null;
    return text(name.file, 'layer ' + i + ' file') === file && profile === null;
  });
  if (matches.length !== 1) fail(matches.length + ' user layers for ' + file);
  return matches[0];
}

/** The user layer's own settings table. */
export function userConfig(config, home) {
  return table(userLayer(config, home).config, 'user layer config');
}

/** The user layer's version, which a config write must name. */
export function userLayerVersion(config, home) {
  const version = text(userLayer(config, home).version, 'user layer version');
  return version ? version : fail('user layer version is empty');
}

/** hook key -> the trust codex recorded for it in config.toml. */
export function trustRows(config, home) {
  const settings = userConfig(config, home);
  const rows = new Map();
  if (!has(settings, 'hooks')) return rows;
  const hooks = table(settings.hooks, 'hooks');
  if (!has(hooks, 'state')) return rows;
  for (const [key, entry] of Object.entries(table(hooks.state, 'hooks.state'))) {
    const row = table(entry, 'hooks.state.' + key);
    // An absent content hash stays absent, as in the trust a write sends for a single-hash fingerprint.
    rows.set(key, {
      hash: text(row.trusted_hash, 'hooks.state.' + key + '.trusted_hash'),
      ...(has(row, 'trusted_content_hash')
        ? { contentHash: text(row.trusted_content_hash, 'hooks.state.' + key + '.trusted_content_hash') }
        : {}),
    });
  }
  return rows;
}

/** id -> enabled, for each plugin whose table in config.toml sets enabled. */
export function pluginChoices(config, home) {
  const settings = userConfig(config, home);
  const choices = new Map();
  if (!has(settings, 'plugins')) return choices;
  for (const [id, entry] of Object.entries(table(settings.plugins, 'plugins'))) {
    const choice = table(entry, 'plugins.' + id);
    if (has(choice, 'enabled')) choices.set(id, flag(choice.enabled, 'plugins.' + id + '.enabled'));
  }
  return choices;
}

/** The named marketplace's path and entries, or null when plugin/list does not list it. */
export function listedMarketplace(answer, marketplace) {
  const result = table(answer, 'plugin/list');
  const errors = list(result.marketplaceLoadErrors, 'marketplaceLoadErrors').map((error, i) => {
    const entry = table(error, 'marketplaceLoadErrors ' + i);
    return (
      text(entry.message, 'marketplaceLoadErrors ' + i + ' message') +
      ' (' +
      text(entry.marketplacePath, 'marketplaceLoadErrors ' + i + ' marketplacePath') +
      ')'
    );
  });
  if (errors.length) throw new Error('marketplaceLoadErrors: ' + errors.join(', '));
  const markets = list(result.marketplaces, 'marketplaces').filter(
    (market, i) => text(table(market, 'marketplace ' + i).name, 'marketplace ' + i + ' name') === marketplace,
  );
  if (markets.length > 1) fail(markets.length + ' marketplaces named ' + marketplace);
  if (!markets.length) return null;
  const [market] = markets;
  return {
    path: text(market.path, marketplace + ' path'),
    plugins: list(market.plugins, marketplace + ' plugins').map((plugin, i) => {
      const what = marketplace + ' plugin ' + i;
      const entry = table(plugin, what);
      const source = table(entry.source, what + ' source');
      const id = text(entry.id, what + ' id');
      const name = text(entry.name, what + ' name');
      // The opt-out is keyed by id and the install by name, so the two must name the same plugin.
      if (id !== name + '@' + marketplace) fail(what + ' id ' + id + ' is not ' + name + '@' + marketplace);
      return {
        id,
        name,
        enabled: flag(entry.enabled, what + ' enabled'),
        source: { type: text(source.type, what + ' source type'), path: text(source.path, what + ' source path') },
      };
    }),
  };
}
