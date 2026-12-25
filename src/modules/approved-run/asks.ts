/**
 * Which accepted requests a person decides: what can't be undone, access handed out, or money. Each function returns
 * the reasons; an empty list runs without a card. A shape that isn't listed as losing nothing asks.
 */
import type { Classification, StatementFact } from './classify.js';
import type { MigrateClassification } from './migrate-request.js';
import { callsOf, type RenderClassification } from './render-request.js';
import type { RenderTarget } from './targets.js';

/** Statement kinds that only add, show what exists or take access away. */
const LOSES_NOTHING: ReadonlySet<string> = new Set([
  'read_metadata',
  'revoke',
  'create_role',
  'create_database',
  'create_object',
  'create_table',
  'create_procedure',
]);

/** Kinds that act on an object inside a database, where a dev database's own name settles it. */
const IN_A_DATABASE: ReadonlySet<string> = new Set(['grant', 'ownership', 'merge']);

/** The database an object the classifier names sits in: `TABLE DB.SCHEMA.T`, `FUTURE TABLES IN DB.SCHEMA`, `DB.SCHEMA.T`. */
function databaseOf(object: string): string | null {
  if (/^(?:WAREHOUSE|ROLE)\s/.test(object)) return null;
  return object.split(/\s+/).pop()?.split('.')[0] ?? null;
}

function statementAsks(s: StatementFact, dev: ReadonlySet<string>): string | null {
  if (LOSES_NOTHING.has(s.kind)) return null;
  const inDev = (name: string) => dev.has(databaseOf(name) ?? '');
  const onDev = IN_A_DATABASE.has(s.kind) && !s.granted && !!s.object && inDev(s.object);
  if (onDev && s.kind !== 'merge') return null;
  const object = s.object ?? s.granted ?? 'an object';
  switch (s.kind) {
    case 'grant':
    case 'ownership':
    case 'create_user':
      return `gives access: ${s.kind.replace('_', ' ')} ${object}`;
    case 'create_warehouse':
      return `creates a warehouse, which costs money: ${object}`;
    // Both show what the role that made them can read, to anyone granted them, and a grant inside dev asks nobody.
    case 'create_view':
    case 'create_dynamic_table':
      if (!s.sources?.length || !s.sources.every(inDev))
        return `shows what ${s.role ?? 'its role'} can read: ${object}`;
      return s.kind === 'create_dynamic_table' && s.replaces && !inDev(object) ? `replaces ${object}` : null;
    case 'select':
      return 'reads rows as a role the agent does not hold';
    case 'merge': {
      if (!onDev && !(s.actions?.length && s.actions.every((a) => a === 'INSERT')))
        return `changes or deletes rows of ${object}`;
      const source = s.sources?.find((name) => !inDev(name));
      return source ? `reads ${source}, and a MERGE uses up a stream it reads` : null;
    }
    default:
      return s.kind === 'alter' && /\bENABLE\s+MANAGED\s+ACCESS\b/i.test(s.text) ? null : `${s.kind} ${object}`;
  }
}

export function snowflakeAsks(c: Classification, dev: ReadonlySet<string>): string[] {
  return c.statements.filter((s) => s.tier === 'card').flatMap((s) => statementAsks(s, dev) ?? []);
}

/** The id of a Render Postgres or Redis, wherever a value holds it; a listed one may carry a letter after it. */
const RENDER_DATABASE_RE = /(?:dpg|red)-[a-z0-9]{20}/g;

const databasesIn = (text: string): string[] => text.toLowerCase().match(RENDER_DATABASE_RE) ?? [];

/** Whether a new setting's value names a Render database outside dev. */
function namesDatabaseOutsideDev(call: RenderClassification, dev: ReadonlySet<string>): boolean {
  if (call.op !== 'env-set') return false;
  const { value } = call.request?.body as { value: string };
  const decoded = value.replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const listed = new Set([...dev].flatMap(databasesIn));
  return databasesIn(decoded).some((id) => !listed.has(id));
}

/** What a Render setting held before the change: `was` is null when it wasn't set. Without it nobody can set it back. */
export type SettingBefore = { was: string | null } | { unreadable: string };

export function renderAsks(
  target: RenderTarget,
  c: RenderClassification,
  dev: ReadonlySet<string>,
  before: Array<SettingBefore | null>,
): string[] {
  return callsOf(c).flatMap((call, i) => {
    const id = call.resource as string;
    const resource = target.resources[id];
    const label = resource?.label ?? id;
    if (dev.has(id)) {
      return namesDatabaseOutsideDev(call, dev)
        ? [`${call.key} on ${label} gets the login of a Render database that isn't on the dev list`]
        : [];
    }
    switch (call.op) {
      // Any command runs with every secret the service holds, and its log can print them.
      case 'job':
        return [`a job gets the secrets of ${label}`];
      // Any commit of the repository can be named, merged or not, and it runs with those secrets too.
      case 'deploy': {
        const { commitId, imageUrl, buildId } = (call.request?.body ?? {}) as Record<string, unknown>;
        return commitId || imageUrl || buildId ? [`names what runs on ${label}`] : [];
      }
      // A setting can load code or name a role, so only its own list says it may change unseen.
      case 'env-set':
      case 'env-delete':
        if (!resource?.cardFreeEnv?.includes(call.key as string)) return [`${call.key} changes how ${label} runs`];
        break;
      case 'routes':
      case 'auto-deploy':
        break;
      case 'restart':
      case 'domain-add':
      case 'domain-verify':
      case 'export':
        return [];
      default:
        return [`${call.op} on ${label}`];
    }
    const was = before[i];
    if (was && 'was' in was) return [];
    const what = call.op === 'routes' ? 'the routes' : (call.key ?? call.op);
    return [`${what} of ${label} can't be set back: ${was?.unreadable ?? 'the old value was not read'}`];
  });
}

/** Without an answer from the target's own check, every file outside dev asks. */
export function migrationAsks(
  postgresIds: Record<string, string>,
  c: MigrateClassification,
  dev: ReadonlySet<string>,
): string[] {
  const files = new Map<string, string[]>();
  for (const [i, f] of (c.proposal?.files ?? []).entries()) {
    const why = c.reasons?.[i];
    if (why === null || dev.has(postgresIds[f.database])) continue;
    const reason = why ?? `changes the ${f.database} database`;
    files.set(reason, [...(files.get(reason) ?? []), f.migration]);
  }
  return [...files].map(([reason, names]) => `${names.join(', ')}: ${reason}`);
}
