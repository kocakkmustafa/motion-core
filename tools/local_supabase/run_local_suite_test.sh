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
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER="$HERE/run_local_suite.sh"
CANARY="$HERE/fixtures/failing_canary.sql"

passed=0
failed=0
ok() { passed=$((passed + 1)); echo "PASS  $1"; }
no() { failed=$((failed + 1)); echo "FAIL  $1"; }

TMP="$(mktemp -d "${TMPDIR:-/tmp}/local-suite-test.XXXXXX")"
ROOT="$TMP/root"
BIN="$TMP/bin"
CALLS="$TMP/calls.log"
VERSIONS="$TMP/versions.txt"
OKSQL="$TMP/ok.sql"
HOME_FIXTURE="$TMP/home"
LOGS="$TMP/logs"
OUT="$TMP/out.txt"
mkdir -p "$ROOT/supabase/migrations" "$ROOT/supabase/.temp" "$ROOT/supabase/tests" \
  "$ROOT/supabase/functions/tests/local" "$ROOT/packages/motion_account" \
  "$BIN" "$HOME_FIXTURE"

cleanup() {
  rm -f "$ROOT/supabase/migrations/"*.sql "$ROOT/supabase/.temp/"* \
    "$ROOT/supabase/tests/"*.sql "$ROOT/supabase/functions/tests/local/"*.ts \
    "$ROOT/supabase/config.toml" "$BIN/"* "$LOGS/"* \
    "$CALLS" "$VERSIONS" "$OKSQL" "$OUT" 2>/dev/null
  rmdir "$ROOT/supabase/migrations" "$ROOT/supabase/.temp" "$ROOT/supabase/tests" \
    "$ROOT/supabase/functions/tests/local" "$ROOT/supabase/functions/tests" \
    "$ROOT/supabase/functions" "$ROOT/supabase" "$ROOT/packages/motion_account" \
    "$ROOT/packages" "$ROOT" "$BIN" "$HOME_FIXTURE" "$LOGS" "$TMP" 2>/dev/null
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

# Shims record every call (with the DOCKER_HOST the tool would see).
printf '#!/usr/bin/env bash\necho "docker $* [DOCKER_HOST=${DOCKER_HOST-unset}]" >> "%s"\n' "$CALLS" > "$BIN/docker"
cat > "$BIN/supabase" <<EOF
#!/usr/bin/env bash
echo "supabase \$* [DOCKER_HOST=\${DOCKER_HOST-unset}]" >> "$CALLS"
if [ "\${1:-}" = "status" ]; then
  printf 'API_URL="http://127.0.0.1:55321"\n'
  printf 'DB_URL="postgresql://postgres:postgres@127.0.0.1:55322/postgres"\n'
  printf 'ANON_KEY="eyJhbGciOiJIUzI1NiJ9.eyJmYWtlIjoxfQ.c2lnbmF0dXJlLWZpeHR1cmU"\n'
  printf 'SERVICE_ROLE_KEY="eyJhbGciOiJIUzI1NiJ9.eyJmYWtlIjoyfQ.c2lnbmF0dXJlLWZpeHR1cmUy"\n'
  printf 'JWT_SECRET="super-secret-jwt-token-fixture-0123456789"\n'
fi
if [ "\${1:-}" = "start" ]; then
  printf 'anon key: eyJhbGciOiJIUzI1NiJ9.eyJmYWtlIjoxfQ.c2lnbmF0dXJlLWZpeHR1cmU\n'
  printf 'JWT secret │ super-secret-jwt-token-fixture-0123456789\n'
  printf 'Secret key │ sb_%s_abcdEFGH1234ijklMNOP\n' secret
  printf 'ANON_KEY=eyJhbGciOiJIUzI1NiJ9.eyJmYWtlIjoxfQ.c2lnbmF0dXJlLWZpeHR1cmU\n'
fi
exit "\${SHIM_EXIT_SUPABASE:-0}"
EOF
cat > "$BIN/deno" <<EOF
#!/usr/bin/env bash
echo "deno \$*" >> "$CALLS"
if [ "\${1:-}" = "test" ]; then echo "ok | \${SHIM_DENO_PASSED:-7} passed | 0 failed (1s)"; fi
exit "\${SHIM_EXIT_DENO:-0}"
EOF
cat > "$BIN/flutter" <<EOF
#!/usr/bin/env bash
echo "flutter \$*" >> "$CALLS"
echo "\${SHIM_FLUTTER_OUT:-00:01 +3: All tests passed!}"
exit "\${SHIM_EXIT_FLUTTER:-0}"
EOF
# curl answers like the 6 local Edge Functions (unauthenticated POST {}):
# four JWT-protected -> 401, parental-consent -> 400, store-notifications -> 404
cat > "$BIN/curl" <<EOF
#!/usr/bin/env bash
echo "curl \$*" >> "$CALLS"
url=""
for a in "\$@"; do case "\$a" in http*) url="\$a" ;; esac; done
if [ -n "\${SHIM_EDGE_CODE:-}" ]; then printf '%s' "\$SHIM_EDGE_CODE"; exit 0; fi
case "\$url" in
  *motion-parental-consent) printf '400' ;;
  *motion-store-notifications) printf '404' ;;
  *) printf '401' ;;
