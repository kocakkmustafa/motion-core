-- O2-090: the two clean-up jobs. motion_purge_old_request_counters (28 days)
-- and motion_purge_old_deletion_receipts (three years; its older rules are in
-- motion_deleted_receipts_retention.sql). Run against a disposable local
-- Supabase only (psql -v ON_ERROR_STOP=1; everything rolls back). Inside one
-- transaction now() does not move, so rows are aged by writing their times.
begin;

-- Only this file's rows count.
delete from public.motion_edge_rate_limits;
delete from public.motion_deleted_account_receipts;

create function pg_temp.new_user(p_id uuid) returns void language sql as $$
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password,
     raw_user_meta_data, created_at, updated_at)
  values
    (p_id, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'counter-' || p_id || '@motion.test', 'x', '{}'::jsonb,
     now(), now());
$$;

-- A made-up zone in which `now() - p_age` is not what it is in UTC, because
-- the clocks change in between. The current session is put into it.
create function pg_temp.enter_odd_zone(p_age interval) returns text
language plpgsql as $$
declare
  utc_limit timestamptz;
  zone text;
begin
  perform set_config('timezone', 'UTC', true);
  utc_limit := now() - p_age;
  for zone in
    select format('AAA0BBB,M%s.%s.%s/%s,M%s.1.0/0', m, w, d, h, (m + 5) % 12 + 1)
      from generate_series(1, 12) m, generate_series(1, 5) w,
           generate_series(0, 6) d, unnest(array[0, 24]) h
  loop
    perform set_config('timezone', zone, true);
    if now() - p_age <> utc_limit then
      return zone;
    end if;
  end loop;
  raise exception 'no zone found that moves the limit of %', p_age;
end;
$$;

-- 1) Empty tables: both jobs answer 0.
do $test$
begin
  if public.motion_purge_old_request_counters() <> 0
     or public.motion_purge_old_deletion_receipts() <> 0 then
    raise exception 'a job removed something from an empty table';
  end if;
end;
$test$;

-- 2) One second before the limit, on it, one second after it: in UTC and in a
--    zone where the clocks changed in between. A second run finds nothing.
do $test$
declare
  u uuid := 'a0900000-0000-4000-8000-000000000001';
  counter_limit timestamptz;
  receipt_limit timestamptz;
  odd boolean;
  answer integer;
  kept text;
begin
  perform pg_temp.new_user(u);
  perform set_config('timezone', 'UTC', true);
  counter_limit := now() - interval '28 days';
  receipt_limit := now() - interval '3 years';
  foreach odd in array array[false, true] loop
    delete from public.motion_edge_rate_limits;
    insert into public.motion_edge_rate_limits (user_id, endpoint, window_start)
    values (u, 'a-now', now()),
           (u, 'b-second-before', counter_limit + interval '1 second'),
           (u, 'c-on-the-limit', counter_limit),
           (u, 'd-second-after', counter_limit - interval '1 second'),
           (u, 'e-years', now() - interval '5 years');
    if odd then perform pg_temp.enter_odd_zone('28 days'); end if;
    answer := public.motion_purge_old_request_counters();
    select string_agg(left(endpoint, 1), '' order by endpoint) into kept
      from public.motion_edge_rate_limits;
    if answer <> 2 or kept is distinct from 'abc' then
      raise exception 'counters, zone %: answered %, kept %',
        current_setting('timezone'), answer, kept;
    end if;
    if public.motion_purge_old_request_counters() <> 0 then
      raise exception 'a second run removed counters';
    end if;

    delete from public.motion_deleted_account_receipts;
    insert into public.motion_deleted_account_receipts
      (user_id_digest, created_at)
    values (repeat('a', 64), now()),
           (repeat('b', 64), receipt_limit + interval '1 second'),
           (repeat('c', 64), receipt_limit),
           (repeat('d', 64), receipt_limit - interval '1 second'),
           (repeat('e', 64), receipt_limit - interval '5 years');
    if odd then perform pg_temp.enter_odd_zone('3 years'); end if;
    answer := public.motion_purge_old_deletion_receipts();
    select string_agg(left(user_id_digest, 1), '' order by user_id_digest)
      into kept from public.motion_deleted_account_receipts;
    if answer <> 2 or kept is distinct from 'abc' then
      raise exception 'receipts, zone %: answered %, kept %',
        current_setting('timezone'), answer, kept;
    end if;
    if public.motion_purge_old_deletion_receipts() <> 0 then
      raise exception 'a second run removed receipts';
    end if;
  end loop;
  perform set_config('timezone', 'UTC', true);
