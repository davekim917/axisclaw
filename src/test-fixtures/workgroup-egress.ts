export const policy = { network: 'wg-blue', dns: '10.70.0.1', expectedIp: '192.0.2.99' };
export const router = 'a'.repeat(64);
export const network = {
  Id: 'b'.repeat(64),
  Name: 'wg-blue',
  Driver: 'bridge',
  Internal: false,
  EnableIPv6: false,
  Options: {
    'com.docker.network.bridge.inhibit_ipv4': 'true',
    'com.docker.network.bridge.enable_ip_masquerade': 'false',
  },
  IPAM: { Config: [{ Subnet: '192.168.240.0/24', IPRange: '192.168.240.128/25', Gateway: '192.168.240.1' }] },
  Containers: {
    [router]: { Name: 'wg-blue-router', IPv4Address: '192.168.240.2/24' },
  },
};
export const settings = [
  { 'wg-blue': { NetworkID: network.Id } },
  [policy.dns],
  ['ALL'],
  null,
  false,
  { 'net.ipv6.conf.all.disable_ipv6': '1' },
];
