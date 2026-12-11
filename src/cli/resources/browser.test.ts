import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { describe, expect, it } from 'vitest';

import { allowSubprocess, enforceHermeticity } from '../../test-hermeticity.js';
import { getResource } from '../crud.js';
import { STATE_RESTORE_SCRIPT } from './browser.js';

allowSubprocess(['sh']);
enforceHermeticity();

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const finish = getResource('browser')!.customOperations!.finish;

describe('ncl browser finish output', () => {
  it('names a restore script that ships in the skills mount', () => {
    const inRepo = STATE_RESTORE_SCRIPT.replace(/^\/app\/skills\//, 'container/skills/');
    expect(inRepo).not.toBe(STATE_RESTORE_SCRIPT);
    expect(fs.existsSync(path.join(REPO, inRepo))).toBe(true);
  });

  it('prints a command whose URL reaches the script as one argument, quotes and all', () => {
    const url = "https://app.example.com/it's?a=1&b=$HOME;x";
    const text = finish.formatHuman!({ path: '/workspace/browser-state/example.json', url });
    const command = /Run: (.*) — /.exec(text)![1];
    const argv = execFileSync('sh', ['-c', `set -- ${command.replace(/^node /, '')}; printf '%s\\n' "$@"`], {
      encoding: 'utf8',
      env: {},
    });
    expect(argv).toBe(`${STATE_RESTORE_SCRIPT}\n/workspace/browser-state/example.json\n${url}\n`);
  });

  it.each<[string, unknown, RegExp]>([
    ['a carried Firebase sign-in', { carried: true }, /includes the app's Firebase sign-in/],
    [
      'a skipped one, with its reason',
      { skipped: 'it is larger than 64 KiB' },
      /if the app has one, was NOT saved: it is larger than 64 KiB\./,
    ],
  ])('says so for %s', (_label, firebaseAuth, said) => {
    const text = finish.formatHuman!({
      path: '/workspace/browser-state/example.json',
      url: 'https://a.example/',
      firebaseAuth,
    });
    expect(text).toMatch(said);
  });

  it('adds nothing about Firebase for an app without it', () => {
    const text = finish.formatHuman!({ path: '/workspace/browser-state/example.json', url: 'https://a.example/' });
    expect(text).not.toMatch(/Firebase/);
  });
});
