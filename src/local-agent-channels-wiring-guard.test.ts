/**
 * Every write into messaging_group_agents runs the wiring guard first, so no writer can wire a reserved local-agents
 * channel (or cross a workgroup). Follows helper calls: an INSERT inside a helper that does not call the guard
 * passes only when every caller of that helper calls the guard before calling it. Test files and fixtures are skipped.
 */
import fs from 'fs';
import path from 'path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const GUARD = 'assertWiringAllowed';
const INSERT_RE = /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+messaging_group_agents\b/i;
const SRC = path.join(process.cwd(), 'src');

interface Source {
  file: string;
  text: string;
}

type FnNode = ts.FunctionLikeDeclaration;

function sourceFiles(dir: string): Source[] {
  const out: Source[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__fixtures__' || entry.name === 'node_modules') continue;
      out.push(...sourceFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) {
      out.push({ file: path.relative(process.cwd(), full), text: fs.readFileSync(full, 'utf8') });
    }
  }
  return out;
}

function enclosingFunction(node: ts.Node): FnNode | undefined {
  for (let n = node.parent; n; n = n.parent) if (ts.isFunctionLike(n) && 'body' in n) return n as FnNode;
  return undefined;
}

function fnName(fn: FnNode): string | undefined {
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  const parent = fn.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  return undefined;
}

function calleeName(call: ts.CallExpression): string | undefined {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return undefined;
}

/** Whether the function calls the guard before position pos, in its own body or a closure inside it. */
function guardsBefore(fn: FnNode, pos: number): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(n) && calleeName(n) === GUARD && n.getStart() < pos) found = true;
    ts.forEachChild(n, visit);
  };
  if (fn.body) visit(fn.body);
  return found;
}

function unguardedWiringInserts(sources: Source[]): { sites: number; violations: string[] } {
  const parsed = sources.map((s) => ({ ...s, sf: ts.createSourceFile(s.file, s.text, ts.ScriptTarget.Latest, true) }));
  const violations: string[] = [];
  let sites = 0;

  const callersOf = (name: string): { file: string; call: ts.CallExpression }[] => {
    const calls: { file: string; call: ts.CallExpression }[] = [];
    for (const p of parsed) {
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && calleeName(n) === name) calls.push({ file: p.file, call: n });
        ts.forEachChild(n, visit);
      };
      visit(p.sf);
    }
    return calls;
  };

  for (const p of parsed) {
    const visit = (n: ts.Node): void => {
      const literal = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n);
      if (literal && INSERT_RE.test(n.getText())) {
        sites += 1;
        const fn = enclosingFunction(n);
        if (!fn) {
          violations.push(`${p.file}: INSERT outside any function`);
        } else if (!guardsBefore(fn, n.getStart())) {
          const name = fnName(fn);
          const callers = name ? callersOf(name) : [];
          if (!name || callers.length === 0) {
            violations.push(`${p.file}: INSERT in ${name ?? 'an anonymous function'} without ${GUARD}`);
          }
          for (const { file, call } of callers) {
            const caller = enclosingFunction(call);
            if (!caller || !guardsBefore(caller, call.getStart())) {
              violations.push(`${file}: calls ${name} without ${GUARD} first`);
            }
          }
        }
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(p.sf);
  }
  return { sites, violations };
}

describe('wiring writes run the guard', () => {
  it('every INSERT INTO messaging_group_agents in src/ is guarded, directly or by every caller of its helper', () => {
    const { sites, violations } = unguardedWiringInserts(sourceFiles(SRC));
    expect(sites).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });

  it('flags a direct unguarded insert, and a helper with one unguarded caller', () => {
    const sql = 'INSERT INTO messaging_group_agents (id) VALUES (?)';
    const { violations } = unguardedWiringInserts([
      { file: 'a.ts', text: `async function raw() { await db.run('${sql}'); }` },
      {
        file: 'b.ts',
        text:
          `async function insertRow() { await db.run('${sql}'); }\n` +
          `async function good() { await ${GUARD}('m', 'a'); await insertRow(); }\n` +
          `async function bad() { await insertRow(); await ${GUARD}('m', 'a'); }`,
      },
    ]);
    expect(violations).toEqual([
      'a.ts: INSERT in raw without assertWiringAllowed',
      'b.ts: calls insertRow without assertWiringAllowed first',
    ]);
  });
});
