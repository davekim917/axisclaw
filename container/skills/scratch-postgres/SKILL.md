---
name: scratch-postgres
description: >-
  Start and use a throwaway Postgres inside this container, with data under /tmp, for tests,
  migrations, e2e runs, seeding or a live preview's backend. Use whenever you need a local,
  scratch, test or throwaway Postgres database, and for every psql, createdb or dropdb you run
  against one, including deletes, drops and truncates, which then need no approval.
---

# scratch-postgres

One script does it all, at `/home/node/.claude/skills/scratch-postgres/scratch-pg`:

```bash
SPG=/home/node/.claude/skills/scratch-postgres/scratch-pg
$SPG start                      # or: $SPG start --port 55432
$SPG createdb app_test
$SPG psql app_test -c 'drop table if exists orders'
$SPG psql app_test -qtA -c 'select count(*) from users'
$SPG run app_test -- node scripts/migrate.mjs up   # a migration, seed or test, on this database only
$SPG dropdb app_test
$SPG url app_test               # postgresql://scratch@127.0.0.1:5432/app_test, for a backend you leave running
$SPG stop
```

Starting again while it runs changes nothing. Data lives in `/tmp/scratch-pg` and disappears with the
container, so each session migrates and seeds again.

Run every psql, createdb and dropdb against this database through the script, never by hand. The
destructive-command guard can't tell a hand-written connection string, `localhost` or a `$VAR` from a
real database, and sends those to a person for approval. Before connecting, the script checks that the
port is held by the postgres it started from `/tmp`, so its drops and deletes run without approval.

## Migrations, seeds and tests

Start every program that writes to this database with `run`, instead of writing the address in front of it:

```bash
$SPG run app_test -- node scripts/migrate.mjs up
$SPG run app_test --as TEST_DATABASE_URL --set NODE_ENV=test -- npx vitest run db
```

The program gets this database's address in `DATABASE_URL` and the `PG…` variables, a new, empty home folder, and
nothing else of your environment, so no other login is handed to it. That is why it needs no approval, even when its
code names production. The same program with `DATABASE_URL=…` written in front of it can go to a person.

- `--as NAME` gives the address under another name too, when the program reads one.
- `--set NAME=value` passes a plain setting: a word, a number, a path from `/` or `./`, options such as
  `--name=value`, or a URL on `localhost`. It refuses anything else, since that could name another server.
- Write every word after `run` out: with a `$` among them, something piped in, `env` or `--env-file` in it, or a
  `--set` path outside `/tmp`, the guard reads the program's code as before.
- The program can still find a login written in its own code, a `.env` file in its folder, and any login file it opens
  by its full path. Look for those before you run something that deletes.

## What psql, createdb and dropdb accept

- **psql:** SQL given with `-c` (repeatable), plus display flags such as `-q`, `-t`, `-A`, `--csv`
  and `-v name=value`. It refuses `-h`, `-p`, `-d`, `-f`, a connection string and any backslash
  meta-command, since each of those can connect somewhere else or hide the SQL. To run a file, pass
  its statements with `-c`, or start the app's own migration tool with `$SPG run`.
- **Database names:** letters, digits and `_` only.
- **Login role:** everything connects as one role, `scratch` by default, which can create and drop
  databases but is not a superuser. Postgres refuses it dblink, postgres_fdw, `COPY … PROGRAM`,
  untrusted extensions and server files, so nothing run here reaches a real database. No other role,
  the setup superuser included, can log in.

## A test harness that starts its own Postgres

A drop on a Postgres a harness started for itself needs approval, because its superuser login could
reach a real database. Start the cluster with this script instead, under the role the harness logs in
as, and point the harness at its port:

```bash
$SPG start --port 5499 --role app_user
```

The harness's own `psql -X -h 127.0.0.1 -p 5499 -U app_user …` drops then need no approval.

If its migrations create roles, the login role can't (it has no CREATEROLE, which would let it grant itself
server-program rights). Have setup make them instead, with no login and no privileges, and add `:member` where
the migration needs to `SET ROLE` to one:

```bash
$SPG start --port 5499 --role app_user --extra-role report_reader --extra-role report_owner:member
```

The extra roles are fixed when the cluster is first made; changing them means stop, remove `/tmp/scratch-pg`, start.

A backend or preview you leave running takes `$SPG url <db>` in its environment, like any app would.

If a database holds real data, don't use this skill: write that database's host out in full in your
psql command, and the command goes to approval.
