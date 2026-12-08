import fs from 'node:fs';
import path from 'node:path';

/**
 * A fake /proc under root for HEAVY_LINE_PROC_ROOT: 8 CPUs, all idle, with CPU counters that keep advancing so the
 * line can measure idle CPUs, CPU pressure `pressure` percent, and `memAvailableMiB` of 16 GiB available. With
 * `slice`, the calling user's slice has that memory limit, use and memory pressure. Returns the function that stops the counters.
 */
export function fakeHost(
  root: string,
  memAvailableMiB: number,
  pressure = 0,
  slice?: {
    maxMiB: number;
    currentMiB: number;
    inactiveFileMiB?: number;
    slabReclaimableMiB?: number;
    memSome10?: number;
  },
): () => void {
  if (slice) {
    const dir = path.join(root, `sys/fs/cgroup/user.slice/user-${process.getuid?.() ?? 0}.slice`);
    const bytes = (mib: number) => String(mib * 1024 * 1024);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'memory.max'), `${bytes(slice.maxMiB)}\n`);
    fs.writeFileSync(path.join(dir, 'memory.current'), `${bytes(slice.currentMiB)}\n`);
    fs.writeFileSync(
      path.join(dir, 'memory.stat'),
      `anon ${bytes(slice.currentMiB)}\ninactive_file ${bytes(slice.inactiveFileMiB ?? 0)}\nslab_reclaimable ${bytes(slice.slabReclaimableMiB ?? 0)}\n`,
    );
    fs.writeFileSync(
      path.join(dir, 'memory.pressure'),
      `some avg10=${(slice.memSome10 ?? 0).toFixed(2)} avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`,
    );
  }
  fs.mkdirSync(path.join(root, 'proc/pressure'), { recursive: true });
  fs.writeFileSync(path.join(root, 'proc/pressure/cpu'), `some avg10=${pressure}.00 avg60=0.00 avg300=0.00 total=0\n`);
  fs.writeFileSync(
    path.join(root, 'proc/meminfo'),
    `MemTotal:       ${16 * 1024 * 1024} kB\nMemAvailable:   ${memAvailableMiB * 1024} kB\n`,
  );
  const writeStat = () => {
    const idle = Math.floor(Date.now() / 10);
    const cpus = Array.from({ length: 8 }, (_, i) => `cpu${i} 0 0 0 ${idle} 0 0 0 0 0 0`);
    fs.writeFileSync(path.join(root, 'proc/stat.tmp'), [`cpu  0 0 0 ${idle * 8} 0 0 0 0 0 0`, ...cpus, ''].join('\n'));
    fs.renameSync(path.join(root, 'proc/stat.tmp'), path.join(root, 'proc/stat'));
  };
  writeStat();
  const ticker = setInterval(writeStat, 50);
  return () => clearInterval(ticker);
}
