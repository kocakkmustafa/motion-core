-- OST-133: the observation channel's database half. RLS and grants (no client
-- role reads or writes anything), the CHECK constraints (closed vocabulary, no
-- free text, own frames only), the atomic device + global ceilings, that no
-- install marker is stored, and the fixed 30-day retention. Run against a
-- disposable local Supabase only (psql -v ON_ERROR_STOP=1; everything rolls
-- back). Inside one transaction now() does not move, so ages are written to
-- received_at directly.
begin;

-- 1) Nothing is open to the client roles: tables (RLS on, no policy) and every
--    function. Only service_role may use them.
do $test$
declare
  t text;
  f oid;
  r text;
begin
  foreach t in array array[
    'public.motion_observations', 'public.motion_observation_counters'
  ] loop
    if not (select c.relrowsecurity from pg_class c where c.oid = t::regclass) then
      raise exception '% must have row level security enabled', t;
    end if;
    if exists (select 1 from pg_policy where polrelid = t::regclass) then
      raise exception '% must have no policy (server-only)', t;
    end if;
    foreach r in array array['anon', 'authenticated'] loop
      if has_table_privilege(r, t, 'select,insert,update,delete,truncate,references,trigger')
         or has_any_column_privilege(r, t, 'select,insert,update,references') then
        raise exception '% must not be reachable by %', t, r;
      end if;
    end loop;
    if not has_table_privilege('service_role', t, 'select,insert,delete') then
      raise exception 'service_role must reach %', t;
    end if;
  end loop;

  foreach r in array array['anon', 'authenticated'] loop
    if has_sequence_privilege(
         r, 'public.motion_observations_id_seq', 'usage,select,update') then
      raise exception '% must not reach the observations id sequence', r;
    end if;
  end loop;

  for f in
    select p.oid from pg_proc p
    where p.oid in (
      'public.motion_observation_frames_ok(jsonb)'::regprocedure,
      'public.motion_observation_record(text, date, integer, integer, integer, text, text, text, text, text, jsonb)'::regprocedure,
      'public.motion_purge_old_observations()'::regprocedure,
      'public.motion_schedule_observation_purge()'::regprocedure
    )
  loop
    foreach r in array array['anon', 'authenticated'] loop
      if has_function_privilege(r, f, 'execute') then
        raise exception '% must not execute %', r, f::regprocedure;
      end if;
    end loop;
    if not has_function_privilege('service_role', f, 'execute') then
      raise exception 'service_role must execute %', f::regprocedure;
    end if;
  end loop;
end;
$test$;

-- 1a) The row has exactly the published columns (O2-097: the same list is in
--     supabase/functions/_shared/motion_observation_fields.v1.json).
do $test$
declare
  found text[];
begin
  select array_agg(attname::text order by attname::text collate "C") into found
    from pg_attribute
    where attrelid = 'public.motion_observations'::regclass
      and attnum > 0 and not attisdropped;
  if found is distinct from array[
    'app_id', 'app_version', 'counter_name', 'error_class', 'frames', 'id',
    'kind', 'platform', 'received_at'
  ] then
    raise exception 'motion_observations has other columns than published: %', found;
  end if;
end;
$test$;

-- 1b) The client roles really are refused, also across users: a stored row is
--     not readable by a signed-in account, and neither role can write.
do $test$
declare
  r text;
  denied boolean;
begin
  insert into public.motion_observations
    (app_id, app_version, platform, kind, counter_name)
    values ('ostinato', '2.0.0', 'ios', 'counter', 'restore');
  foreach r in array array['anon', 'authenticated'] loop
    execute format('set local role %I', r);
    denied := false;
    begin
      perform 1 from public.motion_observations limit 1;
    exception when insufficient_privilege then
      denied := true;
    end;
    if not denied then
      raise exception '% must not read observations', r;
    end if;
    denied := false;
    begin
      insert into public.motion_observations
        (app_id, app_version, platform, kind, counter_name)
        values ('ostinato', '2.0.0', 'ios', 'counter', 'restore');
    exception when insufficient_privilege then
      denied := true;
    end;
    if not denied then
      raise exception '% must not insert observations', r;
    end if;
    denied := false;
    begin
      perform public.motion_observation_record(
        repeat('a', 32), (now() at time zone 'utc')::date, 5, 5, 5,
        '2.0.0', 'ios', 'counter', 'restore', null, null);
    exception when insufficient_privilege then
      denied := true;
    end;
    if not denied then
      raise exception '% must not call motion_observation_record', r;
    end if;
    reset role;
  end loop;
  delete from public.motion_observations;
