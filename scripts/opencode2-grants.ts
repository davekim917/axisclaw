/**
 * Proposes one agent group's `NANOCLAW_OPENCODE2_MCP_GRANTS` entry. It edits no `.env` and restarts nothing. SQLite
 * opens the WAL-mode central database read-only by creating `data/v2.db-wal` and `data/v2.db-shm` beside it when they
 * are absent, which is only while the host is stopped; they stay after exit. Plugin packages are hashed where they sit.
 *
 *   pnpm exec tsx scripts/opencode2-grants.ts --group <id|folder> --root <install root> --tools <reviewed.json>
 *
 * `reviewed.json` is `{"nanoclaw": [...], "servers": {"<server>": [...]}}`: the exact tool names the operator
 * approves. A server absent from it gets no grant and is listed under `unreviewed`; `{"nanoclaw": [], "servers": {}}`
 * lists every admissible server.
 *
 * Every byte this script writes comes from one of the templates in `emit`. On success stdout is the proposal as JSON:
 * digests, argument counts, the URL scheme when it is https or http, and names that pass the host's own rules for
 * server, header and env names; any other name prints as "omitted (invalid name)". A failure prints one fixed line
 * naming the step and the error's class, never its message, because host validation errors echo stored values. All
 * other output, the host's own log lines included, is dropped, and a closing line counts it.
 *
 * The script does not load `.env` into its process environment, so a server the spawn derives from scoped host env is
 * absent unless the shell has that variable. Exit: 0 printed, 1 failed, 2 invalid arguments.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { PrintableOpenCode2Proposal } from '../src/providers/opencode2-grants.js';

const stdout = process.stdout.write.bind(process.stdout);
const stderr = process.stderr.write.bind(process.stderr);
let suppressed = 0;
function suppress(...args: unknown[]) {
  suppressed += 1;
  const done = args.at(-1);
  if (typeof done === 'function') process.nextTick(done as () => void);
  return true;
}
process.stdout.write = suppress as typeof process.stdout.write;
process.stderr.write = suppress as typeof process.stderr.write;

type Step =
  | 'reading the reviewed tools'
  | 'opening the install root'
  | 'opening the central DB'
  | 'finding the group'
  | 'reading container.json'
  | 'building the proposal';
let step: Step = 'reading the reviewed tools';

const ERROR_CLASSES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ZodError', 'SqliteError']);

type Message =
  | { kind: 'usage' }
  | { kind: 'no-group' }
  | { kind: 'failed'; error: unknown }
  | { kind: 'suppressed'; count: number }
  | { kind: 'proposal'; group: string; proposal: PrintableOpenCode2Proposal };

function emit(message: Message) {
  switch (message.kind) {
    case 'usage':
      stderr(
        'opencode2-grants: invalid arguments\n' +
          'Usage: opencode2-grants.ts --group <id|folder> --root <install root> --tools <file>\n',
      );
      return;
    case 'no-group':
      stderr('opencode2-grants: no agent group has that id or folder\n');
      return;
    case 'failed': {
      const name = message.error instanceof Error ? message.error.constructor.name : '';
      stderr(`opencode2-grants: failed while ${step} (${ERROR_CLASSES.has(name) ? name : 'unlisted error'})\n`);
      return;
    }
    case 'suppressed':
      stderr(`opencode2-grants: ${Math.trunc(message.count)} host diagnostic write(s) suppressed\n`);
      return;
    case 'proposal':
      stdout(JSON.stringify({ group: message.group, ...message.proposal }, null, 2) + '\n');
      return;
  }
}

process.on('exit', () => {
  if (suppressed) emit({ kind: 'suppressed', count: suppressed });
});
for (const event of ['uncaughtException', 'unhandledRejection'] as const)
  process.on(event, (error: unknown) => {
    emit({ kind: 'failed', error });
    process.exit(1);
  });

function parseArgs(argv: string[]) {
  const values: Partial<Record<'group' | 'root' | 'tools', string>> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if ((flag !== '--group' && flag !== '--root' && flag !== '--tools') || !value) return undefined;
    values[flag.slice(2) as 'group' | 'root' | 'tools'] = value;
  }
  const { group, root, tools } = values;
  return group && root && tools ? { group, root, tools } : undefined;
}

async function main(argv: string[]) {
  const args = parseArgs(argv);
  if (!args) {
    emit({ kind: 'usage' });
    return 2;
  }
  step = 'reading the reviewed tools';
  const reviewedText = fs.readFileSync(path.resolve(args.tools), 'utf8');
  step = 'opening the install root';
  // Install paths and the central DB resolve from the working directory when these modules load.
  process.chdir(path.resolve(args.root));
  const { CENTRAL_DB_PATH } = await import('../src/config.js');
  const { readContainerConfigStrict } = await import('../src/container-config.js');
  const { closeDb, initDb } = await import('../src/db/connection.js');
  const { getAgentGroup, getAgentGroupByFolder } = await import('../src/db/agent-groups.js');
  const { proposeGroupOpenCode2Grant, reviewedOpenCode2Tools } = await import('../src/providers/opencode2-grants.js');

  step = 'reading the reviewed tools';
  const reviewed = reviewedOpenCode2Tools.parse(JSON.parse(reviewedText));
  step = 'opening the central DB';
  await initDb(CENTRAL_DB_PATH, { role: 'tool', readonly: true });
  try {
    step = 'finding the group';
    const group = (await getAgentGroup(args.group)) ?? (await getAgentGroupByFolder(args.group));
    if (!group) {
      emit({ kind: 'no-group' });
      return 1;
    }
    step = 'reading container.json';
    const config = readContainerConfigStrict(group.folder);
    step = 'building the proposal';
    emit({ kind: 'proposal', group: group.id, proposal: await proposeGroupOpenCode2Grant(group, config, reviewed) });
    return 0;
  } finally {
    await closeDb();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    emit({ kind: 'failed', error });
    process.exit(1);
  },
);
