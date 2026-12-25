#!/usr/bin/env bash
# scratch-pg against a real throwaway cluster: start is idempotent, clients connect only after the locality proof,
# only the non-superuser login role gets in and the server refuses it anything that reaches another server, and a
# non-postgres listener on the recorded port is refused. Needs Postgres server binaries (the agent image has
# them): without them it skips, or fails when SCRATCH_PG_REQUIRED=1. With GUARD_CORE set to the destructive-command guard's block-destructive-core.ts, the command line the
# script runs is also put through the guard's own scratch-Postgres exemption, against this machine's procfs.
#
# Run: bash container/skills/scratch-postgres/scratch-pg.test.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SPG="$SCRIPT_DIR/scratch-pg"
export SCRATCH_PG_ROOT
SCRATCH_PG_ROOT="$(mktemp -d /tmp/scratch-pg-test.XXXXXX)"
WORK="$(mktemp -d)"
LISTENER=""
ZOMBIE_PARENT=""
cleanup() {
  [[ -n "$LISTENER" ]] && kill "$LISTENER" 2>/dev/null || true
  [[ -n "$ZOMBIE_PARENT" ]] && kill "$ZOMBIE_PARENT" 2>/dev/null || true
  bash "$SPG" stop >/dev/null 2>&1 || true
  rm -rf "$SCRATCH_PG_ROOT" "$WORK"
}
trap cleanup EXIT