end;
$test$;

-- 2) The CHECK constraints are the second gate: whatever the edge function
--    sends, the table refuses free text, other apps, mixed kinds and frames
--    that are not the application's own.
do $test$
declare
  bad record;
  refused boolean;
begin
  for bad in
    select * from (values
      ('other app', $s$insert into public.motion_observations (app_id, app_version, platform, kind, counter_name) values ('gravita', '2.0.0', 'ios', 'counter', 'restore')$s$),
      ('version with text', $s$insert into public.motion_observations (app_id, app_version, platform, kind, counter_name) values ('ostinato', '2.0 beta', 'ios', 'counter', 'restore')$s$),
      ('platform', $s$insert into public.motion_observations (app_id, app_version, platform, kind, counter_name) values ('ostinato', '2.0.0', 'web', 'counter', 'restore')$s$),
      ('kind', $s$insert into public.motion_observations (app_id, app_version, platform, kind, counter_name) values ('ostinato', '2.0.0', 'ios', 'note', 'restore')$s$),
      ('unknown counter', $s$insert into public.motion_observations (app_id, app_version, platform, kind, counter_name) values ('ostinato', '2.0.0', 'ios', 'counter', 'lesson_started')$s$),
      ('counter without a name', $s$insert into public.motion_observations (app_id, app_version, platform, kind) values ('ostinato', '2.0.0', 'ios', 'counter')$s$),
      ('counter with a class', $s$insert into public.motion_observations (app_id, app_version, platform, kind, counter_name, error_class) values ('ostinato', '2.0.0', 'ios', 'counter', 'restore', 'X')$s$),
      ('crash without frames', $s$insert into public.motion_observations (app_id, app_version, platform, kind, error_class) values ('ostinato', '2.0.0', 'ios', 'crash', 'StateError')$s$),
      ('crash with a counter name', $s$insert into public.motion_observations (app_id, app_version, platform, kind, error_class, frames, counter_name) values ('ostinato', '2.0.0', 'ios', 'crash', 'StateError', '[]', 'restore')$s$),
      ('class with free text', $s$insert into public.motion_observations (app_id, app_version, platform, kind, error_class, frames) values ('ostinato', '2.0.0', 'ios', 'crash', 'Bad thing happened', '[]')$s$),
      ('class too long', $s$insert into public.motion_observations (app_id, app_version, platform, kind, error_class, frames) values ('ostinato', '2.0.0', 'ios', 'crash', repeat('E', 81), '[]')$s$),
      ('frames not a list', $s$insert into public.motion_observations (app_id, app_version, platform, kind, error_class, frames) values ('ostinato', '2.0.0', 'ios', 'crash', 'E', '{"file":"x"}')$s$),
      ('a foreign frame', $s$insert into public.motion_observations (app_id, app_version, platform, kind, error_class, frames) values ('ostinato', '2.0.0', 'ios', 'crash', 'E', '[{"file":"package:flutter/x.dart","line":1,"fn":"f"}]')$s$),
      ('a free-text key in a frame', $s$insert into public.motion_observations (app_id, app_version, platform, kind, error_class, frames) values ('ostinato', '2.0.0', 'ios', 'crash', 'E', '[{"file":"package:ostinato/a.dart","line":1,"fn":"f","message":"hi"}]')$s$),
      ('a path-climbing frame file', $s$insert into public.motion_observations (app_id, app_version, platform, kind, error_class, frames) values ('ostinato', '2.0.0', 'ios', 'crash', 'E', '[{"file":"package:ostinato/../a.dart","line":1,"fn":"f"}]')$s$),
      ('a frame fn with free text', $s$insert into public.motion_observations (app_id, app_version, platform, kind, error_class, frames) values ('ostinato', '2.0.0', 'ios', 'crash', 'E', '[{"file":"package:ostinato/a.dart","line":1,"fn":"a; b"}]')$s$),
      ('a frame line as text', $s$insert into public.motion_observations (app_id, app_version, platform, kind, error_class, frames) values ('ostinato', '2.0.0', 'ios', 'crash', 'E', '[{"file":"package:ostinato/a.dart","line":"7","fn":"f"}]')$s$),
      ('twenty-one frames', $s$insert into public.motion_observations (app_id, app_version, platform, kind, error_class, frames) select 'ostinato', '2.0.0', 'ios', 'crash', 'E', jsonb_agg(jsonb_build_object('file', 'package:ostinato/a.dart', 'line', g, 'fn', 'f')) from generate_series(1, 21) g$s$)
    ) as v(label, stmt)
  loop
    refused := false;
    begin
      execute bad.stmt;
    exception when check_violation then
      refused := true;
    end;
    if not refused then
      raise exception 'the table accepted: %', bad.label;
    end if;
  end loop;

  -- The shapes that are meant to pass.
  insert into public.motion_observations
    (app_id, app_version, platform, kind, error_class, frames)
  values
    ('ostinato', '2.0.0+14', 'android', 'crash', 'StateError', '[]'),
    ('ostinato', '2.0.0-beta1', 'ios', 'crash', 'a.B_c1',
     '[{"file":"package:ostinato/audio/pitch.dart","line":120,"fn":"Pitch.run.<anonymous closure>"}]');
  insert into public.motion_observations
    (app_id, app_version, platform, kind, error_class, frames)
  select 'ostinato', '2.0.0', 'ios', 'crash', 'E',
    jsonb_agg(jsonb_build_object('file', 'package:ostinato/a.dart', 'line', g, 'fn', 'f'))
  from generate_series(1, 20) g;
  delete from public.motion_observations;
