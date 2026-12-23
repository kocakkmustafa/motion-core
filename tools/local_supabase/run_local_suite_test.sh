#!/usr/bin/env bash
# Guard test for tools/local_supabase/run_local_suite.sh (OST-CORE-001).
#
# The runner must never reach a remote project or a linked checkout. Every case
# below puts recording shims for supabase/docker/psql/deno/flutter first on PATH
# and a throw-away root with fake link markers, so nothing real is touched and a
# rejected call is proven to have made ZERO tool invocations (reject before I/O).
#
# Runner contract under test:
#   run_local_suite.sh check | up | reset | test | down | all | upgrade
#                      [--log-dir DIR]
#   run_local_suite.sh sql <file>...        # psql -v ON_ERROR_STOP=1 per file
#   run_local_suite.sh migrations-check     # applied versions == migrations/*.sql
#   env: LOCAL_SUITE_ROOT (default: repo root), MOTION_LOCAL_API_URL,
#        MOTION_LOCAL_DB_URL, MOTION_LOCAL_MAILPIT_URL (all optional, validated),
#        LOCAL_SUITE_DOCKER_SOCK (local absolute *.sock; DOCKER_HOST is ignored)
#   exit: 0 pass | 1 step failed ("FAIL" line) | 2 guard rejection ("REJECT")
#   The runner scrubs PG*/SUPABASE_*/DOCKER_*/*_proxy variables, never talks
#   through a proxy, accepts only 127.0.0.1 (not localhost), and `all` takes a
#   single-stack lock (REJECT when a stack is already up or the lock is held).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER="$HERE/run_local_suite.sh"
CANARY="$HERE/fixtures/failing_canary.sql"
CIYML="$HERE/../../.github/workflows/ci.yml"

passed=0
failed=0
ok() { passed=$((passed + 1)); echo "PASS  $1"; }
no() { failed=$((failed + 1)); echo "FAIL  $1"; }

# A failed mktemp must stop the test: an empty TMP would make BIN=/bin and the
# cleanup below would delete real files.
TMP="$(mktemp -d "${TMPDIR:-/tmp}/local-suite-test.XXXXXX")" || { echo "FAIL  mktemp -d failed"; exit 1; }
[ -n "$TMP" ] && [ -d "$TMP" ] || { echo "FAIL  no temp directory"; exit 1; }
ROOT="$TMP/root"
BIN="$TMP/bin"
CALLS="$TMP/calls.log"
ENVLOG="$TMP/env.log"
NOPROXYLOG="$TMP/noproxy.log"
STACKUP="$TMP/stack-up"
HANGING="$TMP/hanging"
VERSIONS="$TMP/versions.txt"
OKSQL="$TMP/ok.sql"
HOME_FIXTURE="$TMP/home"
LOCKTMP="$TMP/tmpdir"
LOCKDIR="$LOCKTMP/ostinato-motion-local-supabase.lock"
LOGS="$TMP/logs"
OUT="$TMP/out.txt"
mkdir -p "$ROOT/supabase/migrations" "$ROOT/supabase/.temp" "$ROOT/supabase/tests" \
  "$ROOT/supabase/functions/tests/local" "$ROOT/packages/motion_account" \
  "$BIN" "$HOME_FIXTURE" "$LOCKTMP"

cleanup() {
  rm -f "$ROOT/supabase/migrations/"*.sql "$ROOT/supabase/.temp/"* \
    "$ROOT/supabase/tests/"*.sql "$ROOT/supabase/functions/tests/local/"*.ts \
    "$ROOT/supabase/config.toml" "$BIN/"* "$LOGS/"* "$LOCKDIR/pid" "$LOCKTMP"/local-suite-sql.* \
    "$CALLS" "$ENVLOG" "$NOPROXYLOG" "$STACKUP" "$HANGING" "$VERSIONS" "$OKSQL" "$OUT" 2>/dev/null
  rmdir "$LOCKDIR" "$ROOT/supabase/migrations" "$ROOT/supabase/.temp" "$ROOT/supabase/tests" \
    "$ROOT/supabase/functions/tests/local" "$ROOT/supabase/functions/tests" \
    "$ROOT/supabase/functions" "$ROOT/supabase" "$ROOT/packages/motion_account" \
    "$ROOT/packages" "$ROOT" "$BIN" "$HOME_FIXTURE" "$LOCKTMP" "$LOGS" "${TMP:?}" 2>/dev/null
  return 0
}
trap cleanup EXIT

write_config() { # <db-port-line>
  cat > "$ROOT/supabase/config.toml" <<EOF
project_id = "fixture"
[api]
port = 55321
[api.tls]
enabled = false
[db]   # local database
port = ${1:-55322}
shadow_port = 55320
[local_smtp]
port = 55324
EOF
}

