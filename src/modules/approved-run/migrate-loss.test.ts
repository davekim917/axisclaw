import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { MIGRATE_TARGET } from '../../test-fixtures/migrate-target.js';
import { lossReasons } from './migrate-loss.js';
import type { RepoReader } from './migrate-repo.js';

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-migrate-loss') }));
vi.mock('../../config.js', async () => ({ ...(await vi.importActual('../../config.js')), DATA_DIR: TEST_DIR }));

const COMMIT = 'a'.repeat(40);
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const FILES: Record<string, Buffer> = {
  'registry/migrations/090_add_sprockets.sql': Buffer.from('CREATE TABLE sprockets (id int);'),
  'backend/migrations/301_add_widgets.sql': Buffer.from('CREATE TABLE widgets (id int);'),
};
const [HUB, APP] = Object.entries(FILES).map(([p, bytes]) => ({
  database: p.startsWith('registry') ? 'hub' : 'app',
  migration: path.basename(p, '.sql'),
  sha256: sha(bytes),
}));

beforeAll(() => fs.mkdirSync(TEST_DIR, { recursive: true }));
afterAll(() => fs.rmSync(TEST_DIR, { recursive: true, force: true }));

/** The reasons for `files` from a check that prints what `answer`, a Python expression over its input `d`, gives. */
async function reasons(answer: string, files = [HUB, APP], blobs: Record<string, Buffer | undefined> = FILES) {
  const script = `import json, sys\nd = json.load(open(sys.argv[1]))\nprint(json.dumps(${answer}))\n`;
  const file = path.join(TEST_DIR, 'check.py');
  fs.writeFileSync(file, script);
  const repo = { blob: async (_c: string, p: string) => blobs[p] ?? null } as unknown as RepoReader;
  const p = { commit: COMMIT, goLink: 'https://example.invalid/go', files };
  return lossReasons(MIGRATE_TARGET, { path: file, sha256: sha(script) }, repo, p);
}

describe('lossReasons', () => {
  it('gives the check every file in the proposed order, and returns its answers in that order', async () => {
    const input = {
      repo: 'acme/widgets',
      commit: COMMIT,
      files: [HUB, APP].map(({ database, migration }, i) => ({
        database,
        migration,
        path: Object.keys(FILES)[i],
        sql: String(Object.values(FILES)[i]),
      })),
    };
    expect(await reasons(`[None, 'overwrites rows'] if d == json.loads('${JSON.stringify(input)}') else d`)).toEqual([
      null,
      'overwrites rows',
    ]);
  });

  it.each([
    ['one entry too few', '[None]'],
    ['one entry too many', '[None, None, None]'],
    ['an entry that is neither null nor text', '[None, 7]'],
    ['an empty reason', "[None, ' ']"],
    ['no list', '{}'],
    ['an answer and then an error', "[print('[null, null]', flush=True), 1 / 0]"],
  ])('clears no file on %s', async (_name, answer) => {
    expect(await reasons(answer)).toEqual([
      expect.stringMatching(/^not checked: the Acme migrate loss check /),
      expect.stringMatching(/^not checked: the Acme migrate loss check /),
    ]);
  });

  it('clears no file when the check would read another text than the one that runs', async () => {
    const latin = Buffer.from([0x2d, 0x2d, 0xff]);
    const [hubPath] = Object.keys(FILES);
    const odd = { ...HUB, sha256: sha(latin) };
    for (const [files, blobs] of [
      [[odd, APP], { ...FILES, [hubPath]: latin }],
      [[HUB, APP], { ...FILES, [hubPath]: undefined }],
    ] as const) {
      expect(await reasons('[None, None]', [...files], blobs)).toEqual([
        'not checked: 090_add_sprockets could not be read as text',
        'not checked: 090_add_sprockets could not be read as text',
      ]);
    }
  });
});