end;
$test$;

-- 3) The atomic call: device ceiling, global ceiling, nothing counted when
--    refused, no install marker stored anywhere.
do $test$
declare
  today date := (now() at time zone 'utc')::date;
  a text := repeat('a', 32);
  b text := repeat('b', 32);
  c text := repeat('c', 32);
  answer text;
  n integer;
  rejected boolean;
begin
  delete from public.motion_observations;
  delete from public.motion_observation_counters;

  -- Device ceiling 3: three get in, the fourth is refused and writes nothing.
  for i in 1..3 loop
    answer := public.motion_observation_record(
      a, today, 3, 100, 100, '2.0.0', 'ios', 'counter', 'first_lesson_done', null, null);
    if answer <> 'ok' then
      raise exception 'call % must be ok, got %', i, answer;
    end if;
  end loop;
  answer := public.motion_observation_record(
    a, today, 3, 100, 100, '2.0.0', 'ios', 'counter', 'restore', null, null);
  if answer <> 'limit' then
    raise exception 'the fourth call must hit the device ceiling, got %', answer;
  end if;
  select count(*) into n from public.motion_observations;
  if n <> 3 then
    raise exception 'a refused call wrote a row (% rows)', n;
  end if;
  select count into n from public.motion_observation_counters where counter_key = 'g:all';
  if n <> 3 then
    raise exception 'a refused call was counted globally (g:all = %)', n;
  end if;

  -- Another device is not affected by the first one's ceiling. A crash draws
  -- on its own global key (g:crash), not on g:all.
  answer := public.motion_observation_record(
    b, today, 3, 100, 100, '2.0.0', 'android', 'crash', null, 'StateError', '[]');
  if answer <> 'ok' then
    raise exception 'another device must still get in, got %', answer;
  end if;
  select count into n from public.motion_observation_counters where counter_key = 'g:all';
  if n <> 3 then
    raise exception 'a crash must not draw on g:all (g:all = %)', n;
  end if;

  -- Global counter ceiling 4 (3 so far): one more gets in, then everyone is
  -- refused and the refused device's counter is not left behind.
  answer := public.motion_observation_record(
    c, today, 3, 4, 100, '2.0.0', 'ios', 'counter', 'day7_return', null, null);
  if answer <> 'ok' then
    raise exception 'the fourth counter event must get in, got %', answer;
  end if;
  answer := public.motion_observation_record(
    repeat('d', 32), today, 3, 4, 100, '2.0.0', 'ios', 'counter', 'restore', null, null);
  if answer <> 'limit' then
    raise exception 'the fifth counter event must hit the global ceiling, got %', answer;
  end if;
  select count(*) into n from public.motion_observation_counters
    where counter_key like 'd:%';
  if n <> 3 then
    raise exception 'the refused device left a counter behind (% device counters)', n;
  end if;

  -- The crash ceiling runs out independently of the counter ceiling (OST-133
  -- review: a crash row is ~4.7 KB, so crashes get a lower global ceiling).
  -- g:all is full (4/4) and a crash still gets in; the crash ceiling is 2 (one
  -- crash so far), so one more gets in and the next is refused.
  answer := public.motion_observation_record(
    repeat('7', 32), today, 3, 4, 2, '2.0.0', 'ios', 'crash', null, 'StateError', '[]');
  if answer <> 'ok' then
    raise exception 'a crash must still get in while the counter ceiling is full, got %', answer;
  end if;
  answer := public.motion_observation_record(
    repeat('8', 32), today, 3, 4, 2, '2.0.0', 'ios', 'crash', null, 'StateError', '[]');
  if answer <> 'limit' then
    raise exception 'the third crash must hit the crash ceiling, got %', answer;
  end if;
  -- And the other way round: the crash ceiling is full (2/2) and a counter
  -- still gets in when its own ceiling (5) has room.
  answer := public.motion_observation_record(
    repeat('9', 32), today, 3, 5, 2, '2.0.0', 'ios', 'counter', 'restore', null, null);
  if answer <> 'ok' then
    raise exception 'a counter must still get in while the crash ceiling is full, got %', answer;
  end if;
  select count into n from public.motion_observation_counters where counter_key = 'g:crash';
  if n <> 2 then
    raise exception 'g:crash must stand at 2, got %', n;
  end if;
  select count into n from public.motion_observation_counters where counter_key = 'g:all';
  if n <> 5 then
    raise exception 'g:all must stand at 5, got %', n;
  end if;
  -- Devices a, b, c, 7, 9 took a slot; the refused crash device '8' left none.
  select count(*) into n from public.motion_observation_counters
    where counter_key like 'd:%';
  if n <> 5 then
    raise exception 'the refused crash device left a counter behind (% device counters)', n;
  end if;

  -- No positive ceiling: no slot (device, counter or crash ceiling).
  if public.motion_observation_record(
       repeat('e', 32), today, 0, 5, 5, '2.0.0', 'ios', 'counter', 'restore', null, null) <> 'limit'
     or public.motion_observation_record(
       repeat('e', 32), today, 5, null, 5, '2.0.0', 'ios', 'counter', 'restore', null, null) <> 'limit'
     or public.motion_observation_record(
       repeat('e', 32), today, 5, 5, null, '2.0.0', 'ios', 'counter', 'restore', null, null) <> 'limit'
     or public.motion_observation_record(
       repeat('e', 32), today, 5, 5, 0, '2.0.0', 'ios', 'crash', null, 'StateError', '[]') <> 'limit' then
    raise exception 'a missing or zero ceiling must mean limit';
  end if;

  -- Bad input is an error, not a quiet write.
  rejected := false;
  begin
    perform public.motion_observation_record(
      'not-a-marker', today, 5, 5, 5, '2.0.0', 'ios', 'counter', 'restore', null, null);
  exception when sqlstate '22023' then
    rejected := true;
  end;
  if not rejected then
    raise exception 'a malformed install marker must be refused';
  end if;
  rejected := false;
  begin
    perform public.motion_observation_record(
      a, today + 5, 5, 5, 5, '2.0.0', 'ios', 'counter', 'restore', null, null);
  exception when sqlstate '22023' then
    rejected := true;
  end;
  if not rejected then
    raise exception 'a day far from today must be refused';
  end if;
  -- Null arguments are refused up front, not by a later NOT NULL error.
  rejected := false;
  begin
    perform public.motion_observation_record(
      null, today, 5, 5, 5, '2.0.0', 'ios', 'counter', 'restore', null, null);
  exception when sqlstate '22023' then
    rejected := true;
  end;
  if not rejected then
    raise exception 'a null install marker must be refused with 22023';
  end if;
  rejected := false;
  begin
    perform public.motion_observation_record(
      a, null, 5, 5, 5, '2.0.0', 'ios', 'counter', 'restore', null, null);
  exception when sqlstate '22023' then
    rejected := true;
  end;
  if not rejected then
    raise exception 'a null day must be refused with 22023';
  end if;
  -- A value the table's CHECKs refuse rolls the whole call back (slots too).
  select count into n from public.motion_observation_counters where counter_key = 'g:all';
  rejected := false;
  begin
    perform public.motion_observation_record(
      repeat('f', 32), today, 5, 100, 100, '2.0.0', 'ios', 'counter', 'lesson_started', null, null);
  exception when check_violation then
    rejected := true;
  end;
  if not rejected then
    raise exception 'the CHECK constraints must refuse an unknown counter name';
  end if;
  if (select count from public.motion_observation_counters where counter_key = 'g:all') <> n then
    raise exception 'a refused row left its slots counted';
  end if;

  -- The install marker is never stored: not in a row, not in a counter key, and
  -- the device key is a salted digest (not the plain digest of the marker).
  if exists (
    select 1 from public.motion_observations o
    where o::text like '%' || a || '%' or o::text like '%' || b || '%'
  ) or exists (
    select 1 from public.motion_observation_counters k
    where k.counter_key like '%' || a || '%' or k.counter_key like '%' || b || '%'
  ) then
    raise exception 'an install marker was stored';
  end if;
  if exists (
    select 1 from public.motion_observation_counters k
    where k.counter_key = 'd:' || encode(sha256(convert_to(a, 'UTF8')), 'hex')
  ) then
    raise exception 'the device key must be salted, not a plain digest';
  end if;
  if exists (
    select 1 from public.motion_observation_counters
    where counter_key !~ '^(d:[0-9a-f]{64}|g:all|g:crash)$'
  ) then
    raise exception 'unexpected counter key shape';
  end if;

  delete from public.motion_observations;
  delete from public.motion_observation_counters;