# Shims record every call (with the DOCKER_HOST the tool would see) and, through
# snapenv, the NAMES of any scrubbed variable (PG*, SUPABASE_*, DATABASE_URL,
# DOCKER_*, http(s)/all/ftp proxies) plus the NO_PROXY value the tool inherits.
JWT_FIXTURE="eyJhbGciOiJIUzI1NiJ9.eyJmYWtlIjoxfQ.c2lnbmF0dXJlLWZpeHR1cmU"
cat > "$BIN/snapenv" <<EOF
#!/usr/bin/env bash
env | grep -iE '^(PG[A-Z0-9_]*|SUPABASE_[A-Z0-9_]*|DATABASE_URL|DOCKER_(CONTEXT|CERT_PATH|TLS_VERIFY|CONFIG|API_VERSION)|(http|https|all|ftp)_proxy)=' | sed 's/=.*//' >> "$ENVLOG"
echo "NO_PROXY=\${NO_PROXY-unset}" >> "$NOPROXYLOG"
exit 0
EOF
printf '#!/usr/bin/env bash\necho "docker $* [DOCKER_HOST=${DOCKER_HOST-unset}]" >> "%s"\n' "$CALLS" > "$BIN/docker"
cat > "$BIN/supabase" <<EOF
#!/usr/bin/env bash
echo "supabase \$* [DOCKER_HOST=\${DOCKER_HOST-unset}]" >> "$CALLS"
"$BIN/snapenv"
case "\${1:-}" in
  status)
    # with SHIM_STATUS_DOWN_UNTIL_START the stack only "exists" after a start
    if [ -n "\${SHIM_STATUS_DOWN_UNTIL_START:-}" ] && [ ! -e "$STACKUP" ]; then exit 1; fi
    printf 'API_URL="http://127.0.0.1:55321"\n'
    printf 'DB_URL="postgresql://postgres:postgres@127.0.0.1:55322/postgres"\n'
    printf 'ANON_KEY="$JWT_FIXTURE"\n'
    printf 'SERVICE_ROLE_KEY="eyJhbGciOiJIUzI1NiJ9.eyJmYWtlIjoyfQ.c2lnbmF0dXJlLWZpeHR1cmUy"\n'
    printf 'JWT_SECRET="super-secret-jwt-token-fixture-0123456789"\n'
    ;;
  start)
    if [ -n "\${SHIM_HANG_START:-}" ]; then : > "$HANGING"; sleep 4; echo "start ended" >> "$CALLS"; fi
    : > "$STACKUP"
    printf 'anon key: $JWT_FIXTURE\n'
    printf 'JWT secret │ super-secret-jwt-token-fixture-0123456789\n'
    printf 'JWT secret: colon-secret-fixture-0123456789\n'
    printf 'Access Key │ 0123456789abcdef0123456789abcdef\n'
    printf '{"service_role_key": "json-secret-fixture-value-0123"}\n'
    printf 'Secret key │ sb_%s_abcdEFGH1234ijklMNOP\n' secret
    printf 'ANON_KEY=$JWT_FIXTURE\n'
    ;;
  stop)
    rm -f "$STACKUP"
    [ -z "\${SHIM_FAIL_STOP:-}" ] || exit 1
    ;;
  db)
    if [ -n "\${SHIM_HANG_RESET:-}" ] && [ "\${2:-}" = "reset" ]; then : > "$HANGING"; sleep 4; fi
    ;;