if ! ls /usr/lib/postgresql/*/bin/initdb >/dev/null 2>&1 && [[ -z "${SCRATCH_PG_BIN:-}" ]]; then
  if [[ "${SCRATCH_PG_REQUIRED:-}" == 1 ]]; then
    echo "FAIL: no Postgres server binaries on this machine, and SCRATCH_PG_REQUIRED=1 says this run must test it" >&2
    exit 1
  fi
  echo "SKIP: no Postgres server binaries on this machine" >&2
  exit 0
fi

fail() { echo "FAIL: $*" >&2; exit 1; }
# A port the kernel reports free. Another process can still take it before postgres binds, so every start retries
# on a fresh one when that attempt's own log says the address was in use.
free_port() { python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
# start_scratch <root> [start args...]: sets START_PORT and START_OUT. Each attempt starts from an empty root, so
# postgres writes a fresh postgres.log, kept as $WORK/<root>.<try>.log.
start_scratch() {
  local root="$1"; shift
  local try log
  for try in 1 2 3 4 5; do
    START_PORT="$(free_port)"
    if START_OUT="$(SCRATCH_PG_ROOT="$root" bash "$SPG" start --port "$START_PORT" "$@" 2>&1)"; then return 0; fi
    log="$WORK/$(basename "$root").$try.log"
    mv "$root/postgres.log" "$log" 2>/dev/null || : >"$log"
    grep -qs 'Address already in use' "$log" || fail "start in $root: $START_OUT; postgres.log: $(cat "$log")"
    find "$root" -mindepth 1 -delete
  done
  fail "start in $root: port taken on all $try tries; last postgres.log: $(cat "$log")"
}
refuses() {
  local want="$1"; shift
  local out
  if out="$("$@" 2>&1)"; then fail "expected refusal ($want) from: $*"; fi
  [[ "$out" == *"$want"* ]] || fail "refusal for '$*' was '$out', expected '$want'"
}
guard() {
  [[ -n "${GUARD_CORE:-}" ]] || return 0
  bun -e "
    const { evaluateBashCommand } = await import(process.env.GUARD_CORE);
    console.log(evaluateBashCommand(process.argv[1], { cwd: '/tmp' }).action);
  " "$1" 2>/dev/null
}

# 1. Start brings up a cluster under /tmp on 127.0.0.1; a second start is a no-op on the same postmaster.
start_scratch "$SCRATCH_PG_ROOT"
PORT="$START_PORT"
grep -q "running on 127.0.0.1:$PORT" <<<"$START_OUT" || fail "start: $START_OUT"
pid="$(sed -n 1p "$SCRATCH_PG_ROOT/data/postmaster.pid")"
bash "$SPG" start | grep -q "already running on 127.0.0.1:$PORT" || fail "second start not a no-op"
[[ "$(sed -n 1p "$SCRATCH_PG_ROOT/data/postmaster.pid")" == "$pid" ]] || fail "second start restarted postgres"

# 2. Clients reach it.
[[ "$(bash "$SPG" psql postgres -qtA -c 'select 40 + 2')" == 42 ]] || fail "psql"
bash "$SPG" createdb app_test
[[ "$(bash "$SPG" psql app_test -qtA -c "select pg_encoding_to_char(encoding) || ' ' || datcollate from pg_database where datname = current_database()")" == 'UTF8 C.UTF-8' ]] ||
  fail "databases are not UTF8"
[[ "$(bash "$SPG" psql app_test -qtA -c "select octet_length(chr(233))")" == 2 ]] || fail "UTF-8 text"
[[ "$(bash "$SPG" psql app_test -qtA -c 'select current_database()')" == app_test ]] || fail "createdb"
bash "$SPG" dropdb app_test
refuses 'does not exist' bash "$SPG" psql app_test -c 'select 1'
[[ "$(bash "$SPG" url app_test)" == "postgresql://scratch@127.0.0.1:$PORT/app_test" ]] || fail "url"
# An exited child its parent has not reaped is still listed in /proc, with descriptors this user cannot read; the
# proof passes over it.
python3 -c '
import os, sys, time
pid = os.fork()
if pid == 0: os._exit(0)
with open(sys.argv[1] + ".tmp", "w") as f: f.write(str(pid))
os.rename(sys.argv[1] + ".tmp", sys.argv[1]); time.sleep(120)' "$WORK/zombie" &
ZOMBIE_PARENT=$!
for _ in $(seq 100); do [[ -e "$WORK/zombie" ]] && break; sleep 0.1; done
zombie="$(cat "$WORK/zombie")" || fail "the zombie's parent did not start"
for _ in $(seq 100); do [[ "$(awk '{ print $3 }' "/proc/$zombie/stat" 2>/dev/null)" == Z ]] && break; sleep 0.1; done
[[ "$(awk '{ print $3 }' "/proc/$zombie/stat")" == Z ]] || fail "pid $zombie never became a zombie"
! ls "/proc/$zombie/fd" >/dev/null 2>&1 || fail "pid $zombie's descriptors are readable, so the case below proves nothing"
out="$(bash "$SPG" psql postgres -qtA -c 'select 1' 2>&1)" && [[ "$out" == 1 ]] || fail "psql beside an unreaped child: $out"
kill "$ZOMBIE_PARENT"
wait "$ZOMBIE_PARENT" 2>/dev/null || true
# A process whose leader thread has exited, while another of its threads runs on with its descriptors, is refused.
python3 -c '
import ctypes, os, sys, threading, time
def hold():
    with open(sys.argv[1] + ".tmp", "w") as f: f.write(str(os.getpid()))
    os.rename(sys.argv[1] + ".tmp", sys.argv[1]); time.sleep(120)
threading.Thread(target=hold).start()
time.sleep(0.2)
ctypes.CDLL(None).pthread_exit(None)' "$WORK/leaderless" &
ZOMBIE_PARENT=$!
for _ in $(seq 100); do [[ -e "$WORK/leaderless" ]] && break; sleep 0.1; done
leaderless="$(cat "$WORK/leaderless")" || fail "the leaderless process did not start"
for _ in $(seq 100); do [[ "$(awk '{ print $3 }' "/proc/$leaderless/stat" 2>/dev/null)" == Z ]] && break; sleep 0.1; done
! ls "/proc/$leaderless/fd" >/dev/null 2>&1 || fail "pid $leaderless's descriptors are readable, so the case below proves nothing"
[[ "$(awk '{ print $3 }' "/proc/$leaderless/stat")" == Z ]] || fail "pid $leaderless's leader never exited"
awk '$3 != "Z"' /proc/"$leaderless"/task/*/stat | grep -q . || fail "pid $leaderless has no running thread, so the case below proves nothing"
refuses "cannot read the descriptors of $leaderless" bash "$SPG" psql postgres -c 'select 1'
kill "$ZOMBIE_PARENT"
wait "$ZOMBIE_PARENT" 2>/dev/null || true

