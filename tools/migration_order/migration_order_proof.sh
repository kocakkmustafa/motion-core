#!/usr/bin/env bash
# O2-021 migration-order proof (OST-CORE-001 local setup). 0 USD: Docker +
# the Supabase CLI against the disposable LOCAL stack only, never a remote or
# live project. Doc: docs/80-YEREL-SUPABASE.md, section "Göç sırası kanıtı".
#
#   migration_order_proof.sh --out-dir <new empty directory>
#
# Steps (the stack is always stopped at the end, also on failure):
#   1. consumer contract gate output + file hashes (before)
#   2. previous version re-derived from the frozen pins (must equal the constant)
#   3. supabase start (same minimal service set as run_local_suite.sh)
#   4. path A: db reset (empty -> every migration); versions, inventory, dump,
#      supabase/tests/*.sql
#   5. path B: db reset --version <previous>; versions; inventory; synthetic
#      sample; fingerprint; migration up; versions; fingerprint; inventory;
#      dump; supabase/tests/*.sql
#      (the sample is removed after its second fingerprint, before the tests)
#   6. negative controls: one extra index, then one extra grant on B; each
#      must change both the inventory and the dump
#   7. consumer contract gate output + file hashes (after)
#   8. migration_order_compare.py report -> PASS/FAIL lines, evidence.json
# Exit codes: 0 pass | 1 a step or check failed | 2 guard rejection (before
# any docker/supabase/psql call, or after one `supabase status`) | 130/143
# interrupted. Every tool call is wrapped so a tool's own exit code never
# leaks out. The shared-machine load rule (docs/80: no start while the
# 1-minute load is above 30) is the operator's; the script does not read it.
# The same guards as run_local_suite.sh: no linked checkout, config ports
# pinned, local colima socket (or LOCAL_SUITE_DOCKER_SOCK), PG*/SUPABASE_*/
# DOCKER_*/proxy variables scrubbed, the shared single-stack lock, and a
# REJECT when a stack is already running. Nothing here prints a key.
set -euo pipefail
set +x

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SELF_DIR/../.." && pwd)"
API_PORT=55321
DB_PORT=55322
MAIL_PORT=55324
EXCLUDED_SERVICES="realtime,storage-api,imgproxy,studio,postgres-meta,logflare,vector,supavisor"
LOCK_DIR="${TMPDIR:-/tmp}/ostinato-motion-local-supabase.lock"
# Local default credentials of the disposable stack (not a secret; loopback only).
DB="postgresql://postgres:postgres@127.0.0.1:$DB_PORT/postgres"
DB_ADMIN="postgresql://supabase_admin:postgres@127.0.0.1:$DB_PORT/postgres"

reject() { echo "REJECT: $*" >&2; exit 2; }
fail() { echo "FAIL  $*"; exit 1; }

OUT=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --out-dir) [ "$#" -ge 2 ] || reject "--out-dir needs a directory"; OUT="$2"; shift 2 ;;
    *) reject "unsupported option '$1': only --out-dir exists" ;;
  esac
done
[ -n "$OUT" ] || reject "usage: migration_order_proof.sh --out-dir <new empty directory>"
case "$OUT" in *[[:cntrl:]]*) reject "--out-dir must not contain control characters" ;; esac
if [ -e "$OUT" ] && [ -n "$(ls -A "$OUT" 2>/dev/null)" ]; then reject "--out-dir must be new or empty: $OUT"; fi

# ------------------------------------------------------------------- guards
for marker in project-ref linked-project.json pooler-url; do
  if [ -e "$ROOT/supabase/.temp/$marker" ] || [ -L "$ROOT/supabase/.temp/$marker" ]; then
    reject "this checkout is linked to a remote project (supabase/.temp/$marker exists); run only in a fresh ticket worktree"
  fi