esac
exit "\${SHIM_EXIT_SUPABASE:-0}"
EOF
# deno test prints its summary; the passed count differs per suite (CI files vs
# tests/local/), SHIM_DENO_FAIL_ON=<substring of the args> makes just that call
# exit 1 while its summary still looks green (an ignored exit code would show).
cat > "$BIN/deno" <<EOF
#!/usr/bin/env bash
echo "deno \$*" >> "$CALLS"
"$BIN/snapenv"
if [ "\${1:-}" = "test" ]; then
  case "\$*" in
    *tests/local/*) p="\${SHIM_DENO_PASSED_LOCAL:-\${SHIM_DENO_PASSED:-7}}" ;;
    *) p="\${SHIM_DENO_PASSED_CI:-\${SHIM_DENO_PASSED:-100}}" ;;
  esac
  line="ok | \$p passed | 0 failed"
  [ -z "\${SHIM_DENO_IGNORED:-}" ] || line="\$line | \$SHIM_DENO_IGNORED ignored"
  echo "\$line (1s)"
  [ -z "\${SHIM_LEAK:-}" ] || echo "token $JWT_FIXTURE"
fi
if [ -n "\${SHIM_DENO_FAIL_ON:-}" ]; then
  case "\$*" in *"\$SHIM_DENO_FAIL_ON"*) exit 1 ;; esac
fi
exit "\${SHIM_EXIT_DENO:-0}"
EOF
cat > "$BIN/flutter" <<EOF
#!/usr/bin/env bash
echo "flutter \$*" >> "$CALLS"
"$BIN/snapenv"
echo "\${SHIM_FLUTTER_OUT:-00:01 +3: All tests passed!}"
[ -z "\${SHIM_LEAK:-}" ] || echo "token $JWT_FIXTURE"
exit "\${SHIM_EXIT_FLUTTER:-0}"
EOF
# curl answers like the 6 local Edge Functions (unauthenticated POST {}):
# four JWT-protected -> 401, parental-consent -> 400 invalid_action,
# store-notifications -> 404 not_found; the body goes to the -o file.
cat > "$BIN/curl" <<EOF
#!/usr/bin/env bash
echo "curl \$*" >> "$CALLS"
"$BIN/snapenv"
url=""
outfile=""
prev=""
for a in "\$@"; do
  case "\$a" in http*) url="\$a" ;; esac
  if [ "\$prev" = "-o" ]; then outfile="\$a"; fi
  prev="\$a"
done
case "\$url" in
  *motion-parental-consent)
    code="\${SHIM_EDGE_PARENTAL_CODE:-400}"; body='{"error":"invalid_action"}'
    [ -z "\${SHIM_EDGE_BODY_PARENTAL:-}" ] || body="\$SHIM_EDGE_BODY_PARENTAL" ;;
  *motion-store-notifications)
    code="\${SHIM_EDGE_STORE_CODE:-404}"; body='{"error":"not_found"}'
    [ -z "\${SHIM_EDGE_BODY_STORE:-}" ] || body="\$SHIM_EDGE_BODY_STORE" ;;
  *) code=401; body='{"message":"Missing authorization header"}' ;;
esac
if [ -n "\${SHIM_EDGE_CODE:-}" ]; then code="\$SHIM_EDGE_CODE"; fi
if [ -n "\$outfile" ] && [ "\$outfile" != "/dev/null" ]; then printf '%s' "\$body" > "\$outfile"; fi
printf '%s' "\$code"
EOF
# psql mimics ON_ERROR_STOP: a "raise exception" file fails ONLY with the flag.
cat > "$BIN/psql" <<EOF
#!/usr/bin/env bash
echo "psql \$*" >> "$CALLS"
"$BIN/snapenv"
file=""
prev=""
strict=0
for a in "\$@"; do
  if [ "\$prev" = "-f" ]; then file="\$a"; fi
  if [ "\$a" = "ON_ERROR_STOP=1" ]; then strict=1; fi
  prev="\$a"
done
if [ -n "\$file" ]; then
  if [ "\$strict" = 1 ] && grep -qi 'raise exception' "\$file"; then
    if [ -z "\${SHIM_PSQL_CANARY_SILENT:-}" ]; then grep -i 'raise exception' "\$file" | head -1 >&2; fi
    [ -z "\${SHIM_LEAK:-}" ] || echo "psql: token $JWT_FIXTURE" >&2
    exit 3
  fi
  exit 0
fi
cat "$VERSIONS"
EOF
chmod +x "$BIN"/*

printf 'select 1;\n' > "$OKSQL"
write_config 55322
GOOD_API="http://127.0.0.1:55321"
GOOD_DB="postgresql://postgres@127.0.0.1:55322/postgres"
GOOD_MAIL="http://127.0.0.1:55324"

# runner <args...>; env knobs via R_* ; returns runner exit code. The runner's
# own TMPDIR is a private directory so the single-stack lock never touches (or
# is touched by) a real run.
RUNENV=()
build_env() {
  RUNENV=(-u DOCKER_HOST -u LOCAL_SUITE_DOCKER_SOCK -u DOCKER_CONTEXT
    "HOME=$HOME_FIXTURE" "PATH=$BIN:$PATH" "TMPDIR=$LOCKTMP" "LOCAL_SUITE_ROOT=$ROOT"
    "MOTION_LOCAL_API_URL=${R_API-$GOOD_API}"
    "MOTION_LOCAL_DB_URL=${R_DB-$GOOD_DB}"
    "MOTION_LOCAL_MAILPIT_URL=${R_MAIL-$GOOD_MAIL}")
  [ -z "${R_DOCKER:-}" ] || RUNENV+=("DOCKER_HOST=$R_DOCKER")
  [ -z "${R_SOCK:-}" ] || RUNENV+=("LOCAL_SUITE_DOCKER_SOCK=$R_SOCK")
}
reset_logs() { : > "$CALLS"; : > "$ENVLOG"; : > "$NOPROXYLOG"; rm -f "$STACKUP" "$HANGING"; }
runner() {
  reset_logs
  build_env
  if [ -n "${R_BASHX:-}" ]; then
    env "${RUNENV[@]}" bash -x "$RUNNER" "$@" > "$OUT" 2>&1
  else
    env "${RUNENV[@]}" "$RUNNER" "$@" > "$OUT" 2>&1
  fi
}
calls_empty() { [ ! -s "$CALLS" ]; }
# A negative case only counts when the runner itself refused on purpose, so a
# missing runner (rc 127) can never make a negative case look green:
#   guard rejection  = exit 2, "REJECT" line, zero tool calls
#   failing step     = exit 1, "FAIL" line
was_rejected() { [ "$1" -eq 2 ] && calls_empty && grep -q '^REJECT' "$OUT"; }
step_failed() { [ "$1" -eq 1 ] && grep -q '^FAIL' "$OUT"; }
no_key_material() { # no JWT, sb_ key or JWT secret in the run output or its logs
  ! grep -rqE 'eyJ[A-Za-z0-9_-]{10,}|sb_(secret|publishable)_[A-Za-z0-9]|super-secret-jwt-token|colon-secret-fixture|0123456789abcdef0123456789abcdef|json-secret-fixture' "$OUT" "$LOGS" 2>/dev/null
}

# 1) runner must exist and be callable (red until implemented)
if [ -x "$RUNNER" ]; then ok "runner exists and is executable"; else
  no "runner missing or not executable: $RUNNER"
fi
if [ -f "$CANARY" ] && grep -qi 'raise exception' "$CANARY"; then
  ok "failing canary fixture present"
else
  no "failing canary fixture missing or not failing: $CANARY"
fi

# 2) clean root + loopback addresses -> check passes with zero tool calls
if runner check && calls_empty; then ok "check passes on clean loopback setup, 0 tool calls"; else
  no "check should pass on clean loopback setup with 0 tool calls"
fi

# 3) linked markers (existence only) -> rejected before any I/O
for marker in project-ref linked-project.json pooler-url; do
  : > "$ROOT/supabase/.temp/$marker"
  runner check; rc=$?
  if was_rejected "$rc"; then ok "rejects linked marker .temp/$marker"; else
    no "must reject linked marker .temp/$marker (rc=$rc)"
  fi
  runner up; rc=$?
  if was_rejected "$rc"; then ok "up rejects linked marker .temp/$marker, 0 tool calls"; else
    no "up must reject linked marker .temp/$marker with 0 tool calls (rc=$rc)"
  fi
  rm -f "$ROOT/supabase/.temp/$marker"
done

# 4) non-loopback / wrong-port / multi-line targets -> rejected before any I/O.
#    (`up` is used so "0 tool calls" is meaningful: it would call supabase.)
bad_case() { # <label> <var> <value>
  local label="$1" var="$2" value="$3"
  case "$var" in
    API) R_API="$value" runner up ;;
    DB) R_DB="$value" runner up ;;
    MAIL) R_MAIL="$value" runner up ;;
  esac
  local rc=$?
  if was_rejected "$rc"; then ok "rejects $label, 0 tool calls"; else
    no "must reject $label with 0 tool calls (rc=$rc)"
  fi
}
bad_case "remote API https://x.supabase.co" API "https://x.supabase.co"
bad_case "API wrong port 9999" API "http://127.0.0.1:9999"
bad_case "API lookalike host" API "http://127.0.0.1.evil.example:55321"
bad_case "API userinfo trick" API "http://127.0.0.1:55321@evil.example"
bad_case "API multi-line value" API "$(printf 'http://127.0.0.1:55321\nhttps://evil.example')"
bad_case "remote DB db.example:5432" DB "postgresql://u@db.example:5432/postgres"
bad_case "DB wrong port 5432" DB "postgresql://postgres@127.0.0.1:5432/postgres"
bad_case "DB multi-line value with host override" DB "$(printf 'postgresql://postgres@127.0.0.1:55322/postgres\n?host=db.example&port=5432')"
bad_case "remote Mailpit" MAIL "http://example.com:55324"
bad_case "Mailpit wrong port" MAIL "http://127.0.0.1:8025"
# `localhost` can resolve to another address and the Deno tests only allow
# 127.0.0.1, so only the literal IPv4 loopback is accepted
bad_case "API host localhost" API "http://localhost:55321"
bad_case "Mailpit host localhost" MAIL "http://localhost:55324"
bad_case "DB host localhost" DB "postgresql://postgres@localhost:55322/postgres"

# 4b) the container daemon is chosen by the runner, never taken from the caller:
#     an ambient (possibly remote) DOCKER_HOST is ignored and the tools see the
#     local colima socket; an explicit override must be a local absolute .sock
runner up; rc=$?
if [ "$rc" -eq 0 ] && grep -q "^supabase start .*\[DOCKER_HOST=unix://$HOME_FIXTURE/.colima/default/docker.sock\]" "$CALLS"; then
  ok "up: DOCKER_HOST set by the runner to the local colima socket"
else no "up must run supabase with the runner's own colima DOCKER_HOST (rc=$rc)"; fi
R_DOCKER="tcp://203.0.113.5:2375" runner up; rc=$?
if [ "$rc" -eq 0 ] && ! grep -q 'tcp://' "$CALLS" \
  && grep -q "\[DOCKER_HOST=unix://$HOME_FIXTURE/.colima/default/docker.sock\]" "$CALLS"; then
  ok "ambient remote DOCKER_HOST (tcp://) is ignored, never reaches a tool"
else no "ambient remote DOCKER_HOST must be ignored (rc=$rc)"; fi
for sock in "tcp://203.0.113.5:2375" "ssh://user@host.example" "relative/docker.sock" \
  "/tmp/not-a-socket.txt" "/tmp/../etc/docker.sock" "/tmp/a b/docker.sock"; do
  R_SOCK="$sock" runner up; rc=$?
  if was_rejected "$rc"; then ok "rejects docker socket override '$sock', 0 tool calls"; else
    no "must reject docker socket override '$sock' with 0 tool calls (rc=$rc)"
  fi
done
R_SOCK="/tmp/other-provider/docker.sock" runner up; rc=$?
if [ "$rc" -eq 0 ] && grep -q "\[DOCKER_HOST=unix:///tmp/other-provider/docker.sock\]" "$CALLS"; then
  ok "explicit local .sock override works (provider independent)"
else no "explicit local .sock override must work (rc=$rc)"; fi

# 4c) config.toml ports are pinned and the file is required (fail closed)
write_config 5432
runner up; rc=$?
if was_rejected "$rc"; then ok "rejects a config.toml whose [db] port is not pinned, 0 tool calls"; else
  no "must reject a config.toml with a changed [db] port (rc=$rc)"
fi
write_config 55322
rm -f "$ROOT/supabase/config.toml"
runner up; rc=$?
if was_rejected "$rc"; then ok "rejects a root without supabase/config.toml, 0 tool calls"; else
  no "must reject a root without supabase/config.toml (rc=$rc)"
fi
write_config 55322

# 5) SQL step: psql with ON_ERROR_STOP=1, canary -> exit != 0, ok file -> 0
if runner sql "$OKSQL" && grep -q 'ON_ERROR_STOP=1' "$CALLS"; then
  ok "sql passes a good file and uses -v ON_ERROR_STOP=1"
else no "sql must pass a good file using -v ON_ERROR_STOP=1"; fi
runner sql "$CANARY"; rc=$?
if step_failed "$rc"; then ok "sql fails on the failing canary (exit 1, FAIL line)"; else
  no "sql must exit 1 with a FAIL line on the failing canary (rc=$rc)"
fi
runner sql "$OKSQL" "$CANARY" "$OKSQL"; rc=$?
if step_failed "$rc" && grep -q '^PASS' "$OUT"; then
  ok "sql aggregates: PASS/FAIL per file, one failing file fails the run"
else
  no "sql must print PASS/FAIL per file and fail when any file fails (rc=$rc)"
fi
if grep '^psql' "$CALLS" | grep -v 'ON_ERROR_STOP=1' >/dev/null; then
  no "every psql call must carry -v ON_ERROR_STOP=1"
else ok "every psql call carries -v ON_ERROR_STOP=1"; fi

# 6) applied migrations vs files on disk
for v in 20260101000000 20260102000000 20260103000000; do : > "$ROOT/supabase/migrations/${v}_x.sql"; done
printf '20260101000000\n20260102000000\n20260103000000\n' > "$VERSIONS"
if runner migrations-check; then ok "migrations-check passes when applied == files (3/3)"; else
  no "migrations-check must pass when applied == files"
fi
printf '20260101000000\n20260102000000\n' > "$VERSIONS"
runner migrations-check; rc=$?
if step_failed "$rc"; then ok "migrations-check rejects a missing applied version"; else
  no "migrations-check must reject a missing applied version (rc=$rc)"
fi
printf '20260101000000\n20260102000000\n20260103000000\n20260104000000\n' > "$VERSIONS"
runner migrations-check; rc=$?
if step_failed "$rc"; then ok "migrations-check rejects an extra applied version"; else
  no "migrations-check must reject an extra applied version (rc=$rc)"
fi
printf '\n' > "$VERSIONS"
rm -f "$ROOT/supabase/migrations/"*.sql
runner migrations-check; rc=$?
if step_failed "$rc"; then ok "migrations-check rejects empty == empty (0/0 is not a pass)"; else
  no "migrations-check must not pass when both lists are empty (rc=$rc)"
fi
for v in 20260101000000 20260102000000 20260103000000; do : > "$ROOT/supabase/migrations/${v}_x.sql"; done

# 7) forbidden flags / unknown commands -> rejected, 0 tool calls
forbid() { # <label> <args...>
  local label="$1"; shift
  runner "$@"
  local rc=$?
  if was_rejected "$rc"; then ok "rejects $label, 0 tool calls"; else
    no "must reject $label with 0 tool calls (rc=$rc)"
  fi
}
forbid "up --linked" up --linked
forbid "down --all" down --all
forbid "reset --no-backup" reset --no-backup
forbid "--project-ref" up --project-ref abcdefghijklmnopqrst
forbid "remote --db-url" test --db-url "postgresql://u@db.example:5432/postgres"
forbid "unknown command" frobnicate

# 8) all: stack is always stopped (trap), without --all / --no-backup; a failing
#    stop is reported, never swallowed
SHIM_EXIT_SUPABASE=1 runner all
rc=$?
if [ "$rc" -eq 1 ] && grep -q '^supabase start' "$CALLS" \
  && grep -q '^supabase stop' "$CALLS" \
  && ! grep -Eq -- '--all|--no-backup' "$CALLS"; then
  ok "all: failing start still ends with 'supabase stop' (no --all/--no-backup)"
else
  no "all must stop the stack on failure, without --all/--no-backup (rc=$rc)"
fi
if grep -q '^WARN: supabase stop failed' "$OUT"; then ok "all: a failing stop is reported (WARN)"; else
  no "all must report a failing 'supabase stop'"
fi

# 9) upgrade rehearsal: failing steps and a wrong post-reset state are FAIL
SHIM_EXIT_SUPABASE=1 runner upgrade; rc=$?
if step_failed "$rc"; then ok "upgrade fails when the reset/migration step fails"; else
  no "upgrade must exit 1 when supabase steps fail (rc=$rc)"
fi
printf '20260101000000\n20260102000000\n' > "$VERSIONS" # prod state would be 3 files
runner upgrade; rc=$?
if step_failed "$rc" && grep -q 'FAIL  upgrade' "$OUT"; then
  ok "upgrade fails when the post-reset state is not the prod-equivalent one"
else no "upgrade must check the post-reset applied versions (rc=$rc)"; fi
printf '20260101000000\n20260102000000\n20260103000000\n' > "$VERSIONS"

# 10) full `test` stage offline: counts, skip gate, canary, no key material
printf 'select 1;\n' > "$ROOT/supabase/tests/a.sql"
printf 'select 2;\n' > "$ROOT/supabase/tests/b.sql"
: > "$ROOT/supabase/functions/tests/local/x_test.ts"
runner test --log-dir "$LOGS"; rc=$?
if [ "$rc" -eq 0 ] && grep -q 'PASS  sql tests: 2/2' "$OUT" \
  && grep -q 'PASS  canary' "$OUT" \
  && grep -q 'PASS  dart local account integration: 3 passed, 0 skipped' "$OUT"; then
  ok "test stage passes offline (sql 2/2, canary FAILs as it must, dart 3 passed 0 skipped)"
else no "test stage should pass with healthy shims (rc=$rc)"; fi
if no_key_material; then ok "test stage prints and logs no key material"; else
  no "test stage leaked key material into output or logs"
fi
if grep -q 'PASS  edge smoke: 6/6' "$OUT" && grep -q '/functions/v1/motion-check-membership' "$CALLS"; then
  ok "edge smoke: 6/6 functions answered with the expected status (loopback only)"
else no "edge smoke must probe the 6 functions and report 6/6"; fi
if ! grep -q '^curl' "$CALLS" || grep '^curl' "$CALLS" | grep -v '127\.0\.0\.1:55321' >/dev/null; then
  no "edge smoke must call curl, and only against the pinned loopback API"
else ok "edge smoke only talks to the pinned loopback API"; fi
SHIM_EDGE_CODE=200 runner test; rc=$?
if step_failed "$rc" && grep -q 'FAIL  edge smoke' "$OUT"; then ok "edge smoke fails when a function answers an unexpected status"; else
  no "an unexpected edge status must fail the stage (rc=$rc)"
fi
SHIM_FLUTTER_OUT='00:01 +3 ~1: Some tests were skipped' runner test; rc=$?
if step_failed "$rc" && grep -q 'FAIL  dart' "$OUT"; then ok "test stage fails when the Dart test skips (skip must be 0)"; else
  no "a skipped Dart test must fail the stage (rc=$rc)"
fi
SHIM_FLUTTER_OUT='00:00 +0: No tests ran' runner test; rc=$?
if step_failed "$rc" && grep -q 'FAIL  dart' "$OUT"; then ok "test stage fails when the Dart run executed 0 tests"; else
  no "a Dart run with 0 passed tests must fail the stage (rc=$rc)"
fi
SHIM_DENO_PASSED=0 runner test; rc=$?
if step_failed "$rc" && grep -q 'FAIL  deno' "$OUT"; then ok "test stage fails when a Deno suite ran 0 tests"; else
  no "a Deno suite with 0 passed tests must fail the stage (rc=$rc)"
fi
SHIM_PSQL_CANARY_SILENT=1 runner test; rc=$?
if step_failed "$rc" && grep -q 'FAIL  canary' "$OUT"; then ok "canary failing for the wrong reason is FAIL (no vacuous green)"; else
  no "a silent canary failure must not count as the canary working (rc=$rc)"
fi
R_BASHX=1 runner test; rc=$?
if no_key_material; then ok "bash -x invocation prints no key material"; else
  no "bash -x invocation leaked key material"
fi
rm -f "$LOGS/"*
runner up --log-dir "$LOGS"; rc=$?
if [ "$rc" -eq 0 ] && no_key_material && [ -s "$LOGS/up.log" ] && grep -q 'redacted' "$LOGS/up.log"; then
  ok "up: supabase start output is redacted in output and log (jwt, secret table row, new-style secret key)"
else no "up must redact keys printed by supabase start (rc=$rc)"; fi

# 12) the caller's environment is scrubbed before any tool runs: a PG* redirect
#     (PGHOSTADDR/PGHOST/PGSERVICE), SUPABASE_* overrides, DATABASE_URL, extra
#     DOCKER_* settings and proxy variables must never reach a tool, and every
#     loopback call is made proxy-free (NO_PROXY, curl --noproxy)
PGHOSTADDR=203.0.113.9 PGHOST=203.0.113.9 PGSERVICE=remote SUPABASE_DB_PORT=1234 \
  SUPABASE_ACCESS_TOKEN=tok DATABASE_URL=postgres://u@203.0.113.9/db \
  DOCKER_TLS_VERIFY=1 DOCKER_CERT_PATH=/x HTTPS_PROXY=http://203.0.113.9:3128 \
  http_proxy=http://203.0.113.9:3128 ALL_PROXY=socks5://203.0.113.9:1080 \
  NO_PROXY=internal.example runner test; rc=$?
if [ "$rc" -eq 0 ] && [ ! -s "$ENVLOG" ] \
  && grep -q '^supabase' "$CALLS" && grep -q '^psql' "$CALLS" && grep -q '^deno' "$CALLS" \
  && grep -q '^curl' "$CALLS" && grep -q '^flutter' "$CALLS"; then
  ok "PG*/SUPABASE_*/DATABASE_URL/DOCKER_*/proxy variables never reach supabase, psql, deno, curl or flutter"