# 2b. `run` starts a program that reaches the scratch database and finds no other login: nothing of this environment
# but what a program needs to start, and a HOME without a password file.
bash "$SPG" createdb app_run
REAL_HOME="$WORK/real-home"
mkdir -p "$REAL_HOME"
echo 'db.example.com:5432:*:app:made-up-pw' >"$REAL_HOME/.pgpass"
got="$(HOME="$REAL_HOME" SHOP_PROD_URL=postgres://app:made-up-pw@db/shop PGPASSFILE="$REAL_HOME/.pgpass" PGSERVICE=prod TZ=UTC \
  bash "$SPG" run app_run --as TEST_DATABASE_URL --set NODE_ENV=test --set REDIS_URL=redis://localhost:6379 --set RATE=0.5 -- env | grep -v '^_=' | sed "s#^HOME=$SCRATCH_PG_ROOT/home\..*#HOME=new#" | sort)"
want="$(sort <<EOF
DATABASE_URL=postgresql://scratch@127.0.0.1:$PORT/app_run
HOME=new
NODE_ENV=test
PATH=$PATH
PGDATABASE=app_run
PGHOST=127.0.0.1
PGPORT=$PORT
PGUSER=scratch
RATE=0.5
REDIS_URL=redis://localhost:6379
TEST_DATABASE_URL=postgresql://scratch@127.0.0.1:$PORT/app_run
TZ=UTC
EOF
)"
unexpected="$(comm -3 <(echo "$want") <(echo "$got") | grep -vE '^\s*(LANG|LC_ALL|TERM|TMPDIR|COREPACK_HOME|PNPM_HOME)=' || true)"
[[ -z "$unexpected" ]] || fail "run's environment differs: $unexpected"
for try in 1 2; do
  left="$(bash "$SPG" run app_run -- bash -c 'ls -A "$HOME"; echo made-up >"$HOME/.pgpass"')"
  [[ -z "$left" ]] || fail "run $try starts with $left in its HOME"
done
psql_bin="$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)/psql"
[[ "$(bash "$SPG" run app_run -- "$psql_bin" -XqtAc 'select current_database()')" == app_run ]] || fail "a program without an address does not reach the database"
[[ "$(bash "$SPG" run app_run -- bash -c '"$0" "$DATABASE_URL" -XqtAc "select current_user"' "$psql_bin")" == scratch ]] || fail "DATABASE_URL does not reach the database"
if bash "$SPG" run app_run -- bash -c 'exit 7'; then fail "run hid a failure"; else [[ $? == 7 ]] || fail "run changed the exit code"; fi
# The guard of a container that started before `run` existed would let anything behind it through.
echo 'takes a card wherever it connects' >"$WORK/old-guard"
echo 'start the program with ${SCRATCH_PG} run <db> -- <command>, with every word' >"$WORK/new-guard"
refuses 'works only in a new session' env SCRATCH_PG_GUARD="$WORK/old-guard" bash "$SPG" run app_run -- env
[[ "$(SCRATCH_PG_GUARD="$WORK/new-guard" bash "$SPG" run app_run -- echo started)" == started ]] || fail "run refuses under a guard that knows it"
refuses 'database name' bash "$SPG" run 'postgresql://db.example.com/app' -- env
refuses 'after --' bash "$SPG" run app_run
refuses 'after --' bash "$SPG" run app_run --
refuses 'unknown run option' bash "$SPG" run app_run env
refuses 'unknown run option' bash "$SPG" run app_run --keep-env x -- env
refuses 'not before the command' bash "$SPG" run app_run -- SHOP_URL=x env
refuses 'not a variable name' bash "$SPG" run app_run --as 'A B' -- env
refuses "can't change it" bash "$SPG" run app_run --set DATABASE_URL=x -- env
refuses "can't change it" bash "$SPG" run app_run --set SHOP_URL=x --as SHOP_URL -- env
for name in PATH HOME PGHOST PGPASSFILE; do
  refuses "run sets $name itself" bash "$SPG" run app_run --set "$name=x" -- env
  refuses "run sets $name itself" bash "$SPG" run app_run --as "$name" -- env