end;
$test$;

-- 3b) The time is stored to the hour, and the first event of a UTC day also
--     applies the 30-day retention (the pg_cron job is not the only guard).
do $test$
declare
  today date := (now() at time zone 'utc')::date;
  stamped timestamptz;
begin
  delete from public.motion_observations;
  delete from public.motion_observation_counters;
  insert into public.motion_observations
    (received_at, app_id, app_version, platform, kind, counter_name)
  values
    (now() - interval '40 days', 'ostinato', '2.0.0', 'ios', 'counter', 'restore'),
    (now() - interval '1 day', 'ostinato', '2.0.0', 'ios', 'counter', 'restore');

  if public.motion_observation_record(
       repeat('1', 32), today, 5, 100, 100, '2.0.0', 'ios', 'counter', 'day7_return', null, null) <> 'ok' then
    raise exception 'the first event of the day must get in';
  end if;
  if exists (
    select 1 from public.motion_observations
    where received_at < now() - interval '30 days'
  ) then
    raise exception 'the first event of the day must remove observations older than 30 days';
  end if;
  if (select count(*) from public.motion_observations) <> 2 then
    raise exception 'the one-day-old row and the new row must stay';
  end if;
  select received_at into stamped from public.motion_observations
    where counter_name = 'day7_return';
  if stamped is distinct from date_trunc('hour', now()) then
    raise exception 'received_at must be stored to the hour, got %', stamped;
  end if;

  -- A later event of the same day does not purge again.
  insert into public.motion_observations
    (received_at, app_id, app_version, platform, kind, counter_name)
  values
    (now() - interval '41 days', 'ostinato', '2.0.0', 'ios', 'counter', 'restore');
  perform public.motion_observation_record(
    repeat('2', 32), today, 5, 100, 100, '2.0.0', 'ios', 'counter', 'restore', null, null);
  if not exists (
    select 1 from public.motion_observations
    where received_at < now() - interval '40 days'
  ) then
    raise exception 'only the first event of a day applies the retention';
  end if;
  delete from public.motion_observations;
  delete from public.motion_observation_counters;