else no "ambient PG*/SUPABASE_*/DOCKER_*/proxy variables must be scrubbed (rc=$rc, leaked: $(tr '\n' ' ' < "$ENVLOG"))"; fi
if [ -s "$NOPROXYLOG" ] && ! grep -v 'NO_PROXY=.*127\.0\.0\.1' "$NOPROXYLOG" | grep -q .; then
  ok "every tool inherits NO_PROXY with 127.0.0.1 (ambient NO_PROXY replaced)"
else no "every tool must inherit a NO_PROXY that includes 127.0.0.1"; fi
if grep '^curl' "$CALLS" | grep -v -- '--noproxy' | grep -q .; then
  no "every curl call must carry --noproxy"
else ok "every curl call carries --noproxy"; fi
PGHOSTADDR=203.0.113.9 SUPABASE_DB_PORT=1234 runner up; rc=$?
if [ "$rc" -eq 0 ] && [ ! -s "$ENVLOG" ] && grep -q '^supabase start' "$CALLS"; then
  ok "up: scrubbed environment as well"
else no "up must scrub PG*/SUPABASE_* too (rc=$rc)"; fi

# 13) one local stack at a time (project_id is shared by every worktree): `all`
#     refuses when a stack is already up or another run holds the lock, never
#     stops somebody else's stack, and always releases its own lock
runner all; rc=$?
if [ "$rc" -eq 2 ] && grep -q '^REJECT' "$OUT" && grep -q '^supabase status' "$CALLS" \
  && ! grep -Eq '^supabase (start|db reset|stop)' "$CALLS" && [ ! -d "$LOCKDIR" ]; then
  ok "all: rejects when a local stack is already running (no start/reset/stop, lock released)"
