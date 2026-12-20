/**
 * The runner reaches the bootstrap guard cores only through `callGuard`/`readGuard` in
 * container/agent-runner/src/guard-core.ts, whose failure refuses the call it was judging. Any other way in (a computed
 * `import()`, a path into the plugin, the loader's internals, or the loader module that preceded it) can catch a load
 * failure and carry on, so lint refuses it.
 */
import path from 'path';

import ts from 'typescript';

const GUARD_PRIMITIVE = 'container/agent-runner/src/guard-core.ts';
const RUNNER_SOURCE = /^container\/agent-runner\/src\/.+\.[cm]?[jt]s$/;
const NOT_CHECKED = /(?:^|\/)(?:__test-fixtures__|__fixtures__|test-fixtures)\/|\.test\.[cm]?[jt]s$/;
const GUARD_PATH = /plugins\/bootstrap|\/hooks\/guards\//;
const PRIMITIVE_SPECIFIER = /(?:^|\/)guard-core(?:\.[cm]?[jt]s)?$/;
const PRIMITIVE_MODULE = GUARD_PRIMITIVE.replace(/\.ts$/, '');
const LEGACY = /guard-core-paths/;
const LEGACY_NAMES = new Set(['importGuardCore', 'guardCorePaths']);
const PRIMITIVE_API = new Set(['callGuard', 'readGuard']);

export interface GuardImportFinding {
  file: string;
  line: number;
  message: string;
}

/** Whether a repository-relative path is runner source this rule judges. */
export function isGuardImportTarget(file: string): boolean {
  return RUNNER_SOURCE.test(file) && !NOT_CHECKED.test(file) && file !== GUARD_PRIMITIVE;
}

const WAY_IN = 'reach a guard core only through callGuard or readGuard from guard-core.ts, which refuses the call when the core cannot answer';

export function guardImportFindings(file: string, text: string): GuardImportFinding[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const findings: GuardImportFinding[] = [];
  const at = (node: ts.Node, message: string) =>
    findings.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, message });
  const literal = (node: ts.Node | undefined): string | null =>
    node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;

  /** The module a specifier loads: Bun drops a `?query` or `#hash`, and a relative path resolves from this file. */
  const moduleOf = (specifier: string): string => {
    const bare = specifier.replace(/[?#].*$/s, '');
    return bare.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(file), bare)) : bare;
  };
  const isPrimitive = (specifier: string): boolean => {
    const target = moduleOf(specifier);
    if (GUARD_PATH.test(target)) return false;
    return target.replace(/\.[cm]?[jt]s$/, '') === PRIMITIVE_MODULE || (!specifier.startsWith('.') && PRIMITIVE_SPECIFIER.test(target));
  };
  const isLoadCall = (node: ts.CallExpression): boolean =>
    node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === 'require') ||
    (ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'require' &&
      ts.isMetaProperty(node.expression.expression));

  const checkSpecifier = (node: ts.Node, specifier: string) => {
    const target = moduleOf(specifier);
    if (LEGACY.test(target)) at(node, `imports the retired guard loader '${specifier}': ${WAY_IN}`);
    else if (GUARD_PATH.test(target)) at(node, `imports the bootstrap plugin directly ('${specifier}'): ${WAY_IN}`);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const specifier = literal(node.moduleSpecifier) ?? '';
      checkSpecifier(node, specifier);
      const bindings = node.importClause?.namedBindings;
      if (isPrimitive(specifier) && !node.importClause?.isTypeOnly) {
        if (node.importClause?.name || (bindings && ts.isNamespaceImport(bindings))) {
          at(node, `imports guard-core.ts whole: ${WAY_IN}`);
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            const name = (element.propertyName ?? element.name).text;
            if (!element.isTypeOnly && !PRIMITIVE_API.has(name)) at(element, `imports ${name} from guard-core.ts: ${WAY_IN}`);
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const specifier = literal(node.moduleSpecifier) ?? '';
      checkSpecifier(node, specifier);
      if (isPrimitive(specifier) && !node.isTypeOnly) at(node, `re-exports guard-core.ts: ${WAY_IN}`);
    } else if (ts.isCallExpression(node) && isLoadCall(node)) {
      const specifier = literal(node.arguments[0]);
      if (specifier === null) at(node, `a computed import() can load a guard core around the refusal: ${WAY_IN}`);
      else if (isPrimitive(specifier)) {
        at(node, `imports guard-core.ts dynamically, which reaches all of it: ${WAY_IN}`);
      } else checkSpecifier(node, specifier);
    } else if (ts.isIdentifier(node) && LEGACY_NAMES.has(node.text)) {
      at(node, `names the retired guard loader's ${node.text}: ${WAY_IN}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}
