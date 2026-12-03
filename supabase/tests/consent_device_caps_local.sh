#!/usr/bin/env bash
# OST-075: parallel / many-IP proof of the device consent ceilings against a
# LOCAL Supabase Postgres (never a remote one). Not part of CI: CI has no
# database. Run it after `supabase start` (migrations applied):
#
#   supabase/tests/consent_device_caps_local.sh
#
# Connects to the local stack only (default port from supabase/config.toml,
# local development credentials of the Supabase CLI). Writes nothing outside
# the local database; every row it creates is removed at the start and the end.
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
       delete from public.motion_consent_mail_counters;
       delete from public.motion_consent_daily_salt;" >/dev/null
}

# n-th digest: 64 hex characters, distinct per n and per prefix letter.
dig() { printf '%s%063x' "$1" "$2"; }

# call <n> <parent n> <ip block or ''> <p_limit> <d_limit> <ip_limit> <g_limit>
call() {
  local n="$1" pn="$2" ip="$3" pl="$4" dl="$5" il="$6" gl="$7"
  local ipsql="null"
  [ -n "$ip" ] && ipsql="'$ip'"
  sql "select public.motion_device_consent_request_capped(
        '$(dig a "$n")', '$(dig b "$pn")', '$(dig c "$n")', 'en',
        now() + interval '7 days', ${ipsql}, (now() at time zone 'utc')::date,
        ${pl}, ${dl}, ${il}, ${gl});"
}
export -f call sql dig
export URL

count() { sort | uniq -c | awk '{printf "%s=%s ", $2, $1}'; }

echo "== backward compatibility: the earlier functions are untouched =="
clean
expect "old slot function still works" \
  "$(sql "select public.motion_consent_mail_slot(array['p:old'], 5, null);")" "t"
expect "old claim function still works" \
  "$(sql "select public.motion_device_consent_request('$(dig a 900)','$(dig b 900)','$(dig c 900)','en', now() + interval '7 days');")" "ok"
sql "select public.motion_consent_mail_slot_release(array['p:old'], null);" >/dev/null
clean

echo "== grants: the new functions are server-only =="
for fn in "public.motion_device_consent_request_capped('$(dig a 1)','$(dig b 1)','$(dig c 1)','en', now(), null, current_date)" \
          "public.motion_device_consent_mail_failed('$(dig a 1)','$(dig c 1)','$(dig b 1)', null, current_date)" \
          "public.motion_consent_ip_key('1.2.3', current_date, true)" \
          "public.motion_consent_slot_keys('$(dig b 1)','$(dig a 1)', null, current_date, false, 1, 1, 1, 1)"; do
  for role in anon authenticated; do
    out="$(sql "set role $role; select $fn;" 2>&1 | head -1)"
    case "$out" in
      *"permission denied"*) pass "$role cannot call ${fn%%(*}" ;;
      *) fail "$role cannot call ${fn%%(*}" "$out" ;;
    esac
  done
done
for role in anon authenticated; do
  out="$(sql "set role $role; select count(*) from public.motion_consent_daily_salt;" 2>&1 | head -1)"
  case "$out" in
    *"permission denied"*) pass "$role cannot read the salt table" ;;
    *) fail "$role cannot read the salt table" "$out" ;;
  esac
done

echo "== 20 parallel requests of ONE device: one claim, nothing leaks =="
clean
res="$(seq 1 20 | xargs -P 20 -I{} bash -c 'call 1 1 "10.0.0" 5 5 20 500' | count)"
expect "one ok, nineteen too_soon" "$res" "ok=1 too_soon=19 "
expect "counters p,d,i,g are 1 each" \
  "$(sql "select string_agg(distinct count::text, ',') from public.motion_consent_mail_counters;")" "1"
expect "four counter rows" \
  "$(sql "select count(*) from public.motion_consent_mail_counters;")" "4"
expect "one pending row" \
  "$(sql "select count(*) from public.motion_device_consents where status='pending';")" "1"

echo "== global ceiling 10, 60 parallel requests (distinct device, parent, IP) =="
clean
res="$(seq 1 60 | xargs -P 30 -I{} bash -c 'call {} {} "10.1.{}" 5 5 20 10' | count)"
expect "exactly 10 ok, 50 limit" "$res" "limit=50 ok=10 "
expect "global counter is 10" \
  "$(sql "select count from public.motion_consent_mail_counters where counter_key='g:all';")" "10"
expect "only the 10 granted rows remain (refused claims rolled back)" \
  "$(sql "select count(*) from public.motion_device_consents;")" "10"