done
SOCK="${LOCAL_SUITE_DOCKER_SOCK:-}"
if [ -z "$SOCK" ]; then
  [ -n "${HOME:-}" ] || reject "HOME is not set and no LOCAL_SUITE_DOCKER_SOCK was given"
  SOCK="$HOME/.colima/default/docker.sock"
fi
case "$SOCK" in
  *..*|*[[:space:]]*) reject "docker socket path must not contain '..' or whitespace" ;;
  /*.sock) ;;
  *) reject "docker socket must be a local absolute path ending in .sock (LOCAL_SUITE_DOCKER_SOCK)" ;;
esac
[ -f "$ROOT/supabase/config.toml" ] || reject "supabase/config.toml not found (is this a motion-core worktree?)"
config_port() {
  awk -v sec="[$1]" '
    /^\[/ { head = $0; sub(/[ \t]*(#.*)?$/, "", head); in_sec = (head == sec) }
    in_sec && /^port[ \t]*=/ { gsub(/[^0-9]/, "", $0); print $0; exit }
  ' "$ROOT/supabase/config.toml"
}
for want in "api:$API_PORT" "db:$DB_PORT" "local_smtp:$MAIL_PORT"; do
  got="$(config_port "${want%%:*}")"
  [ "$got" = "${want##*:}" ] || reject "supabase/config.toml [${want%%:*}] port is '${got:-missing}', pinned to ${want##*:}"
done
PROJECT_ID="$(sed -n 's/^project_id *= *"\([A-Za-z0-9_.-]*\)".*/\1/p' "$ROOT/supabase/config.toml" | head -1)"
[ -n "$PROJECT_ID" ] || reject "supabase/config.toml has no plain project_id"
DB_CONTAINER="supabase_db_$PROJECT_ID"
for tool in supabase docker psql python3 git shasum xargs; do
  command -v "$tool" >/dev/null 2>&1 || reject "required free tool missing: $tool"
done
for _v in $(compgen -e); do
  _lc="$(printf '%s' "$_v" | tr 'A-Z' 'a-z')"
  case "$_lc" in
    pg*|supabase_*|database_url|docker_*|*_proxy) unset "$_v" 2>/dev/null || true ;;
  esac
done
unset _v _lc
export NO_PROXY="127.0.0.1" no_proxy="127.0.0.1"
export DOCKER_HOST="unix://$SOCK"

mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
in_root() { (cd "$ROOT" && "$@"); }
logged() { # <log-name> <command...>: output to $OUT/logs/<name>.log, local keys redacted
  local name="$1" rc=0
  shift
  "$@" >"$OUT/logs/$name.raw" 2>&1 || rc=$?
  sed -E -e 's/eyJ[A-Za-z0-9_-]{10,}(\.[A-Za-z0-9_-]+)*/<redacted-jwt>/g' \
    -e 's/sb_(secret|publishable)_[A-Za-z0-9_-]+/<redacted-key>/g' \
    -e 's#(://[^:/@ ]+):[^@/ ]*@#\1:<redacted>@#g' \
    -e 's/(([A-Z_]*(KEY|SECRET))[=:] *)"?[^" ]+"?/\1<redacted>/g' "$OUT/logs/$name.raw" >"$OUT/logs/$name.log"
  rm -f "$OUT/logs/$name.raw"
  return "$rc"
}
mkdir -p "$OUT/logs"

# ------------------------------------------------------------ single stack
LOCK_HELD=0
STACK_STARTED=0
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  if [ -z "$pid" ]; then reject "the single-stack lock $LOCK_DIR exists without an owner pid"; fi
  if kill -0 "$pid" 2>/dev/null; then reject "another local-suite run (pid $pid) holds the single-stack lock $LOCK_DIR"; fi
  rm -f "$LOCK_DIR/pid"; rmdir "$LOCK_DIR" 2>/dev/null || true
  mkdir "$LOCK_DIR" 2>/dev/null || reject "cannot take the single-stack lock $LOCK_DIR"
