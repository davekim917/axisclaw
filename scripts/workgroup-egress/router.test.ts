import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

import { allowSubprocess } from '../../src/test-hermeticity.js';

allowSubprocess(['sh']);
const root = 'scripts/workgroup-egress';

function start(fail: string, proxyIp = '172.29.0.1') {
  const dir = uniqueTmpRoot('vpn-start');
  fs.mkdirSync(dir);
  for (const cmd of ['awk', 'grep']) fs.symlinkSync('/usr/bin/' + cmd, path.join(dir, cmd));
  const log = path.join(dir, 'calls');
  fs.writeFileSync(log, '');
  const fake = `#!/bin/sh
cmd=\${0##*/}
echo "$cmd $*" >> "$LOG"
if [ "$FAIL" = "$cmd" ]; then exit 1; fi
case "$cmd $*" in
  'cat '*) echo 1 ;;
  'stat '*) echo '0:600:regular file' ;;
  'ip -o -4 addr show') echo '5: lan0@if4 inet 192.168.240.2/24' ;;
  'ip -4 route show default') echo 'default via 172.18.0.1 dev uplink0' ;;
  'ip route get '*) echo '10.70.0.1 dev wg0 src 10.70.0.2' ;;
esac
`;
  for (const cmd of ['cat', 'stat', 'ip', 'nft', 'wg', 'tail'])
    fs.writeFileSync(path.join(dir, cmd), fake, { mode: 0o700 });
  const script = fs.readFileSync(path.join(root, 'start'), 'utf8').replaceAll('/secret/', dir + '/');
  const result = spawnSync('/bin/sh', ['-s'], {
    input: script,
    encoding: 'utf8',
    env: {
      PATH: dir,
      FAIL: fail,
      LOG: log,
      ROUTER_IP: '192.168.240.2',
      ONECLI_PROXY_IP: proxyIp,
      WG_ADDRESS: '10.70.0.2',
      WG_DNS: '10.70.0.1',
      WG_ENDPOINT: '192.0.2.1:51820',
      WG_PEER: 'test-peer',
    },
  });
  return { status: result.status, stderr: result.stderr, calls: fs.readFileSync(log, 'utf8') };
}

it('publishes the gateway last, after the packet filter, full peer route and VPN resolver check', () => {
  const result = start('');
  expect(result.status, result.stderr).toBe(0);
  const steps = [
    'nft -D',
    'wg set wg0 private-key',
    'allowed-ips 0.0.0.0/0',
    'ip route add 192.0.2.1/32 via 172.18.0.1 dev uplink0',
    'ip route add 172.29.0.1/32 via 172.18.0.1 dev uplink0',
    'ip route replace default dev wg0',
    'ip route add unreachable default',
    'ip route get 10.70.0.1',
    'ip addr add 192.168.240.1/32 dev lan0',
  ];
  let index = -1;
  for (const step of steps) {
    const next = result.calls.indexOf(step);
    expect(next, step).toBeGreaterThan(index);
    index = next;
  }
});

it.each(['nft', 'wg', 'stat'])('does not publish a gateway after %s failure', (fail) => {
  const result = start(fail);
  expect(result.status).not.toBe(0);
  expect(result.calls).not.toContain('ip addr add 192.168.240.1');
});

it.each(['', '0.0.0.0', '127.0.0.1', '192.168.240.1', 'proxy.example.org'])(
  'rejects an unusable proxy address %s before forwarding',
  (ip) => {
    const result = start('', ip);
    expect(result.status).not.toBe(0);
    expect(result.calls).not.toContain('nft -D');
  },
);

it('limits the local exception to the host OneCLI proxy port and its replies', () => {
  const rules = fs.readFileSync(path.join(root, 'tunnel.nft'), 'utf8');
  const forward = rules.split('chain forward {')[1].split('chain output')[0];
  expect(forward).toContain('policy drop');
  expect(rules).toContain('iifname $lan ip saddr $subnet ip daddr $router tcp dport 10255 dnat to $hostgw');
  expect(rules).toContain('oifname $uplink ct status dnat ip daddr $hostgw tcp dport 10255 masquerade');
  const { calls } = start('', '172.28.0.1');
  expect(calls).toContain('-D router=192.168.240.2 -D hostgw=172.28.0.1');
  expect(calls).toContain('ip route add 172.28.0.1/32 via 172.18.0.1 dev uplink0');
  expect(
    forward
      .split('\n')
      .filter((line) => line.includes('accept'))
      .map((line) => line.trim()),
  ).toEqual([
    'iifname $lan oifname $uplink ct status dnat ip daddr $hostgw tcp dport 10255 accept',
    'iifname $uplink oifname $lan ct status dnat ct state established accept',
    'iifname $lan oifname "wg0" ip saddr $subnet accept',
    'iifname "wg0" oifname $lan ct state established,related accept',
  ]);
  expect(rules).toContain('ip saddr $subnet oifname "wg0" masquerade');
  expect(rules).toContain('oifname $uplink meta mark 51820 ip daddr $peer udp dport $port accept');
  expect(spawnSync('/bin/sh', ['-n', path.join(root, 'probe')]).status).toBe(0);
});
