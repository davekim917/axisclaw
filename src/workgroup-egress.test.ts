import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const advertised = new URL('http://proxy.example.org:3128');
advertised.username = 'demo';
advertised.password = 'pass';

const h = vi.hoisted(() => ({
  setting: undefined as string | undefined,
  data: uniqueTmpRoot('workgroup-egress'),
  groups: uniqueTmpRoot('workgroup-egress-groups'),
  run: vi.fn(),
  notify: vi.fn(),
}));

vi.mock('./config.js', async (original) => ({
  ...(await original<typeof import('./config.js')>()),
  DATA_DIR: h.data,
  GROUPS_DIR: h.groups,
  WORKGROUP_EGRESS_ID: 'blue',
  get WORKGROUP_EGRESS() {
    return h.setting ?? JSON.stringify(policy);
  },
  EGRESS_LOCKDOWN: false,
}));
vi.mock('./container-runtime.js', async (original) => ({
  ...(await original<typeof import('./container-runtime.js')>()),
  runRuntime: h.run,
}));
vi.mock('./notify-owner.js', () => ({ notifyOwner: h.notify }));
vi.mock('./onecli-apply.js', async (original) => ({
  ...(await original<typeof import('./onecli-apply.js')>()),
  applyOnecliContainerConfig: async (args: string[], options: { addHostMapping: boolean }) => {
    expect(options.addHostMapping).toBe(false);
    args.push('-e', 'HTTPS_PROXY=' + advertised.href, '-e', 'http_proxy=http://demo:pass@192.0.2.10:3128');
    return { applied: true, attempts: 1, durationsMs: [0], attemptDiagnoses: [] };
  },
}));

import { readContainerConfigForSpawn, updateContainerConfig, writeContainerConfig } from './container-config.js';
import { buildContainerArgs } from './container-runner.js';
import { closeDb, initMigratedTestDb } from './db/index.js';
import { _listSweepRegistrationsForTesting, type SweepTickContext } from './host-sweep.js';
import './modules/sweep-egress/index.js';
import {
  applyWorkgroupNetwork,
  assertSurvivorNetwork,
  assertWorkgroupNetwork,
  inspectWorkgroupNetwork,
  targetVpnProxy,
} from './workgroup-egress.js';

import { network, router, settings, policy } from './test-fixtures/workgroup-egress.js';

const file = path.join(h.groups, 'blue', 'container.json');
const agent = { id: 'ag-blue', name: 'Blue', folder: 'blue', agent_provider: null, created_at: '' };

beforeEach(() => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(h.data, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ network: 'wg-blue', tools: ['aws', 'snowflake'] }));
  h.run.mockReset().mockImplementation(async (args: string[]) => {
    if (args[0] === 'network') return JSON.stringify(network);
    if (args[0] === 'container' && args[1] === 'inspect') return JSON.stringify(settings);
    if (args[0] === 'exec' && args[1] === router) return policy.expectedIp;
    throw new Error('Unexpected runtime call');
  });
});
afterEach(() => {
  h.setting = undefined;
  vi.unstubAllEnvs();
});