else no "all must reject a running stack without touching it (rc=$rc)"; fi
mkdir "$LOCKDIR"; echo "$$" > "$LOCKDIR/pid"
SHIM_STATUS_DOWN_UNTIL_START=1 runner all; rc=$?
if was_rejected "$rc" && [ -d "$LOCKDIR" ]; then
  ok "all: rejects while another live run holds the lock (0 tool calls, lock left alone)"
else no "all must reject a held lock with 0 tool calls and leave it alone (rc=$rc)"; fi
rm -f "$LOCKDIR/pid"
SHIM_STATUS_DOWN_UNTIL_START=1 runner all; rc=$?
if was_rejected "$rc"; then ok "all: rejects a lock directory without an owner pid (0 tool calls)"; else
  no "all must reject an ownerless lock directory (rc=$rc)"
fi
sleep 0 & stale=$!; wait "$stale" 2>/dev/null
echo "$stale" > "$LOCKDIR/pid"
SHIM_STATUS_DOWN_UNTIL_START=1 runner all --log-dir "$LOGS"; rc=$?
if [ "$rc" -eq 0 ] && grep -q '^OK: all steps passed' "$OUT" && [ ! -d "$LOCKDIR" ]; then
  ok "all: a stale lock (dead owner) is taken over and released after the run"
