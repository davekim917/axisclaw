import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { allowSubprocess, enforceHermeticity } from '../../src/test-hermeticity.js';
import { scaledTimeout } from '../../src/test-timeout-scale.js';
import { createHash } from 'node:crypto';

import {
  atImportFindings,
  commentFindings,
  commentGrowth,
  exemptFiles,
  growthBase,
  hygieneFindings,
  instructionSizeFindings,
  jscpdFindings,
  knipFindings,
  modelNameFindings,
  sourceFiles,
  shellPipeFindings,
  testImportFindings,
} from './run.js';

enforceHermeticity();
allowSubprocess(['knip', 'jscpd', 'git']);

const TOOL_TIMEOUT = scaledTimeout(30_000);

function project(name: string, files: Record<string, string>): string {
  const root = globalThis.uniqueTmpRoot(`hygiene-${name}`);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

function git(root: string, ...args: string[]): string {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.error?.message ?? result.stderr}`);
  return result.stdout.trim();
}

const summary = (findings: { kind: string; location: string; message: string }[]) =>
  findings.map((finding) => `${finding.kind} ${finding.location} ${finding.message}`);

describe('knip', () => {
  const knipProject = (files: Record<string, string>) =>
    project('knip', {
      'package.json': JSON.stringify({ name: 'fixture', private: true, type: 'module', dependencies: {} }),
      'knip.json': JSON.stringify({ entry: ['src/index.ts'], project: ['src/**/*.ts'] }),
      ...files,
    });

  it(
    'reports an unused export in a module that is not an entry',
    () => {
      const root = knipProject({
        'src/index.ts': "import { used } from './lib.js';\nused();\n",
        'src/lib.ts': 'export function used() {}\nexport function unused() {}\n',
      });
      expect(summary(knipFindings(root, '.'))).toEqual(['exports src/lib.ts:2 unused']);
    },
    TOOL_TIMEOUT,
  );

  it(
    'reports an unused dependency',
    () => {
      const root = knipProject({
        'package.json': JSON.stringify({ name: 'fixture', private: true, dependencies: { 'left-pad': '1.3.0' } }),
        'src/index.ts': 'export {};\n',
      });
      expect(summary(knipFindings(root, '.'))).toEqual(['dependencies package.json left-pad']);
    },
    TOOL_TIMEOUT,
  );

  it(
    'reports nothing for a worker target declared as an entry and a step module behind a dynamic import',
    () => {
      const root = knipProject({
        'knip.json': JSON.stringify({ entry: ['src/index.ts', 'src/worker-thread.ts'], project: ['src/**/*.ts'] }),
        'src/index.ts': [
          "import { Worker } from 'node:worker_threads';",
          "const url = new URL(import.meta.url.endsWith('.ts') ? './worker-thread.ts' : './worker-thread.js', import.meta.url);",
          'new Worker(url);',
          "const STEPS: Record<string, () => Promise<{ run: () => Promise<void> }>> = { alpha: () => import('./step.js') };",
          "await STEPS[process.argv[2] ?? 'alpha']!().then((step) => step.run());",
          '',
        ].join('\n'),
        'src/worker-thread.ts':
          "import { parentPort } from 'node:worker_threads';\nparentPort?.postMessage('ready');\n",
        'src/step.ts': 'export async function run() {}\n',
      });
      expect(knipFindings(root, '.')).toEqual([]);
    },
    TOOL_TIMEOUT,
  );

  it(
    'throws when knip cannot run, rather than reporting nothing',
    () => {
      const root = knipProject({ 'knip.json': '{ "entry": ', 'src/index.ts': 'export {};\n' });
      expect(() => knipFindings(root, '.')).toThrow(/^knip failed/);
    },
    TOOL_TIMEOUT,
  );

  it(
    'misses an export hidden by a suppression tag, which the comment scan reports instead',
    () => {
      const root = knipProject({
        'src/index.ts': "import { used } from './lib.js';\nused();\n",
        'src/lib.ts': 'export function used() {}\n/* eslint-disable -- @public */\nexport function hidden() {}\n',
      });
      expect(knipFindings(root, '.')).toEqual([]);
      expect(summary(commentFindings(root, ['src/lib.ts']))).toEqual([
        'catch-all-override src/lib.ts:2 /* eslint-disable -- @public */',
        'inline-suppression src/lib.ts:2 /* eslint-disable -- @public */',
      ]);
    },
    TOOL_TIMEOUT,
  );
});

describe('jscpd', () => {
  const block = [
    'export function totals(rows: { id: string; size: number; tags: string[] }[]): Map<string, number> {',
    '  const totals = new Map<string, number>();',
    '  for (const row of rows) {',
    '    if (row.size <= 0 || row.tags.length === 0) continue;',
    "    const key = row.tags.includes('primary') ? `primary:${row.id}` : `other:${row.id}`;",
    '    const previous = totals.get(key) ?? 0;',
    '    totals.set(key, previous + row.size * row.tags.length);',
    '  }',
    '  for (const [key, value] of totals) {',
    '    if (value > 1000) totals.set(key, Math.round(value / 1000));',
    '  }',
    '  return totals;',
    '}',
    '',
  ].join('\n');

  const otherBlock = [
    'export async function drain(queue: AsyncIterable<Uint8Array>, limit: number): Promise<string> {',
    '  const chunks: Buffer[] = [];',
    '  let received = 0;',
    '  for await (const chunk of queue) {',
    '    received += chunk.byteLength;',
    '    if (received > limit) throw new RangeError(`input exceeds ${limit} bytes`);',
    '    chunks.push(Buffer.from(chunk));',
    '  }',
    "  const text = Buffer.concat(chunks).toString('utf8');",
    "  if (text.includes('\\uFFFD')) throw new TypeError('input is not valid UTF-8');",
    '  return text.trim();',
    '}',
    '',
  ].join('\n');

  const jscpdProject = (mirrors: { files: string[]; reason: string }[], files: Record<string, string>) =>
    project('jscpd', { '.jscpd.json': JSON.stringify({ minLines: 10, minTokens: 80, mirrors }), ...files });

  it(
    'reports a clone between two files',
    () => {
      const root = jscpdProject([], { 'src/a.ts': block, 'src/b.ts': `const pad = 1;\n${block}` });
      expect(summary(jscpdFindings(root, sourceFiles(root)))).toEqual(['clone src/a.ts:1 13 lines also at src/b.ts:2']);
    },
    TOOL_TIMEOUT,
  );

  it(
    'reports a clone within one file',
    () => {
      const root = jscpdProject([], { 'src/a.ts': `${block}\n${block}` });
      expect(jscpdFindings(root, sourceFiles(root)).map((finding) => finding.kind)).toEqual(['clone']);
    },
    TOOL_TIMEOUT,
  );

  it(
    'accepts a clone between the two files of a listed mirror, and only between them',
    () => {
      const mirror = { files: ['src/a.ts', 'container/agent-runner/src/a.ts'], reason: 'fixture' };
      const root = jscpdProject([mirror], {
        'src/a.ts': block,
        'container/agent-runner/src/a.ts': block,
        'src/c.ts': `${otherBlock}\n${block}`,
      });
      expect(summary(jscpdFindings(root, sourceFiles(root)))).toEqual([
        'clone container/agent-runner/src/a.ts:1 13 lines also at src/c.ts:14',
      ]);
    },
    TOOL_TIMEOUT,
  );

  it(
    'drops a clone between two exempt files and reports one with a single exempt side at the other side',
    () => {
      const root = jscpdProject([], {
        'src/a-upstream.ts': block,
        'src/b-ours.ts': `const pad = 1;\n${block}`,
        'src/c-upstream.ts': otherBlock,
        'src/d-vendored.ts': otherBlock,
      });
      const exempt = {
        upstream: new Set(['src/a-upstream.ts', 'src/c-upstream.ts']),
        vendored: new Set(['src/d-vendored.ts']),
      };
      expect(summary(jscpdFindings(root, sourceFiles(root), exempt))).toEqual([
        'clone src/b-ours.ts:2 13 lines also at src/a-upstream.ts:1',
      ]);
    },
    TOOL_TIMEOUT,
  );

  it(
    'reports a mirror entry that no longer matches any clone',
    () => {
      const root = jscpdProject([{ files: ['src/a.ts', 'src/gone.ts'], reason: 'fixture' }], {
        'src/a.ts': block,
      });
      expect(summary(jscpdFindings(root, sourceFiles(root)))).toEqual([
        'stale-mirror .jscpd.json no clone left between src/a.ts and src/gone.ts; remove the entry',
      ]);
    },
    TOOL_TIMEOUT,
  );
});

describe('exempt files', () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const ENGINE = 'container/agent-runner/src/mcp-tools/design-review';

  it('exempts upstream files whose bytes still match a diff-0 entry, and the vendored engine but its wrapper', () => {
    const root = project('exempt', {
      'src/same.ts': 'export const same = 1;\n',
      'src/edited.ts': 'export const edited = 2;\n',
      'src/diverged.ts': 'export const diverged = 3;\n',
      [`${ENGINE}/index.ts`]: 'export {};\n',
      [`${ENGINE}/state.ts`]: 'export {};\n',
      'src/upstream-ratchet.json': JSON.stringify({
        upstream: 'a'.repeat(40),
        paths: 'b'.repeat(64),
        files: {
          'src/same.ts': { diff: 0, mode: '100644', sha256: sha('export const same = 1;\n') },
          'src/edited.ts': { diff: 0, mode: '100644', sha256: sha('export const edited = 1;\n') },
          'src/diverged.ts': { diff: 4, mode: '100644', sha256: sha('export const diverged = 3;\n') },
          'src/gone.ts': { diff: 7, mode: '100644', sha256: null, deleted: true },
        },
      }),
    });
    const exempt = exemptFiles(root);
    expect([...exempt.upstream]).toEqual(['src/same.ts']);
    expect([...exempt.vendored]).toEqual([`${ENGINE}/state.ts`]);
  });

  it(
    'reports no knip or comment finding in an exempt file, and still reports the same finding elsewhere',
    () => {
      const workspace = (dir: string) => ({
        [`${dir}package.json`]: JSON.stringify({ name: 'fixture', private: true, type: 'module', dependencies: {} }),
        [`${dir}knip.json`]: JSON.stringify({ entry: ['src/index.ts'], project: ['src/**/*.ts'] }),
        [`${dir}src/index.ts`]:
          "import { used } from './lib.js';\nimport { kept } from './upstream.js';\nused();\nkept();\n",
        [`${dir}src/lib.ts`]: 'export function used() {}\n// See #123.\nexport function unused() {}\n',
        [`${dir}src/upstream.ts`]: 'export function kept() {}\n// See #123.\nexport function unusedUpstream() {}\n',
      });
      const root = project('exempt-findings', {
        '.jscpd.json': JSON.stringify({ minLines: 10, minTokens: 80 }),
        ...workspace(''),
        ...workspace('container/agent-runner/'),
      });
      git(root, 'init', '-q');
      const exempt = {
        upstream: new Set(['src/upstream.ts']),
        vendored: new Set(['container/agent-runner/src/upstream.ts']),
      };
      const locations = hygieneFindings(root, exempt).map((finding) => `${finding.check} ${finding.location}`);
      expect(locations.filter((location) => location.includes('upstream.ts'))).toEqual([]);
      expect(locations).toEqual(
        expect.arrayContaining([
          'knip src/lib.ts:3',
          'comments src/lib.ts:2',
          'knip container/agent-runner/src/lib.ts:3',
          'comments container/agent-runner/src/lib.ts:2',
        ]),
      );
    },
    TOOL_TIMEOUT * 2,
  );
});

describe('the catch-all override check over test files', () => {
  it(
    'reports, through the whole hygiene run, a test file under any linted root that silences both catch rules',
    () => {
      const silencesBoth =
        'try {\n  f();\n  // eslint-disable-next-line no-catch-all/no-catch-all, no-catch-all/disable-description\n} catch {}\n';
      const workspace = (dir: string) => ({
        [`${dir}package.json`]: JSON.stringify({ name: 'fixture', private: true, type: 'module', dependencies: {} }),
        [`${dir}knip.json`]: JSON.stringify({ entry: ['src/index.ts'], project: ['src/**/*.ts'] }),
        [`${dir}src/index.ts`]: 'export {};\n',
      });
      const root = project('test-overrides', {
        '.jscpd.json': JSON.stringify({ minLines: 10, minTokens: 80 }),
        ...workspace(''),
        ...workspace('container/agent-runner/'),
        'container/agent-runner/src/a.test.ts': `// fixed in #12\n${silencesBoth}`,
        'scripts/b.test.ts': silencesBoth,
        'src/c.test.ts': '// see b.ts:1\n',
        'docs/e.test.ts': silencesBoth,
      });
      git(root, 'init', '-q');
      const none = { upstream: new Set<string>(), vendored: new Set<string>() };
      const tests = hygieneFindings(root, none)
        .filter((finding) => /\.test\.ts:/.test(finding.location))
        .map((finding) => `${finding.check} ${finding.kind} ${finding.location}`);
      expect(tests).toEqual([
        'comments catch-all-override container/agent-runner/src/a.test.ts:4',
        'comments catch-all-override scripts/b.test.ts:3',
      ]);
    },
    TOOL_TIMEOUT * 2,
  );
});

