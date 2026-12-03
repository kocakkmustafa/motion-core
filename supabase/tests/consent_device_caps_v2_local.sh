#!/usr/bin/env bash
# OST-188: parallel proof of the SHARED consent ceilings (device path v2 + the
# 13+ path) against a LOCAL Supabase Postgres (never a remote one). Not part of
# CI: CI has no database. Run it after `supabase start` (migrations applied):
#
#   supabase/tests/consent_device_caps_v2_local.sh
#
# Connects to the local stack only (default port from supabase/config.toml,
# local development credentials of the Supabase CLI). Every row it creates is
# removed at the start and the end. The OST-075 script (v1 functions) stays.
set -u
PORT="${MOTION_LOCAL_DB_PORT:-55322}"
URL="postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres"
case "$URL" in
  *127.0.0.1*|*localhost*) ;;
  *) echo "refusing a non-local database" >&2; exit 2 ;;
esac
FAILS=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1 ($2)"; FAILS=$((FAILS + 1)); }
expect() { # name, actual, expected
  if [ "$2" = "$3" ]; then pass "$1"; else fail "$1" "got '$2', want '$3'"; fi
}
sql() { psql "$URL" -X -q -At -v ON_ERROR_STOP=1 -c "$1"; }

clean() {
  sql "delete from public.motion_device_consents;
       delete from public.motion_consent_mail_counters;" >/dev/null
}

# n-th digest: 64 hex characters, distinct per n and per prefix letter.
dig() { printf '%s%063x' "$1" "$2"; }
# n-th address key: i: + 64 hex.
akey() { printf 'i:%064x' "$1"; }
DAY="$(sql "select to_char((now() at time zone 'utc')::date, 'YYYY-MM-DD');")"
export DAY

# device <n> <parent n> <address n or ''> <p_limit> <d_limit> <a_limit> <g_limit>
device() {
  local n="$1" pn="$2" an="$3" pl="$4" dl="$5" al="$6" gl="$7"
  local aksql="null"
  [ -n "$an" ] && aksql="'$(akey "$an")'"
  sql "select public.motion_device_consent_request_capped_v2(
        '$(dig a "$n")', '$(dig b "$pn")', '$(dig c "$n")', 'en',
        now() + interval '7 days', ${aksql}, 'g:${DAY}',
        (now() at time zone 'utc')::date, ${pl}, ${dl}, ${al}, ${gl});"
}
# teen <address n> <limit>: the 13+ path's own slot call on the shared keys.
teen() {
  sql "select case when public.motion_consent_mail_slot(
        array['g:${DAY}', '$(akey "$1")'], $2, (now() at time zone 'utc')::date)
        then 'ok' else 'limit' end;"
}
export -f device teen sql dig akey
export URL

count() { sort | uniq -c | awk '{printf "%s=%s ", $2, $1}'; }

echo "== 20 parallel requests of ONE device: one claim, nothing leaks =="
clean
res="$(seq 1 20 | xargs -P 20 -I{} bash -c 'device 1 1 7 5 5 20 300' | count)"
expect "one ok, nineteen too_soon" "$res" "ok=1 too_soon=19 "
expect "four counter rows of 1 (p, d, address, global)" \
  "$(sql "select count(*) || ':' || string_agg(distinct count::text, ',') from public.motion_consent_mail_counters;")" "4:1"

echo "== shared global ceiling 10: 30 device + 30 13+ calls in parallel =="
clean
res="$( { seq 1 30 | xargs -P 30 -I{} bash -c 'device {} {} {} 5 5 20 10';
          seq 101 130 | xargs -P 30 -I{} bash -c 'teen {} 10'; } | count)"
# The 13+ calls here take the GLOBAL key with limit 10 as well (address keys are distinct).
ok="$(echo "$res" | tr ' ' '\n' | grep '^ok=' | cut -d= -f2)"
expect "exactly 10 granted in total across both paths" "${ok:-0}" "10"
expect "the shared global counter is 10" \
  "$(sql "select count from public.motion_consent_mail_counters where counter_key='g:${DAY}';")" "10"
expect "only granted device rows remain (refused claims rolled back)" \
  "$(sql "select (select count(*) from public.motion_device_consents) = (select count(*) from public.motion_consent_mail_counters where counter_key like 'd:%');")" "t"

echo "== shared address ceiling 6: 25 parallel calls from one address, both paths =="
clean
res="$( { seq 1 15 | xargs -P 15 -I{} bash -c 'device {} {} 9 5 5 6 300';
          seq 201 210 | xargs -P 10 -I{} bash -c 'teen 9 6'; } | count)"
ok="$(echo "$res" | tr ' ' '\n' | grep '^ok=' | cut -d= -f2)"
expect "exactly 6 granted for the one address across both paths" "${ok:-0}" "6"
expect "global counter equals the granted six" \
  "$(sql "select count from public.motion_consent_mail_counters where counter_key='g:${DAY}';")" "6"
res="$(seq 300 304 | xargs -P 5 -I{} bash -c 'device {} {} 99 5 5 6 300' | count)"
expect "another address is not affected" "$res" "ok=5 "

echo "== mixed load: 240 parallel calls on both paths, no deadlock, no error =="
clean
out="$( { seq 1 160 | xargs -P 40 -I{} bash -c 'device $(( {} % 37 )) $(( {} % 11 )) $(( {} % 5 )) 5 5 20 60 2>&1';
          seq 1 80 | xargs -P 40 -I{} bash -c 'teen $(( {} % 5 )) 60 2>&1'; } | count)"
case "$out" in
  *ERROR*|*deadlock*) fail "mixed load" "$out" ;;
  *) pass "mixed load answers only ok/limit/too_soon: $out" ;;
esac
expect "global counter never above its ceiling" \
  "$(sql "select (count <= 60)::text from public.motion_consent_mail_counters where counter_key='g:${DAY}';")" "true"

clean
echo
if [ "$FAILS" -eq 0 ]; then echo "ALL PASS"; else echo "$FAILS FAILED"; exit 1; fi