fi
echo "$$" >"$LOCK_DIR/pid"
LOCK_HELD=1
finish() {
  local rc=$?
  trap '' INT TERM HUP # a second signal does not cut the clean-up short
  if [ "$STACK_STARTED" = 1 ]; then
    STACK_STARTED=0
    if ! logged down in_root supabase stop; then
      echo "FAIL  supabase stop failed - the local stack may still be running (check: docker ps)"
      [ "$rc" -ne 0 ] || rc=1
    fi
  fi
  if [ "$LOCK_HELD" = 1 ]; then rm -f "$LOCK_DIR/pid"; rmdir "$LOCK_DIR" 2>/dev/null || true; fi
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# ------------------------------------------------------------------ helpers
versions() { # <file>: applied migration versions, one per line
  psql "$DB" -X -A -t -v ON_ERROR_STOP=1 \
    -c 'select version from supabase_migrations.schema_migrations order by version' | sed '/^$/d' >"$1"
}
inventory() { # <file>
  psql "$DB_ADMIN" -X -A -t -v ON_ERROR_STOP=1 -f "$SELF_DIR/schema_inventory.sql" | sed '/^$/d' >"$1"
}
dump() { # <file>: schema-only dump of the whole database, run inside the db container
  docker exec -e PGPASSWORD=postgres "$DB_CONTAINER" pg_dump -h 127.0.0.1 -U supabase_admin -d postgres --schema-only --no-comments >"$1"
}
sql_tests() { # <file>: PASS/FAIL per supabase/tests/*.sql file
  local f rc=0
  : >"$1"
  for f in "$ROOT"/supabase/tests/*.sql; do
    if psql "$DB" -X -q -v ON_ERROR_STOP=1 -f "$f" >>"$OUT/logs/$(basename "$1" .txt).log" 2>&1; then
      echo "PASS  sql $(basename "$f")" >>"$1"
    else
      echo "FAIL  sql $(basename "$f")" >>"$1"; rc=1
    fi
  done
  return "$rc"
}
contract() { # <file>: gate output + hashes of the gate's files
  local rc=0
  (cd "$ROOT" && python3 -I tools/consumer_contract/contract_check.py) >"$1" 2>&1 || rc=$?
  # tracked files only (a local __pycache__ directory is not part of the gate)
  (cd "$ROOT" && git ls-files -z tools/consumer_contract tools/tests/test_consumer_contract.py |
    xargs -0 shasum -a 256) >>"$1" || fail "cannot hash the consumer contract files"
  printf '%s ' "$rc" >>"$OUT/contract-rc.txt"
  return 0
}

# --------------------------------------------------------------------- steps
echo "== 1 consumer contract gate (before)"
: >"$OUT/contract-rc.txt"
contract "$OUT/contract-before.txt"

echo "== 2 previous version from the frozen pins"
python3 -I "$SELF_DIR/migration_order_compare.py" previous-version --root "$ROOT" >"$OUT/previous-version.txt" 2>&1 ||
  { cat "$OUT/previous-version.txt"; fail "previous version could not be derived from the frozen pins"; }
cat "$OUT/previous-version.txt"
PREV="$(sed -n 's/^PASS  previous version \([0-9]\{14\}\) .*/\1/p' "$OUT/previous-version.txt")"
[ -n "$PREV" ] || fail "previous version could not be derived"

echo "== 3 supabase start (local, excluded: $EXCLUDED_SERVICES)"
if in_root supabase status -o env >/dev/null 2>&1; then
  reject "a local Supabase stack is already running (project_id is shared by every worktree); stop it first"
fi
STACK_STARTED=1
logged up in_root supabase start -x "$EXCLUDED_SERVICES" || fail "supabase start (see logs/up.log)"

echo "== 4 path A: empty database -> every migration"
logged a-reset in_root supabase db reset --local --no-seed || fail "path A: db reset (see logs/a-reset.log)"
versions "$OUT/a-versions.txt" || fail "path A: cannot read applied versions"
inventory "$OUT/a-inventory.txt" || fail "path A: inventory query failed"
dump "$OUT/a-dump.sql" || fail "path A: pg_dump failed"
sql_tests "$OUT/a-sql-tests.txt" || echo "      (path A sql tests not all PASS; the report fails)"

echo "== 5 path B: previous version $PREV + synthetic sample -> remaining migrations"
logged b-reset in_root supabase db reset --local --no-seed --version "$PREV" || fail "path B: db reset --version (see logs/b-reset.log)"
versions "$OUT/b-prev-versions.txt" || fail "path B: cannot read applied versions"
inventory "$OUT/b-prev-inventory.txt" || fail "path B: inventory query failed (previous version)"
logged b-sample psql "$DB_ADMIN" -X -q -v ON_ERROR_STOP=1 -f "$SELF_DIR/previous_version_sample.sql" || fail "path B: sample load (see logs/b-sample.log)"
psql "$DB_ADMIN" -X -A -t -v ON_ERROR_STOP=1 -f "$SELF_DIR/sample_fingerprint.sql" >"$OUT/b-sample-before.txt" ||
  fail "path B: sample fingerprint failed (before)"
logged b-up in_root supabase migration up --local || fail "path B: migration up (see logs/b-up.log)"
versions "$OUT/b-versions.txt" || fail "path B: cannot read applied versions (after migration up)"
psql "$DB_ADMIN" -X -A -t -v ON_ERROR_STOP=1 -f "$SELF_DIR/sample_fingerprint.sql" >"$OUT/b-sample-after.txt" ||
  fail "path B: sample fingerprint failed (after)"
# The sample rows are data, not schema: the dump is schema-only and the
# inventory reads the catalog only, so they do not enter the comparison.
inventory "$OUT/b-inventory.txt" || fail "path B: inventory query failed"
dump "$OUT/b-dump.sql" || fail "path B: pg_dump failed"
# The SQL tests assume tables without foreign rows (e.g. they count rows as
# the table owner, or purge stale declarations): remove the sample first and
# prove nothing is left, so the tests see the same start as on path A.
psql "$DB_ADMIN" -X -A -t -q -v ON_ERROR_STOP=1 -f "$SELF_DIR/previous_version_sample_cleanup.sql" \
  >"$OUT/b-sample-cleanup.txt" 2>"$OUT/logs/b-sample-cleanup.log" ||
  fail "path B: sample cleanup failed (see logs/b-sample-cleanup.log)"
sql_tests "$OUT/b-sql-tests.txt" || echo "      (path B sql tests not all PASS; the report fails)"

echo "== 6 negative controls: one extra index, then one extra grant on B must each be seen"
psql "$DB_ADMIN" -X -q -v ON_ERROR_STOP=1 \
  -c 'create index o2021_negative_control_idx on public.motion_profiles (display_name)' >/dev/null ||
  fail "negative control: index not created"
inventory "$OUT/b-negative-inventory.txt" || fail "negative control: inventory query failed"
dump "$OUT/b-negative-dump.sql" || fail "negative control: pg_dump failed"
psql "$DB_ADMIN" -X -q -v ON_ERROR_STOP=1 \
  -c 'grant select on public.motion_profiles to anon' >/dev/null ||
  fail "negative control: grant not applied"
inventory "$OUT/b-negative2-inventory.txt" || fail "negative control 2: inventory query failed"
dump "$OUT/b-negative2-dump.sql" || fail "negative control 2: pg_dump failed"

echo "== 7 consumer contract gate (after)"
contract "$OUT/contract-after.txt"

echo "== 8 report"
python3 -I "$SELF_DIR/migration_order_compare.py" report --root "$ROOT" --out-dir "$OUT" ||
  fail "report: at least one check is not green (lines above)"
