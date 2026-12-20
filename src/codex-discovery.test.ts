import { describe, expect, it } from 'vitest';

import {
  listedMarketplace,
  MalformedCodexAnswer,
  pluginChoices,
  trustRows,
  userLayerVersion,
} from '../container/skills/pr-review-loop/scripts/codex-discovery.mjs';

const HOME = '/codex/home';
const MARKET = 'example-bootstrap';
const REPO = '/plugins/example';
const ALPHA = 'alpha@' + MARKET;
const OTHER = 'other@elsewhere';
const HOOK_A = ALPHA + ':hooks/run.json:session_start:0:0';
const HOOK_B = OTHER + ':hooks/run.json:stop:0:0';

// Keys and types of the live config/read and plugin/list answers of codex-cli 0.177; the values are invented.
const VALID = {
  config: {
    layers: [
      {
        name: { type: 'user', file: HOME + '/config.toml', profile: null },
        version: 'v1',
        config: {
          hooks: {
            state: {
              [HOOK_A]: { trusted_hash: 'sha256:a1', trusted_content_hash: 'sha256:a2' },
              [HOOK_B]: { enabled: true, trusted_hash: 'sha256:b1' },
            },
          },
          plugins: { [ALPHA]: { enabled: false }, [OTHER]: { enabled: true } },
        },
      },
      { name: { type: 'system', file: '/etc/codex/config.toml' }, version: 'v2', config: {} },
    ],
  },
  list: {
    marketplaces: [
      {
        name: MARKET,
        path: REPO + '/.agents/plugins/marketplace.json',
        interface: { displayName: 'Example' },
        plugins: [
          {
            id: ALPHA,
            remotePluginId: null,
            localVersion: '1.0.0',
            name: 'alpha',
            source: { type: 'local', path: REPO + '/plugins/alpha' },
            installed: true,
            enabled: true,
          },
        ],
      },
      { name: 'elsewhere', path: '/plugins/elsewhere/.agents/plugins/marketplace.json', plugins: [] },
    ],
    marketplaceLoadErrors: [],
    featuredPluginIds: [],
  },
};

type Parsed = ReturnType<typeof parse>;
const EXPECTED = {
  choices: [
    [ALPHA, false],
    [OTHER, true],
  ],
  market: {
    path: REPO + '/.agents/plugins/marketplace.json',
    plugins: [{ id: ALPHA, name: 'alpha', enabled: true, source: { type: 'local', path: REPO + '/plugins/alpha' } }],
  },
  version: 'v1',
  trust: [
    [HOOK_A, { hash: 'sha256:a1', contentHash: 'sha256:a2' }],
    [HOOK_B, { hash: 'sha256:b1' }],
  ],
};
const without = (change: Partial<typeof EXPECTED>) => ({ ...EXPECTED, ...change });
const USER = 'config.layers.0';

/** Read and allowed to be absent, each with the result written out by hand. */
const OPTIONAL: Record<string, typeof EXPECTED> = {
  [USER + '.name.profile']: EXPECTED,
  [USER + '.config.plugins']: without({ choices: [] }),
  [USER + '.config.plugins.' + ALPHA + '.enabled']: without({ choices: [[OTHER, true]] }),
  [USER + '.config.plugins.' + OTHER + '.enabled']: without({ choices: [[ALPHA, false]] }),
  [USER + '.config.hooks']: without({ trust: [] }),
  [USER + '.config.hooks.state']: without({ trust: [] }),
  [USER + '.config.hooks.state.' + HOOK_A + '.trusted_content_hash']: without({
    trust: [
      [HOOK_A, { hash: 'sha256:a1' }],
      [HOOK_B, { hash: 'sha256:b1' }],
    ],
  }),
};
/** The live answer sends these as null, which reads as absent. */
const NULLABLE = [USER + '.name.profile'];
/** In the live answers and never read: any change leaves the result as EXPECTED. */
const UNREAD = [
  USER + '.config.hooks.state.' + HOOK_B + '.enabled',
  'config.layers.1.name.file',
  'config.layers.1.version',
  'config.layers.1.config',
  'list.featuredPluginIds',
  'list.marketplaces.0.interface',
  'list.marketplaces.0.plugins.0.remotePluginId',
  'list.marketplaces.0.plugins.0.localVersion',
  'list.marketplaces.0.plugins.0.installed',
  'list.marketplaces.1.path',
  'list.marketplaces.1.plugins',
];
/** Tables keyed by id, where a missing entry is a different answer rather than a missing field. */
const MAPS = [USER + '.config.plugins', USER + '.config.hooks.state'];

type Key = string | number;
type Kind = 'null' | 'deleted' | 'a wrong type';
type Answer = typeof VALID;

