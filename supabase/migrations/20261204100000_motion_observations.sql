-- OST-133 (server half of OST-007): the observation channel. ADDITIVE ONLY:
-- two tables, four functions; nothing existing changes, so the frozen apps and
-- every earlier edge function are unaffected. Apply to live only from main, in
-- the OST-CORE-002 order, before the motion-observe edge function (that is an
-- H1 action; nothing here deploys itself). The 30-day purge is NOT scheduled
-- by this migration (see motion_schedule_observation_purge below).
--
-- What is stored (a closed vocabulary, no free text, nobody identified):
--   counter  one of four product counters;
--   crash    an error CLASS name and at most 20 of the application's OWN stack
--            frames (package:ostinato/...: file, line, function name).
-- No account id, no device id, no address, no message text is in the row: the
-- per-device ceiling uses a separate day counter keyed by a digest of the
-- install marker with the day's random salt (the OST-075 salt table), which is
-- deleted after two days. Rows are deleted 30 days after they arrive.
--
-- Not a legal opinion: whether collecting this is lawful is decided elsewhere
-- (consent and the under-13 gate sit in the app, which the server cannot
-- verify: the request carries no age or identity).

-- 1) Stack frames: the exact shape the edge function writes. Used by a CHECK
--    constraint (service_role is the only role that inserts).
create function public.motion_observation_frames_ok(p_frames jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when jsonb_typeof(p_frames) <> 'array' then false
    when jsonb_array_length(p_frames) > 20 then false
    else not exists (
      select 1 from jsonb_array_elements(p_frames) as e
      where case
        when jsonb_typeof(e) <> 'object' then true
        else not (
          (select array_agg(k order by k) from jsonb_object_keys(e) as k)
            = array['file', 'fn', 'line']
          and jsonb_typeof(e -> 'file') = 'string'
          and length(e ->> 'file') <= 120
          and (e ->> 'file') ~ '^package:ostinato/[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*\.dart$'
          and jsonb_typeof(e -> 'fn') = 'string'
          and (e ->> 'fn') ~ '^[A-Za-z0-9_.<>$ ]{1,80}$'
          and jsonb_typeof(e -> 'line') = 'number'
          and (e ->> 'line') ~ '^[0-9]{1,7}$'
        )
      end
    )
  end;
$$;

revoke all on function public.motion_observation_frames_ok(jsonb)
  from public, anon, authenticated;
grant execute on function public.motion_observation_frames_ok(jsonb)
  to service_role;

-- 2) The observations. Server-only: RLS on with no policy, every client role
--    revoked; only service_role (the edge function, the purge) touches it.
-- received_at is stored to the HOUR (never earlier than the true arrival, at
-- most an hour before it): retention does not need more, and a finer time
-- would let someone with platform logs match a row to a request.
create table public.motion_observations (
  id bigint generated always as identity primary key,
  received_at timestamptz not null default date_trunc('hour', now()),
  app_id text not null check (app_id = 'ostinato'),
  app_version text not null check (
    app_version ~ '^[0-9]{1,3}(\.[0-9]{1,3}){1,3}([+-][0-9A-Za-z.]{1,12})?$'
  ),
  platform text not null check (platform in ('ios', 'android')),
  kind text not null check (kind in ('counter', 'crash')),
  counter_name text check (
    counter_name in (
      'first_lesson_done', 'day7_return', 'subscription_started', 'restore'
    )
  ),
  error_class text check (error_class ~ '^[A-Za-z0-9_.]{1,80}$'),
  frames jsonb check (frames is null or public.motion_observation_frames_ok(frames)),
  constraint motion_observations_shape check (
    (kind = 'counter' and counter_name is not null
       and error_class is null and frames is null)
    or
    (kind = 'crash' and counter_name is null
       and error_class is not null and frames is not null)
  )
);

create index motion_observations_received_at_idx
  on public.motion_observations (received_at);

alter table public.motion_observations enable row level security;
revoke all on public.motion_observations from public, anon, authenticated;
revoke all on sequence public.motion_observations_id_seq
  from public, anon, authenticated;
grant select, insert, delete on public.motion_observations to service_role;

-- 3) Day counters of the ceilings: a digest key and a number, nothing else.
create table public.motion_observation_counters (
  counter_key text not null,
  day date not null,
  count integer not null check (count >= 0),
  primary key (counter_key, day)
);

alter table public.motion_observation_counters enable row level security;
revoke all on public.motion_observation_counters from public, anon, authenticated;
grant select, insert, update, delete on public.motion_observation_counters
  to service_role;