describe('model and effort names in agent instructions', () => {
  const NO_EXEMPT = { upstream: new Set<string>(), vendored: new Set<string>() };
  const SKILL = 'container/skills/demo/SKILL.md';
  const scan = (files: Record<string, string>, allowed: { file: string; names: string[]; reason: string }[] = []) =>
    summary(modelNameFindings(project('model-names', files), NO_EXEMPT, allowed));

  it.each([
    ['a Claude family word', 'Dispatch the reviewer on Sonnet.', 'Sonnet'],
    ['a Claude model id', 'Run `claude --model claude-opus-5-5[1m]`.', 'claude-opus-5-5[1m]'],
    ['a Codex model id', 'Start `codex exec -m gpt-6.1-sol` for review.', 'gpt-6.1-sol'],
    ['a letter-led Codex model id', 'Run `codex exec -m gpt-oss-120b` locally.', 'gpt-oss-120b'],
    ['a Codex family word', 'The coordinator runs on Terra.', 'Terra'],
    ['a pinned Claude alias', 'Switch with `-m opus55` first.', 'opus55'],
    ['a pinned dashed Claude alias', 'Switch with `-m sonnet5-5` first.', 'sonnet5-5'],
    ['an OpenCode model slug', 'Use opencode-go/kimi-k2.7-code here.', 'kimi-k2.7-code'],
    ['an effort level before the word', 'Every reviewer runs at `high` effort.', 'high` effort'],
    ['an effort level after the word', 'Pass `--effort max` to the CLI.', 'effort max'],
    ['an effort config key', 'Set `model_reasoning_effort=high`.', 'effort=high'],
    ['a spaced TOML effort key', 'Set `model_reasoning_effort = "high"`.', 'effort = "high'],
    ['a JSON effort key', 'Write `{ "effort": "max" }`.', 'effort": "max'],
    ['an effort set in prose', 'Raise the effort to medium.', 'effort to medium'],
    ['an effort env var', 'Export `CLAUDE_CODE_EFFORT_LEVEL=medium`.', 'EFFORT_LEVEL=medium'],
    ['a level only effort names', 'Escalate to xhigh when stuck.', 'xhigh'],
  ])('reports %s', (_name, line, match) => {
    expect(scan({ [SKILL]: `# Demo\n\n${line}\n` })).toEqual([`model-name ${SKILL}:3 ${match}`]);
  });

  it('reports nothing for prose that only resembles a model or effort name', () => {
    const prose = [
      'Use a terracotta accent and a high-level summary.',
      'Cleanup is best-effort. High contrast wins; reading effort matters more.',
      'The model and effort come from container.json, never from this file.',
      'Claude and Codex agents both read it.',
    ].join('\n');
    expect(scan({ [SKILL]: prose })).toEqual([]);
  });

  it('scans only the files composed into an agent instructions', () => {
    const line = 'Run on Opus.\n';
    expect(
      scan({
        'container/CLAUDE.md': line,
        'container/spawn-template.md': line,
        'container/agent-runner/src/mcp-tools/cli.instructions.md': line,
        'container/skills/demo/nested/SKILL.md': line,
        'container/skills/demo/reference.md': line,
        'container/agent-runner/src/mcp-tools/cli.md': line,
        'docs/models.md': line,
        '.claude/skills/model-bump/SKILL.md': line,
      }),
    ).toEqual([
      'model-name container/CLAUDE.md:1 Opus',
      'model-name container/agent-runner/src/mcp-tools/cli.instructions.md:1 Opus',
      'model-name container/skills/demo/nested/SKILL.md:1 Opus',
      'model-name container/spawn-template.md:1 Opus',
    ]);
  });

  it('skips a listed name in its listed file only, and reports a listed name that no longer appears', () => {
    const allowed = [
      { file: SKILL, names: ['gpt-4o-mini-tts', 'gone-1'], reason: 'fixture' },
      { file: 'container/skills/stale/SKILL.md', names: ['opus'], reason: 'fixture' },
    ];
    expect(
      scan(
        {
          [SKILL]: 'Call the TTS API with gpt-4o-mini-tts, then review on Opus.\n',
          'container/skills/other/SKILL.md': 'Call it with gpt-4o-mini-tts.\n',
        },
        allowed,
      ),
    ).toEqual([
      `model-name ${SKILL}:1 Opus`,
      'model-name container/skills/other/SKILL.md:1 gpt-4o-mini-tts',
      `stale-exemption ${SKILL} gone-1 no longer appears; remove it from the list`,
      'stale-exemption container/skills/stale/SKILL.md opus no longer appears; remove it from the list',
    ]);
  });
});