function parse(answer: Answer) {
  return {
    choices: [...pluginChoices(answer.config, HOME)],
    market: listedMarketplace(answer.list, MARKET),
    version: userLayerVersion(answer.config, HOME),
    trust: [...trustRows(answer.config, HOME)],
  };
}
function paths(value: unknown, at: Key[] = []): Key[][] {
  if (typeof value !== 'object' || value === null) return [];
  const keys: Key[] = Array.isArray(value) ? value.map((_, i) => i) : Object.keys(value);
  return keys.flatMap((key) => [[...at, key], ...paths((value as Record<Key, unknown>)[key], [...at, key])]);
}
const label = (at: Key[]) => at.join('.');
const under = (at: Key[], names: string[]) =>
  names.some((name) => label(at) === name || label(at).startsWith(name + '.'));
function mutate(at: Key[], kind: Kind): Answer {
  const copy = structuredClone(VALID);
  let parent = copy as unknown as Record<Key, unknown>;
  for (const key of at.slice(0, -1)) parent = parent[key] as Record<Key, unknown>;
  const key = at.at(-1)!;
  if (kind === 'deleted') delete parent[key];
  else parent[key] = kind === 'null' ? null : wrongType(parent[key]);
  return copy;
}
function wrongType(value: unknown): unknown {
  if (Array.isArray(value)) return {};
  if (value === null || typeof value === 'string') return 7;
  if (typeof value === 'object') return [];
  if (typeof value === 'number') return '7';
  return 'true';
}
function expected(at: Key[], kind: string): Parsed | 'refused' {
  if (under(at, UNREAD)) return EXPECTED as Parsed;
  const name = label(at);
  if (kind === 'deleted' && name in OPTIONAL) return OPTIONAL[name] as Parsed;
  if (kind === 'null' && NULLABLE.includes(name)) return OPTIONAL[name] as Parsed;
  return 'refused';
}

describe('codex discovery and trust answers', () => {
  it('parses the live-shaped answers into exactly the values discovery and trust use', () => {
    expect(parse(VALID)).toEqual(EXPECTED);
  });

  const cases = paths(VALID).flatMap((at) => {
    const entry = typeof at.at(-1) === 'number' || MAPS.includes(label(at.slice(0, -1)));
    const kinds: Kind[] = entry ? ['null', 'a wrong type'] : ['null', 'a wrong type', 'deleted'];
    return kinds.map((kind) => [label(at), kind, at] as const);
  });
  it.each(cases)('%s set to %s', (_name, kind, at) => {
    const want = expected(at, kind);
    const answer = mutate(at, kind);
    if (want === 'refused') expect(() => parse(answer)).toThrow(MalformedCodexAnswer);
    else expect(parse(answer)).toEqual(want);
  });

  it.each([
    ['the string "false"', 'false'],
    ['the string "true"', 'true'],
    ['zero', 0],
  ])('refuses an enabled choice given as %s, which must never read as no opt-out', (_why, enabled) => {
    const answer = structuredClone(VALID);
    const settings = answer.config.layers[0].config as { plugins: Record<string, { enabled: unknown }> };
    settings.plugins[ALPHA].enabled = enabled;
    expect(() => parse(answer)).toThrow(
      new MalformedCodexAnswer('malformed codex answer: plugins.' + ALPHA + '.enabled is not a boolean'),
    );
  });

  it('refuses an entry whose id does not name its plugin, since the opt-out is read by id and the install by name', () => {
    const answer = structuredClone(VALID);
    answer.list.marketplaces[0].plugins[0].id = 'beta@' + MARKET;
    expect(() => parse(answer)).toThrow(MalformedCodexAnswer);
    expect(() => parse(answer)).toThrow('id beta@' + MARKET + ' is not alpha@' + MARKET);
  });

  it.each([
    ['two layers for the same file', (layers: unknown[]) => layers.push(structuredClone(layers[0])), '2 user layers'],
    [
      'only a profile layer',
      (layers: unknown[]) => ((layers[0] as { name: { profile: string } }).name.profile = 'work'),
      '0 user layers',
    ],
    [
      'a layer for another home',
      (layers: unknown[]) => ((layers[0] as { name: { file: string } }).name.file = '/other/config.toml'),
      '0 user layers',
    ],
  ])('refuses %s instead of picking one', (_why, change, message) => {
    const answer = structuredClone(VALID);
    change(answer.config.layers);
    expect(() => parse(answer)).toThrow(MalformedCodexAnswer);
    expect(() => parse(answer)).toThrow(message);
  });

  it('reads no marketplace as null and reports load errors with their paths', () => {
    expect(listedMarketplace({ marketplaces: [], marketplaceLoadErrors: [] }, MARKET)).toBeNull();
    expect(() =>
      listedMarketplace(
        { marketplaces: [], marketplaceLoadErrors: [{ message: 'catalog unavailable', marketplacePath: '/m.json' }] },
        MARKET,
      ),
    ).toThrow('marketplaceLoadErrors: catalog unavailable (/m.json)');
  });
});
