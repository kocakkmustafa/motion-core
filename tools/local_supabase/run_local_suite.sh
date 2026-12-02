#!/usr/bin/env bash
# Local Supabase test suite runner for motion-core (OST-CORE-001). 0 USD: Docker
# + the Supabase CLI against a disposable local stack, never a remote project.
#
#   run_local_suite.sh check              guards only, no tool call
#   run_local_suite.sh up                 supabase start (minimal service set)
#   run_local_suite.sh reset              supabase db reset --local
#   run_local_suite.sh test               all checks against a running stack
#   run_local_suite.sh down               supabase stop (never --all/--no-backup)
#   run_local_suite.sh all                up -> reset -> test -> down (always stops)
#   run_local_suite.sh upgrade            reset to the 11-migration prod state,
#                                         `migration up`, then 12/12 + SQL tests
#   run_local_suite.sh sql <file>...      psql -v ON_ERROR_STOP=1 per file
#   run_local_suite.sh migrations-check   applied versions == migrations/*.sql
#   option (all but sql): --log-dir DIR   per-step redacted logs + summary.txt
#   env (optional, validated): LOCAL_SUITE_ROOT, MOTION_LOCAL_API_URL,
#       MOTION_LOCAL_DB_URL, MOTION_LOCAL_MAILPIT_URL
#
# Exit codes: 0 pass | 1 a step failed ("FAIL" line) | 2 guard rejection
# ("REJECT" line, raised BEFORE any supabase/docker/psql/deno/flutter call).
# No xtrace anywhere: local keys live only in the process environment and every
# logged line passes through redact().
set -euo pipefail
set +x # an inherited xtrace (bash -x, SHELLOPTS) would print the local keys

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${LOCAL_SUITE_ROOT:-$(cd "$SELF_DIR/../.." && pwd)}"
API_PORT=55321
DB_PORT=55322
MAIL_PORT=55324
# Not needed by the migrations, RLS tests or edge functions under test.
EXCLUDED_SERVICES="realtime,storage-api,imgproxy,studio,postgres-meta,logflare,vector,supavisor"
PROD_STATE_VERSION="20261029120000" # 11th migration = prod's count (HOLD-045)
CI_DENO_FILES="supabase/functions/_shared/motion_purchase_claim_test.ts supabase/functions/_shared/motion_entitlement_refresh_test.ts supabase/functions/_shared/motion_smtp_test.ts supabase/functions/_shared/motion_store_provider_test.ts supabase/functions/_shared/motion_review_access_test.ts supabase/functions/tests/deletion_contract_test.ts supabase/functions/tests/parental_consent_contract_test.ts supabase/functions/tests/store_notifications_test.ts supabase/functions/tests/trial_ledger_test.ts"
CANARY="$SELF_DIR/fixtures/failing_canary.sql"

reject() { echo "REJECT: $*" >&2; exit 2; }

# ---------------------------------------------------------------- arguments
CMD="${1:-}"
[ -n "$CMD" ] || reject "usage: run_local_suite.sh check|up|reset|test|down|all|upgrade|sql|migrations-check"
shift
LOG_DIR=""
SQL_FILES=()
case "$CMD" in
  check|up|reset|test|down|all|upgrade|migrations-check)
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --log-dir)
          [ "$#" -ge 2 ] || reject "--log-dir needs a directory"
          LOG_DIR="$2"
          shift 2
          ;;
        *) reject "unsupported option '$1': only --log-dir exists (remote, linked and destructive flags are not offered)" ;;
      esac
    done
    ;;
  sql)
    [ "$#" -ge 1 ] || reject "sql needs at least one file"
    for f in "$@"; do
      case "$f" in -*) reject "sql takes files only, got an option" ;; esac
      [ -f "$f" ] || reject "sql file not found: $f"
      SQL_FILES+=("$f")
    done
    ;;
  *) reject "unknown command: $CMD" ;;
esac

