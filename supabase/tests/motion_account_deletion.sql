-- OST-044: deleting a common account removes EVERY row keyed to it and leaves
-- exactly one receipt that holds only a digest. Also a schema guard: a table
-- that carries a `user_id` must cascade from auth.users, so a table added later
-- without ON DELETE CASCADE turns this test red instead of silently keeping a
-- deleted person's data. Run against a disposable local Supabase only
-- (psql -v ON_ERROR_STOP=1; everything rolls back).
begin;

-- Guard 1: every public.motion_* table with a user_id column has a foreign key
-- to auth.users that cascades on delete.
do $guard$
declare
  offender text;
begin
  select string_agg(c.relname, ', ' order by c.relname) into offender
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
  join pg_attribute a on a.attrelid = c.oid
    and a.attname = 'user_id' and not a.attisdropped
  where c.relkind in ('r', 'p')
    and c.relname like 'motion\_%'
    and not exists (
      select 1 from pg_constraint k
      where k.conrelid = c.oid
        and k.contype = 'f'
        and k.confrelid = 'auth.users'::regclass
        and k.confdeltype = 'c'
        and a.attnum = any (k.conkey)
    );
  if offender is not null then
    raise exception
      'table(s) with a user_id but no ON DELETE CASCADE to auth.users: %', offender;
  end if;

  -- Guard 2: no foreign key from the public schema to auth.users may be
  -- anything but CASCADE (NO ACTION would block the deletion, SET NULL would
  -- keep a row about a deleted person).
  select string_agg(c.relname || '.' || k.conname, ', ' order by c.relname) into offender
  from pg_constraint k
  join pg_class c on c.oid = k.conrelid
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
  where k.contype = 'f'
    and k.confrelid = 'auth.users'::regclass
    and k.confdeltype <> 'c';
  if offender is not null then
    raise exception 'foreign key to auth.users that does not cascade: %', offender;
  end if;
end
$guard$;

do $test$
declare
  gone uuid := 'aaaaaaaa-4400-4440-8440-aaaaaaaaaaaa';
  kept uuid := 'bbbbbbbb-4400-4440-8440-bbbbbbbbbbbb';
  gone_digest text := encode(sha256(convert_to(gone::text, 'UTF8')), 'hex');
  kept_digest text := encode(sha256(convert_to(kept::text, 'UTF8')), 'hex');
  uid uuid;
  t text;
  n bigint;
  tables text[] := array[
    'motion_profiles', 'motion_entitlements', 'motion_store_review_access',
    'motion_trial_ledger', 'motion_age_declarations',
    'motion_parental_consents', 'motion_edge_rate_limits',
    'motion_ostinato_progress',
    'motion_account_app_days', 'motion_account_holds',
    'motion_parent_mail_attempts', 'motion_cleanup_notices'
  ];
begin
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password,
     raw_user_meta_data, created_at, updated_at)
  values
    (gone, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'delete-gone@motion.test', 'x', '{}'::jsonb, now(), now()),
    (kept, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'delete-kept@motion.test', 'x', '{}'::jsonb, now(), now());

  -- One row per user-keyed table, for both accounts.
  foreach uid in array array[gone, kept] loop
    insert into public.motion_profiles (user_id) values (uid);
    insert into public.motion_entitlements
      (user_id, app_id, store, product_id, original_transaction_id, state,
       expires_at, verified_at)
    values
      (uid, 'ostinato', 'apple', 'plus', 'otx-' || uid::text, 'active',
       now() + interval '1 day', now());
    insert into public.motion_store_review_access (user_id, expires_at)
      values (uid, now() + interval '1 day');
    insert into public.motion_trial_ledger
      (user_id, store, app_id, original_transaction_id)
    values (uid, 'apple', 'ostinato', 'trial-' || uid::text);
    insert into public.motion_age_declarations
      (user_id, birth_year_month, country, policy_version)
    values (uid, '2010-05', 'TR', 'v1');
    insert into public.motion_parental_consents
      (user_id, status, parent_email_digest, expires_at)
    values (uid, 'pending', 'digest-' || uid::text, now() + interval '1 day');
    insert into public.motion_edge_rate_limits (user_id, endpoint)
      values (uid, 'delete-test');
    insert into public.motion_ostinato_progress
      (user_id, course_id, lesson_id, generation, deleted, version_tag, seq,
       device_id, written_at, format, payload_chars, payload)
    values (uid, 'gtr', 'gtr-s1-m01-01', 0, false, 'tag', 1, uid, now(), 2, 2, '{}');
    insert into public.motion_account_app_days (user_id, app_id)
      values (uid, 'ostinato');
    insert into public.motion_account_holds (user_id, reason)
      values (uid, 'support');
    insert into public.motion_parent_mail_attempts (user_id) values (uid);
    insert into public.motion_cleanup_notices (user_id) values (uid);
  end loop;

  foreach t in array tables loop
    execute format('select count(*) from public.%I where user_id = $1', t)
      into n using gone;
    if n <> 1 then
      raise exception 'seed: % must hold one row for the account to delete, has %', t, n;
    end if;
  end loop;

  -- The deletion the Edge Function performs (admin.deleteUser).
  delete from auth.users where id = gone;

  foreach t in array tables loop
    execute format('select count(*) from public.%I where user_id = $1', t)
      into n using gone;
    if n <> 0 then
      raise exception 'after deletion % still holds % row(s) of the deleted account', t, n;
    end if;
    -- The other account is untouched.
    execute format('select count(*) from public.%I where user_id = $1', t)
      into n using kept;
    if n <> 1 then
      raise exception 'deleting one account changed % for another account (% rows)', t, n;
    end if;
  end loop;

  -- Exactly one receipt, and it is a digest, never the identifier.
  select count(*) into n from public.motion_deleted_account_receipts
    where user_id_digest = gone_digest;
  if n <> 1 then
    raise exception 'the deleted account must leave exactly one receipt, has %', n;
  end if;
  select count(*) into n from public.motion_deleted_account_receipts
    where user_id_digest = kept_digest;
  if n <> 0 then
    raise exception 'a live account must have no receipt';
  end if;
  select count(*) into n from public.motion_deleted_account_receipts
    where user_id_digest in (gone::text, kept::text)
       or user_id_digest !~ '^[0-9a-f]{64}$';
  if n <> 0 then
    raise exception 'a receipt holds something other than a SHA-256 hex digest';
  end if;

  -- The receipt is what the apps and the stores read.
  if public.motion_marker_account_deleted('apple', gone::text) is not true then
    raise exception 'the deleted account must read as deleted';
  end if;
  if public.motion_marker_account_deleted('apple', kept::text) is not false then
    raise exception 'the live account must not read as deleted';
  end if;

  -- The receipt table keeps no identifying column.
  select count(*) into n from information_schema.columns
    where table_schema = 'public'
      and table_name = 'motion_deleted_account_receipts'
      and column_name not in ('user_id_digest', 'created_at');
  if n <> 0 then
    raise exception 'the receipt table gained a column besides the digest and its time';
  end if;
end
$test$;

rollback;