else no "all must take over a stale lock and release it (rc=$rc)"; fi
# the green path, in order: status check, start, reset, ..., stop last
order="$(grep '^supabase' "$CALLS" | awk '{print $2 ($2 == "db" ? "-" $3 : "")}' | tr '\n' ' ')"
case "$order" in
  "status start db-reset status stop ") ok "all: green path runs status, start, reset, test, stop in that order" ;;
  *) no "all must run status, start, reset, test, stop in order (saw: $order)" ;;
esac
if no_key_material; then ok "all: green path prints and logs no key material"; else
  no "all green path leaked key material"
fi
SHIM_STATUS_DOWN_UNTIL_START=1 SHIM_FAIL_STOP=1 runner all; rc=$?
if [ "$rc" -eq 1 ] && grep -q '^WARN: supabase stop failed' "$OUT"; then
  ok "all: a failing stop after an otherwise green run turns the exit code to 1"
else no "a failing stop must not be swallowed after a green run (rc=$rc)"; fi
SHIM_STATUS_DOWN_UNTIL_START=1 SHIM_DENO_FAIL_ON=_shared runner all; rc=$?
if [ "$rc" -eq 1 ] && grep -q '^supabase stop' "$CALLS" && [ ! -d "$LOCKDIR" ]; then
  ok "all: a failing test stage still stops the stack and releases the lock"
