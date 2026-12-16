/**
 * Stand-in for the host `claude` and `codex` CLIs in enable-agent-plugin-host.test.ts. It keeps what it registers:
 * `claude` in `$HOME/claude-{marketplaces,plugins}.json`, which its `list` commands print, and `codex` in
 * `$HOME/.codex/config.toml`, which the enabler reads itself. Every call but a `list` or `--version` goes to
 * `$HOME/cli.log`. Removing something that is not registered exits 1. As in Claude Code, `plugin install` and
 * `uninstall` act on the user scope and leave a project or local row of the same id alone.
 *
 * argv: <claude|codex> <options JSON> <the CLI's own arguments...>
 *   failOn      calls containing one of these exit 3 and change nothing
 *   lateFailOn  calls containing one of these do their work, then exit 3
 *   writeOn     [match, path]: a call containing `match` also writes a file at `path`
 */
import fs from 'fs';
import path from 'path';

const [cli, optionsJson, ...args] = process.argv.slice(2);
const options = JSON.parse(optionsJson);
const home = process.env.HOME;
const call = args.join(' ');
const last = args[args.length - 1];

const stateFile = (what) => path.join(home, `claude-${what}.json`);
const rows = (what) => (fs.existsSync(stateFile(what)) ? JSON.parse(fs.readFileSync(stateFile(what), 'utf-8')) : []);
const hits = (list) => (list ?? []).some((part) => call.includes(part));
const exit = (code, why) => {
  if (why) console.error(why);
  process.exit(code);
};

if (cli === 'claude' && call.includes('marketplace list')) {
  console.log(JSON.stringify(rows('marketplaces')));
  exit(0);
}
if (cli === 'claude' && call.includes('plugin list')) {
  console.log(JSON.stringify(rows('plugins')));
  exit(0);
}

if (call !== '--version') fs.appendFileSync(path.join(home, 'cli.log'), `${cli} ${call}\n`);
if (hits(options.failOn)) exit(3, 'refused');
if (call === '--version') exit(0);

const market = call.includes(' marketplace ');
const adding = / (add|install) /.test(call);
const catalog = cli === 'claude' ? '.claude-plugin' : path.join('.agents', 'plugins');
const subject =
  market && adding ? JSON.parse(fs.readFileSync(path.join(last, catalog, 'marketplace.json'), 'utf-8')).name : last;

if (cli === 'claude') {
  const what = market ? 'marketplaces' : 'plugins';
  const mine = (row) => (market ? row.name === subject : row.id === subject && (row.scope ?? 'user') === 'user');
  const kept = rows(what).filter((row) => !mine(row));
  if (!adding && kept.length === rows(what).length) exit(1, `${subject} is not registered`);
  const added = market ? { name: subject } : { id: subject, scope: 'user' };
  fs.writeFileSync(stateFile(what), JSON.stringify(adding ? [...kept, added] : kept));
} else {
  const config = path.join(home, '.codex', 'config.toml');
  const header = market ? `[marketplaces.${subject}]` : `[plugins."${subject}"]`;
  const lines = fs.existsSync(config) ? fs.readFileSync(config, 'utf-8').split('\n') : [];
  const at = lines.findIndex((line) => line.startsWith(header));
  if (!adding && at < 0) exit(1, `${subject} is not registered`);
  if (adding && at < 0) lines.push(header, 'stub = true');
  if (!adding) lines.splice(at, 2);
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, lines.join('\n'));
}

if (options.writeOn && call.includes(options.writeOn[0])) {
  fs.mkdirSync(path.dirname(options.writeOn[1]), { recursive: true });
  fs.writeFileSync(options.writeOn[1], 'theirs\n');
}
if (hits(options.lateFailOn)) exit(3, 'refused late');
