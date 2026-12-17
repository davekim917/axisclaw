#!/usr/bin/env node
/**
 * `docker` for tests. `run` executes the container's command on this host, with each bind mount's container path mapped
 * back to its source (a nested one showing through its parent), each tmpfs to a fresh directory, and only the `-e` variables and PATH set; `inspect` prints
 * FAKE_DOCKER_IMAGE_ID. Calls are logged to FAKE_DOCKER_LOG, one JSON line each; FAKE_DOCKER_NO_IMAGE fails `run` as a
 * missing image does. FAKE_DOCKER_CLAUDE is the Claude Code CLI the guard validation runs in place of the image's.
 * FAKE_DOCKER_KILLED exits 137 without running, as a container SIGKILLed at its time limit does; FAKE_DOCKER_SIGKILLED
 * kills this client itself; FAKE_DOCKER_OOM_KILLS is the oom_kill count the container's cgroup memory.events reports.
 */
import { appendFileSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
if (process.env.FAKE_DOCKER_LOG) appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(args) + '\n');
if (args[0] === 'inspect' || (args[0] === 'image' && args[1] === 'inspect')) {
  if (!process.env.FAKE_DOCKER_IMAGE_ID) {
    process.stderr.write('Error: No such image\n');
    process.exit(1);
  }
  process.stdout.write(process.env.FAKE_DOCKER_IMAGE_ID + '\n');
  process.exit(0);
}
if (args[0] !== 'run') process.exit(args[0] === 'kill' ? 0 : 1);
if (process.env.FAKE_DOCKER_NO_IMAGE) {
  process.stderr.write("Unable to find image 'nanoclaw-agent:test' locally\n");
  process.exit(125);
}
if (process.env.FAKE_DOCKER_KILLED) process.exit(137);
if (process.env.FAKE_DOCKER_SIGKILLED) process.kill(process.pid, 'SIGKILL');
const mounts = [];
const tmpfs = [];
const cgroup = mkdtempSync(path.join(tmpdir(), 'fake-cgroup-'));
writeFileSync(path.join(cgroup, 'memory.events'), `oom 0\noom_kill ${process.env.FAKE_DOCKER_OOM_KILLS || 0}\n`);
mounts.push([cgroup, '/sys/fs/cgroup']);
const env = { PATH: process.env.PATH };
if (process.env.FAKE_DOCKER_CLAUDE) env.NANOCLAW_GUARD_PROBE_CLAUDE = process.env.FAKE_DOCKER_CLAUDE;
const image = args.indexOf('KILL') - 2;
for (let i = 1; i < image; i++) {
  if (args[i] === '-v') mounts.push(args[i + 1].split(':'));
  if (args[i] === '--tmpfs') tmpfs.push([mkdtempSync(path.join(tmpdir(), 'fake-tmpfs-')), args[i + 1].split(':')[0]]);
  if (args[i] === '-e') {
    const [key, ...value] = args[i + 1].split('=');
    env[key] = value.join('=');
  }
}
// A mount inside another shows through it, as in a container: the outer one is seen through a scratch directory holding
// a link to each of its entries and to each mount directly inside it. The innermost target is remapped first.
const views = [];
for (const outer of mounts) {
  const inner = mounts.filter(([, target]) => path.dirname(target) === outer[1]);
  if (inner.length === 0) continue;
  const view = mkdtempSync(path.join(tmpdir(), 'fake-mount-'));
  views.push(view);
  for (const entry of readdirSync(outer[0])) symlinkSync(path.join(outer[0], entry), path.join(view, entry));
  for (const [source, target] of inner) {
    rmSync(path.join(view, path.basename(target)), { force: true });
    symlinkSync(source, path.join(view, path.basename(target)));
  }
  outer[0] = view;
}
mounts.sort((a, b) => b[1].length - a[1].length);
// Tmpfs first: a mount's source, once substituted, may itself sit under a tmpfs target such as /tmp.
const remap = (value) =>
  [...tmpfs, ...mounts].reduce((text, [source, target]) => text.split(target).join(source), value);
for (const key of Object.keys(env)) env[key] = remap(env[key]);
const command = args.slice(args.indexOf('KILL') + 2);
const run = spawnSync(command[0], command.slice(1).map(remap), { env, stdio: 'inherit' });
for (const dir of [...tmpfs.map(([source]) => source), ...views, cgroup]) rmSync(dir, { recursive: true, force: true });
process.exit(run.status ?? 1);
