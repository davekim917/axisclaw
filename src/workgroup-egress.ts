import { isIPv4 } from 'node:net';

import { EGRESS_LOCKDOWN, EGRESS_NETWORK, WORKGROUP_EGRESS, WORKGROUP_EGRESS_ID } from './config.js';
import { runRuntime, RUNTIME_QUERY_TIMEOUT_MS } from './container-runtime.js';
import { carriesAgentIdentity, hostReachableProxy } from './onecli-agent-proxy.js';

export interface WorkgroupEgress {
  network: string;
  expectedIp: string;
  dns: string;
}

export function validateNetwork(name: unknown): asserts name is string | undefined {
  if (name !== undefined && (typeof name !== 'string' || !/^wg-[a-z0-9][a-z0-9-]{0,48}$/.test(name))) {
    throw new Error('network must be a wg- prefixed Docker network name');
  }
}

export function workgroupEgress(): WorkgroupEgress | undefined {
  if (WORKGROUP_EGRESS === undefined && !WORKGROUP_EGRESS_ID) return undefined;
  if (!WORKGROUP_EGRESS || !WORKGROUP_EGRESS_ID) throw new Error('Incomplete workgroup egress configuration');
  const policy = JSON.parse(WORKGROUP_EGRESS) as WorkgroupEgress;
  validateNetwork(policy.network);
  if (!policy.network || !isIPv4(policy.expectedIp) || !isIPv4(policy.dns) || /^(0|127|169\.254)\./.test(policy.dns))
    throw new Error('Invalid workgroup egress policy');
  return policy;
}

export function assertWorkgroupNetwork(resolved: string, network: string | undefined, stored: string): void {
  if (resolved !== WORKGROUP_EGRESS_ID && stored !== WORKGROUP_EGRESS_ID && network === undefined) return;
  if (!network || stored !== resolved || resolved !== WORKGROUP_EGRESS_ID || network !== workgroupEgress()?.network)
    throw new Error('Group network does not match host egress policy');
}

interface Network {
  Id: string;
  Name: string;
  Driver: string;
  Internal: boolean;
  EnableIPv6: boolean;
  Options: Record<string, string>;
  IPAM: { Config: { Subnet: string; IPRange: string; Gateway: string }[] };
  Containers: Record<string, { Name: string; IPv4Address: string }>;
}

const fullId = /^[a-f0-9]{64}$/;

export async function inspectWorkgroupNetwork({ network, dns }: WorkgroupEgress) {
  if (network === EGRESS_NETWORK || EGRESS_LOCKDOWN) throw new Error('Workgroup network conflicts with fleet lockdown');
  const net = JSON.parse(
    await runRuntime(['network', 'inspect', network, '--format', '{{json .}}'], RUNTIME_QUERY_TIMEOUT_MS),
  ) as Network;
  const [subnet] = net.IPAM.Config;
  const prefix = subnet?.Gateway?.slice(0, subnet.Gateway.lastIndexOf('.') + 1);
  if (
    typeof net.Id !== 'string' ||
    !fullId.test(net.Id) ||
    net.Name !== network ||
    net.Driver !== 'bridge' ||
    net.Internal !== false ||
    net.EnableIPv6 !== false ||
    net.Options['com.docker.network.bridge.inhibit_ipv4'] !== 'true' ||
    net.Options['com.docker.network.bridge.enable_ip_masquerade'] !== 'false' ||
    net.IPAM.Config.length !== 1 ||
    !prefix ||
    !isIPv4(subnet.Gateway) ||
    subnet.Gateway !== prefix + '1' ||
    subnet.Subnet !== prefix + '0/24' ||
    subnet.IPRange !== prefix + '128/25' ||
    dns.startsWith(prefix)
  ) {
    throw new Error('Unsafe workgroup network');
  }
  const router = Object.entries(net.Containers).find(
    ([, c]) => c.Name === network + '-router' && c.IPv4Address === prefix + '2/24',
  )?.[0];
  if (!router || !fullId.test(router)) throw new Error('Missing VPN router');
  return { id: net.Id, router, proxy: prefix + '2' };
}

export async function assertSurvivorNetwork(containerName: string): Promise<void> {
  const policy = workgroupEgress();
  if (!policy) throw new Error('Missing VPN policy');
  const { id } = await inspectWorkgroupNetwork(policy);
  const format =
    '[{{json .NetworkSettings.Networks}},{{json .HostConfig.Dns}},{{json .HostConfig.CapDrop}},{{json .HostConfig.CapAdd}},{{json .HostConfig.Privileged}},{{json .HostConfig.Sysctls}}]';
  const [networks, servers, dropped, added, privileged, sysctls] = JSON.parse(
    await runRuntime(['container', 'inspect', containerName, '--format', format], RUNTIME_QUERY_TIMEOUT_MS),
  ) as [Record<string, { NetworkID: string }>, string[], string[], string[] | null, boolean, Record<string, string>];
  if (
    privileged !== false ||
    sysctls?.['net.ipv6.conf.all.disable_ipv6'] !== '1' ||
    Object.keys(networks).length !== 1 ||
    networks[policy.network]?.NetworkID !== id ||
    servers.length !== 1 ||
    servers[0] !== policy.dns ||
    !dropped.some((cap) => cap.toUpperCase() === 'ALL') ||
    added?.length
  ) {
    throw new Error('Survivor does not match the VPN network, DNS or security settings');
  }
}

export function targetVpnProxy(args: string[], ip: string): void {
  let found = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i - 1] !== '-e') continue;
    const match = /^((?:https?|all|preview_https)_proxy)=(.*)$/i.exec(args[i]);
    if (!match) continue;
    const [, key, url] = match;
    if (!URL.canParse(url) || new URL(url).protocol !== 'http:' || !carriesAgentIdentity(url)) {
      throw new Error('Workgroup requires an authenticated OneCLI HTTP proxy');
    }
    args[i] = key + '=' + hostReachableProxy(url, { HTTPS_PROXY: 'http://' + ip + ':10255' });
    if (key.toLowerCase() === 'https_proxy') found = true;
  }
  if (!found) throw new Error('Missing OneCLI HTTPS proxy for workgroup');
}

async function checkedRoute(policy: WorkgroupEgress) {
  const route = await inspectWorkgroupNetwork(policy);
  const ip = (await runRuntime(['exec', route.router, '/probe', policy.dns], 15000)).trim();
  if (!isIPv4(ip)) throw new Error('No verified tunnel source address');
  return { ...route, correct: ip === policy.expectedIp };
}

export async function applyWorkgroupNetwork(network: string, args: string[]): Promise<void> {
  const policy = workgroupEgress();
  if (!policy || network !== policy.network) throw new Error('Invalid workgroup network');
  const route = await checkedRoute(policy);
  if (!route.correct) throw new Error('VPN source IP mismatch');
  targetVpnProxy(args, route.proxy);
  args.push(
    '--network',
    route.id,
    '--dns',
    policy.dns,
    '--dns-search',
    '.',
    '--sysctl',
    'net.ipv6.conf.all.disable_ipv6=1',
    '--add-host',
    'host.docker.internal:' + route.proxy,
  );
}

export async function probeWorkgroupEgress(policy: WorkgroupEgress): Promise<'healthy' | 'wrong IP'> {
  return (await checkedRoute(policy)).correct ? 'healthy' : 'wrong IP';
}