echo "== IP block ceiling 6, 25 parallel requests from one block =="
clean
res="$(seq 1 25 | xargs -P 25 -I{} bash -c 'call {} {} "192.0.2" 5 5 6 500' | count)"
expect "exactly 6 ok, 19 limit" "$res" "limit=19 ok=6 "
expect "global counter equals the granted six" \
  "$(sql "select count from public.motion_consent_mail_counters where counter_key='g:all';")" "6"
res="$(seq 100 104 | xargs -P 5 -I{} bash -c 'call {} {} "198.51.100" 5 5 6 500' | count)"
expect "another block is not affected" "$res" "ok=5 "

echo "== parent ceiling 5, 12 parallel requests for one parent address =="
clean
res="$(seq 1 12 | xargs -P 12 -I{} bash -c 'call {} 77 "" 5 5 20 500' | count)"
expect "exactly 5 ok, 7 limit" "$res" "limit=7 ok=5 "

echo "== mixed load: 240 parallel calls, no deadlock, no error =="
clean
out="$(seq 1 240 | xargs -P 40 -I{} bash -c 'call $(( {} % 37 )) $(( {} % 11 )) "10.2.$(( {} % 5 ))" 5 5 20 60 2>&1' | count)"
case "$out" in
  *ERROR*|*deadlock*) fail "mixed load" "$out" ;;
  *) pass "mixed load answers only ok/limit/too_soon: $out" ;;
esac
expect "global counter never above its ceiling" \
  "$(sql "select (count <= 60)::text from public.motion_consent_mail_counters where counter_key='g:all';")" "true"

echo "== mail failure: claim dropped, all slots back on the reserved day =="
clean
call 5 5 "172.16.0" 5 5 20 500 >/dev/null
sql "select public.motion_device_consent_mail_failed('$(dig a 5)','$(dig c 5)','$(dig b 5)','172.16.0', (now() at time zone 'utc')::date);" >/dev/null
expect "all counters back to zero" \
  "$(sql "select string_agg(distinct count::text, ',') from public.motion_consent_mail_counters;")" "0"
expect "row expired, link digest gone" \
  "$(sql "select status || ':' || coalesce(link_digest,'null') from public.motion_device_consents;")" "expired:null"
expect "the device can start over at once" \
  "$(call 5 5 "172.16.0" 5 5 20 500)" "ok"

echo "== nothing identifying is stored; salt and counters leave after two days =="
clean
call 6 6 "203.0.113" 5 5 20 500 >/dev/null
keys="$(sql "select string_agg(counter_key, ' ') from public.motion_consent_mail_counters;")"
case "$keys" in
  *203.0.113*) fail "no IP block in clear in counters" "$keys" ;;
  *) pass "no IP block in clear in counters" ;;
esac
expect "IP counter key is 'i:' + 64 hex" \
  "$(sql "select count(*) from public.motion_consent_mail_counters where counter_key ~ '^i:[0-9a-f]{64}\$';")" "1"
expect "one random 16 byte salt for today" \
  "$(sql "select count(*) || ':' || max(length(salt)) from public.motion_consent_daily_salt where day=(now() at time zone 'utc')::date;")" "1:16"
expect "the salt itself is never the block" \
  "$(sql "select (encode(salt,'escape') like '%203.0.113%')::text from public.motion_consent_daily_salt;")" "false"
sql "update public.motion_consent_daily_salt set day = day - 3;
     update public.motion_consent_mail_counters set day = day - 3;" >/dev/null
sql "select public.motion_purge_unconsented_accounts();" >/dev/null
expect "purge removes salt and counters older than two days" \
  "$(sql "select (select count(*) from public.motion_consent_daily_salt) || ':' || (select count(*) from public.motion_consent_mail_counters);")" "0:0"
clean
call 7 7 "203.0.113" 5 5 20 500 >/dev/null
sql "update public.motion_consent_daily_salt set day = day - 5;
     update public.motion_consent_mail_counters set day = day - 5;" >/dev/null
call 8 8 "203.0.113" 5 5 20 500 >/dev/null
expect "the first request of a day also drops old salts and counters" \
  "$(sql "select count(*) from public.motion_consent_daily_salt where day < (now() at time zone 'utc')::date - 1;")" "0"

echo "== bad input =="
expect "no positive ceiling means limit" \
  "$(call 9 9 "" 0 5 20 500)" "limit"
out="$(call 10 10 "not-an-ip" 5 5 20 500 2>&1 | head -1)"
case "$out" in
  *invalid_ip_prefix*) pass "an IP block of the wrong shape is refused" ;;
  *) fail "an IP block of the wrong shape is refused" "$out" ;;
esac
expect "a refused call left no claim behind" \
  "$(sql "select count(*) from public.motion_device_consents where device_token_digest='$(dig a 10)';")" "0"

clean
echo
if [ "$FAILS" -eq 0 ]; then echo "ALL PASS"; else echo "$FAILS FAILED"; exit 1; fi