describe('absolute paths in test imports', () => {
  const scan = (files: Record<string, string>) => summary(testImportFindings(project('test-imports', files)));
  const WT = ['', 'home', 'someone', 'scratch', 'wt-x'].join('/');
  const SCRATCH = ['', 'tmp', 'claude-1001', 'wt'].join('/');

  it.each([
    ['a static import', `import { a } from '${WT}/src/a.js';`],
    ['a side-effect import', `import '${WT}/src/setup.js';`],
    ['a re-export', `export { a } from '${WT}/src/a.js';`],
    ['a dynamic import', `const m = await import('${SCRATCH}/src/a.js');`],
    ['a module mock', `vi.mock('${WT}/src/a.js', () => ({}));`],
    ['a module unmock', `vi.doUnmock('${WT}/src/a.js');`],
    ['a Bun module mock', `mock.module('${SCRATCH}/src/a.ts', () => ({}));`],
    ['a type-position import', `type A = typeof import('${WT}/src/a.js');`],
    ['an interpolated dynamic import', `const m = await import(\`${WT}/src/\${name}.js\`);`],
    ['a dynamic import split across lines', `const m = await import(\n  '${SCRATCH}/src/a.js'\n);`],
    ['a module mock split across lines', `vi.mock(\n  '${WT}/src/a.js',\n  () => ({}),\n);`],
  ])('reports %s', (_name, source) => {
    const specifier = source.match(/['`]([^'`]+)['`]/)![1];
    const line = source.split('\n').findIndex((text) => text.includes(specifier)) + 1;
    expect(scan({ 'container/agent-runner/src/a.test.ts': `${source}\n` })).toEqual([
      `absolute-import container/agent-runner/src/a.test.ts:${line} ${specifier}`,
    ]);
  });

  it('reports nothing for relative imports, import-like text in strings or comments, or non-test files', () => {
    expect(
      scan({
        'src/a.test.ts': [
          "import { a } from './a.js';",
          "import fs from 'node:fs';",
          "const HOME = '/home/fixture-user';",
          "expect(resolve('/tmp/claude-1001/x')).toBe('/tmp/claude-1001/x');",
          `expect(generated).toContain("import '${WT}/src/a.js'");`,
          `// e.g. import { a } from '${WT}/src/a.js';`,
        ].join('\n'),
        'src/a.ts': `export { a } from '${WT}/src/a.js';\n`,
      }),
    ).toEqual([]);
  });

  it('scans test files outside the source roots', () => {
    const line = `import { a } from '${WT}/a.js';\n`;
    expect(scan({ 'dashboard/src/view.test.tsx': line, 'container/entry.test.ts': line })).toEqual([
      `absolute-import container/entry.test.ts:1 ${WT}/a.js`,
      `absolute-import dashboard/src/view.test.tsx:1 ${WT}/a.js`,
    ]);
  });
});