end;
$test$;

-- 4) Retention: 30 days, strictly older, and the old day counters go too.
do $test$
declare
  removed integer;
  today date := (now() at time zone 'utc')::date;
begin
  delete from public.motion_observations;
  delete from public.motion_observation_counters;
  insert into public.motion_observations
    (received_at, app_id, app_version, platform, kind, counter_name)
  values
    (now() - interval '29 days 23 hours', 'ostinato', '2.0.0', 'ios', 'counter', 'restore'),
    (now() - interval '30 days', 'ostinato', '2.0.0', 'ios', 'counter', 'restore'),
    (now() - interval '30 days 1 second', 'ostinato', '2.0.0', 'ios', 'counter', 'restore'),
    (now() - interval '45 days', 'ostinato', '2.0.0', 'ios', 'counter', 'day7_return');
  insert into public.motion_observation_counters (counter_key, day, count)
  values ('g:all', today - 3, 9), ('g:all', today - 2, 9),
         ('g:all', today - 1, 9), ('g:all', today, 9);

  removed := public.motion_purge_old_observations();
  if removed <> 2 then
    raise exception 'the purge removed % rows, expected the two older than 30 days', removed;
  end if;
  if (select count(*) from public.motion_observations) <> 2 then
    raise exception 'rows of 29d23h and exactly 30d must stay';
  end if;
  if exists (
    select 1 from public.motion_observation_counters where day < today - 1
  ) or (select count(*) from public.motion_observation_counters) <> 2 then
    raise exception 'counters older than yesterday must go, yesterday and today stay';
  end if;
  -- Idempotent: a second call removes nothing.
  if public.motion_purge_old_observations() <> 0 then
    raise exception 'a second purge must remove nothing';
  end if;
  delete from public.motion_observations;
  delete from public.motion_observation_counters;