# ------------------------------------------------------------------- guards
# grep anchors match per LINE, so a value with an embedded newline could slip a
# second line past the check: control characters are rejected first.
valid_http() {
  case "$1" in *[[:cntrl:]]*) return 1 ;; esac
  printf '%s' "$1" | grep -Eq "^http://(127\\.0\\.0\\.1|localhost):$2\$"
}
valid_db() {
  case "$1" in *[[:cntrl:]]*) return 1 ;; esac
  printf '%s' "$1" |
    grep -Eq "^postgres(ql)?://[A-Za-z0-9_.%-]+(:[^@/]*)?@(127\\.0\\.0\\.1|localhost):${DB_PORT}/[A-Za-z0-9_]+\$"
}
config_port() { # <section> -> port number from supabase/config.toml, or empty
  awk -v sec="[$1]" '
    /^\[/ { head = $0; sub(/[ \t]*(#.*)?$/, "", head); in_sec = (head == sec) }
    in_sec && /^port[ \t]*=/ { gsub(/[^0-9]/, "", $0); print $0; exit }
  ' "$ROOT/supabase/config.toml"
}

API="${MOTION_LOCAL_API_URL:-http://127.0.0.1:$API_PORT}"
MAIL="${MOTION_LOCAL_MAILPIT_URL:-http://127.0.0.1:$MAIL_PORT}"
DB="${MOTION_LOCAL_DB_URL:-}"
# The runner, not the caller, chooses the container daemon: a local socket only
# (default: colima). An ambient DOCKER_HOST/DOCKER_CONTEXT is ignored, so a
# remote or paid daemon can never be picked up by accident.
SOCK="${LOCAL_SUITE_DOCKER_SOCK:-}"
if [ -z "$SOCK" ]; then
  [ -n "${HOME:-}" ] || reject "HOME is not set and no LOCAL_SUITE_DOCKER_SOCK was given"
  SOCK="$HOME/.colima/default/docker.sock"
fi

guard() {
  local marker want got
  for marker in project-ref linked-project.json pooler-url; do
    if [ -e "$ROOT/supabase/.temp/$marker" ] || [ -L "$ROOT/supabase/.temp/$marker" ]; then
      reject "this checkout is linked to a remote project (supabase/.temp/$marker exists); run only in a fresh ticket worktree"
    fi
  done
  case "$SOCK" in
    *..*|*[[:space:]]*) reject "docker socket path must not contain '..' or whitespace" ;;
    /*.sock) ;;
    *) reject "docker socket must be a local absolute path ending in .sock (LOCAL_SUITE_DOCKER_SOCK); remote daemons are not accepted" ;;
  esac
  valid_http "$API" "$API_PORT" || reject "API URL must be exactly http://127.0.0.1:$API_PORT (loopback + config port)"
  valid_http "$MAIL" "$MAIL_PORT" || reject "Mailpit URL must be exactly http://127.0.0.1:$MAIL_PORT (loopback + config port)"
  if [ -n "$DB" ]; then
    valid_db "$DB" || reject "database URL must be a loopback URL on port $DB_PORT"
  fi
  # Fail closed: the ports are read from the root's own config.toml, which must exist.
  [ -f "$ROOT/supabase/config.toml" ] || reject "supabase/config.toml not found under the suite root (is this a motion-core worktree?)"
  for want in "api:$API_PORT" "db:$DB_PORT" "local_smtp:$MAIL_PORT"; do
    got="$(config_port "${want%%:*}")"
    if [ "$got" != "${want##*:}" ]; then
      reject "supabase/config.toml [${want%%:*}] port is '${got:-missing}', the runner is pinned to ${want##*:}"
    fi
  done
}
guard
if [ -n "${DOCKER_HOST:-}" ] && [ "$DOCKER_HOST" != "unix://$SOCK" ]; then
  echo "NOTE: ambient DOCKER_HOST ignored; using the local socket $SOCK" >&2
fi
export DOCKER_HOST="unix://$SOCK"
unset DOCKER_CONTEXT
[ "$CMD" != "check" ] || { echo "OK: guards passed (loopback targets, no linked markers, config ports pinned)"; exit 0; }

# ------------------------------------------------------------------ helpers
redact() {
  sed -E \
    -e 's/eyJ[A-Za-z0-9_-]{10,}(\.[A-Za-z0-9_-]+)*/<redacted-jwt>/g' \
    -e 's/sb_(secret|publishable)_[A-Za-z0-9_-]+/<redacted-key>/g' \
    -e 's#(://[^:/@ ]+):[^@/ ]*@#\1:<redacted>@#g' \
    -e 's/((JWT_SECRET|ANON_KEY|SERVICE_ROLE_KEY|PUBLISHABLE_KEY|SECRET_KEY|S3_PROTOCOL_ACCESS_KEY_[A-Z_]*)[=:] *)"?[^" ]+"?/\1<redacted>/g' \
    -e 's/(([Aa]non|[Ss]ervice_role|[Ss]ecret|[Pp]ublishable|[Jj][Ww][Tt] [Ss]ecret)[A-Za-z _]*(│|\|):? *)[^ │|]{12,}/\1<redacted>/g'
}
[ -z "$LOG_DIR" ] || mkdir -p "$LOG_DIR"
SUMMARY=()
note() { SUMMARY+=("$1"); echo "$1"; }
log_to() { # <step-name>: redact stdin, tee to the step log when --log-dir is set
  if [ -n "$LOG_DIR" ]; then redact | tee "$LOG_DIR/$1.log"; else redact; fi
}
in_root() { (cd "$ROOT" && "$@"); }

STATUS=""
read_status() { # `supabase status -o env`, kept in memory only (it holds the local keys)
  [ -n "$STATUS" ] || STATUS="$(in_root supabase status -o env 2>/dev/null)" ||
    { echo "FAIL: supabase status (is the stack up? run: run_local_suite.sh up)"; return 1; }
}
status_val() { printf '%s\n' "$STATUS" | sed -n "s/^$1=\"\\(.*\\)\"\$/\\1/p" | head -1; }

resolve_db() { # database URL: env override (validated) or the running stack's
  if [ -z "$DB" ]; then
    read_status || return 1
    DB="$(status_val DB_URL)"
  fi
  [ -n "$DB" ] || { echo "FAIL: stack reported no database URL"; return 1; }
  valid_db "$DB" || reject "database URL is not a loopback URL on port $DB_PORT"
  export MOTION_LOCAL_DB_URL="$DB"
}

load_keys() { # anon + service_role go to the process environment only
  resolve_db || return 1
  if [ -z "${MOTION_LOCAL_ANON_KEY:-}" ] || [ -z "${MOTION_LOCAL_SERVICE_ROLE_KEY:-}" ]; then
    read_status || return 1
    export MOTION_LOCAL_ANON_KEY="${MOTION_LOCAL_ANON_KEY:-$(status_val ANON_KEY)}"
    export MOTION_LOCAL_SERVICE_ROLE_KEY="${MOTION_LOCAL_SERVICE_ROLE_KEY:-$(status_val SERVICE_ROLE_KEY)}"
  fi
  STATUS=""
  [ -n "${MOTION_LOCAL_ANON_KEY:-}" ] && [ -n "${MOTION_LOCAL_SERVICE_ROLE_KEY:-}" ] ||
    { echo "FAIL: stack reported no local keys"; return 1; }
  export MOTION_LOCAL_API_URL="$API" MOTION_LOCAL_MAILPIT_URL="$MAIL"
}

run_sql_files() { # PASS/FAIL per file; any failure fails the call
  local f out rc=0
  out="$(mktemp "${TMPDIR:-/tmp}/local-suite-sql.XXXXXX")"
  for f in "$@"; do
    if psql "$DB" -X -q -v ON_ERROR_STOP=1 -f "$f" >"$out" 2>&1; then
      echo "PASS  sql $(basename "$f")"
    else
      echo "FAIL  sql $(basename "$f")"
      redact <"$out" | sed 's/^/      /'
      rc=1
    fi
  done
  rm -f "$out"
  return "$rc"
}

migrations_check() { # [max_version]: with it, only files up to that version are expected
  local max="${1:-}" applied files n_applied n_files
  applied="$(psql "$DB" -X -A -t -v ON_ERROR_STOP=1 \
    -c 'select version from supabase_migrations.schema_migrations order by version')" ||
    { echo "FAIL  migrations: cannot read applied versions"; return 1; }
  applied="$(printf '%s\n' "$applied" | sed '/^$/d' | sort)"
  files="$(ls "$ROOT/supabase/migrations" | sed -n 's/^\([0-9]\{14\}\)_.*\.sql$/\1/p' | sort)" ||
    { echo "FAIL  migrations: cannot list supabase/migrations"; return 1; }
  [ -z "$max" ] || files="$(printf '%s\n' "$files" | awk -v m="$max" '$1 <= m')"
  n_applied="$(printf '%s\n' "$applied" | sed '/^$/d' | wc -l | tr -d ' ')"
  n_files="$(printf '%s\n' "$files" | sed '/^$/d' | wc -l | tr -d ' ')"
  if [ "$n_applied" -eq 0 ] || [ "$n_files" -eq 0 ]; then
    echo "FAIL  migrations applied=$n_applied files=$n_files (an empty list is not a pass)"
    return 1
  fi
  if [ "$applied" = "$files" ]; then
    echo "PASS  migrations applied=$n_applied files=$n_files (versions identical)"
  else
    echo "FAIL  migrations applied=$n_applied files=$n_files (versions differ)"
    diff <(printf '%s\n' "$applied") <(printf '%s\n' "$files") | sed 's/^/      /' || true
    return 1
  fi
}

# --------------------------------------------------------------------- steps
do_up() {
  echo "== supabase start (excluded: $EXCLUDED_SERVICES)"
  in_root supabase start -x "$EXCLUDED_SERVICES" 2>&1 | log_to up
}
do_reset() {
  echo "== supabase db reset --local"
  in_root supabase db reset --local --no-seed 2>&1 | log_to reset
}
do_down() {
  echo "== supabase stop"
  in_root supabase stop 2>&1 | log_to down
}

deno_count() { # parse "ok | N passed | M failed" from a deno summary line
  sed -n 's/.*| \([0-9][0-9]*\) passed | \([0-9][0-9]*\) failed.*/\1 \2/p' | tail -1
}

# Edge runtime smoke: an unauthenticated POST {} to each of the 6 functions must
# be refused with the status of its FIRST rejection in the code: the four
# JWT-protected functions 401, parental-consent 400 (invalid_action),
# store-notifications 404 (not_found). Proves the functions run on the real
# local edge runtime; only the pinned loopback API is contacted, no key is sent.
EDGE_EXPECT="motion-check-membership:401 motion-delete-account:401 motion-offer-eligibility:401 motion-verify-purchase:401 motion-parental-consent:400 motion-store-notifications:404"
edge_smoke() {
  local pair fn want got good=0 total=0 detail=""
  for pair in $EDGE_EXPECT; do
    fn="${pair%%:*}"
    want="${pair##*:}"
    total=$((total + 1))
    got="$(curl -s -o /dev/null -m 20 -w '%{http_code}' -X POST \
      -H 'Content-Type: application/json' -d '{}' "$API/functions/v1/$fn" 2>/dev/null)" || got="curl-error"
    if [ "$got" = "$want" ]; then
      good=$((good + 1))
      detail="$detail      ok   $fn -> $got"$'\n'
    else
      detail="$detail      FAIL $fn expected $want, got ${got:-none}"$'\n'
    fi
  done
  [ -z "$LOG_DIR" ] || printf '%s' "$detail" >"$LOG_DIR/edge-smoke.log"
  if [ "$good" -eq "$total" ]; then
    echo "PASS  edge smoke: $good/$total functions answered with the expected status"
  else
    echo "FAIL  edge smoke: $good/$total functions answered with the expected status"
    printf '%s' "$detail" | grep 'FAIL' || true
    return 1
  fi
}

deno_suite() { # <label> <log-name> <deno test paths...>: >= 1 passed and 0 failed
  local label="$1" logname="$2" out rc=0 counts p f
  shift 2
  out="$(cd "$ROOT" && NO_COLOR=1 deno test --allow-env --allow-net=127.0.0.1 "$@" 2>&1 | redact)" || rc=1
  [ -z "$LOG_DIR" ] || printf '%s\n' "$out" >"$LOG_DIR/$logname.log"
  counts="$(printf '%s\n' "$out" | deno_count)"
  p="${counts%% *}"
  f="${counts##* }"
  if [ "$rc" -eq 0 ] && [ -n "$counts" ] && [ "$p" -ge 1 ] && [ "$f" -eq 0 ]; then
    note "PASS  $label: $p passed, $f failed"
  else
    note "FAIL  $label: ${p:-?} passed, ${f:-?} failed (need >= 1 passed and 0 failed)"
    return 1
  fi
}

do_test() {
  local rc=0 out counts n_sql
  load_keys || return 1
  note "== guards: OK (API $API, mailpit $MAIL, db loopback:$DB_PORT)"
  out="$(migrations_check 2>&1)" || rc=1
  printf '%s\n' "$out" | log_to migrations >/dev/null
  note "$(printf '%s\n' "$out" | sed -n 1p)"
  n_sql="$(ls "$ROOT"/supabase/tests/*.sql 2>/dev/null | wc -l | tr -d ' ')"
  out="$(run_sql_files "$ROOT"/supabase/tests/*.sql 2>&1)" && counts=ok || { counts=fail; rc=1; }
  printf '%s\n' "$out" | log_to sql-tests >/dev/null
  note "$( [ "$counts" = ok ] && [ "$n_sql" -ge 1 ] && echo PASS || echo FAIL )  sql tests: $(printf '%s\n' "$out" | grep -c '^PASS')/$n_sql files PASS"
  [ "$n_sql" -ge 1 ] || rc=1
  # The canary must FAIL through its own exception. If it passed, the SQL step
  # executes nothing; if it failed for another reason (missing fixture, psql or
  # database trouble), the gate is not proven either.
  if [ ! -f "$CANARY" ]; then
    note "FAIL  canary: fixture missing ($CANARY)"; rc=1
  elif out="$(run_sql_files "$CANARY" 2>&1)"; then
    note "FAIL  canary: the failing canary PASSED (an uncalled gate looks green)"; rc=1
  elif printf '%s\n' "$out" | grep -q 'OST-CORE-001 canary'; then
    printf '%s\n' "$out" | log_to canary >/dev/null
    note "PASS  canary: the failing canary FAILED through its own exception (SQL step really executes)"
  else
    printf '%s\n' "$out" | log_to canary >/dev/null
    note "FAIL  canary: failed for another reason than its own exception (see canary.log)"; rc=1
  fi
  if out="$(edge_smoke 2>&1)"; then note "$out"; else note "$(printf '%s\n' "$out" | sed -n 1p)"; printf '%s\n' "$out" | sed 1d; rc=1; fi
  # shellcheck disable=SC2086
  deno_suite "deno CI suite (9 files)" deno-ci $CI_DENO_FILES || rc=1
  if ls "$ROOT"/supabase/functions/tests/local/*_test.ts >/dev/null 2>&1; then
    deno_suite "deno local suite" deno-local supabase/functions/tests/local/ || rc=1
  else
    note "FAIL  deno local suite: no supabase/functions/tests/local/*_test.ts"; rc=1
  fi
  if (cd "$ROOT" && deno fmt --check supabase/functions >/dev/null 2>&1); then
    note "PASS  deno fmt --check supabase/functions"
  else note "FAIL  deno fmt --check supabase/functions"; rc=1; fi
  out="$(cd "$ROOT/packages/motion_account" && flutter test test/local_account_integration_test.dart 2>&1 | redact)" && counts="ok" || counts="fail"
  [ -z "$LOG_DIR" ] || printf '%s\n' "$out" >"$LOG_DIR/dart-account.log"
  local passed skipped
  passed="$(printf '%s\n' "$out" | grep -Eo '\+[0-9]+' | tail -1 | tr -d '+')"
  skipped="$(printf '%s\n' "$out" | grep -Eo '~[0-9]+' | tail -1 | tr -d '~')"
  if [ "$counts" = ok ] && [ -n "$passed" ] && [ "$passed" -ge 1 ] && [ "${skipped:-0}" = "0" ]; then
    note "PASS  dart local account integration: $passed passed, 0 skipped"
  else
    note "FAIL  dart local account integration: ${passed:-?} passed, ${skipped:-0} skipped (need >= 1 passed and skip 0)"; rc=1
  fi
  if [ -n "$LOG_DIR" ]; then printf '%s\n' "${SUMMARY[@]}" >"$LOG_DIR/summary.txt"; fi
  return "$rc"
}

do_upgrade() {
  local rc=0 out
  resolve_db || return 1
  echo "== db reset to prod-equivalent state (--version $PROD_STATE_VERSION)"
  in_root supabase db reset --local --no-seed --version "$PROD_STATE_VERSION" 2>&1 | log_to upgrade-reset ||
    { echo "FAIL  upgrade: supabase db reset --version failed"; return 1; }
  # Prove the rehearsal really starts from the prod-equivalent state (not from
  # a leftover 12/12 database), otherwise `migration up` would be a no-op.
  out="$(migrations_check "$PROD_STATE_VERSION" 2>&1)" ||
    { printf '%s\n' "$out"; echo "FAIL  upgrade: after the reset the applied versions are not the prod-equivalent set"; return 1; }
  printf '%s\n' "$out" | sed 's/^PASS  migrations/PASS  upgrade start state (prod-equivalent): migrations/'
  echo "== migration up --local"
  in_root supabase migration up --local 2>&1 | log_to upgrade-up ||
    { echo "FAIL  upgrade: supabase migration up failed"; return 1; }
  out="$(migrations_check 2>&1)" || rc=1
  printf '%s\n' "$out" | log_to upgrade-check
  out="$(run_sql_files "$ROOT"/supabase/tests/*.sql 2>&1)" || rc=1
  printf '%s\n' "$out" | log_to upgrade-sql-tests
  return "$rc"
}

# ---------------------------------------------------------------- dispatcher
STACK_STARTED=0
finish() {
  local rc=$?
  if [ "$STACK_STARTED" = 1 ]; then
    STACK_STARTED=0
    if ! do_down >/dev/null 2>&1; then
      echo "WARN: supabase stop failed - the local stack may still be running (check: docker ps)" >&2
      [ "$rc" -ne 0 ] || rc=1
    fi
  fi
  exit "$rc"
}

case "$CMD" in
  up) do_up || { echo "FAIL: supabase start"; exit 1; } ;;
  reset) do_reset || { echo "FAIL: supabase db reset"; exit 1; } ;;
  down) do_down || { echo "FAIL: supabase stop"; exit 1; } ;;
  sql) resolve_db && run_sql_files "${SQL_FILES[@]}" || exit 1 ;;
  migrations-check) resolve_db && migrations_check || exit 1 ;;
  test) do_test || exit 1 ;;
  upgrade) do_upgrade || { echo "FAIL: upgrade rehearsal"; exit 1; } ;;
  all)
    trap finish EXIT
    STACK_STARTED=1
    do_up || { echo "FAIL: supabase start"; exit 1; }
    do_reset || { echo "FAIL: supabase db reset"; exit 1; }
    do_test || { echo "FAIL: test suite (see summary above)"; exit 1; }
    echo "OK: all steps passed"
    ;;
esac