end;
$test$;

-- 3) What the jobs can never remove. Every kind of record exists and is years
--    old: purchase, trial, stated age, approval, withdrawal, refusal, the
--    anonymous trace of a decision. After both jobs every table of the
--    product and the accounts are, value by value, what they were, except
--    the old counters and receipts, and the last day of use (section 3b). A
--    new table is covered by itself.
create function pg_temp.picture() returns table (tab text, content text)
language plpgsql as $$
declare
  t text;
begin
  for t in
    select format('%I.%I', n.nspname, c.relname)
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p')
        and (n.nspname = 'public' or (n.nspname, c.relname) = ('auth', 'users'))
        and c.relname <> 'motion_account_app_days'
  loop
    tab := t;
    execute format('select coalesce(string_agg(x, E''\n'' order by x), '''')
      from (select (to_jsonb(s) - $1)::text as x from %s s) q', t)
      into content
      using case when t in ('public.motion_parental_consents',
          'public.motion_device_consents')
        then 'requests_today' else '' end;
    return next;
  end loop;
end;
$$;

create temp table before_run (tab text, content text);

do $test$
declare
  own uuid := 'a0900000-0000-4000-8000-000000000002';     -- old everything
  other uuid := 'a0900000-0000-4000-8000-000000000003';   -- in use today
  gone uuid := 'a0900000-0000-4000-8000-000000000004';
  no_answer uuid := 'a0900000-0000-4000-8000-000000000005';
  old timestamptz := now() - interval '9 years';
  answer integer;
  changed text;
begin
  perform pg_temp.new_user(u) from unnest(array[own, other, gone, no_answer]) u;
  insert into public.motion_entitlements
    (user_id, app_id, product_id, store, original_transaction_id, state,
     expires_at, verified_at)
  values (own, 'ostinato', 'motion_plus', 'apple', 'counter-purchase',
          'expired', old, old);
  insert into public.motion_trial_ledger
    (user_id, app_id, store, original_transaction_id, started_at)
  values (own, 'ostinato', 'apple', 'counter-trial', old);
  insert into public.motion_age_declarations
    (user_id, birth_year_month, country, policy_version, declared_at)
  values (own, '2012-01', 'TR', 'v1', old);
  insert into public.motion_parental_consents
    (user_id, status, locale, requested_at, expires_at, decided_at,
     requests_today, requests_day)
  values
    (own, 'approved', 'tr', old, old, old, 3, old::date),
    (gone, 'withdrawn', 'tr', old, old, old, 2, old::date),
    (no_answer, 'denied', 'tr', old, old, old, 1, current_date - 28),
    (other, 'approved', 'tr', now(), now(), now(), 4, current_date - 27);
  insert into public.motion_device_consents
    (device_token_digest, status, created_at, requested_at, expires_at,
     decided_at, requests_today, requests_day)
  values
    (repeat('a', 64), 'denied', now() - interval '28 days', old, old,
     now() - interval '22 days', 5, current_date - 28),
    (repeat('b', 64), 'approved', now() - interval '27 days', old, old,
     now(), 5, current_date - 27);
  insert into public.motion_consent_decisions (status, decided_on)
  values ('approved', old::date), ('withdrawn', old::date);
  delete from public.motion_edge_rate_limits;
  insert into public.motion_edge_rate_limits (user_id, endpoint, window_start, count)
  values (other, 'verify-purchase', now() - interval '27 days', 7);
  delete from public.motion_deleted_account_receipts;
  insert into public.motion_deleted_account_receipts (user_id_digest, created_at)
  values (repeat('f', 64), now() - interval '1 year');
  insert into before_run select * from pg_temp.picture();
  if (select count(*) from before_run where content <> '' and tab in
        ('auth.users', 'public.motion_entitlements',
         'public.motion_trial_ledger', 'public.motion_parental_consents',
         'public.motion_age_declarations',
         'public.motion_device_consents',
         'public.motion_consent_decisions')) <> 7 then
    raise exception 'the picture misses a record';
  end if;

  insert into public.motion_edge_rate_limits (user_id, endpoint, window_start)
  values (own, 'verify-purchase', old), (own, 'delete-account', old);
  insert into public.motion_deleted_account_receipts (user_id_digest, created_at)
  values (repeat('9', 64), old);
  answer := public.motion_purge_old_request_counters();
  if answer <> 6 then
    raise exception 'two old counters and four old requests, answered %', answer;
  end if;
  if public.motion_purge_old_deletion_receipts() <> 1 then
    raise exception 'one old receipt expected';
  end if;
  select string_agg(coalesce(a.tab, b.tab), ', ') into changed
    from before_run b full join pg_temp.picture() a on a.tab = b.tab
    where a.content is distinct from b.content;
  if changed is not null then
    raise exception 'the jobs changed or removed records in: %', changed;
  end if;
  -- The request counters: 0 from the 28th day after their day on.
  if (select string_agg(requests_today::text, ',' order by user_id)
        from public.motion_parental_consents
        where user_id in (own, other, gone, no_answer)) <> '0,4,0,0'
     or (select string_agg(requests_today::text, ',' order by device_token_digest)
           from public.motion_device_consents
           where device_token_digest in (repeat('a', 64), repeat('b', 64)))
        <> '0,5' then
    raise exception 'wrong request counters after the run';
  end if;
  if public.motion_purge_old_request_counters() <> 0 then
    raise exception 'a second run changed request counters';
  end if;
  -- The limiter starts again at one for an account whose counter went.
  if public.motion_edge_rate_slot(own, 'verify-purchase', 1, 600) <> 0
     or public.motion_edge_rate_slot(own, 'verify-purchase', 1, 600) < 1 then
    raise exception 'the limit does not work after the run';
  end if;
end;
$test$;

-- 3b) A counter is also a sign of use that keeps an account out of the lists
--     of unused accounts. When it goes, its day stays as the last day of use:
--     without a number, only where no app day of that day or later is there,
--     and never an earlier day over a later one.
do $test$
declare
  bought uuid := 'a0900000-0000-4000-8000-000000000006';
  known uuid := 'a0900000-0000-4000-8000-000000000007';
  later uuid := 'a0900000-0000-4000-8000-000000000008';
  only_counter uuid := 'a0900000-0000-4000-8000-000000000009';
  today date := (now() at time zone 'utc')::date;
  used_before bigint;
  days text;
begin
  perform pg_temp.new_user(u) from unnest(array[bought, known, later, only_counter]) u;
  update auth.users set created_at = now() - interval '2 years'
    where id in (bought, known, later, only_counter);
  delete from public.motion_edge_rate_limits;
  insert into public.motion_edge_rate_limits (user_id, endpoint, window_start)
  values (bought, 'verify-purchase', now() - interval '29 days'),
         (bought, 'offer-eligibility', now() - interval '50 days'),
         (known, 'check-membership', now() - interval '40 days'),
         (later, 'verify-purchase', now() - interval '60 days'),
         (later, 'offer-eligibility', now() - interval '65 days'),
         (only_counter, 'verify-purchase', now() - interval '40 days');
  insert into public.motion_account_app_days (user_id, app_id, last_day)
  values (bought, 'ostinato', today - 45), (known, 'ostinato', today - 40),
         (later, 'unknown', today - 70);
  select n into used_before from public.motion_idle_count() where class = 'i01';
  if public.motion_purge_old_request_counters() <> 6 then
    raise exception 'six old counters expected';
  end if;
  select string_agg(right(user_id::text, 1) || app_id || (today - last_day), ' '
      order by user_id, app_id) into days
    from public.motion_account_app_days
    where user_id in (bought, known, later, only_counter);
  if days is distinct from '6ostinato45 6unknown29 7ostinato40 8unknown60 9unknown40' then
    raise exception 'wrong last days of use: %', days;
  end if;
  if (select n from public.motion_idle_count() where class = 'i01')
     <> used_before then
    raise exception 'an account counts as unused because its counter went';
  end if;
end;
$test$;

-- 4) A run that is cut leaves everything as it was, and the next one does all.
create function pg_temp.cut() returns trigger language plpgsql as $$
begin
  raise exception 'cut' using errcode = 'P0099';
end;
$$;

set constraints all immediate;

do $test$
declare
  u uuid := 'a0900000-0000-4000-8000-000000000002';
begin
  delete from public.motion_edge_rate_limits;
  insert into public.motion_edge_rate_limits (user_id, endpoint, window_start)
  values (u, 'first', now() - interval '40 days'),
         (u, 'last', now() - interval '40 days');
  update public.motion_parental_consents set requests_today = 3 where user_id = u;
  delete from public.motion_deleted_account_receipts;
  insert into public.motion_deleted_account_receipts (user_id_digest, created_at)
  values (repeat('1', 64), now() - interval '4 years'),
         (repeat('2', 64), now() - interval '4 years');
  -- The counters are cut in their second half, after both rows were deleted.
  create trigger zz_cut before update on public.motion_parental_consents
    for each row execute function pg_temp.cut();
  create trigger zz_cut after delete on public.motion_deleted_account_receipts
    for each row when (old.user_id_digest = repeat('2', 64))
    execute function pg_temp.cut();
  begin
    perform public.motion_purge_old_request_counters();
    raise exception 'the counter run was not cut';
  exception when sqlstate 'P0099' then null;
  end;
  begin
    perform public.motion_purge_old_deletion_receipts();
    raise exception 'the receipt run was not cut';
  exception when sqlstate 'P0099' then null;
  end;
  if (select count(*) from public.motion_edge_rate_limits) <> 2
     or (select count(*) from public.motion_deleted_account_receipts) <> 2 then
    raise exception 'a run that was cut removed something';
  end if;
  drop trigger zz_cut on public.motion_parental_consents;
  drop trigger zz_cut on public.motion_deleted_account_receipts;
  if public.motion_purge_old_request_counters() <> 3
     or public.motion_purge_old_deletion_receipts() <> 2 then
    raise exception 'the run after a cut did not finish the work';
  end if;
end;
$test$;

-- The job never waits for a row that somebody else holds. One session cannot
-- show that, so the text is held here: three kinds of counter, one account row.
do $test$
begin
  if (select count(*) from regexp_matches(pg_get_functiondef(
        'public.motion_purge_old_request_counters()'::regprocedure),
        'for (update|key share)( of \w)? skip locked', 'g')) <> 4 then
    raise exception 'the counter job may wait for a locked row';
  end if;
end;
$test$;

-- 5) Rights: nobody but the owner, who is also the owner of the pg_cron job.
--    No function takes an argument that could make the time shorter.
do $test$
declare
  f text;
  r text;
begin
  foreach f in array array[
    'motion_purge_old_request_counters', 'motion_schedule_request_counter_purge',
    'motion_purge_old_deletion_receipts', 'motion_schedule_receipt_purge'] loop
    if (select count(*) from pg_proc where proname = f and pronargs = 0) <> 1
       or (select count(*) from pg_proc where proname = f) <> 1 then
      raise exception '% must exist once, without an argument', f;
    end if;
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if has_function_privilege(r, format('public.%I()', f), 'execute') then
        raise exception '% may run %', r, f;
      end if;
    end loop;
  end loop;
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    begin
      execute format('set local role %I', r);
      perform public.motion_purge_old_request_counters();
      raise exception '% ran the counter job', r;
    exception when insufficient_privilege then null;
    end;
    reset role;
  end loop;
end;
$test$;

-- 6) The schedule: nothing registers it by itself, and the helper registers
--    it switched off, once, however often it is called.
do $test$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    if public.motion_schedule_request_counter_purge()
         <> 'pg_cron not installed' then
      raise exception 'without pg_cron the helper must say so';
    end if;
    begin
      create extension pg_cron;
    exception when others then
      raise notice 'pg_cron cannot be created here (%); schedule not tried',
        sqlerrm;
      return;
    end;
  end if;
  if exists (select 1 from cron.job
               where command ~ 'motion_purge_old_request_counters') then
    raise exception 'the installation registered the counter job';
  end if;
  for i in 1..2 loop
    if public.motion_schedule_request_counter_purge()
         <> 'registered, switched off' then
      raise exception 'the helper did not say: registered, switched off';
    end if;
    if (select string_agg(concat_ws('|', jobname, schedule, command, active,
                                    username), E'\n')
          from cron.job where command ~ 'motion_purge_old_request_counters')
       is distinct from 'motion-purge-request-counters|47 3 * * *|'
         || 'select public.motion_purge_old_request_counters()|f|'
         || (select proowner::regrole::text from pg_proc
               where proname = 'motion_purge_old_request_counters') then
      raise exception 'call %: wrong schedule', i;
    end if;
  end loop;
end;
$test$;

rollback;