end;
$test$;

-- 5) The scheduler helper never fails: without pg_cron it only says so.
do $test$
declare
  answer text;
begin
  answer := public.motion_schedule_observation_purge();
  if answer not in ('pg_cron not installed', 'scheduled') then
    raise exception 'unexpected scheduler answer: %', answer;
  end if;
end;
$test$;

rollback;

-- MEASUREMENT ONLY (O2-103), never merged: how long the first write of a UTC
-- day takes, with and without an index on the counters' day. Rolled back.
begin;
do $measure$
declare
  today date := (now() at time zone 'utc')::date;
  s record;
  with_index boolean;
  t0 timestamptz;
  ms numeric[];
  later numeric[];
  i int;
  r record;
  plan text;
  call constant text := 'select public.motion_observation_record(''0123456789abcdef0123456789abcdef'','
    || '(now() at time zone ''utc'')::date,50,20000,1000,''1.2.3'',''ios'',''counter'',''restore'',null,null)';
  answer text;
  report text := '';
begin
  for s in
    -- name, counters per day, first and last day back, observations per day, last day of them
    select * from (values
      ('A 1000-people-a-day', 1000, 1, 2, 4000, 30),
      ('B every-ceiling-reached', 21000, 1, 2, 21000, 30),
      ('C seed-of-2026-12-13', 3334, 0, 29, 6667, 29)
    ) as v(name, per_day, first_day, last_day, obs_per_day, obs_last)
  loop
    delete from public.motion_observations;
    delete from public.motion_observation_counters;
    insert into public.motion_observation_counters
      select 'd:' || d || ':' || md5(n::text), today - d, 1
      from generate_series(s.first_day, s.last_day) d, generate_series(1, s.per_day) n;
    insert into public.motion_observations
      (received_at, app_id, app_version, platform, kind, counter_name)
      select date_trunc('hour', now() - d * interval '1 day' - interval '2 hours'),
             'ostinato', '1.2.3', 'ios', 'counter', 'restore'
      from generate_series(0, s.obs_last) d, generate_series(1, s.obs_per_day) n;
    foreach with_index in array array[false, true] loop
      if with_index then
        create index probe_counters_day on public.motion_observation_counters (day);
      end if;
      analyze public.motion_observations;
      analyze public.motion_observation_counters;
      ms := '{}';
      later := '{}';
      for i in 1..11 loop
        begin
          t0 := clock_timestamp();
          execute call into answer;
          ms := ms || (extract(epoch from clock_timestamp() - t0) * 1000)::numeric;
          if answer <> 'ok' then raise exception 'unexpected answer %', answer; end if;
          t0 := clock_timestamp();
          execute call into answer;
          later := later || (extract(epoch from clock_timestamp() - t0) * 1000)::numeric;
          raise exception 'probe_rollback';
        exception when raise_exception then
          if sqlerrm <> 'probe_rollback' then raise; end if;
        end;
      end loop;
      plan := '';
      for r in execute 'explain (costs off) delete from public.motion_observation_counters where day < (now() at time zone ''utc'')::date - 1' loop
        plan := plan || ' / ' || trim(r."QUERY PLAN");
      end loop;
      -- the first of the eleven warms the cache and is left out.
      report := report || E'\n' || format(
        'O2-103 %s index=%s counters=%s observations=%s first-write median=%s max=%s later-write median=%s ms | plan%s',
        s.name, with_index,
        (select count(*) from public.motion_observation_counters),
        (select count(*) from public.motion_observations),
        (select round(percentile_cont(0.5) within group (order by x)::numeric, 1) from unnest(ms[2:]) x),
        (select round(max(x), 1) from unnest(ms[2:]) x),
        (select round(percentile_cont(0.5) within group (order by x)::numeric, 1) from unnest(later[2:]) x),
        plan);
    end loop;
    drop index public.probe_counters_day;
  end loop;
  -- the local runner shows a file's output only when it fails: red on purpose.
  raise exception 'MEASUREMENT RESULT, not a test failure%', report;
end
$measure$;
rollback;
