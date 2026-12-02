#!/usr/bin/env bash
# Guard test for tools/local_supabase/run_local_suite.sh (OST-CORE-001).
#
# The runner must never reach a remote project or a linked checkout. Every case
# below puts recording shims for supabase/docker/psql/deno/flutter first on PATH
# and a throw-away root with fake link markers, so nothing real is touched and a
# rejected call is proven to have made ZERO tool invocations (reject before I/O).
#
# Runner contract under test:
#   run_local_suite.sh check | up | reset | test | down | all [--log-dir DIR]
#   run_local_suite.sh sql <file>...        # psql -v ON_ERROR_STOP=1 per file
#   run_local_suite.sh migrations-check     # applied versions == migrations/*.sql
#   env: LOCAL_SUITE_ROOT (default: repo root), MOTION_LOCAL_API_URL,
#        MOTION_LOCAL_DB_URL, MOTION_LOCAL_MAILPIT_URL (all optional, validated)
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
mkdir -p "$ROOT/supabase/migrations" "$ROOT/supabase/.temp" "$BIN" "$HOME_FIXTURE"

cleanup() {
  rm -f "$ROOT/supabase/migrations/"*.sql "$ROOT/supabase/.temp/"* "$BIN/"* \
    "$CALLS" "$VERSIONS" "$OKSQL" "$TMP/out.txt" 2>/dev/null
  rmdir "$ROOT/supabase/migrations" "$ROOT/supabase/.temp" "$ROOT/supabase" \
    "$ROOT" "$BIN" "$HOME_FIXTURE" "$TMP" 2>/dev/null
  return 0
}
trap cleanup EXIT

# Shims: record every call; psql mimics ON_ERROR_STOP for "raise exception" files.
for tool in supabase docker deno flutter; do
  printf '#!/usr/bin/env bash\necho "%s $* [DOCKER_HOST=${DOCKER_HOST-unset}]" >> "%s"\nexit "${SHIM_EXIT_%s:-0}"\n' \
    "$tool" "$CALLS" "$(printf '%s' "$tool" | tr '[:lower:]' '[:upper:]')" > "$BIN/$tool"
done
cat > "$BIN/psql" <<EOF
#!/usr/bin/env bash
echo "psql \$*" >> "$CALLS"
file=""
prev=""
for a in "\$@"; do
  if [ "\$prev" = "-f" ]; then file="\$a"; fi
  prev="\$a"
done
if [ -n "\$file" ]; then
  if grep -qi 'raise exception' "\$file"; then exit 3; fi
  exit 0
fi
cat "$VERSIONS"
EOF
chmod +x "$BIN"/*

printf 'select 1;\n' > "$OKSQL"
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
    "$RUNNER" "$@" > "$TMP/out.txt" 2>&1
}
calls_empty() { [ ! -s "$CALLS" ]; }
# A negative case only counts when the runner itself refused on purpose, so a
# missing runner (rc 127) can never make a negative case look green:
#   guard rejection  = exit 2, "REJECT" line, zero tool calls
#   failing SQL step = exit 1, "FAIL" line
was_rejected() { [ "$1" -eq 2 ] && calls_empty && grep -q '^REJECT' "$TMP/out.txt"; }
step_failed() { [ "$1" -eq 1 ] && grep -q '^FAIL' "$TMP/out.txt"; }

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
  if was_rejected "$rc"; then ok "rejects linked marker .temp/$marker, 0 tool calls"; else
    no "must reject linked marker .temp/$marker with 0 tool calls (rc=$rc)"
  fi
  runner up; rc=$?
  if was_rejected "$rc"; then ok "up rejects linked marker .temp/$marker, 0 tool calls"; else
    no "up must reject linked marker .temp/$marker with 0 tool calls (rc=$rc)"
  fi
  rm -f "$ROOT/supabase/.temp/$marker"
done

# 4) non-loopback / wrong-port targets -> rejected before any I/O
bad_case() { # <label> <var> <value>
  local label="$1" var="$2" value="$3"
  case "$var" in
    API) R_API="$value" runner check ;;
    DB) R_DB="$value" runner check ;;
    MAIL) R_MAIL="$value" runner check ;;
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
bad_case "remote DB db.example:5432" DB "postgresql://u@db.example:5432/postgres"
bad_case "DB wrong port 5432" DB "postgresql://postgres@127.0.0.1:5432/postgres"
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
for sock in "tcp://203.0.113.5:2375" "ssh://user@host.example" "relative/docker.sock" "/tmp/not-a-socket.txt"; do
  R_SOCK="$sock" runner up; rc=$?
  if was_rejected "$rc"; then ok "rejects docker socket override '$sock', 0 tool calls"; else
    no "must reject docker socket override '$sock' with 0 tool calls (rc=$rc)"
  fi
done
R_SOCK="/tmp/other-provider/docker.sock" runner up; rc=$?
if [ "$rc" -eq 0 ] && grep -q "\[DOCKER_HOST=unix:///tmp/other-provider/docker.sock\]" "$CALLS"; then
  ok "explicit local .sock override works (provider independent)"
else no "explicit local .sock override must work (rc=$rc)"; fi

# 5) SQL step: psql with ON_ERROR_STOP=1, canary -> exit != 0, ok file -> 0
if runner sql "$OKSQL" && grep -q 'ON_ERROR_STOP=1' "$CALLS"; then
  ok "sql passes a good file and uses -v ON_ERROR_STOP=1"
else no "sql must pass a good file using -v ON_ERROR_STOP=1"; fi
runner sql "$CANARY"; rc=$?
if step_failed "$rc"; then ok "sql fails on the failing canary (exit 1, FAIL line)"; else
  no "sql must exit 1 with a FAIL line on the failing canary (rc=$rc)"
fi
runner sql "$OKSQL" "$CANARY" "$OKSQL"; rc=$?
if step_failed "$rc" && grep -q '^PASS' "$TMP/out.txt"; then
  ok "sql aggregates: PASS/FAIL per file, one failing file fails the run"
else
  no "sql must print PASS/FAIL per file and fail when any file fails (rc=$rc)"
fi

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

# 8) all: stack is always stopped (trap), without --all / --no-backup
SHIM_EXIT_SUPABASE=1 runner all
rc=$?
if [ "$rc" -eq 1 ] && grep -q '^supabase start' "$CALLS" \
  && grep -q '^supabase stop' "$CALLS" \
  && ! grep -Eq -- '--all|--no-backup' "$CALLS"; then
  ok "all: failing start still ends with 'supabase stop' (no --all/--no-backup)"
else
  no "all must stop the stack on failure, without --all/--no-backup (rc=$rc)"
fi

# 9) source hygiene
if [ -f "$RUNNER" ] && ! grep -nE '^\s*set -[a-z]*x' "$RUNNER" >/dev/null; then
  ok "runner has no xtrace (keys cannot leak into logs)"
else no "runner must not enable xtrace"; fi

echo "----"
echo "passed=$passed failed=$failed"
[ "$failed" -eq 0 ]
