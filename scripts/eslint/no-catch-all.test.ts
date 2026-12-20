import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ESLint, Linter } from 'eslint';
import { describe, expect, it } from 'vitest';

import { scanComments } from '../hygiene/comments.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLAUDE = 'container/agent-runner/src/providers/claude.ts';
const TASK_SCRIPT = 'container/agent-runner/src/scheduling/task-script.ts';
const GUARD_CORE = 'container/agent-runner/src/guard-core.ts';
const CHECK_BUILD_CLEAN = 'scripts/check-build-clean.ts';
/** claude.ts's no-catch-all count after its guard-core loaders were deleted; it may only shrink. */
const CLAUDE_GRANDFATHERED_CATCH_ALLS = 27;
const DISABLE = '// eslint-disable-next-line no-catch-all/no-catch-all -- ';
// The typed lint of one runner file builds the runner's whole TypeScript project once per ESLint instance.
const TYPED_LINT_TIMEOUT_MS = 180_000;

/** The plugin as eslint.config.js wires it. */
const wired = (await new ESLint({ cwd: REPO_ROOT }).calculateConfigForFile(
  'scripts/eslint/no-catch-all.js',
)) as Linter.Config;

describe('the no-catch-all rules', () => {
  const linter = new Linter({ configType: 'flat' });
  const config: Linter.Config[] = [
    {
      plugins: { 'no-catch-all': wired.plugins!['no-catch-all']! },
      rules: { 'no-catch-all/no-catch-all': 'error', 'no-catch-all/disable-description': 'error' },
    },
  ];
  const lint = (code: string) => linter.verify(code, config).map((m) => `${m.line} ${m.ruleId}`);

  it.each([
    ['a catch that rethrows', 'try { f(); } catch (e) { throw e; }'],
    [
      'a catch that throws from a nested branch',
      'try { f(); } catch (e) { if (e) throw new Error("x", { cause: e }); }',
    ],
    ['a described disable', `try { f(); }\n${DISABLE}refuses the call\ncatch { g(); }`],
  ])('passes %s', (_name, code) => {
    expect(lint(code)).toEqual([]);
  });

  it.each([
    'rethrow',
    'rethrows',
    'deny',
    'denies',
    'denied',
    'refuse',
    'refuses',
    'refused',
    'abort',
    'aborts',
    'aborted',
    'Refuses',
  ])('passes a described disable that opens with its fail-closed action as "%s"', (word) => {
    expect(lint(`try { f(); }\n${DISABLE}${word} the call: the caller gets the error\ncatch { g(); }`)).toEqual([]);
  });

  it.each([
    ['a catch that swallows', 'try { f(); } catch { g(); }', ['1 no-catch-all/no-catch-all']],
    [
      'a next-line disable with no description',
      'try { f(); }\n// eslint-disable-next-line no-catch-all/no-catch-all\ncatch { g(); }',
      ['2 no-catch-all/disable-description'],
    ],
    [
      'a same-line disable with no description',
      'try { f(); } catch { g(); } // eslint-disable-line no-catch-all/no-catch-all',
      ['1 no-catch-all/disable-description'],
    ],
    [
      'a block disable with no description, which cannot silence the report about itself',
      '/* eslint-disable no-catch-all/no-catch-all */\ntry { f(); } catch { g(); }',
      ['1 no-catch-all/disable-description'],
    ],
    [
      'a disable of every rule with no description',
      'try { f(); }\n// eslint-disable-next-line\ncatch { g(); }',
      ['2 no-catch-all/disable-description'],
    ],
    [
      'a description that names no fail-closed action',
      `try { f(); }\n${DISABLE}logs it and moves on\ncatch { g(); }`,
      ['2 no-catch-all/disable-description'],
    ],
    [
      'a description that negates its action',
      `try { f(); }\n${DISABLE}does not abort, logs and continues\ncatch { g(); }`,
      ['2 no-catch-all/disable-description'],
    ],
    [
      'a description whose action is not its first word',
      `try { f(); }\n${DISABLE}logs it, then refuses the call\ncatch { g(); }`,
      ['2 no-catch-all/disable-description'],
    ],
    [
      'a description with an action only inside another word',
      `try { f(); }\n${DISABLE}an abortive retry, then a refusal notice\ncatch { g(); }`,
      ['2 no-catch-all/disable-description'],
    ],
  ])('fails %s', (_name, code, expected) => {
    expect(lint(code)).toEqual(expected);
  });
});

/**
 * eslint and the hygiene comment scan each read directives, and a directive that only one of them misreads would let a
 * swallowed error through both. Each swallowing catch here is linted with the repository's config and scanned by
 * hygiene; at least one of the two must report it.
 */