done
for value in postgres://app@db.example.com/shop redis://10.0.0.9:6379 http://localhost.example.com 'http://localhost@db.example.com' \
  'postgresql://localhost/app?host=db.example.com' db.example.com db.example.com:5432 10.0.0.9 'one,db.example.com' \
  'user=app host=db' 'host = db' 'User ID=app;Server=db' service=prod //db.example.com/shop --host=db.example.com \
  $'word\nhost=db' dpg-aaaaaaaaaaaaaaaaaaaa-a; do
  refuses "for this database's address use --as SHOP" bash "$SPG" run app_run --set "SHOP=$value" -- env
done
for value in '' test 'one two,three' 0.5 1.2.3 v2.0-rc1 2026-12-01 /tmp/seats.json ./seats.json ../a/b.sql \
  '--max-old-space-size=4096 --import=./setup.mjs' http://localhost:3000/login redis://127.0.0.1:6379/1; do
  [[ "$(bash "$SPG" run app_run --set "SHOP=$value" -- printenv SHOP)" == "$value" ]] || fail "--set does not pass on '$value'"
done
bash "$SPG" dropdb app_run

# 3. What it runs is the exact form the guard exempts, with the libpq redirects cleared.
line="$(SCRATCH_PG_DRY_RUN=1 bash "$SPG" psql postgres -c 'drop table if exists t')"
[[ "$line" =~ ^/[^\ ]*/psql\ -X\ -h\ 127\.0\.0\.1\ -p\ $PORT\ -U\ scratch\ -d\ postgres\ -c\ \'drop\ table\ if\ exists\ t\'\ ?$ ]] ||
  fail "command line was: $line"
[[ "$(PGHOST=db.example.com PGSERVICE=prod PGOPTIONS=-csearch_path=x bash "$SPG" psql postgres -qtA -c 'show search_path')" == '"$user", public' ]] ||
  fail "libpq environment reached psql"
if [[ -n "${GUARD_CORE:-}" ]]; then
  [[ "$(guard "$line")" == allow ]] || fail "the guard does not exempt: $line"
fi

# 4. Arguments that could move the connection, or SQL the guard can't read, are refused before anything runs.
refuses 'must be under /tmp' env SCRATCH_PG_ROOT=/var/lib/pg bash "$SPG" start
refuses 'database name' bash "$SPG" psql 'postgresql://db.example.com/app' -c 'select 1'
refuses 'not allowed here' bash "$SPG" psql postgres -h db.example.com -c 'select 1'
refuses 'not allowed here' bash "$SPG" psql postgres -p 5432 -c 'select 1'
refuses 'not allowed here' bash "$SPG" psql postgres -hdb.example.com -c 'select 1'
refuses 'not allowed here' bash "$SPG" psql postgres -f /tmp/x.sql
refuses 'backslash' bash "$SPG" psql postgres -c '\c "host=db.example.com dbname=app"'
refuses 'unexpected argument' bash "$SPG" psql postgres "host=db.example.com" -c 'select 1'
refuses 'give the SQL with -c' bash "$SPG" psql postgres
refuses 'only a database name' bash "$SPG" dropdb app_test -h db.example.com

# 5. The server bounds the SQL: only the scratch role logs in, and it can't reach another server or the host,
# however the SQL is put together.
PSQL="$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)/psql"
for user in scratch_admin postgres; do
  refuses 'pg_hba.conf rejects connection' "$PSQL" -X -h 127.0.0.1 -p "$PORT" -U "$user" -d postgres -c 'select 1'
  refuses 'pg_hba.conf rejects connection' "$PSQL" -X -h "$SCRATCH_PG_ROOT/sock" -p "$PORT" -U "$user" -d postgres -c 'select 1'
done
refuses 'permission denied to create extension "dblink"' bash "$SPG" psql postgres -c 'create extension dblink'
refuses 'permission denied to create extension "postgres_fdw"' bash "$SPG" psql postgres -c 'create extension postgres_fdw'
for sql in "COPY (SELECT 1) TO PROGRAM 'curl https://db.example.com'" \
  "DO \$\$ BEGIN EXECUTE 'CO' || 'PY (SELECT 1) TO PRO' || 'GRAM ''curl https://db.example.com'''; END \$\$"; do
  refuses 'pg_execute_server_program' bash "$SPG" psql postgres -c "$sql"
done
refuses 'permission denied for function lo_import' bash "$SPG" psql postgres -c "select lo_import('/etc/passwd')"
refuses 'must be superuser' bash "$SPG" psql postgres -c 'alter role scratch superuser'
refuses 'must be superuser to create superusers' bash "$SPG" psql postgres -c 'create role other superuser'

# 6. --role names the login role a test harness expects; it is still not a superuser, and the harness's own drop goes
# through without approval.
ROLE_ROOT="$(mktemp -d /tmp/scratch-pg-role.XXXXXX)"
refuses 'setup superuser' env SCRATCH_PG_ROOT="$ROLE_ROOT" bash "$SPG" start --role scratch_admin
refuses 'lowercase letters' env SCRATCH_PG_ROOT="$ROLE_ROOT" bash "$SPG" start --role 'x;drop'
for word in all sameuser samerole replication public none; do
  refuses 'reserved word in pg_hba.conf' env SCRATCH_PG_ROOT="$ROLE_ROOT" bash "$SPG" start --role "$word"
done
refuses 'starting with pg_' env SCRATCH_PG_ROOT="$ROLE_ROOT" bash "$SPG" start --role pg_harness
start_scratch "$ROLE_ROOT" --role harness_user
ROLE_PORT="$START_PORT"
grep -q "role harness_user" <<<"$START_OUT" || fail "start --role: $START_OUT"
refuses 'set up for role harness_user' env SCRATCH_PG_ROOT="$ROLE_ROOT" bash "$SPG" start --role other
SCRATCH_PG_ROOT="$ROLE_ROOT" bash "$SPG" createdb x_test
[[ "$("$PSQL" -X -qtA -h 127.0.0.1 -p "$ROLE_PORT" -U harness_user -d postgres -c 'select rolsuper from pg_roles where rolname = current_user')" == f ]] ||
  fail "--role is a superuser"
drop="$PSQL -X -h 127.0.0.1 -p $ROLE_PORT -U harness_user -d postgres -c 'DROP DATABASE x_test'"
if [[ -n "${GUARD_CORE:-}" ]]; then
  [[ "$(guard "$drop")" == allow ]] || fail "the guard does not exempt the harness drop: $drop"
fi
eval "$drop" >/dev/null || fail "harness drop"
SCRATCH_PG_ROOT="$ROLE_ROOT" bash "$SPG" stop >/dev/null
echo 'host all scratch_admin 127.0.0.1/32 trust' >>"$ROLE_ROOT/data/pg_hba.conf"
refuses 'was not set up by scratch-pg for role harness_user' env SCRATCH_PG_ROOT="$ROLE_ROOT" bash "$SPG" start
rm -rf "$ROLE_ROOT"

# --extra-role makes roles a migration expects to find, with no login and no privileges; :member lets the login
# role SET ROLE to one. The login role still can't grant itself a predefined role.
EXTRA_ROOT="$(mktemp -d /tmp/scratch-pg-extra.XXXXXX)"
refuses 'starting with pg_' env SCRATCH_PG_ROOT="$EXTRA_ROOT" bash "$SPG" start --extra-role pg_x
refuses 'reserved word in pg_hba.conf' env SCRATCH_PG_ROOT="$EXTRA_ROOT" bash "$SPG" start --extra-role all:member
refuses 'lowercase letters' env SCRATCH_PG_ROOT="$EXTRA_ROOT" bash "$SPG" start --extra-role x:owner
refuses 'is the login role' env SCRATCH_PG_ROOT="$EXTRA_ROOT" bash "$SPG" start --role app_user --extra-role app_user
start_scratch "$EXTRA_ROOT" --role app_user --extra-role prov_role --extra-role prov_owner:member
xq() { SCRATCH_PG_ROOT="$EXTRA_ROOT" bash "$SPG" psql postgres -qtA -c "$1"; }
[[ "$(xq "select string_agg(rolname || ':' || (rolcanlogin or rolsuper or rolcreatedb or rolcreaterole or rolinherit or rolreplication or rolbypassrls)::text, ',' order by rolname) from pg_roles where rolname like 'prov_%'")" == 'prov_owner:false,prov_role:false' ]] ||
  fail "extra roles' attributes"
# A migration's idempotent check: create the role only if missing, else require exactly these attributes.
xq "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prov_owner' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls) THEN RAISE EXCEPTION 'prov_owner missing or wrong'; END IF; END \$\$" >/dev/null ||
  fail "a migration's role check"
[[ "$(xq 'set role prov_owner; select current_user')" == prov_owner ]] || fail ":member does not allow SET ROLE"
refuses 'permission denied to set role' env SCRATCH_PG_ROOT="$EXTRA_ROOT" bash "$SPG" psql postgres -c 'set role prov_role'
refuses 'must have admin option on role "pg_execute_server_program"' env SCRATCH_PG_ROOT="$EXTRA_ROOT" bash "$SPG" psql postgres -c 'grant pg_execute_server_program to app_user'
refuses 'must have admin option on role "pg_execute_server_program"' env SCRATCH_PG_ROOT="$EXTRA_ROOT" bash "$SPG" psql postgres -c 'set role prov_owner; grant pg_execute_server_program to prov_owner'
SCRATCH_PG_ROOT="$EXTRA_ROOT" bash "$SPG" start | grep -q 'already running' || fail "restart with recorded extra roles"
refuses "set up with extra roles 'prov_role,prov_owner:member'" env SCRATCH_PG_ROOT="$EXTRA_ROOT" bash "$SPG" start --extra-role other
SCRATCH_PG_ROOT="$EXTRA_ROOT" bash "$SPG" stop >/dev/null
rm -rf "$EXTRA_ROOT"

# A data directory scratch-pg didn't make, whatever roles and extensions it holds, is refused rather than adopted;
# so is its own one after pg_hba.conf was edited. A cluster from before the role existed is told to start over.
SUPER_ROOT="$(mktemp -d /tmp/scratch-pg-super.XXXXXX)"
"$(dirname "$PSQL")/initdb" -D "$SUPER_ROOT/data" -U scratch_admin --auth=trust >/dev/null
# pg_ctl -l appends, so each attempt gets its own log and only that attempt's decides a retry.
for try in 1 2 3 4 5; do
  SUPER_PORT="$(free_port)"
  super_log="$SUPER_ROOT/pg.$try.log"
  "$(dirname "$PSQL")/pg_ctl" -D "$SUPER_ROOT/data" -l "$super_log" -o "-p $SUPER_PORT -k $SUPER_ROOT -c listen_addresses=127.0.0.1" -w start >/dev/null && break
  grep -qs 'Address already in use' "$super_log" || fail "superuser cluster did not start: $(cat "$super_log")"
  [[ "$try" != 5 ]] || fail "superuser cluster: port taken on all 5 tries; last log: $(cat "$super_log")"
done
"$PSQL" -X -q -h "$SUPER_ROOT" -p "$SUPER_PORT" -U scratch_admin -d postgres -c 'create role harness_user superuser login'
# A test harness's own cluster under /tmp, with a superuser login: the same drop gets no exemption.
if [[ -n "${GUARD_CORE:-}" ]]; then
  [[ "$(guard "$PSQL -X -h 127.0.0.1 -p "$SUPER_PORT" -U harness_user -d postgres -c 'DROP DATABASE x_test'")" == block ]] ||
    fail "the guard exempts a harness's own cluster"
fi
"$(dirname "$PSQL")/pg_ctl" -D "$SUPER_ROOT/data" -m fast -w stop >/dev/null
refuses 'was not set up by scratch-pg' env SCRATCH_PG_ROOT="$SUPER_ROOT" bash "$SPG" start --port "$SUPER_PORT" --role harness_user
"$(dirname "$PSQL")/pg_ctl" -D "$SUPER_ROOT/data" -m fast -w stop >/dev/null 2>&1 || true
printf 'port=%s\nuser=postgres\n' "$SUPER_PORT" >"$SUPER_ROOT/state"
refuses 'predates the scratch role' env SCRATCH_PG_ROOT="$SUPER_ROOT" bash "$SPG" psql postgres -c 'select 1'
rm -f "$SUPER_ROOT/state"
refuses 'no scratch cluster was started here' env SCRATCH_PG_ROOT="$SUPER_ROOT" bash "$SPG" url app
rm -rf "$SUPER_ROOT"

# 7. Stopped, or with something other than the scratch postgres on the recorded port, every client refuses.
bash "$SPG" stop >/dev/null
refuses 'not running' bash "$SPG" psql postgres -c 'select 1'
# The fake listener binds a port the kernel picks and holds it from then on, so nothing can take the port between
# postgres stopping and the fake binding. It reports that port once it is listening; the cluster's recorded port
# then names it.
python3 -c "
import os, socket, sys, time
s = socket.socket(); s.bind(('127.0.0.1', 0)); s.listen()
with open(sys.argv[1] + '.tmp', 'w') as f: f.write(str(s.getsockname()[1]))
os.rename(sys.argv[1] + '.tmp', sys.argv[1]); time.sleep(120)" "$WORK/listening" &
LISTENER=$!
for _ in $(seq 100); do [[ -e "$WORK/listening" ]] && break; kill -0 "$LISTENER" 2>/dev/null || break; sleep 0.1; done
[[ -e "$WORK/listening" ]] || fail "the fake listener did not start"
FAKE_PORT="$(cat "$WORK/listening")"
sed -i "s/^port=.*/port=$FAKE_PORT/" "$SCRATCH_PG_ROOT/state"
[[ "$(bash "$SPG" url postgres)" == *":$FAKE_PORT/postgres" ]] || fail "the recorded port is not the fake listener's"
line="${line/ -p $PORT / -p $FAKE_PORT }"
# A postmaster.pid that names a live postgres from this data directory is gone, so the proof fails first on that.
refuses 'not running' bash "$SPG" psql postgres -c 'drop table if exists t'
# Even with a stale postmaster.pid pointing at the forwarder, the listener's holder is checked.
echo "$LISTENER" >"$SCRATCH_PG_ROOT/data/postmaster.pid"
refuses 'is not postgres' bash "$SPG" dropdb app_test
refuses 'is not postgres' bash "$SPG" run postgres -- env
if [[ -n "${GUARD_CORE:-}" ]]; then
  verdict="$(guard "$line")"
  [[ -n "$verdict" && "$verdict" != allow ]] || fail "the guard exempts a non-postgres listener"
fi

echo "PASS scratch-pg"
