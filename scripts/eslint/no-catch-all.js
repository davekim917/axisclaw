/**
 * The `no-catch-all` ESLint plugin: a catch block must rethrow, or carry a disable comment whose `-- description`
 * says what it does instead. A swallowed error lets the guarded action run and leaves nothing to see.
 */

const RULE = 'no-catch-all/no-catch-all';

/** Any throw anywhere in the block counts as a rethrow, nested functions included. */
function containsThrow(node) {
  if (typeof node !== 'object' || node === null) return false;
  if (node.type === 'ThrowStatement') return true;
  return Object.keys(node).some((field) => {
    if (field === 'parent') return false;
    const value = node[field];
    return Array.isArray(value) ? value.some(containsThrow) : containsThrow(value);
  });
}

/** A directive's rule list as eslint reads it: comma-separated, trimmed, unquoted, empties dropped. */
function directiveRules(value) {
  return value
    .split(',')
    .map((name) => name.trim().replace(/^(['"]?)(.*)\1$/s, '$2'))
    .filter((name) => name !== '');
}

/** A directive whose rule list is empty disables every rule, this one included. */
function disablesRule(directive) {
  const rules = directiveRules(directive.value);
  return rules.length === 0 || rules.includes(RULE);
}

/** The fail-closed actions a disable's description must open with, each with the inflections that count as it. */
export const FAIL_CLOSED_ACTIONS = {
  rethrow: ['rethrow', 'rethrows'],
  deny: ['deny', 'denies', 'denied'],
  refuse: ['refuse', 'refuses', 'refused'],
  abort: ['abort', 'aborts', 'aborted'],
};

const ACTION_NAMES = Object.keys(FAIL_CLOSED_ACTIONS);
const ACTION_LIST = `${ACTION_NAMES.slice(0, -1).join(', ')} or ${ACTION_NAMES.at(-1)}`;
const ACTION_OPENING = new RegExp(`^(?:${Object.values(FAIL_CLOSED_ACTIONS).flat().join('|')})\\b`, 'i');

const noCatchAll = {
  meta: {
    type: 'problem',
    docs: { description: 'Require a catch block to rethrow, or to say how it denies instead' },
    schema: [],
    messages: {
      catchAll:
        'This catch swallows every error. Rethrow what it does not handle, or deny explicitly and say so: ' +
        `// eslint-disable-next-line ${RULE} -- <${ACTION_LIST}, then what it does>`,
    },
  },
  create(context) {
    return {
      CatchClause(node) {
        if (!containsThrow(node.body)) context.report({ node, messageId: 'catchAll' });
      },
    };
  },
};

/** A separate rule id, so a disable of `no-catch-all` cannot also silence the report about itself. */
const disableDescription = {
  meta: {
    type: 'problem',
    docs: { description: `Require a -- description naming a fail-closed action on every disable of ${RULE}` },
    schema: [],
    messages: {
      missing: `A disable of ${RULE} needs a "-- <description>" that opens with how the catch fails closed: ${ACTION_LIST}.`,
    },
  },
  create(context) {
    return {
      Program() {
        for (const directive of context.sourceCode.getDisableDirectives().directives) {
          if (directive.type === 'enable' || !disablesRule(directive)) continue;
          if (ACTION_OPENING.test(directive.justification.trim())) continue;
          context.report({ loc: directive.node.loc, messageId: 'missing' });
        }
      },
    };
  },
};

export default {
  meta: { name: 'no-catch-all' },
  rules: { 'no-catch-all': noCatchAll, 'disable-description': disableDescription },
};