describe('a directive that hides a swallowing catch is reported by eslint or by hygiene', () => {
  const eslint = new ESLint({ cwd: REPO_ROOT });
  const catchAll = 'try {\n  f();\n}';
  it.each([
    ['a comma-only next-line rule list', `${catchAll}\n// eslint-disable-next-line ,\ncatch {\n  g();\n}\n`],
    ['a comma-only same-line rule list', `${catchAll} catch { // eslint-disable-line , ,\n  g();\n}\n`],
    ['a comma-only block rule list', `/* eslint-disable , */\n${catchAll} catch {\n  g();\n}\n`],
    ['an empty next-line rule list', `${catchAll}\n// eslint-disable-next-line\ncatch {\n  g();\n}\n`],
    ['an empty block rule list', `/* eslint-disable */\n${catchAll} catch {\n  g();\n}\n`],
    ['a block disable with a blank description', `/* eslint-disable -- */\n${catchAll} catch {\n  g();\n}\n`],
    ['a same-line disable with a blank description', `${catchAll} catch { // eslint-disable-line -- \n  g();\n}\n`],
    [
      'both catch-all rules disabled at once',
      `${catchAll}\n// eslint-disable-next-line no-catch-all/no-catch-all, no-catch-all/disable-description\ncatch {\n  g();\n}\n`,
    ],
    [
      'the description rule disabled with a description',
      `${catchAll}\n// eslint-disable-next-line no-catch-all/no-catch-all,no-catch-all/disable-description -- why\ncatch {\n  g();\n}\n`,
    ],
    [
      'a quoted rule name',
      `${catchAll}\n// eslint-disable-next-line "no-catch-all/no-catch-all"\ncatch {\n  g();\n}\n`,
    ],
    [
      'both catch-all rules turned off inline',
      `/* eslint no-catch-all/no-catch-all: "off", no-catch-all/disable-description: "off" */\n${catchAll} catch {\n  g();\n}\n`,
    ],
  ])('%s', async (_name, code) => {
    const [result] = await eslint.lintText(code, { filePath: path.join(REPO_ROOT, 'scripts', 'directive-fixture.ts') });
    const fromEslint = result!.messages.filter((m) => m.ruleId?.startsWith('no-catch-all/'));
    const fromHygiene = scanComments('directive-fixture.ts', code).findings.filter(
      (f) => f.rule === 'catch-all-override',
    );
    expect(result!.messages.filter((m) => m.fatal)).toEqual([]);
    expect(fromEslint.length + fromHygiene.length).toBeGreaterThan(0);
  });
});

/**
 * Each pre-fix shape, restored into the file as it is now, linted with the repository's eslint.config.js and its
 * eslint-suppressions.json at the file's real path, as `scripts/lint-changed.ts` would lint it.
 */
