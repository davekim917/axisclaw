import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { it, expect } from 'vitest';
import { allowSubprocess, enforceHermeticity } from '../src/test-hermeticity.js';
allowSubprocess(['docker', 'git', 'tar']);
enforceHermeticity();
const fixture = process.env.OC2_ROLLBACK_FIXTURE;
it.skipIf(!fixture)(
  'round trips an offline legacy copy',
  () => {
    const root = fs.mkdtempSync('/tmp/roll-');
    try {
      const old = root + '/old';
      fs.mkdirSync(old);
      const archive = execFileSync(
        'git',
        ['archive', '4a251e05e9e0c330166947836ec1fb043034a5a3:container/agent-runner/src'],
        { maxBuffer: 50e6 },
      );
      execFileSync('tar', ['xf', '-', '-C', old], { input: archive });
      const bootstrap = fs.realpathSync(fixture + '/bootstrap');
      const plugin = fs.realpathSync(fixture + '/legacy-plugin');
      expect(
        JSON.parse(fs.readFileSync(plugin + '/node_modules/@opencode-ai/plugin/package.json', 'utf8')).version,
      ).toBe('1.18.34');
      const base = fs.readFileSync(fixture + '/base.id', 'utf8').trim();
      const candidate = fs.readFileSync(fixture + '/next.id', 'utf8').trim();
      expect(base).not.toBe(candidate);
      const current = process.cwd() + '/container/agent-runner/src';
      const test = '/opencode2-rollback.test.ts';
      fs.copyFileSync(current + test, old + test);
      const state = root + '/state';
      fs.mkdirSync(state);
      const run = (phase: string) => {
        const next = phase === 'next';
        const id = next ? candidate : base;
        expect(id).toMatch(/^sha256:[a-f0-9]{64}$/);
        const mounts = [
          [next ? current : old, '/app/src'],
          [bootstrap + '/plugins/workflow/hooks', '/workspace/plugins/bootstrap/plugins/workflow/hooks'],
          [bootstrap + '/plugins/comment-rule', '/workspace/plugins/bootstrap/plugins/comment-rule'],
          [bootstrap + '/integrations/opencode2', '/workspace/plugins/bootstrap/integrations/opencode2'],
        ];
        console.log(phase, id);
        execFileSync(
          'docker',
          [
            'run',
            '--rm',
            '--pull=never',
            '--network=none',
            '--read-only',
            '--cap-drop=ALL',
            '--security-opt=no-new-privileges',
            '--cpus=2',
            '--memory=3g',
            '--user',
            process.getuid!() + ':' + process.getgid!(),
            '--tmpfs',
            '/tmp:exec,mode=1777',
            ...mounts.flatMap(([a, b]) => ['--mount', 'type=bind,src=' + a + ',dst=' + b + ',readonly']),
            '--mount',
            'type=bind,src=' + state + ',dst=/state',
            '-e',
            'HOME=/tmp',
            '-e',
            'OC2_ROLLBACK_PHASE=' + phase,
            '--entrypoint',
            '/usr/local/bin/bun',
            id,
            'test',
            './src' + test,
          ],
          { stdio: 'inherit', timeout: 65000 },
        );
        expect(fs.readFileSync(state + '/completed-' + phase, 'utf8')).toBe(next ? 'opencode v2.5.1' : '1.18.34');
      };
      for (const name of ['package.json', 'package-lock.json', 'node_modules'])
        fs.cpSync(plugin + '/' + name, state + '/legacy/config/opencode/' + name, { recursive: true });
      run('legacy');
      fs.renameSync(state + '/legacy', root + '/saved');
      fs.cpSync(root + '/saved', state + '/next', { recursive: true });
      run('next');
      fs.renameSync(state + '/next', root + '/retained');
      fs.cpSync(root + '/saved', state + '/legacy', { recursive: true });
      run('restore');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  210000,
);
