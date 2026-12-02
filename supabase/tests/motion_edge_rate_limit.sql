-- OST-054: rules of motion_edge_rate_slot (per-user fixed-window rate limit of
-- the store verification endpoints). Run against a disposable local Supabase
-- only (same harness as the other files here: psql -v ON_ERROR_STOP=1;
-- everything rolls back). Inside one transaction now() does not move, so the
-- window is aged by rewriting window_start, as the other SQL tests do.
begin;

do $test$
declare
  u1 uuid := '88888888-8888-4888-8888-888888888888';
  u2 uuid := '99999999-9999-4999-8999-999999999999';
  answer integer;
  r public.motion_edge_rate_limits%rowtype;
begin
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password,
     raw_user_meta_data, created_at, updated_at)
  values
    (u1, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'rate-u1@motion.test', 'x', '{}'::jsonb, now(), now()),
    (u2, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'rate-u2@motion.test', 'x', '{}'::jsonb, now(), now());

  -- The first three calls (limit 3) are allowed: 0 means "go on".
  for i in 1..3 loop
    answer := public.motion_edge_rate_slot(u1, 'check-membership', 3, 600);
    if answer <> 0 then
      raise exception 'call % of 3 answered %', i, answer;
    end if;
  end loop;
  select * into r from public.motion_edge_rate_limits
    where user_id = u1 and endpoint = 'check-membership';
  if r.count <> 3 then
    raise exception 'three allowed calls left count %', r.count;
  end if;

  -- The fourth is refused with the seconds left (1..600); a refused call is
  -- not counted, so the row stays at the limit.
  answer := public.motion_edge_rate_slot(u1, 'check-membership', 3, 600);
  if answer < 1 or answer > 600 then
    raise exception 'the refused call answered %', answer;
  end if;
  answer := public.motion_edge_rate_slot(u1, 'check-membership', 3, 600);
  select * into r from public.motion_edge_rate_limits
    where user_id = u1 and endpoint = 'check-membership';
  if answer < 1 or answer > 600 or r.count <> 3 then
    raise exception 'a refused call changed the count or answered %: %',
      answer, r.count;
  end if;

  -- One row per (user, endpoint): another endpoint and another user are
  -- independent.
  if public.motion_edge_rate_slot(u1, 'verify-purchase', 3, 600) <> 0
     or public.motion_edge_rate_slot(u2, 'check-membership', 3, 600) <> 0 then
    raise exception 'another endpoint or user was limited by u1';
  end if;
  if (select count(*) from public.motion_edge_rate_limits
        where user_id in (u1, u2)) <> 3 then
    raise exception 'expected exactly three rows';
  end if;

  -- The seconds left count down with the window.
  update public.motion_edge_rate_limits
    set window_start = now() - interval '590 seconds'
    where user_id = u1 and endpoint = 'check-membership';
  answer := public.motion_edge_rate_slot(u1, 'check-membership', 3, 600);
  if answer < 9 or answer > 11 then
    raise exception 'about 10 seconds were left, answered %', answer;
  end if;

  -- An elapsed window starts again at one.
  update public.motion_edge_rate_limits
    set window_start = now() - interval '601 seconds'
    where user_id = u1 and endpoint = 'check-membership';
  answer := public.motion_edge_rate_slot(u1, 'check-membership', 3, 600);
  select * into r from public.motion_edge_rate_limits
    where user_id = u1 and endpoint = 'check-membership';
  if answer <> 0 or r.count <> 1 or r.window_start < now() - interval '1 second' then
    raise exception 'an elapsed window did not restart: % %', answer, to_jsonb(r);
  end if;

  -- The window edge, exactly: a window 599 s old has one second left and
  -- still refuses; a window exactly 600 s old has ended and starts again.
  update public.motion_edge_rate_limits
    set window_start = now() - interval '599 seconds', count = 3
    where user_id = u1 and endpoint = 'check-membership';
  answer := public.motion_edge_rate_slot(u1, 'check-membership', 3, 600);
  select * into r from public.motion_edge_rate_limits
    where user_id = u1 and endpoint = 'check-membership';
  if answer <> 1 or r.count <> 3 then
    raise exception 'a 599 s old window answered % (count %)', answer, r.count;
  end if;
  update public.motion_edge_rate_limits
    set window_start = now() - interval '600 seconds', count = 3
    where user_id = u1 and endpoint = 'check-membership';
  answer := public.motion_edge_rate_slot(u1, 'check-membership', 3, 600);
  select * into r from public.motion_edge_rate_limits
    where user_id = u1 and endpoint = 'check-membership';
  if answer <> 0 or r.count <> 1 or r.window_start <> now() then
    raise exception 'a 600 s old window did not restart: % %',
      answer, to_jsonb(r);
  end if;

  -- No positive limit: never allowed, and no row is created.
  if public.motion_edge_rate_slot(u2, 'new-endpoint', 0, 600) < 1
     or public.motion_edge_rate_slot(u2, 'new-endpoint', -1, 600) < 1
     or public.motion_edge_rate_slot(u2, 'new-endpoint', null, 600) < 1
     or exists (
       select 1 from public.motion_edge_rate_limits
         where user_id = u2 and endpoint = 'new-endpoint') then
    raise exception 'a call without a positive limit was allowed or counted';
  end if;

  -- A window that is not positive, a missing user and a bad endpoint name are
  -- refused with an error, never allowed.
  begin
    perform public.motion_edge_rate_slot(u2, 'new-endpoint', 3, 0);
    raise exception 'a zero window was accepted';
  exception when sqlstate '22023' then
    null;
  end;
  begin
    perform public.motion_edge_rate_slot(u2, 'new-endpoint', 3, null);
    raise exception 'a missing window was accepted';
  exception when sqlstate '22023' then
    null;
  end;
  begin
    perform public.motion_edge_rate_slot(null, 'new-endpoint', 3, 600);
    raise exception 'a missing user was accepted';
  exception when sqlstate '22023' then
    null;
  end;
  begin
    perform public.motion_edge_rate_slot(u2, '', 3, 600);
    raise exception 'an empty endpoint was accepted';
  exception when sqlstate '22023' then
    null;
  end;
  begin
    perform public.motion_edge_rate_slot(u2, repeat('x', 41), 3, 600);
    raise exception 'an over-long endpoint was accepted';
  exception when sqlstate '22023' then
    null;
  end;
  -- An id that is not an account fails the foreign key and leaves no row.
  begin
    perform public.motion_edge_rate_slot(gen_random_uuid(), 'new-endpoint', 3, 600);
    raise exception 'an unknown account was counted';
  exception when foreign_key_violation then
    null;
  end;

  -- The counter goes with the account.
  delete from auth.users where id = u1;
  if exists (select 1 from public.motion_edge_rate_limits where user_id = u1) then
    raise exception 'the counter rows outlived the account';
  end if;
end;
$test$;

-- Server only: neither client role may call the function or read the table,
-- and the table has row level security with no policy.
do $test$
begin
  if not (select relrowsecurity from pg_class
            where oid = 'public.motion_edge_rate_limits'::regclass) then
    raise exception 'row level security is off on motion_edge_rate_limits';
  end if;
  if exists (select 1 from pg_policies
               where schemaname = 'public'
                 and tablename = 'motion_edge_rate_limits') then
    raise exception 'motion_edge_rate_limits must have no policy';
  end if;
  set local role authenticated;
  begin
    perform public.motion_edge_rate_slot(gen_random_uuid(), 'x', 3, 600);
    raise exception 'authenticated called the slot function';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform 1 from public.motion_edge_rate_limits;
    raise exception 'authenticated read the counter table';
  exception when insufficient_privilege then
    null;
  end;
  reset role;
  set local role anon;
  begin
    perform public.motion_edge_rate_slot(gen_random_uuid(), 'x', 3, 600);
    raise exception 'anon called the slot function';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform 1 from public.motion_edge_rate_limits;
    raise exception 'anon read the counter table';
  exception when insufficient_privilege then
    null;
  end;
  reset role;
end;
$test$;

rollback;