describe('restoring a swallowed guard-core load error fails lint', () => {
  // With CI=true, typescript-eslint infers a single run and parses from its program's on-disk files, so a restored text
  // passed to lintText would never be linted.
  const eslint = new ESLint({
    cwd: REPO_ROOT,
    applySuppressions: true,
    overrideConfig: { languageOptions: { parserOptions: { disallowAutomaticSingleRunInference: true } } },
  });
  const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
  const errors = async (file: string, text: string) => {
    const [result] = await eslint.lintText(text, { filePath: path.join(REPO_ROOT, file) });
    return result!.messages.filter((m) => m.severity === 2);
  };
  const restore = (text: string, from: RegExp, to: string | (() => string)) => {
    expect(text.match(new RegExp(from.source, 'g')) ?? [], `one match for ${from}`).toHaveLength(1);
    const restored = typeof to === 'string' ? text.replace(from, to) : text.replace(from, to);
    expect(restored).not.toBe(text);
    return restored;
  };
  /** The current catch with its disable comment, which the pre-fix code never had. */
  const describedCatch = (body: string) =>
    new RegExp(
      String.raw`\n {4}// eslint-disable-next-line no-catch-all/no-catch-all -- [^\n]+\n {2}\} catch \(err\) \{\n${body}\n {2}\}`,
    );
  const expectCatchAllAt = async (file: string, text: string, lines: number[]) => {
    const found = await errors(file, text);
    expect(found.filter((m) => m.fatal)).toEqual([]);
    const restoredLines = text.split('\n').flatMap((l, i) => (/^ {2,6}\} catch \{$/.test(l) ? [i + 1] : []));
    for (const line of lines) expect(restoredLines).toContain(line);
    const catchAll = found.filter((m) => m.ruleId === 'no-catch-all/no-catch-all');
    expect(catchAll.map((m) => m.line)).toEqual(expect.arrayContaining(lines));
    for (const m of catchAll) {
      expect(m.message).toMatch(/Rethrow/);
      expect(m.message).toMatch(/deny explicitly/);
    }
  };
  const lineOf = (text: string, marker: string) => text.split('\n').indexOf(marker) + 1;

  it(
    'passes the files as they are',
    async () => {
      for (const file of [CLAUDE, TASK_SCRIPT]) expect(await errors(file, read(file))).toEqual([]);
    },
    TYPED_LINT_TIMEOUT_MS,
  );

  // A bare catch restored in claude.ts swaps one counted catch-all for another, which lint cannot see, so the count
  // itself is what may only shrink.
  it('holds claude.ts to its grandfathered catch-all count, which may only shrink', () => {
    const baseline = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'eslint-suppressions.json'), 'utf8')) as Record<
      string,
      Record<string, { count: number }>
    >;
    expect(baseline[CLAUDE]?.['no-catch-all/no-catch-all']?.count).toBeLessThanOrEqual(CLAUDE_GRANDFATHERED_CATCH_ALLS);
  });

  it(
    'fails the primitive\'s guard-core load with the bare catch task-script.ts had before the guard-bundle loader',
    async () => {
      const text = restore(
        read(GUARD_CORE),
        describedCatch(String.raw` {4}result = \{ error: messageOf\(err\) \};`),
        '\n  } catch {\n    result = null;\n  }',
      );
      await expectCatchAllAt(GUARD_CORE, text, [lineOf(text, '    result = null;') - 1]);
    },
    TYPED_LINT_TIMEOUT_MS,
  );

  it(
    'fails task-script.ts with the catch that fell through to the FALLBACK_BLOCK regex list',
    async () => {
      const preFix = [
        '  const evaluate = await loadBashEvaluator();',
        '  if (evaluate) {',
        '    try {',
        '      const v = evaluate(script);',
        "      if (v?.action === 'block' || v?.action === 'gate') return { safe: false, reason: v.reason ?? v.action };",
        '      return { safe: true };',
        '    } catch {',
        '      /* core threw — fall through to the fail-closed fallback */',
        '    }',
        '  }',
        '  const hit = FALLBACK_BLOCK.find((rx) => rx.test(script));',
        "  return hit ? { safe: false, reason: 'destructive command (fallback classifier)' } : { safe: true };",
        '}',
        '',
        '// Intentionally narrow backstop for a missing or unimportable core: a script matching nothing here passes.',
        'const FALLBACK_BLOCK: RegExp[] = [/\\brm\\s+(?:-\\w*[rf]\\w*\\s+)+/i, /\\bDELETE\\s+FROM\\b/i];',
      ].join('\n');
      const text = restore(
        read(TASK_SCRIPT),
        /\n {2}const verdict = await callGuard\('evaluateBashCommand', script\);\n[\s\S]*?\n\}\n/,
        () => `\n${preFix}\n`,
      );
      await expectCatchAllAt(TASK_SCRIPT, text, [
        lineOf(text, '      /* core threw — fall through to the fail-closed fallback */') - 1,
      ]);
    },
    TYPED_LINT_TIMEOUT_MS,
  );

  it(
    'fails a guard-core load catch whose description no longer opens with its fail-closed action',
    async () => {
      const text = restore(
        read(GUARD_CORE),
        /(\n {4}\/\/ eslint-disable-next-line no-catch-all\/no-catch-all -- )denies: a core that fails to import is recorded as unavailable, and every call needing it is refused/,
        '$1a core that fails to import is recorded as unavailable, and every call needing it is denied',
      );
      const found = await errors(GUARD_CORE, text);
      expect(found.map((m) => `${m.line} ${m.ruleId}`)).toEqual([
        `${lineOf(text, '    // eslint-disable-next-line no-catch-all/no-catch-all -- a core that fails to import is recorded as unavailable, and every call needing it is denied')} no-catch-all/disable-description`,
      ]);
    },
    TYPED_LINT_TIMEOUT_MS,
  );

  it(
    'finds a fail-closed action in every described disable this change ships, with no baseline to lean on',
    async () => {
      const bare = new ESLint({ cwd: REPO_ROOT });
      for (const file of [GUARD_CORE, CHECK_BUILD_CLEAN]) {
        const [result] = await bare.lintText(read(file), { filePath: path.join(REPO_ROOT, file) });
        expect(
          result!.messages.filter((m) => m.ruleId === 'no-catch-all/disable-description'),
          file,
        ).toEqual([]);
        expect(read(file)).toMatch(/eslint-disable-next-line no-catch-all\/no-catch-all -- /);
      }
    },
    TYPED_LINT_TIMEOUT_MS,
  );

  it(
    'fails a guard-core load catch whose disable comment lost its description',
    async () => {
      const original = read(GUARD_CORE);
      const text = restore(
        original,
        /(\n {4}\/\/ eslint-disable-next-line no-catch-all\/no-catch-all) -- denies: a core that fails to import[^\n]*/,
        '$1',
      );
      const found = await errors(GUARD_CORE, text);
      expect(found.map((m) => `${m.line} ${m.ruleId}`)).toEqual([
        `${text.split('\n').findIndex((l) => l.endsWith('no-catch-all/no-catch-all')) + 1} no-catch-all/disable-description`,
      ]);
    },
    TYPED_LINT_TIMEOUT_MS,
  );
});