esac
EOF
# psql mimics ON_ERROR_STOP: a "raise exception" file fails ONLY with the flag.
cat > "$BIN/psql" <<EOF
#!/usr/bin/env bash
echo "psql \$*" >> "$CALLS"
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

# runner <args...>; env knobs via R_* ; returns runner exit code.
runner() {
  : > "$CALLS"
  env -u DOCKER_HOST -u LOCAL_SUITE_DOCKER_SOCK -u DOCKER_CONTEXT \
    HOME="$HOME_FIXTURE" PATH="$BIN:$PATH" LOCAL_SUITE_ROOT="$ROOT" \
    MOTION_LOCAL_API_URL="${R_API-$GOOD_API}" \
    MOTION_LOCAL_DB_URL="${R_DB-$GOOD_DB}" \
    MOTION_LOCAL_MAILPIT_URL="${R_MAIL-$GOOD_MAIL}" \
    ${R_DOCKER:+"DOCKER_HOST=$R_DOCKER"} \
    ${R_SOCK:+"LOCAL_SUITE_DOCKER_SOCK=$R_SOCK"} \
    ${R_BASHX:+bash -x} "$RUNNER" "$@" > "$OUT" 2>&1
}
calls_empty() { [ ! -s "$CALLS" ]; }
# A negative case only counts when the runner itself refused on purpose, so a
# missing runner (rc 127) can never make a negative case look green:
#   guard rejection  = exit 2, "REJECT" line, zero tool calls
#   failing step     = exit 1, "FAIL" line
was_rejected() { [ "$1" -eq 2 ] && calls_empty && grep -q '^REJECT' "$OUT"; }
step_failed() { [ "$1" -eq 1 ] && grep -q '^FAIL' "$OUT"; }
no_key_material() { # no JWT, sb_ key or JWT secret in the run output or its logs
  ! grep -rqE 'eyJ[A-Za-z0-9_-]{10,}|sb_(secret|publishable)_[A-Za-z0-9]|super-secret-jwt-token' "$OUT" "$LOGS" 2>/dev/null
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

# 11) source hygiene
if [ -f "$RUNNER" ] && ! grep -nE '^\s*set -[a-z]*x|set -o xtrace' "$RUNNER" >/dev/null \
  && grep -q '^set +x' "$RUNNER"; then
  ok "runner has no xtrace and switches an inherited one off"
else no "runner must not enable xtrace and must run 'set +x'"; fi

echo "----"
echo "passed=$passed failed=$failed"
[ "$failed" -eq 0 ]
