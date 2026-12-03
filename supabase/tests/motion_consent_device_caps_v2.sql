-- OST-188: the device consent request (request_device, v2 functions) shares the
-- 13+ path's global counter `g:<UTC day>` and address key `i:<hex>`.
-- Run against a disposable local Supabase only (same harness as the other
-- files here: psql -v ON_ERROR_STOP=1; everything rolls back). Fails (the v2
-- functions do not exist) on a database without migration 20261204120000.
begin;

do $test$
declare
  utc_day date := (now() at time zone 'utc')::date;
  gkey text := 'g:' || to_char((now() at time zone 'utc')::date, 'YYYY-MM-DD');
  akey text := 'i:' || repeat('ab', 32);
  akey2 text := 'i:' || repeat('cd', 32);
  outcome text;
  n integer;
  v_state text;
  bad text;
  fn text;
  role_name text;
  expiry timestamptz := now() + interval '7 days';
  -- Digests below: 63 repeated hex letters + one hex digit, distinct per call.
begin
  delete from public.motion_consent_mail_counters;
  delete from public.motion_device_consents;

  -- (a) ONE global counter for both paths. Ceiling 5: the 13+ path takes the
  -- slot with its own function (three times), the device path twice, the
  -- sixth caller (device) is refused and the counter stays at five.
  for n in 1..3 loop
    if not public.motion_consent_mail_slot(array[gkey], 5, utc_day) then
      raise exception '13+ slot % refused', n;
    end if;
  end loop;
  for n in 1..2 loop
    outcome := public.motion_device_consent_request_capped_v2(
      repeat('a', 63) || n, repeat('b', 63) || n, repeat('c', 63) || n, 'en',
      expiry, null, gkey, utc_day, 5, 5, 20, 5);
    if outcome <> 'ok' then
      raise exception 'device request % answered %', n, outcome;
    end if;
  end loop;
  outcome := public.motion_device_consent_request_capped_v2(
    repeat('a', 63) || '3', repeat('b', 63) || '3', repeat('c', 63) || '3',
    'en', expiry, null, gkey, utc_day, 5, 5, 20, 5);
  if outcome <> 'limit' then
    raise exception 'sixth caller answered % (want limit)', outcome;
  end if;
  select count into n from public.motion_consent_mail_counters
    where counter_key = gkey and day = utc_day;
  if n <> 5 then
    raise exception 'shared global counter is % (want 5)', n;
  end if;
  -- (c) The refused request left no claim and counted on no other key.
  if exists (
    select 1 from public.motion_device_consents
    where device_token_digest = repeat('a', 63) || '3'
  ) then
    raise exception 'a refused request left a claim behind';
  end if;
  if exists (
    select 1 from public.motion_consent_mail_counters
    where counter_key in ('p:' || repeat('b', 63) || '3',
                          'd:' || repeat('a', 63) || '3')
  ) then
    raise exception 'a refused request counted on its parent / device key';
  end if;
  if exists (
    select 1 from public.motion_consent_mail_counters
    where counter_key = 'g:all'
  ) then
    raise exception 'v2 took the old device-only counter g:all';
  end if;

  -- (b) ONE address key for both paths. Ceiling 2: one 13+ slot, one device
  -- request, then the next device request on that key is refused.
  delete from public.motion_consent_mail_counters;
  delete from public.motion_device_consents;
  if not public.motion_consent_mail_slot(array[akey], 2, utc_day) then
    raise exception '13+ address slot refused';
  end if;
  outcome := public.motion_device_consent_request_capped_v2(
    repeat('a', 63) || '4', repeat('b', 63) || '4', repeat('c', 63) || '4',
    'en', expiry, akey, gkey, utc_day, 5, 5, 2, 300);
  if outcome <> 'ok' then
    raise exception 'device on the shared address key answered %', outcome;
  end if;
  outcome := public.motion_device_consent_request_capped_v2(
    repeat('a', 63) || '5', repeat('b', 63) || '5', repeat('c', 63) || '5',
    'en', expiry, akey, gkey, utc_day, 5, 5, 2, 300);
  if outcome <> 'limit' then
    raise exception 'address ceiling did not hold across paths: %', outcome;
  end if;
  select count into n from public.motion_consent_mail_counters
    where counter_key = akey and day = utc_day;
  if n <> 2 then
    raise exception 'shared address counter is % (want 2)', n;
  end if;
  -- Another address key is unaffected.
  outcome := public.motion_device_consent_request_capped_v2(
    repeat('a', 63) || '6', repeat('b', 63) || '6', repeat('c', 63) || '6',
    'en', expiry, akey2, gkey, utc_day, 5, 5, 2, 300);
  if outcome <> 'ok' then
    raise exception 'another address key was refused: %', outcome;
  end if;
  -- No address key: no i: counter, the other three still count.
  delete from public.motion_consent_mail_counters;
  delete from public.motion_device_consents;
  outcome := public.motion_device_consent_request_capped_v2(
    repeat('a', 63) || '7', repeat('b', 63) || '7', repeat('c', 63) || '7',
    'en', expiry, null, gkey, utc_day, 5, 5, 20, 300);
  select count(*) into n from public.motion_consent_mail_counters;
  if outcome <> 'ok' or n <> 3 or exists (
    select 1 from public.motion_consent_mail_counters
    where counter_key like 'i:%'
  ) then
    raise exception 'no address key: outcome %, % counter rows', outcome, n;
  end if;
  -- No positive ceiling, no slot.
  outcome := public.motion_device_consent_request_capped_v2(
    repeat('a', 63) || '8', repeat('b', 63) || '8', repeat('c', 63) || '8',
    'en', expiry, null, gkey, utc_day, 0, 5, 20, 300);
  if outcome <> 'limit' then
    raise exception 'zero ceiling answered %', outcome;
  end if;

  -- (d) mail_failed_v2 gives every slot back on the reserved day, drops the
  -- claim, and never goes below zero.
  delete from public.motion_consent_mail_counters;
  delete from public.motion_device_consents;
  outcome := public.motion_device_consent_request_capped_v2(
    repeat('a', 63) || '9', repeat('b', 63) || '9', repeat('c', 63) || '9',
    'en', expiry, akey, gkey, utc_day, 5, 5, 20, 300);
  if outcome <> 'ok' then
    raise exception 'setup request answered %', outcome;
  end if;
  perform public.motion_device_consent_mail_failed_v2(
    repeat('a', 63) || '9', repeat('c', 63) || '9', repeat('b', 63) || '9',
    akey, gkey, utc_day);
  if exists (
    select 1 from public.motion_consent_mail_counters where count <> 0
  ) or (select count(*) from public.motion_consent_mail_counters) <> 4 then
    raise exception 'mail_failed_v2 did not give all four slots back';
  end if;
  select status || ':' || coalesce(link_digest, 'null') into v_state
    from public.motion_device_consents
    where device_token_digest = repeat('a', 63) || '9';
  if v_state <> 'expired:null' then
    raise exception 'claim not dropped: %', v_state;
  end if;
  perform public.motion_device_consent_mail_failed_v2(
    repeat('a', 63) || '9', repeat('c', 63) || '9', repeat('b', 63) || '9',
    akey, gkey, utc_day);
  if exists (
    select 1 from public.motion_consent_mail_counters where count < 0
  ) then
    raise exception 'a second give-back went below zero';
  end if;
  -- The device can start over at once.
  outcome := public.motion_device_consent_request_capped_v2(
    repeat('a', 63) || '9', repeat('b', 63) || '9', repeat('c', 63) || '9',
    'en', expiry, akey, gkey, utc_day, 5, 5, 20, 300);
  if outcome <> 'ok' then
    raise exception 'restart after a failed mail answered %', outcome;
  end if;

  -- (e) Keys of the wrong shape: 22023, and nothing is claimed.
  for bad in
    select unnest(array[
      'g:2020-01-01',            -- another day's counter
      'g:all',                   -- the old device-only key
      'p:' || repeat('a', 64),   -- another family of key
      'g:' || to_char(utc_day, 'YYYY-MM-DD') || 'x'
    ])
  loop
    begin
      perform public.motion_device_consent_request_capped_v2(
        repeat('a', 63) || 'e', repeat('b', 63) || 'e', repeat('c', 63) || 'e',
        'en', expiry, null, bad, utc_day, 5, 5, 20, 300);
      raise exception 'global key % was accepted', bad;
    exception when sqlstate '22023' then
      null;
    end;
  end loop;
  for bad in
    select unnest(array[
      'i:' || repeat('A', 64),   -- upper case
      'i:' || repeat('a', 63),   -- short
      '203.0.113.9',             -- an address in clear
      'i:' || repeat('a', 64) || 'x',
      'g:' || to_char(utc_day, 'YYYY-MM-DD')
    ])
  loop
    begin
      perform public.motion_device_consent_request_capped_v2(
        repeat('a', 63) || 'e', repeat('b', 63) || 'e', repeat('c', 63) || 'e',
        'en', expiry, bad, gkey, utc_day, 5, 5, 20, 300);
      raise exception 'address key % was accepted', bad;
    exception when sqlstate '22023' then
      null;
    end;
  end loop;
  begin
    perform public.motion_device_consent_request_capped_v2(
      repeat('a', 63) || 'e', repeat('b', 63) || 'e', repeat('c', 63) || 'e',
      'en', expiry, null, 'g:' || to_char(utc_day + 5, 'YYYY-MM-DD'),
      utc_day + 5, 5, 5, 20, 300);
    raise exception 'a day far from today was accepted';
  exception when sqlstate '22023' then
    null;
  end;
  if exists (
    select 1 from public.motion_device_consents
    where device_token_digest = repeat('a', 63) || 'e'
  ) then
    raise exception 'a refused key left a claim behind';
  end if;

  -- (f) The OST-075 function (v1) still works unchanged and keeps its own keys.
  delete from public.motion_consent_mail_counters;
  delete from public.motion_device_consents;
  outcome := public.motion_device_consent_request_capped(
    repeat('a', 63) || 'f', repeat('b', 63) || 'f', repeat('c', 63) || 'f',
    'en', expiry, '203.0.113', utc_day, 5, 5, 20, 500);
  if outcome <> 'ok' or not exists (
    select 1 from public.motion_consent_mail_counters where counter_key = 'g:all'
  ) then
    raise exception 'v1 request_capped changed: %', outcome;
  end if;

  -- (g) Nothing identifying in the counters: only p:/d:/i: + 64 hex and
  -- g:<day> (v1's g:all excepted, from step f).
  delete from public.motion_consent_mail_counters where counter_key = 'g:all';
  outcome := public.motion_device_consent_request_capped_v2(
    repeat('a', 63) || '1', repeat('b', 63) || '1', repeat('c', 63) || '1',
    'en', expiry, akey, gkey, utc_day, 5, 5, 20, 300);
  if exists (
    select 1 from public.motion_consent_mail_counters
    where counter_key !~ '^[pdi]:[0-9a-f]{64}$'
      and counter_key !~ '^g:\d{4}-\d{2}-\d{2}$'
  ) then
    raise exception 'a counter key has an unexpected shape: %',
      (select string_agg(counter_key, ' ') from public.motion_consent_mail_counters);
  end if;

  -- (h) Retention: a v2 request deletes counters older than yesterday (every
  -- key family) and keeps yesterday's and today's.
  insert into public.motion_consent_mail_counters (counter_key, day, count)
  values ('p:' || repeat('1', 64), utc_day - 3, 1),
         ('d:' || repeat('2', 64), utc_day - 3, 1),
         ('g:' || to_char(utc_day - 3, 'YYYY-MM-DD'), utc_day - 3, 9),
         (akey2, utc_day - 3, 1),
         ('p:' || repeat('3', 64), utc_day - 1, 1);
  outcome := public.motion_device_consent_request_capped_v2(
    repeat('a', 63) || '2', repeat('b', 63) || '2', repeat('c', 63) || '2',
    'en', expiry, null, gkey, utc_day, 5, 5, 20, 300);
  if outcome <> 'ok' then
    raise exception 'retention setup request answered %', outcome;
  end if;
  if exists (
    select 1 from public.motion_consent_mail_counters
    where day < utc_day - 1
  ) then
    raise exception 'counters older than yesterday were not deleted';
  end if;
  if not exists (
    select 1 from public.motion_consent_mail_counters
    where counter_key = 'p:' || repeat('3', 64) and day = utc_day - 1
  ) then
    raise exception 'yesterday''s counter was deleted';
  end if;

  -- Server only: anon and authenticated cannot execute the v2 functions.
  foreach fn in array array[
    'public.motion_consent_slot_keys_v2(text, text, text, text, date, integer, integer, integer, integer)',
    'public.motion_device_consent_request_capped_v2(text, text, text, text, timestamptz, text, text, date, integer, integer, integer, integer)',
    'public.motion_device_consent_mail_failed_v2(text, text, text, text, text, date)'
  ] loop
    foreach role_name in array array['anon', 'authenticated'] loop
      if has_function_privilege(role_name, fn, 'execute') then
        raise exception '% can execute %', role_name, fn;
      end if;
    end loop;
  end loop;
  if not has_function_privilege('service_role',
    'public.motion_device_consent_request_capped_v2(text, text, text, text, timestamptz, text, text, date, integer, integer, integer, integer)',
    'execute') then
    raise exception 'service_role cannot execute request_capped_v2';
  end if;
end;
$test$;

rollback;