describe('workgroup network', () => {
  it('survives an unrelated edit and refuses a missing, malformed, absent or mismatched opt-in', async () => {
    const read = () => {
      const config = readContainerConfigForSpawn('blue', true);
      assertWorkgroupNetwork('blue', config.network, 'blue');
      return config;
    };
    await updateContainerConfig('blue', (c) => {
      c.groupName = 'New';
    });
    expect(read().network).toBe('wg-blue');
    expect(() => writeContainerConfig('blue', { ...read(), network: 'host' })).toThrow(/network/);
    for (const bad of ['bridge', 'none', 'host', 'container:other', 'wg-other', 'wg-a,alias=b', null, 1, undefined]) {
      fs.writeFileSync(file, JSON.stringify({ network: bad }));
      expect(read).toThrow(/network/);
    }
    fs.writeFileSync(file, '{');
    expect(read).toThrow();
    fs.unlinkSync(file);
    expect(read).toThrow();
    expect(readContainerConfigForSpawn('other', false).network).toBeUndefined();
  });

  it.each(['{', '{}', '{"network":"wg-blue","expectedIp":"bad"}', '{"network":"host","expectedIp":"192.0.2.1"}'])(
    'isolates bad router settings %s from nonmembers',
    (setting) => {
      h.setting = setting;
      expect(() => assertWorkgroupNetwork('other', undefined, 'other')).not.toThrow();
      expect(() => assertWorkgroupNetwork('blue', 'wg-blue', 'blue')).toThrow();
      expect(() => assertWorkgroupNetwork('blue', 'wg-blue', 'other')).toThrow();
      expect(() => assertWorkgroupNetwork('other', 'wg-blue', 'other')).toThrow();
    },
  );

  it('keeps the injected OneCLI proxy on the sole network and direct TLS exclusions intact', async () => {
    await initMigratedTestDb();
    vi.stubEnv('GITHUB_TOKEN', 'dummy');
    try {
      const config = readContainerConfigForSpawn('blue', false);
      const args = await buildContainerArgs([], 'c', 's', agent, config, 'claude', {});
      expect(args).toContain('HTTPS_PROXY=http://demo:pass@192.168.240.2:10255');
      expect(args).toContain('http_proxy=http://demo:pass@192.168.240.2:10255');
      expect(args.filter((a) => a.includes('host.docker.internal:') && !a.includes('='))).toEqual([
        'host.docker.internal:192.168.240.2',
      ]);
      expect(args).not.toContain('--add-host=host.docker.internal:host-gateway');
      expect(args.filter((_, i) => args[i - 1] === '--network')).toEqual([network.Id]);
      expect(args.filter((_, i) => args[i - 1] === '--dns')).toEqual([policy.dns]);
      expect(args).toContain('net.ipv6.conf.all.disable_ipv6=1');
      expect(args).toContainEqual(expect.stringMatching(/^NO_PROXY=.*snowflakecomputing\.com.*amazonaws\.com/));
      expect(args).not.toContain('--cap-add');
      expect(args[args.indexOf('--cap-drop') + 1]).toBe('ALL');
      await expect(
        buildContainerArgs([], 'c', 's', agent, { ...config, security: { capAdd: ['NET_ADMIN'] } }, 'claude', {}),
      ).rejects.toThrow(/security/);
      const ordinary = await buildContainerArgs(
        [],
        'c',
        's',
        { ...agent, folder: 'other' },
        readContainerConfigForSpawn('other', false),
        'claude',
        {},
      );
      expect(ordinary).toContain('HTTPS_PROXY=' + advertised.href);
      expect(ordinary).not.toContain('--network');
      expect(ordinary).not.toContain('--dns');
      if (process.platform === 'linux') expect(ordinary).toContain('--add-host=host.docker.internal:host-gateway');
      expect(h.run).toHaveBeenCalledTimes(2);
    } finally {
      await closeDb();
    }
  });

  it.each([
    { Id: undefined },
    { Id: 'wg-blue' },
    { Id: 'f'.repeat(12) },
    { Internal: true },
    { EnableIPv6: true },
    { Options: {} },
    { Containers: {} },
    { IPAM: { Config: [] } },
    { Name: 'wrong' },
  ])('rejects an unsafe or missing network %j', async (change) => {
    h.run.mockResolvedValueOnce(JSON.stringify({ ...network, ...change }));
    await expect(inspectWorkgroupNetwork(policy)).rejects.toThrow();
  });

  it.each(['http://proxy.example.org:1234', 'https://demo:pass@192.0.2.10', 'broken'])(
    'refuses missing identity or unsupported proxy transport %s',
    (url) => {
      expect(() => targetVpnProxy(['-e', 'HTTPS_PROXY=' + url], '192.168.240.2')).toThrow(/authenticated/);
      expect(() => targetVpnProxy([], '192.168.240.2')).toThrow(/Missing/);
    },
  );

  it('preserves preview and main identities on the local host proxy route', () => {
    const args = [
      '-e',
      'HTTPS_PROXY=' + advertised.href,
      '-e',
      'PREVIEW_HTTPS_PROXY=http://preview:restricted@192.0.2.44:8443',
    ];
    targetVpnProxy(args, '192.168.240.2');
    expect(args).toEqual([
      '-e',
      'HTTPS_PROXY=http://demo:pass@192.168.240.2:10255',
      '-e',
      'PREVIEW_HTTPS_PROXY=http://preview:restricted@192.168.240.2:10255',
    ]);
  });

  it('refuses survivors with a stale or additional network, host DNS, privileges or IPv6', async () => {
    for (const [index, value] of [
      [0, { 'wg-blue': { NetworkID: network.Id }, bridge: {} }],
      [0, { 'wg-blue': { NetworkID: 'a'.repeat(64) } }],
      [1, ['127.0.0.11']],
      [2, []],
      [3, ['NET_ADMIN']],
      [4, true],
      [5, {}],
    ] as const) {
      const bad: unknown[] = [...settings];
      bad[index] = value;
      h.run.mockResolvedValueOnce(JSON.stringify(network)).mockResolvedValueOnce(JSON.stringify(bad));
      await expect(assertSurvivorNetwork('session')).rejects.toThrow(/Survivor/);
    }
  });

  it('refuses a failed or wrong exit before emitting any network or proxy flags', async () => {
    for (const result of ['ok', '192.0.2.7', '']) {
      const args = ['-e', 'HTTPS_PROXY=' + advertised.href];
      h.run.mockResolvedValueOnce(JSON.stringify(network));
      if (result) h.run.mockResolvedValueOnce(result);
      else h.run.mockRejectedValueOnce(new Error('down'));
      await expect(applyWorkgroupNetwork(network.Name, args)).rejects.toThrow();
      expect(args).toEqual(['-e', 'HTTPS_PROXY=' + advertised.href]);
    }
    await expect(inspectWorkgroupNetwork({ ...policy, dns: '192.168.240.1' })).rejects.toThrow(/Unsafe/);
  });

  it('the registered sweep retries failed deliveries, deduplicates, and reports wrong source and recovery', async () => {
    const duty = _listSweepRegistrationsForTesting().duties.find((d) => d.name === 'egress-network-reheal')!;
    const tick = async (ip: string) => {
      h.run.mockResolvedValueOnce(JSON.stringify(network));
      if (ip) h.run.mockResolvedValueOnce(ip);
      else h.run.mockRejectedValueOnce(new Error('tunnel unavailable'));
      await duty.run({} as SweepTickContext);
      await new Promise((resolve) => setImmediate(resolve));
    };
    h.notify.mockResolvedValueOnce({ code: 1 }).mockResolvedValue({ code: 0 });
    await tick('');
    await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(1));
    await tick('');
    await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(2));
    await tick('');
    expect(h.notify).toHaveBeenCalledTimes(2);
    expect(h.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ dmOnly: true, body: expect.stringContaining('unreachable') }),
    );
    await tick('192.0.2.5');
    await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(3));
    expect(h.notify).toHaveBeenLastCalledWith(expect.objectContaining({ body: expect.stringContaining('wrong IP') }));
    await tick(policy.expectedIp);
    await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(4));
    expect(h.notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: expect.stringContaining('recovered') }));
    expect(h.run).toHaveBeenLastCalledWith(['exec', router, '/probe', policy.dns], 15000);
  });
});