-- 4) One atomic call: take the device's slot and the global slot of the UTC
--    day, then write the row, in ONE transaction.
--  * 'ok'     both slots taken, row written.
--  * 'limit'  a ceiling is reached: nothing counted, nothing written.
-- Counters are taken in one fixed key order, so concurrent calls cannot
-- deadlock. The edge function validated the values first; the table's CHECK
-- constraints are the second gate (a violation raises and the whole call
-- rolls back). The device key is 'd:' + sha256(day salt || install marker):
-- the marker itself is never stored, and the salt (table
-- motion_consent_daily_salt, OST-075) goes after two days.
create function public.motion_observation_record(
  p_device_token text,
  p_day date,
  p_device_limit integer,
  p_global_limit integer,
  p_crash_limit integer,
  p_app_version text,
  p_platform text,
  p_kind text,
  p_counter_name text,
  p_error_class text,
  p_frames jsonb
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_salted text;
  v_device_key text;
  v_slot record;
  v_count integer;
  v_global integer;
  v_global_key text;
  v_global_limit integer;
begin
  if p_device_token is null or p_device_token !~ '^[0-9a-f]{32}$' then
    raise exception 'invalid_device_token' using errcode = '22023';
  end if;
  if p_day is null or abs(p_day - (now() at time zone 'utc')::date) > 1 then
    raise exception 'invalid_observation_day' using errcode = '22023';
  end if;
  -- No positive ceiling, no slot. A crash draws on its own global ceiling
  -- (key 'g:crash'), a counter on 'g:all'; the two run out independently.
  if p_device_limit is null or p_device_limit <= 0
     or p_global_limit is null or p_global_limit <= 0
     or p_crash_limit is null or p_crash_limit <= 0 then
    return 'limit';
  end if;
  if p_kind = 'crash' then
    v_global_key := 'g:crash';
    v_global_limit := p_crash_limit;
  else
    v_global_key := 'g:all';
    v_global_limit := p_global_limit;
  end if;
  -- 'i:' + digest; re-keyed here so the observation counters are their own space.
  v_salted := public.motion_consent_ip_key(p_device_token, p_day, true);
  v_device_key := 'd:' || substr(v_salted, 3);
  begin
    for v_slot in
      select * from (
        values (v_device_key, p_device_limit), (v_global_key, v_global_limit)
      ) as k(counter_key, slot_limit)
      order by 1
    loop
      insert into public.motion_observation_counters as c
        (counter_key, day, count)
      values (v_slot.counter_key, p_day, 1)
      on conflict (counter_key, day) do update set count = c.count + 1
        where c.count < v_slot.slot_limit
      returning c.count into v_count;
      if not found then
        raise exception 'motion_observation_limit' using errcode = 'P0014';
      end if;
      if v_slot.counter_key = v_global_key then
        v_global := v_count;
      end if;
    end loop;
    insert into public.motion_observations
      (app_id, app_version, platform, kind, counter_name, error_class, frames)
    values
      ('ostinato', p_app_version, p_platform, p_kind, p_counter_name,
       p_error_class, p_frames);
    -- The first event of a UTC day also applies the 30-day retention, so the
    -- limit does not depend on the pg_cron job alone (that job stays the
    -- schedule of record; this only keeps a busy table from outliving it).
    if v_global = 1 then
      perform public.motion_purge_old_observations();
    end if;
  exception when sqlstate 'P0014' then
    -- The block's changes (counters already taken) are rolled back.
    return 'limit';
  end;
  return 'ok';
end;
$$;

revoke all on function public.motion_observation_record(
  text, date, integer, integer, integer, text, text, text, text, text, jsonb
) from public, anon, authenticated;
grant execute on function public.motion_observation_record(
  text, date, integer, integer, integer, text, text, text, text, text, jsonb
) to service_role;

-- 5) Retention: observations are kept at most 30 days. The age is FIXED (the
--    function takes no argument, so no call can remove a younger row); a row
--    exactly 30 days old stays (the cut is strictly older). The day counters
--    of earlier days go with them. Returns the number of observations removed.
create function public.motion_purge_old_observations()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  delete from public.motion_observations
    where received_at < now() - interval '30 days';
  get diagnostics v_count = row_count;
  delete from public.motion_observation_counters
    where day < (now() at time zone 'utc')::date - 1;
  return v_count;
end;
$$;

revoke all on function public.motion_purge_old_observations()
  from public, anon, authenticated;
grant execute on function public.motion_purge_old_observations()
  to service_role;

-- 6) Registers the daily purge (03:41 UTC) with pg_cron. This migration does
--    NOT call it: automatic deletion on a live project starts only when an
--    operator enables pg_cron there and calls this function (a separate,
--    approved action: H1). Idempotent (fixed job name); without pg_cron it
--    changes nothing and says so. Same pattern as the deletion-receipt purge.
create function public.motion_schedule_observation_purge()
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    return 'pg_cron not installed';
  end if;
  perform cron.schedule(
    'motion-purge-old-observations',
    '41 3 * * *',
    'select public.motion_purge_old_observations()'
  );
  return 'scheduled';
end;
$$;

revoke all on function public.motion_schedule_observation_purge()
  from public, anon, authenticated;
grant execute on function public.motion_schedule_observation_purge()
  to service_role;
