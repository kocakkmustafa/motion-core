-- OST-166: the deletion receipt (digest of a deleted account's id) is kept at
-- most three years. Rules of motion_purge_old_deletion_receipts and of the
-- opt-in scheduler helper motion_schedule_receipt_purge. Run against a
-- disposable local Supabase only (same harness as the other files here:
-- psql -v ON_ERROR_STOP=1; everything rolls back). Inside one transaction
-- now() does not move, so receipts are aged by writing created_at directly.
begin;

-- The receipt has a deletion time, set by the database.
do $test$
declare
  col record;
begin
  select * into col from information_schema.columns
    where table_schema = 'public'
      and table_name = 'motion_deleted_account_receipts'
      and column_name = 'created_at';
  if not found then
    raise exception 'motion_deleted_account_receipts has no created_at';
  end if;
  if col.is_nullable <> 'NO' or col.data_type <> 'timestamp with time zone'
     or col.column_default is null or col.column_default !~* 'now' then
    raise exception 'created_at must be timestamptz not null default now(): %',
      to_jsonb(col);
  end if;
end;
$test$;

-- A real account deletion writes a receipt stamped with the deletion time;
-- re-applying a digest that is already there keeps the older time.
do $test$
declare
  u uuid := 'aaaaaaaa-1666-4666-8666-aaaaaaaaaaaa';
  d text := encode(sha256(convert_to(u::text, 'UTF8')), 'hex');
  old_digest text := repeat('b', 64);
  stamped timestamptz;
begin
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password,
     raw_user_meta_data, created_at, updated_at)
  values
    (u, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'receipt-u@motion.test', 'x', '{}'::jsonb, now(), now());
  delete from auth.users where id = u;
  select created_at into stamped from public.motion_deleted_account_receipts
    where user_id_digest = d;
  if stamped is distinct from now() then
    raise exception 'the receipt of a deleted account was stamped %, not now()',
      stamped;
  end if;

  insert into public.motion_deleted_account_receipts (user_id_digest, created_at)
    values (old_digest, now() - interval '2 years');
  perform public.motion_reapply_deleted_accounts(array[old_digest]);
  select created_at into stamped from public.motion_deleted_account_receipts
    where user_id_digest = old_digest;
  if stamped is distinct from now() - interval '2 years' then
    raise exception 're-applying a digest changed its time to %', stamped;
  end if;
end;
$test$;

-- The purge: three years minus a day stays, three years plus a day goes, and
-- the answer is the number of receipts removed.
do $test$
declare
  removed integer;
  expected integer;
begin
  delete from public.motion_deleted_account_receipts;
  insert into public.motion_deleted_account_receipts (user_id_digest, created_at)
  values
    (repeat('1', 64), now()),
    (repeat('2', 64), now() - interval '1 year'),
    (repeat('3', 64), now() - interval '3 years' + interval '1 day'),
    (repeat('4', 64), now() - interval '3 years'),
    (repeat('5', 64), now() - interval '3 years' - interval '1 day'),
    (repeat('6', 64), now() - interval '10 years');
  expected := 2;
  removed := public.motion_purge_old_deletion_receipts();
  if removed <> expected then
    raise exception 'the purge answered %, expected %', removed, expected;
  end if;
  if (select array_agg(left(user_id_digest, 1) order by user_id_digest)
        from public.motion_deleted_account_receipts) <> array['1','2','3','4'] then
    raise exception 'wrong receipts kept: %',
      (select array_agg(left(user_id_digest, 1) order by user_id_digest)
         from public.motion_deleted_account_receipts);
  end if;
  -- Exactly three years old stays (the cut is strictly older than three
  -- years); a second run removes nothing.
  if public.motion_purge_old_deletion_receipts() <> 0 then
    raise exception 'a second purge removed receipts';
  end if;
end;
$test$;

-- The window cannot be narrowed: there is no way to hand the function a
-- shorter age, so a wrong call can never remove live receipts early.
do $test$
begin
  begin
    perform public.motion_purge_old_deletion_receipts(interval '2 years 364 days');
    raise exception 'the purge accepted an age argument';
  exception when undefined_function then
    null;
  end;
  begin
    perform public.motion_purge_old_deletion_receipts(interval '1 day');
    raise exception 'the purge accepted a one day age';
  exception when undefined_function then
    null;
  end;
end;
$test$;

-- Server only: neither client role may call the purge, the scheduler helper
-- or read the table; service_role may call both functions.
do $test$
begin
  set local role authenticated;
  begin
    perform public.motion_purge_old_deletion_receipts();
    raise exception 'authenticated called the purge';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.motion_schedule_receipt_purge();
    raise exception 'authenticated called the scheduler helper';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform 1 from public.motion_deleted_account_receipts;
    raise exception 'authenticated read the receipts';
  exception when insufficient_privilege then
    null;
  end;
  reset role;
  set local role anon;
  begin
    perform public.motion_purge_old_deletion_receipts();
    raise exception 'anon called the purge';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.motion_schedule_receipt_purge();
    raise exception 'anon called the scheduler helper';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform 1 from public.motion_deleted_account_receipts;
    raise exception 'anon read the receipts';
  exception when insufficient_privilege then
    null;
  end;
  reset role;
  set local role service_role;
  perform public.motion_purge_old_deletion_receipts();
  reset role;
end;
$test$;

-- The check the apps call is unchanged: a digest present answers true for the
-- client roles, an unknown id answers false, and age does not matter to it.
do $test$
declare
  known uuid := 'cccccccc-1666-4666-8666-cccccccccccc';
begin
  insert into public.motion_deleted_account_receipts (user_id_digest, created_at)
    values (encode(sha256(convert_to(known::text, 'UTF8')), 'hex'),
            now() - interval '2 years');
  set local role anon;
  if not public.motion_was_account_deleted(known) then
    raise exception 'a stored receipt did not answer true';
  end if;
  if public.motion_was_account_deleted(gen_random_uuid()) then
    raise exception 'an unknown id answered true';
  end if;
  reset role;
end;
$test$;

-- Scheduling is opt-in and idempotent. The migration itself schedules
-- nothing; the helper does, once pg_cron is installed. Without pg_cron it
-- answers 'pg_cron not installed' and changes nothing. With it (when the
-- local database lets this test create it) one job exists after any number of
-- calls.
do $test$
declare
  first_answer text;
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    first_answer := public.motion_schedule_receipt_purge();
    if first_answer <> 'pg_cron not installed' then
      raise exception 'without pg_cron the helper answered %', first_answer;
    end if;
    begin
      create extension pg_cron;
    exception when others then
      raise notice 'pg_cron cannot be created here (%); scheduling not exercised',
        sqlerrm;
      return;
    end;
  end if;
  if public.motion_schedule_receipt_purge() <> 'scheduled'
     or public.motion_schedule_receipt_purge() <> 'scheduled' then
    raise exception 'the helper did not answer scheduled';
  end if;
  if (select count(*) from cron.job
        where jobname = 'motion-purge-deletion-receipts') <> 1 then
    raise exception 'expected exactly one purge job';
  end if;
  if (select schedule from cron.job
        where jobname = 'motion-purge-deletion-receipts') <> '17 3 * * *'
     or (select command from cron.job
           where jobname = 'motion-purge-deletion-receipts')
        !~ 'motion_purge_old_deletion_receipts\(\)' then
    raise exception 'the purge job is not the daily purge call';
  end if;
end;
$test$;

rollback;