else no "all must stop the stack and release the lock after a failing stage (rc=$rc)"; fi
for sig in TERM HUP; do
  reset_logs
  build_env
  ( export SHIM_STATUS_DOWN_UNTIL_START=1 SHIM_HANG_RESET=1; exec env "${RUNENV[@]}" "$RUNNER" all ) > "$OUT" 2>&1 &
  pid=$!
  i=0
  while [ ! -e "$HANGING" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
  kill -"$sig" "$pid" 2>/dev/null
  wait "$pid"; rc=$?
  if [ -e "$HANGING" ] && [ "$rc" -ne 0 ] && grep -q '^supabase stop' "$CALLS" \
    && ! grep -Eq -- '--all|--no-backup' "$CALLS" && [ ! -d "$LOCKDIR" ]; then
    ok "all: SIG$sig during the reset still runs 'supabase stop' (no --all) and releases the lock"
  else no "all must stop the stack and release the lock on SIG$sig (rc=$rc)"; fi
done
# A stop while the stack is still coming up: `supabase start` ends first, then the
# whole stack goes down; nothing is left running without a lock.
for sig in TERM HUP; do
  reset_logs
  build_env
  ( export SHIM_STATUS_DOWN_UNTIL_START=1 SHIM_HANG_START=1; exec env "${RUNENV[@]}" "$RUNNER" all ) > "$OUT" 2>&1 &
  pid=$!
  i=0
  while [ ! -e "$HANGING" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
  kill -"$sig" "$pid" 2>/dev/null
  wait "$pid"; rc=$?
  order="$(grep -oE '^(start ended|supabase (start|stop|db))' "$CALLS" | tr '\n' ',')"
  if [ "$rc" -eq 143 ] && [ "$order" = "supabase start,start ended,supabase stop," ] \
    && [ ! -e "$STACKUP" ] && [ ! -d "$LOCKDIR" ]; then
    ok "all: SIG$sig during the start waits for the start, then stops the stack and releases the lock"
  else no "SIG$sig during the start must not leave a stack behind (rc=$rc, saw: $order)"; fi
done

# 14) every gate of the test stage turns the run red ON ITS OWN. Each case
#     breaks exactly one gate while everything else looks green, so deleting a
#     gate (or its exit-code handling) from the runner is caught here.
gate_fail() { # <label> <FAIL-line regex>; the caller sets the shim knob
  runner test; local rc=$?
  if step_failed "$rc" && grep -Eq "$2" "$OUT"; then ok "test stage fails when $1"; else
    no "test stage must fail when $1 (rc=$rc)"
  fi
}
SHIM_EXIT_FLUTTER=1 gate_fail "Dart exits non-zero although its output looks green" '^FAIL  dart'
SHIM_DENO_FAIL_ON=_shared gate_fail "the Deno CI suite exits non-zero although its summary looks green" '^FAIL  deno CI suite'
SHIM_DENO_FAIL_ON=tests/local/ gate_fail "the Deno local suite exits non-zero although its summary looks green" '^FAIL  deno local suite'
SHIM_DENO_FAIL_ON=fmt gate_fail "deno fmt --check fails" '^FAIL  deno fmt'
SHIM_DENO_FAIL_ON=index.ts gate_fail "deno check of the function entries fails" '^FAIL  deno check'
SHIM_DENO_PASSED_CI=0 gate_fail "the Deno CI suite ran 0 tests" '^FAIL  deno CI suite'
SHIM_DENO_PASSED_LOCAL=0 gate_fail "the Deno local suite ran 0 tests" '^FAIL  deno local suite'
SHIM_DENO_PASSED_CI=94 gate_fail "the Deno CI suite drops below its 95-test floor" '^FAIL  deno CI suite'
SHIM_DENO_PASSED_LOCAL=5 gate_fail "the Deno local suite drops below its 6-test floor" '^FAIL  deno local suite'
SHIM_DENO_IGNORED=1 gate_fail "a Deno test is ignored" '^FAIL  deno'
SHIM_EDGE_CODE=403 gate_fail "an edge function answers 403 (only the exact expected status passes)" '^FAIL  edge smoke'
SHIM_EDGE_PARENTAL_CODE=401 gate_fail "parental-consent answers 401 instead of 400" '^FAIL  edge smoke'
SHIM_EDGE_STORE_CODE=401 gate_fail "store-notifications answers 401 instead of 404" '^FAIL  edge smoke'
SHIM_EDGE_BODY_PARENTAL='{"error":"boom"}' gate_fail "parental-consent no longer answers invalid_action" '^FAIL  edge smoke'
SHIM_EDGE_BODY_STORE='{"error":"boom"}' gate_fail "store-notifications no longer answers not_found" '^FAIL  edge smoke'
printf '20260101000000\n20260102000000\n' > "$VERSIONS"
gate_fail "the applied migrations differ from the files" '^FAIL  migrations'
printf '20260101000000\n20260102000000\n20260103000000\n' > "$VERSIONS"
printf 'do $$ begin raise exception %s; end $$;\n' "'boom'" > "$ROOT/supabase/tests/c.sql"
gate_fail "an SQL test file fails" '^FAIL  sql tests'
rm -f "$ROOT/supabase/tests/c.sql"
rm -f "$ROOT/supabase/tests/a.sql" "$ROOT/supabase/tests/b.sql"
gate_fail "there are no SQL test files" '^FAIL  sql tests'
printf 'select 1;\n' > "$ROOT/supabase/tests/a.sql"
printf 'select 2;\n' > "$ROOT/supabase/tests/b.sql"
rm -f "$ROOT/supabase/functions/tests/local/x_test.ts"
gate_fail "there is no local Deno test file" '^FAIL  deno local suite'
: > "$ROOT/supabase/functions/tests/local/x_test.ts"
SHIM_EXIT_SUPABASE=1 gate_fail "supabase status fails (no running stack)" '^FAIL'

# 15) tool output is redacted on every path (console AND logs): the Deno, Dart
#     and psql shims print a JWT, and the supabase start shim prints the
#     colon form of the JWT secret, an Access Key row and a JSON key value
rm -f "$LOGS/"*
SHIM_LEAK=1 runner test --log-dir "$LOGS"; rc=$?
if [ "$rc" -eq 0 ] && no_key_material \
  && grep -q 'redacted' "$LOGS/deno-ci.log" && grep -q 'redacted' "$LOGS/deno-local.log" \
  && grep -q 'redacted' "$LOGS/dart-account.log"; then
  ok "Deno and Dart output is redacted in the logs (and the console)"
else no "Deno/Dart output must be redacted before it is logged (rc=$rc)"; fi
SHIM_LEAK=1 runner sql "$CANARY"; rc=$?
if step_failed "$rc" && no_key_material && grep -q 'redacted' "$OUT"; then
  ok "sql: a failing file's psql output is redacted on the console"
else no "psql output printed by sql must be redacted (rc=$rc)"; fi
rm -f "$LOGS/"*
runner up --log-dir "$LOGS"; rc=$?
if [ "$rc" -eq 0 ] && no_key_material && grep -q 'redacted' "$LOGS/up.log"; then
  ok "redaction also covers 'JWT secret: value', 'Access Key │ hex' and JSON key fields"
else no "redact() must cover the colon, Access Key and JSON key forms (rc=$rc)"; fi

# 16) a configured database URL / key set does not replace the stack check:
#     the runner still asks the local supabase CLI for the running stack
runner sql "$OKSQL"; rc=$?
if [ "$rc" -eq 0 ] && grep -q '^supabase status' "$CALLS"; then
  ok "sql: a configured database URL is still proven against the running local stack"
else no "sql must run 'supabase status' even when MOTION_LOCAL_DB_URL is set (rc=$rc)"; fi
SHIM_EXIT_SUPABASE=1 runner sql "$OKSQL"; rc=$?
if step_failed "$rc" && ! grep -q '^psql' "$CALLS"; then
  ok "sql: no running stack means FAIL and no psql call"
else no "sql must fail without a running stack, before psql (rc=$rc)"; fi

# 17) the Deno lists are not a second copy that can drift from CI
ci_test="$(sed -n 's/^ *run: deno test --allow-env --allow-net=127.0.0.1 \(.*\)$/\1/p' "$CIYML" 2>/dev/null | head -1)"
run_test="$(sed -n 's/^CI_DENO_FILES="\(.*\)"$/\1/p' "$RUNNER" 2>/dev/null)"
if [ -n "$ci_test" ] && [ "$ci_test" = "$run_test" ]; then
  ok "the runner's 9-file Deno list equals the CI 'deno test' line"
else no "CI_DENO_FILES must equal the .github/workflows/ci.yml 'deno test' file list"; fi
ci_check="$(sed -n 's/^ *deno check \(.*\)$/\1/p' "$CIYML" 2>/dev/null | head -1)"
run_check="$(sed -n 's/^CI_DENO_CHECK="\(.*\)"$/\1/p' "$RUNNER" 2>/dev/null)"
if [ -n "$ci_check" ] && [ "$ci_check" = "$run_check" ]; then
  ok "the runner's deno check entries equal the CI 'deno check' line"
else no "CI_DENO_CHECK must equal the .github/workflows/ci.yml 'deno check' entries"; fi
runner test; rc=$?
if [ "$rc" -eq 0 ] && [ -n "$ci_check" ] && grep -qxF "deno check $ci_check" "$CALLS"; then
  ok "test stage runs 'deno check' on the CI function entries"
else no "test stage must run: deno check <CI entries> (rc=$rc)"; fi

# 11) source hygiene
if [ -f "$RUNNER" ] && ! grep -nE '^\s*set -[a-z]*x|set -o xtrace' "$RUNNER" >/dev/null \
  && grep -q '^set +x' "$RUNNER"; then
  ok "runner has no xtrace and switches an inherited one off"
else no "runner must not enable xtrace and must run 'set +x'"; fi

echo "----"
echo "passed=$passed failed=$failed"
[ "$failed" -eq 0 ]