describe('at-import', () => {
  const NO_EXEMPT = { upstream: new Set<string>(), vendored: new Set<string>() };
  const IMPORT = 'Read @docs/rules.md first.\n';

  function tracked(files: Record<string, string>, untracked: Record<string, string> = {}): string {
    const root = project('at-import', { 'docs/rules.md': 'rules\n', ...files });
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    for (const [file, text] of Object.entries(untracked)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    return root;
  }

  it('reports an import in every tracked instruction file, once per real file, and skips untracked ones', () => {
    const root = tracked(
      {
        'CLAUDE.md': `# Root\n\n${IMPORT}`,
        'container/CLAUDE.md': 'Read @../docs/rules.md first.\n',
        'docs/CLAUDE.local.md': 'Read @rules.md first.\n',
      },
      { 'groups/main/CLAUDE.md': IMPORT },
    );
    fs.symlinkSync('CLAUDE.md', path.join(root, 'AGENTS.md'));
    git(root, 'add', 'AGENTS.md');
    expect(summary(atImportFindings(root, NO_EXEMPT))).toEqual([
      'at-import CLAUDE.md:3 @docs/rules.md is expanded by Claude only; link the doc in prose instead',
      'at-import container/CLAUDE.md:1 @../docs/rules.md is expanded by Claude only; link the doc in prose instead',
      'at-import docs/CLAUDE.local.md:1 @rules.md is expanded by Claude only; link the doc in prose instead',
    ]);
  });

  it('skips an exempt file and a file that is not an instruction file', () => {
    const root = tracked({ 'CLAUDE.md': IMPORT, 'docs/guide.md': IMPORT });
    expect(atImportFindings(root, { upstream: new Set(['CLAUDE.md']), vendored: new Set() })).toEqual([]);
  });

  it('fails closed outside a git work tree', () => {
    const root = project('at-import-nogit', { 'CLAUDE.md': IMPORT });
    vi.stubEnv('GIT_CEILING_DIRECTORIES', path.dirname(root));
    try {
      expect(() => atImportFindings(root, NO_EXEMPT)).toThrow(/git ls-files failed/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("instruction files over agy's 24,000-byte rule-file limit", () => {
  function tracked(files: Record<string, string>): string {
    const root = project('instruction-size', files);
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    return root;
  }

  it('fails a file one byte past the limit that agy would truncate, and passes one exactly at it', () => {
    const root = tracked({ 'CLAUDE.md': 'x'.repeat(24_001), 'container/CLAUDE.md': 'x'.repeat(24_000) });
    expect(summary(instructionSizeFindings(root))).toEqual([
      'over-agy-limit CLAUDE.md 24001 bytes; agy cuts a rule file at 24000 bytes, so agy sessions never see the rest: move reference detail into docs/',
    ]);
  });

  it('measures bytes, not characters, as agy does', () => {
    const root = tracked({ 'CLAUDE.md': '⚠'.repeat(8_001) });
    expect(summary(instructionSizeFindings(root))).toEqual([
      'over-agy-limit CLAUDE.md 24003 bytes; agy cuts a rule file at 24000 bytes, so agy sessions never see the rest: move reference detail into docs/',
    ]);
  });

  it('reports AGENTS.md linked to CLAUDE.md once and every other tracked instruction file, and skips untracked ones', () => {
    const root = tracked({ 'CLAUDE.md': 'x'.repeat(30_000), 'docs/CLAUDE.local.md': 'x'.repeat(30_000) });
    fs.symlinkSync('CLAUDE.md', path.join(root, 'AGENTS.md'));
    git(root, 'add', 'AGENTS.md');
    fs.mkdirSync(path.join(root, 'groups', 'main'), { recursive: true });
    fs.writeFileSync(path.join(root, 'groups', 'main', 'CLAUDE.md'), 'x'.repeat(30_000));
    expect(instructionSizeFindings(root).map((finding) => finding.location)).toEqual([
      'CLAUDE.md',
      'docs/CLAUDE.local.md',
    ]);
  });
});

describe('comment growth', () => {
  const NO_EXEMPT = { upstream: new Set<string>(), vendored: new Set<string>() };

  function write(root: string, files: Record<string, string | null>): void {
    for (const [file, text] of Object.entries(files)) {
      if (text === null) {
        fs.rmSync(path.join(root, file));
        continue;
      }
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
  }

  /** A repository whose origin/main is `main`, with HEAD on a branch that commits `change` on top. */
  function repo(main: Record<string, string>, change: Record<string, string | null>): string {
    const root = project('growth', {});
    fs.mkdirSync(root, { recursive: true });
    git(root, 'init', '-q', '-b', 'work');
    write(root, main);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'main');
    git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    write(root, change);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'change');
    return root;
  }

  const verdict = (root: string, exempt = NO_EXEMPT) => {
    const growth = commentGrowth(root, growthBase(root), exempt);
    return {
      net: growth.files.reduce((sum, file) => sum + file.head - file.base, 0),
      files: growth.files.map((file) => file.file),
    };
  };

  const code = 'export const a = 1;\n';

  it('measures the comment-only lines a change adds to a changed file', () => {
    const root = repo({ 'src/a.ts': code }, { 'src/a.ts': `// one\n/**\n * two\n */\n${code}` });
    expect(verdict(root)).toEqual({ net: 4, files: ['src/a.ts'] });
  });

  it('nets comment lines added and removed across files', () => {
    const root = repo(
      { 'src/a.ts': code, 'setup/b.ts': `// old\n${code}` },
      { 'src/a.ts': `// new\n${code}`, 'setup/b.ts': code },
    );
    expect(verdict(root)).toEqual({ net: 0, files: ['setup/b.ts', 'src/a.ts'] });
  });

  it('counts deleted comments, and a deleted file, negative', () => {
    const root = repo(
      { 'src/a.ts': `// a\n// b\n${code}`, 'scripts/gone.ts': `// c\n${code}` },
      { 'src/a.ts': code, 'scripts/gone.ts': null },
    );
    expect(verdict(root)).toEqual({ net: -3, files: ['scripts/gone.ts', 'src/a.ts'] });
  });

  it('counts a new file in full', () => {
    const root = repo({ 'src/a.ts': code }, { 'container/agent-runner/src/new.ts': `// fresh\n${code}` });
    expect(verdict(root).net).toBe(1);
  });

  it('counts changed source outside the scanned roots', () => {
    const root = repo({ 'dashboard/src/main.tsx': code }, { 'dashboard/src/main.tsx': `// new\n${code}` });
    expect(verdict(root)).toMatchObject({ net: 1, files: ['dashboard/src/main.tsx'] });
  });

  it('counts a changed .jsx file', () => {
    const root = repo({ 'dashboard/src/view.jsx': code }, { 'dashboard/src/view.jsx': `// new\n${code}` });
    expect(verdict(root)).toMatchObject({ net: 1, files: ['dashboard/src/view.jsx'] });
  });

  it('ignores test files, fixtures, non-source files and exempt files', () => {
    const root = repo(
      { 'src/a.ts': code, 'src/upstream.ts': code },
      {
        'src/a.test.ts': `// test\n${code}`,
        'scripts/__fixtures__/f.ts': `// fixture\n${code}`,
        'dashboard/src/view.test.tsx': `// test\n${code}`,
        'docs/notes.md': `// doc\n`,
        'src/upstream.ts': `// upstream\n${code}`,
        'src/vendored.ts': `// vendored\n${code}`,
      },
    );
    const exempt = { upstream: new Set(['src/upstream.ts']), vendored: new Set(['src/vendored.ts']) };
    expect(verdict(root, exempt)).toEqual({ net: 0, files: [] });
  });

  it('does not count comment markers inside a template literal', () => {
    const root = repo(
      { 'src/a.ts': code },
      { 'src/a.ts': `${code}export const t = \`\n// not a comment\n/* nor this */\n\`;\n` },
    );
    expect(verdict(root)).toEqual({ net: 0, files: ['src/a.ts'] });
  });

  it('counts uncommitted and untracked source as changed', () => {
    const root = repo({ 'src/a.ts': code }, {});
    write(root, { 'src/a.ts': `// edited\n${code}`, 'src/untracked.ts': `// new\n${code}` });
    expect(verdict(root)).toMatchObject({ net: 2, files: ['src/a.ts', 'src/untracked.ts'] });
  });

  it('measures nothing on origin/main itself, where the base is HEAD', () => {
    const root = repo({ 'src/a.ts': `// a\n${code}` }, {});
    git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    expect(growthBase(root)).toBe(git(root, 'rev-parse', 'HEAD'));
    expect(verdict(root)).toEqual({ net: 0, files: [] });
  });

  it('fails closed when origin/main cannot be resolved', () => {
    const root = repo({ 'src/a.ts': code }, {});
    git(root, 'update-ref', '-d', 'refs/remotes/origin/main');
    expect(() => growthBase(root)).toThrow(/^hygiene: cannot find the merge base of HEAD and origin\/main/);
  });
});

describe('shellPipeFindings', () => {
  const NONE = { upstream: new Set<string>(), vendored: new Set<string>() };
  const MESSAGE = 'under pipefail, pipe a variable into grep -q with a here-string: <<<"$var" grep -q …';
  const scan = (files: Record<string, string>) => summary(shellPipeFindings(project('shell-pipes', files), NONE));
  const pipefail = (line: string) => `#!/usr/bin/env bash\nset -uo pipefail\n${line}\n`;

  it.each([
    ['echo of a variable', 'echo "$OUT" | grep -q token || fail'],
    ['echo of a braced variable, with more flags', 'if echo "${OUT}" | grep -qF token; then'],
    ['a defaulted variable', 'echo "${OUT:-}" | grep -q token'],
    ['the positional parameters', "printf '%s' \"$*\" | grep -qF '.head.sha'"],
    ['a numbered parameter', 'echo "$1" | grep -q token'],
    ['printf in double quotes, with --quiet', 'printf "%s\\n" "$OUT" | grep --quiet ok'],
    ['the quiet flag on its own', 'echo "$OUT" | grep -E -q \'^ok$\''],
    ['egrep', 'echo "$OUT" | egrep -q token'],
  ])('reports %s piped into an early-exit grep', (_name, line) => {
    expect(scan({ 'container/a.test.sh': pipefail(line) })).toEqual([
      `piped-quiet-grep container/a.test.sh:3 ${MESSAGE}`,
    ]);
  });

  it.each([
    ['a here-string', '<<<"$OUT" grep -q token || fail'],
    ['a grep that reads all its input', 'echo "$OUT" | grep -c token'],
    ['a file argument', 'grep -q token "$FILE"'],
    [
      'an array expansion, which a here-string would join onto one line',
      `printf '%s\\n' "\${LIVE[@]}" | grep -qxF "$suffix"`,
    ],
  ])('passes %s', (_name, line) => {
    expect(scan({ 'container/a.test.sh': pipefail(line) })).toEqual([]);
  });

  it('reads every shell file that sets pipefail, at the top level too, and no other', () => {
    expect(
      scan({
        'migrate.sh': pipefail('echo "$OUT" | grep -q x'),
        'scripts/tool.sh': pipefail('echo "$OUT" | grep -q x'),
        'scripts/plain.sh': '#!/usr/bin/env bash\necho "$OUT" | grep -q x\n',
      }),
    ).toEqual([`piped-quiet-grep migrate.sh:3 ${MESSAGE}`, `piped-quiet-grep scripts/tool.sh:3 ${MESSAGE}`]);
  });
});
