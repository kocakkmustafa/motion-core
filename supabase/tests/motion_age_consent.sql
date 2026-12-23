-- Age declaration, parental consent restriction and retention helpers.
-- Run against a disposable local Supabase only (same harness as motion_rls.sql).
begin;

do $test$
declare
  teen uuid := '33333333-3333-3333-3333-333333333333';
  child uuid := '44444444-4444-4444-4444-444444444444';
  adult uuid := '55555555-5555-5555-5555-555555555555';
  ym_teen text := to_char(current_date - interval '14 years 2 months', 'YYYY-MM');
  ym_child text := to_char(current_date - interval '10 years', 'YYYY-MM');
  ym_adult text := to_char(current_date - interval '30 years', 'YYYY-MM');
  meta jsonb;
  band text;
  count_rows integer;
begin
  -- Sign-up metadata is captured once and stripped from Auth.
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password,
     raw_user_meta_data, created_at, updated_at)
  values
    (teen, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'teen@motion.test', 'x',
     jsonb_build_object('motion_age', jsonb_build_object(
       'birth_year_month', ym_teen, 'country', 'DE',
       'policy_version', '2026-10-21.1')),
     now(), now());
  select raw_user_meta_data into meta from auth.users where id = teen;
  if meta ? 'motion_age' then
    raise exception 'age metadata was not stripped';
  end if;
  if not exists (
    select 1 from public.motion_age_declarations
    where user_id = teen and birth_year_month = ym_teen and country = 'DE'
  ) then
    raise exception 'declaration was not captured';
  end if;

  -- GoTrue rewrites the user row after insert; a later write that carries
  -- the metadata again must neither keep it nor restate the age.
  update auth.users
    set raw_user_meta_data = raw_user_meta_data || jsonb_build_object(
      'motion_age', jsonb_build_object('birth_year_month', ym_adult,
        'country', 'US', 'policy_version', '2026-10-21.1'),
      'email_verified', true)
    where id = teen;
  select raw_user_meta_data into meta from auth.users where id = teen;
  if meta ? 'motion_age' or not (meta ? 'email_verified') then
    raise exception 'metadata rewrite was not stripped: %', meta;
  end if;
  if not exists (
    select 1 from public.motion_age_declarations
    where user_id = teen and birth_year_month = ym_teen and country = 'DE'
  ) then
    raise exception 'a metadata rewrite restated the declaration';
  end if;

  -- Under 13 cannot sign up.
  begin
    insert into auth.users
      (id, instance_id, aud, role, email, encrypted_password,
       raw_user_meta_data, created_at, updated_at)
    values
      (child, '00000000-0000-0000-0000-000000000000', 'authenticated',
       'authenticated', 'child@motion.test', 'x',
       jsonb_build_object('motion_age', jsonb_build_object(
         'birth_year_month', ym_child, 'country', 'US',
         'policy_version', '2026-10-21.1')),
       now(), now());
    raise exception 'under-13 sign-up was accepted';
  exception when sqlstate 'P0013' then
    null;
  end;

  if public.motion_age_band(ym_teen, 'DE', current_date)
       <> 'parental_consent_required'
    or public.motion_age_band(ym_teen, 'US', current_date) <> 'teen'
    or public.motion_age_band(ym_adult, null, current_date) <> 'adult'
  then
    raise exception 'band computation drifted';
  end if;
  if not public.motion_account_restricted(teen) then
    raise exception 'consent-pending teen is not restricted';
  end if;

  -- Restricted teen cannot write the shared profile.
  set local role authenticated;
  perform set_config('request.jwt.claims',
    json_build_object('sub', teen, 'role', 'authenticated')::text, true);
  begin
    insert into public.motion_profiles (user_id, display_name)
      values (teen, 'Teen');
    raise exception 'restricted profile write was accepted';
  exception when insufficient_privilege then
    null;
  end;
  -- The teen sees its own status, never the token digest.
  select count(*) into count_rows from public.motion_age_declarations;
  if count_rows <> 1 then
    raise exception 'own declaration read failed: %', count_rows;
  end if;
  begin
    perform token_digest from public.motion_parental_consents;
    raise exception 'token digest was readable';
  exception when insufficient_privilege then
    null;
  end;
  -- A declaration cannot be restated.
  begin
    perform public.motion_record_age_declaration(ym_adult, 'DE', 'v');
    raise exception 'second declaration was accepted';
  exception when unique_violation then
    null;
  end;
  reset role;

  -- Approval lifts the restriction.
  insert into public.motion_parental_consents
    (user_id, status, parent_email_digest, expires_at)
  values (teen, 'approved', repeat('a', 64), now() + interval '7 days');
  if public.motion_account_restricted(teen) then
    raise exception 'approved teen is still restricted';
  end if;
  set local role authenticated;
  perform set_config('request.jwt.claims',
    json_build_object('sub', teen, 'role', 'authenticated')::text, true);
  insert into public.motion_profiles (user_id, display_name)
    values (teen, 'Teen');
  reset role;

  -- Legacy account declares once through the RPC.
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password, created_at, updated_at)
  values
    (adult, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'adult@motion.test', 'x', now(), now());
  set local role authenticated;
  perform set_config('request.jwt.claims',
    json_build_object('sub', adult, 'role', 'authenticated')::text, true);
  band := public.motion_record_age_declaration(ym_adult, 'TR', '2026-10-21.1');
  if band <> 'adult' then
    raise exception 'legacy declaration band: %', band;
  end if;
  reset role;

  -- A signed-in caller reads only its own restriction (R4.2); the service
  -- role and callers without claims (SQL editor, pg_cron) read any account.
  set local role authenticated;
  perform set_config('request.jwt.claims',
    json_build_object('sub', adult, 'role', 'authenticated')::text, true);
  if public.motion_account_restricted(adult) then
    raise exception 'adult reads itself as restricted';
  end if;
  begin
    perform public.motion_account_restricted(teen);
    raise exception 'another account''s restriction was readable';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.motion_account_restricted(null);
    raise exception 'a null account was readable';
  exception when insufficient_privilege then
    null;
  end;
  reset role;
  perform set_config('request.jwt.claims',
    json_build_object('role', 'service_role')::text, true);
  if public.motion_account_restricted(teen) then
    raise exception 'service role reads an approved teen as restricted';
  end if;
  perform set_config('request.jwt.claims', '', true);
  if public.motion_account_restricted(teen) then
    raise exception 'owner session reads an approved teen as restricted';
  end if;

  -- The old purge name deletes no account any more (O2-054): an unapproved
  -- account past 30 days stays, closed. Deleting it is a separate tool:
  -- motion_unconsented_accounts.sql.
  update public.motion_parental_consents set status = 'pending'
    where user_id = teen;
  update public.motion_age_declarations
    set declared_at = now() - interval '31 days' where user_id = teen;
  if public.motion_purge_unconsented_accounts() <> 0 then
    raise exception 'unconsented purge count';
  end if;
  if not exists (select 1 from auth.users where id = teen)
     or public.motion_was_account_deleted(teen) then
    raise exception 'the old purge name deleted an account';
  end if;
  if not public.motion_account_restricted(teen) then
    raise exception 'an unapproved teen must stay restricted';
  end if;
  delete from auth.users where id = teen;
  if not public.motion_was_account_deleted(teen) then
    raise exception 'a deletion wrote no receipt';
  end if;
  if not exists (select 1 from auth.users where id = adult) then
    raise exception 'purge removed an adult';
  end if;

  -- Restore re-application: a resurrected deleted account is removed again.
  delete from public.motion_deleted_account_receipts;
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password, created_at, updated_at)
  values
    (teen, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'teen@motion.test', 'x', now(), now());
  if public.motion_reapply_deleted_accounts(array[
       encode(sha256(convert_to(teen::text, 'UTF8')), 'hex')
     ]) <> 1
  then
    raise exception 'reapply count';
  end if;
  if exists (select 1 from auth.users where id = teen)
    or not public.motion_was_account_deleted(teen)
  then
    raise exception 'reapply did not delete and re-record the account';
  end if;

  -- Clients cannot call the server-only helpers.
  set local role authenticated;
  begin
    perform public.motion_reapply_deleted_accounts(array['x']);
    raise exception 'client called reapply';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.motion_purge_unconsented_accounts();
    raise exception 'client called purge';
  exception when insufficient_privilege then
    null;
  end;
  reset role;
end;
$test$;

-- VELI-01 (ADR-008): under-13 device consent. Same harness, same transaction.
do $test$
declare
  child uuid := '66666666-6666-6666-6666-666666666666';
  child2 uuid := '77777777-7777-7777-7777-777777777777';
  ym_child text := to_char(current_date - interval '10 years', 'YYYY-MM');
  raw_ok text := repeat('a', 43);
  raw_pending text := repeat('b', 43);
  raw_old text := repeat('c', 43);
  raw_denied text := repeat('d', 43);
  meta jsonb;
  consent record;
  n integer;
  signup jsonb;
begin
  -- Server-only tables carry digests only: no raw token or address column.
  select count(*) into n from information_schema.columns
    where table_schema = 'public'
      and table_name in ('motion_device_consents', 'motion_consent_decisions')
      and column_name in ('device_token', 'raw_token', 'token', 'parent_email',
                          'email', 'user_id', 'child_name', 'birth_year_month');
  if n <> 0 then
    raise exception 'a raw token, address or child key column exists: %', n;
  end if;
  select count(*) into n from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    where c.relname = 'motion_device_consents' and a.attnum > 0
      and a.attname = 'device_token_digest' and a.atttypid = 'text'::regtype;
  if n <> 1 then raise exception 'device table is not keyed by a digest'; end if;
  -- No foreign key: the device row precedes any account.
  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.motion_device_consents'::regclass and contype = 'f'
  ) then
    raise exception 'device consents carry a foreign key';
  end if;

  insert into public.motion_device_consents
    (device_token_digest, status, parent_email_digest, link_digest,
     expires_at, decided_at)
  values
    (encode(sha256(convert_to(raw_ok, 'UTF8')), 'hex'), 'approved', null,
     repeat('1', 64), now() + interval '7 days', now()),
    (encode(sha256(convert_to(raw_pending, 'UTF8')), 'hex'), 'pending',
     repeat('9', 64), repeat('2', 64), now() + interval '7 days', null),
    (encode(sha256(convert_to(raw_old, 'UTF8')), 'hex'), 'approved', null,
     repeat('3', 64), now() + interval '7 days', now()),
    (encode(sha256(convert_to(raw_denied, 'UTF8')), 'hex'), 'denied', null,
     null, now() + interval '7 days', now());
  update public.motion_device_consents
    set created_at = now() - interval '31 days'
    where device_token_digest
          = encode(sha256(convert_to(raw_old, 'UTF8')), 'hex');

  -- Direct under-13 sign-up (no token, pending, expired, denied, wrong token)
  -- is refused and leaves nothing behind (P0013).
  foreach signup in array array[
    null::jsonb,
    jsonb_build_object('device_consent_token', raw_pending),
    jsonb_build_object('device_consent_token', raw_old),
    jsonb_build_object('device_consent_token', raw_denied),
    jsonb_build_object('device_consent_token', repeat('z', 43))
  ] loop
    begin
      insert into auth.users
        (id, instance_id, aud, role, email, encrypted_password,
         raw_user_meta_data, created_at, updated_at)
      values
        (child, '00000000-0000-0000-0000-000000000000', 'authenticated',
         'authenticated', 'child@motion.test', 'x',
         jsonb_build_object('motion_age', jsonb_build_object(
           'birth_year_month', ym_child, 'country', 'US',
           'policy_version', '2026-11-17.1') || coalesce(signup, '{}')),
         now(), now());
      raise exception 'under-13 sign-up without an approved token: %', signup;
    exception when sqlstate 'P0013' then
      null;
    end;
  end loop;
  if exists (select 1 from auth.users where id = child)
     or exists (select 1 from public.motion_age_declarations
                where user_id = child)
     or exists (select 1 from public.motion_parental_consents
                where user_id = child) then
    raise exception 'a refused sign-up left rows behind';
  end if;
  -- A refused attempt did not consume the pending approval either.
  select count(*) into n from public.motion_device_consents;
  if n <> 4 then raise exception 'refusals consumed device rows: %', n; end if;

  -- Approved token: the account is created, consent is written, the device
  -- row is gone, the metadata (token included) is stripped.
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password,
     raw_user_meta_data, created_at, updated_at)
  values
    (child, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'child@motion.test', 'x',
     jsonb_build_object('motion_age', jsonb_build_object(
       'birth_year_month', ym_child, 'country', 'US',
       'policy_version', '2026-11-17.1', 'device_consent_token', raw_ok)),
     now(), now());
  select raw_user_meta_data into meta from auth.users where id = child;
  if meta ? 'motion_age' or meta::text like '%' || raw_ok || '%' then
    raise exception 'age metadata or device token was not stripped: %', meta;
  end if;
  select * into consent from public.motion_parental_consents
    where user_id = child;
  if consent.status is distinct from 'approved'
     or consent.method is distinct from 'device_token_email'
     or consent.parent_email_digest is not null
     or consent.manage_digest is distinct from repeat('1', 64) then
    raise exception 'device consent was not carried over: %', consent;
  end if;
  if exists (
    select 1 from public.motion_device_consents
    where device_token_digest = encode(sha256(convert_to(raw_ok, 'UTF8')), 'hex')
  ) then
    raise exception 'token digest survived binding to the account';
  end if;
  if public.motion_account_restricted(child) then
    raise exception 'consented child is restricted';
  end if;
  if public.motion_age_band(ym_child, 'US', current_date) <> 'blocked' then
    raise exception 'band computation drifted';
  end if;

  -- A consumed token cannot create a second account.
  begin
    insert into auth.users
      (id, instance_id, aud, role, email, encrypted_password,
       raw_user_meta_data, created_at, updated_at)
    values
      (child2, '00000000-0000-0000-0000-000000000000', 'authenticated',
       'authenticated', 'child2@motion.test', 'x',
       jsonb_build_object('motion_age', jsonb_build_object(
         'birth_year_month', ym_child, 'country', 'US',
         'policy_version', '2026-11-17.1', 'device_consent_token', raw_ok)),
       now(), now());
    raise exception 'a consumed token was accepted twice';
  exception when sqlstate 'P0013' then
    null;
  end;

  -- Withdrawal closes account features again.
  update public.motion_parental_consents
    set status = 'withdrawn', decided_at = now() where user_id = child;
  if not public.motion_account_restricted(child) then
    raise exception 'withdrawn consent does not restrict the account';
  end if;
  -- The old purge name leaves a withdrawn account alone, also after 30 days.
  if public.motion_purge_unconsented_accounts() <> 0
     or not exists (select 1 from auth.users where id = child) then
    raise exception 'a fresh withdrawal was purged early';
  end if;
  update public.motion_parental_consents
    set decided_at = now() - interval '31 days' where user_id = child;
  if public.motion_purge_unconsented_accounts() <> 0 then
    raise exception 'withdrawn purge count';
  end if;
  if not exists (select 1 from auth.users where id = child) then
    raise exception 'the old purge name deleted a withdrawn account';
  end if;
  delete from auth.users where id = child;
  if exists (select 1 from auth.users where id = child)
     or exists (select 1 from public.motion_parental_consents
                where user_id = child)
     or not public.motion_was_account_deleted(child) then
    raise exception 'deleting a withdrawn account did not cascade with a receipt';
  end if;

  -- The 30 day clock removed the unclaimed old approval; the rest (still
  -- inside the window) stays: pending, denied.
  select count(*) into n from public.motion_device_consents;
  if n <> 2 then raise exception 'device retention purge: %', n; end if;
  if exists (
    select 1 from public.motion_device_consents
    where device_token_digest = encode(sha256(convert_to(raw_old, 'UTF8')), 'hex')
  ) then
    raise exception 'a 31 day old device row survived';
  end if;
  -- A refusal counts from the day it was given (O2-056), the rest from the
  -- request: only the refusal is left, and it goes 30 days later.
  update public.motion_device_consents set created_at = now() - interval '31 days',
    decided_at = case when status = 'denied' then now() - interval '29 days' end;
  perform public.motion_purge_unconsented_accounts();
  if (select string_agg(status, ' ') from public.motion_device_consents)
       is distinct from 'denied' then
    raise exception 'after 30 days only the later refusal may be left';
  end if;
  update public.motion_device_consents set decided_at = now() - interval '31 days';
  perform public.motion_purge_unconsented_accounts();
  select count(*) into n from public.motion_device_consents;
  if n <> 0 then raise exception 'pending/denied rows survived 30 days: %', n; end if;

  -- Clients cannot read or call the device machinery.
  set local role authenticated;
  begin
    perform 1 from public.motion_device_consents;
    raise exception 'device consents readable by a client';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform 1 from public.motion_consent_decisions;
    raise exception 'decisions readable by a client';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.motion_consume_device_consent(child, raw_ok);
    raise exception 'client called consume';
  exception when insufficient_privilege then
    null;
  end;
  reset role;
end;
$test$;

-- Deleting the Auth user removes the consent row and writes the receipt
-- (motion-delete-account only calls admin.deleteUser).
do $test$
declare
  child uuid := '88888888-8888-8888-8888-888888888888';
  ym_child text := to_char(current_date - interval '9 years', 'YYYY-MM');
  raw text := repeat('e', 43);
begin
  insert into public.motion_device_consents
    (device_token_digest, status, link_digest, expires_at)
  values (encode(sha256(convert_to(raw, 'UTF8')), 'hex'), 'approved',
          repeat('4', 64), now() + interval '7 days');
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password,
     raw_user_meta_data, created_at, updated_at)
  values
    (child, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'child3@motion.test', 'x',
     jsonb_build_object('motion_age', jsonb_build_object(
       'birth_year_month', ym_child, 'country', 'US',
       'policy_version', '2026-11-17.1', 'device_consent_token', raw)),
     now(), now());
  if not exists (select 1 from public.motion_parental_consents
                 where user_id = child) then
    raise exception 'consent row missing before delete';
  end if;
  delete from auth.users where id = child;
  if exists (select 1 from public.motion_parental_consents
             where user_id = child)
     or exists (select 1 from public.motion_age_declarations
                where user_id = child) then
    raise exception 'delete did not cascade consent and declaration';
  end if;
  if not public.motion_was_account_deleted(child) then
    raise exception 'delete wrote no receipt';
  end if;
end;
$test$;

-- VELI-01 review fixes: atomic mail counters, final withdrawal, state-guarded
-- request, anonymous trace week rounding.
do $test$
declare
  u uuid := '99999999-9999-9999-9999-999999999999';
  dig text := repeat('5', 64);
  n integer;
  r text;
  ok boolean;
  created timestamptz;
begin
  -- Counters: five slots, the sixth is refused; nothing is counted on refusal.
  for n in 1..5 loop
    if not public.motion_consent_mail_slot(array['p:x'], 5) then
      raise exception 'slot % refused', n;
    end if;
  end loop;
  if public.motion_consent_mail_slot(array['p:x'], 5) then
    raise exception 'sixth slot granted';
  end if;
  -- All or nothing across keys: 'p:x' is full, 'd:y' must stay untouched.
  if public.motion_consent_mail_slot(array['d:y', 'p:x'], 5) then
    raise exception 'a full key did not refuse the pair';
  end if;
  if exists (select 1 from public.motion_consent_mail_counters
             where counter_key = 'd:y') then
    raise exception 'a refused pair counted the free key';
  end if;
  if not public.motion_consent_mail_slot(array['d:y'], 5) then
    raise exception 'free key refused';
  end if;
  -- Old days are cleaned by the purge; today stays.
  insert into public.motion_consent_mail_counters (counter_key, day, count)
    values ('p:old', current_date - 2, 5), ('p:yesterday', current_date - 1, 5);
  perform public.motion_purge_unconsented_accounts();
  if exists (select 1 from public.motion_consent_mail_counters
             where counter_key = 'p:old')
     or not exists (select 1 from public.motion_consent_mail_counters
                    where counter_key = 'p:yesterday')
     or not exists (select 1 from public.motion_consent_mail_counters
                    where counter_key = 'p:x' and count = 5) then
    raise exception 'counter cleanup is wrong';
  end if;

  -- State-guarded request: never puts a decided row back to pending.
  r := public.motion_device_consent_request(
    repeat('6', 64), dig, repeat('7', 64), 'en', now() + interval '7 days');
  if r <> 'ok' then raise exception 'new request: %', r; end if;
  r := public.motion_device_consent_request(
    repeat('6', 64), dig, repeat('8', 64), 'en', now() + interval '7 days');
  if r <> 'too_soon' then raise exception 'immediate resend: %', r; end if;
  foreach r in array array['approved', 'denied', 'withdrawn'] loop
    update public.motion_device_consents
      set status = r, parent_email_digest = null,
          requested_at = now() - interval '1 hour'
      where device_token_digest = repeat('6', 64);
    if public.motion_device_consent_request(
         repeat('6', 64), dig, repeat('8', 64), 'en',
         now() + interval '7 days') <> r
       or (select status from public.motion_device_consents
           where device_token_digest = repeat('6', 64)) <> r then
      raise exception 'a % row was revived', r;
    end if;
  end loop;
  update public.motion_device_consents
    set status = 'expired', created_at = now() - interval '20 days'
    where device_token_digest = repeat('6', 64);
  if public.motion_device_consent_request(
       repeat('6', 64), dig, repeat('8', 64), 'en',
       now() + interval '7 days') <> 'ok' then
    raise exception 'expired row did not restart';
  end if;
  select created_at into created from public.motion_device_consents
    where device_token_digest = repeat('6', 64);
  if created < now() - interval '1 minute' then
    raise exception 'retention clock did not restart';
  end if;

  -- A withdrawn device row can never be consumed.
  insert into public.motion_device_consents
    (device_token_digest, status, link_digest, expires_at)
  values (encode(sha256(convert_to(repeat('w', 43), 'UTF8')), 'hex'),
          'withdrawn', repeat('a', 64), now() + interval '7 days');
  if public.motion_consume_device_consent(u, repeat('w', 43)) then
    raise exception 'a withdrawn device row was consumed';
  end if;

  -- Withdrawn account consent is final.
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password, created_at, updated_at)
  values (u, '00000000-0000-0000-0000-000000000000', 'authenticated',
          'authenticated', 'final@motion.test', 'x', now(), now());
  insert into public.motion_parental_consents
    (user_id, status, expires_at, decided_at)
  values (u, 'withdrawn', now(), now());
  update public.motion_parental_consents
    set decided_at = now() where user_id = u;
  foreach r in array array['pending', 'approved', 'expired', 'denied'] loop
    begin
      update public.motion_parental_consents set status = r where user_id = u;
      raise exception 'withdrawn went back to %', r;
    exception when check_violation then
      null;
    end;
  end loop;
  begin
    insert into public.motion_parental_consents
      (user_id, status, parent_email_digest, expires_at)
    values (u, 'pending', dig, now())
    on conflict (user_id) do update set status = 'pending';
    raise exception 'upsert revived a withdrawn consent';
  exception when check_violation then
    null;
  end;

  -- The anonymous trace is week rounded and carries no key.
  insert into public.motion_consent_decisions (status) values ('approved');
  if (select extract(isodow from decided_on) from public.motion_consent_decisions
      order by id limit 1) <> 1 then
    raise exception 'decided_on is not a week start';
  end if;

  -- Server only.
  set local role authenticated;
  begin
    perform public.motion_consent_mail_slot(array['x'], 5);
    raise exception 'client called the slot function';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.motion_device_consent_request(
      repeat('1', 64), dig, dig, 'en', now());
    raise exception 'client called the request function';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform 1 from public.motion_consent_mail_counters;
    raise exception 'counters readable by a client';
  exception when insufficient_privilege then
    null;
  end;
  reset role;
end;
$test$;

-- VELI-01 second review round.
do $test$
declare
  n integer;
begin
  -- No positive limit, no slot (not even the first insert); bad key lists fail.
  if public.motion_consent_mail_slot(array['lim0'], 0)
     or public.motion_consent_mail_slot(array['lim0'], -1)
     or public.motion_consent_mail_slot(array['lim0'], null) then
    raise exception 'a slot was granted without a positive limit';
  end if;
  if exists (select 1 from public.motion_consent_mail_counters
             where counter_key = 'lim0') then
    raise exception 'a refused limit still counted';
  end if;
  begin
    perform public.motion_consent_mail_slot(null, 5);
    raise exception 'null keys accepted';
  exception when sqlstate '22023' then
    null;
  end;
  begin
    perform public.motion_consent_mail_slot(array[]::text[], 5);
    raise exception 'empty keys accepted';
  exception when sqlstate '22023' then
    null;
  end;

  -- Release: atomic, today's row, never below zero.
  perform public.motion_consent_mail_slot(array['rel:a', 'rel:b'], 5);
  perform public.motion_consent_mail_slot_release(array['rel:a']);
  perform public.motion_consent_mail_slot_release(array['rel:a']);
  select count into n from public.motion_consent_mail_counters
    where counter_key = 'rel:a';
  if n <> 0 then raise exception 'release went below zero or failed: %', n; end if;
  select count into n from public.motion_consent_mail_counters
    where counter_key = 'rel:b';
  if n <> 1 then raise exception 'release touched another key: %', n; end if;
  if not exists (select 1 from public.motion_consent_mail_counters
                 where counter_key = 'rel:b'
                   and day = (now() at time zone 'utc')::date) then
    raise exception 'counter day is not the UTC date';
  end if;
  -- A released key can be reserved up to the limit again.
  for n in 1..5 loop
    if not public.motion_consent_mail_slot(array['rel:a'], 5) then
      raise exception 'slot % after release refused', n;
    end if;
  end loop;
  if public.motion_consent_mail_slot(array['rel:a'], 5) then
    raise exception 'limit exceeded after release';
  end if;

  -- An approval older than 30 days restarts like an expiry; a live one does not.
  insert into public.motion_device_consents
    (device_token_digest, status, link_digest, expires_at, decided_at)
  values (repeat('e', 64), 'approved', repeat('b', 64),
          now() + interval '7 days', now());
  if public.motion_device_consent_request(
       repeat('e', 64), repeat('c', 64), repeat('d', 64),
       'en', now() + interval '7 days') <> 'approved' then
    raise exception 'a live approval was restarted';
  end if;
  update public.motion_device_consents
    set created_at = now() - interval '31 days'
    where device_token_digest = repeat('e', 64);
  if public.motion_device_consent_request(
       repeat('e', 64), repeat('c', 64), repeat('d', 64),
       'en', now() + interval '7 days') <> 'ok' then
    raise exception 'a 31 day approval did not restart';
  end if;
  if (select status from public.motion_device_consents
      where device_token_digest = repeat('e', 64))
       <> 'pending'
     or (select created_at from public.motion_device_consents
         where device_token_digest = repeat('e', 64))
        < now() - interval '1 minute' then
    raise exception 'stale approval restart did not reset the clock';
  end if;

  -- Release is server only.
  set local role authenticated;
  begin
    perform public.motion_consent_mail_slot_release(array['rel:a']);
    raise exception 'client called release';
  exception when insufficient_privilege then
    null;
  end;
  reset role;
end;
$test$;

-- VELI-01 third round: claim before mail, day-aware release, unclaim.
do $test$
declare
  n integer;
  dig text := repeat('f', 64);
  ydy date := (now() at time zone 'utc')::date - 1;
begin
  -- The release hits the day that was reserved, not today.
  if not public.motion_consent_mail_slot(array['day:a'], 5, ydy) then
    raise exception 'slot on yesterday refused';
  end if;
  if not public.motion_consent_mail_slot(array['day:a'], 5) then
    raise exception 'slot today refused';
  end if;
  perform public.motion_consent_mail_slot_release(array['day:a'], ydy);
  select count into n from public.motion_consent_mail_counters
    where counter_key = 'day:a' and day = ydy;
  if n <> 0 then raise exception 'release missed the reserved day: %', n; end if;
  select count into n from public.motion_consent_mail_counters
    where counter_key = 'day:a' and day = (now() at time zone 'utc')::date;
  if n <> 1 then raise exception 'release touched today: %', n; end if;
  -- A far away day is refused.
  begin
    perform public.motion_consent_mail_slot(array['day:b'], 5, ydy - 5);
    raise exception 'a far day was accepted';
  exception when sqlstate '22023' then
    null;
  end;

  -- Claim, then unclaim when the mail cannot go out.
  if public.motion_device_consent_request(
       repeat('9', 64), dig, repeat('a9', 32), 'en',
       now() + interval '7 days') <> 'ok' then
    raise exception 'claim failed';
  end if;
  -- Another request's link must not be dropped by a stale unclaim.
  perform public.motion_device_consent_unclaim(repeat('9', 64), repeat('b9', 32));
  if (select status from public.motion_device_consents
      where device_token_digest = repeat('9', 64)) <> 'pending' then
    raise exception 'unclaim of a foreign link changed the row';
  end if;
  perform public.motion_device_consent_unclaim(repeat('9', 64), repeat('a9', 32));
  if (select status || coalesce(link_digest, '-') ||
             coalesce(parent_email_digest, '-')
      from public.motion_device_consents
      where device_token_digest = repeat('9', 64)) <> 'expired--' then
    raise exception 'unclaim did not drop the claim';
  end if;
  -- The device can start over at once.
  if public.motion_device_consent_request(
       repeat('9', 64), dig, repeat('c9', 32), 'en',
       now() + interval '7 days') <> 'ok' then
    raise exception 'restart after unclaim failed';
  end if;
  -- A decided row is never touched by an unclaim.
  update public.motion_device_consents
    set status = 'approved', link_digest = repeat('d9', 32)
    where device_token_digest = repeat('9', 64);
  perform public.motion_device_consent_unclaim(repeat('9', 64), repeat('d9', 32));
  if (select status from public.motion_device_consents
      where device_token_digest = repeat('9', 64)) <> 'approved' then
    raise exception 'unclaim changed a decided row';
  end if;

  set local role authenticated;
  begin
    perform public.motion_device_consent_unclaim(repeat('9', 64), repeat('d9', 32));
    raise exception 'client called unclaim';
  exception when insufficient_privilege then
    null;
  end;
  reset role;
end;
$test$;

-- O2-057: an age is judged by the table it was stated with. Existing accounts
-- (table '2026-10-21.1') and old app versions keep their result; statements
-- made with a newer or an unknown table get Denmark 15 and 18 for every
-- country the table does not name.
create function pg_temp.o57(n integer) returns uuid language sql as $$
  select ('0a570000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
do $test$
declare
  old_v constant text := '2026-10-21.1';
  new_v constant text := '2026-12-22.1';
  ym13 text := to_char(current_date - interval '13 years 2 months', 'YYYY-MM');
  ym14 text := to_char(current_date - interval '14 years 2 months', 'YYYY-MM');
  ym15 text := to_char(current_date - interval '15 years 2 months', 'YYYY-MM');
  ym17 text := to_char(current_date - interval '17 years 2 months', 'YYYY-MM');
  x record;
  got text;
  n integer := 0;
  before_ages text;
  before_paid text;
  before_users bigint;
begin
  -- Every country and age: the first table answers as before, the form
  -- without a version too, and the new one differs only for Denmark and the
  -- countries it does not name.
  for x in
    select c, public.motion_consent_age(c) as one,
      public.motion_consent_age(c, old_v) as old,
      public.motion_consent_age(c, new_v) as new,
      public.motion_consent_age(c, 'whatever') as other,
      public.motion_consent_age(c, null) as none
    from (select chr(a) || chr(b) as c from generate_series(65, 90) a,
        generate_series(65, 90) b union all select null union all select '') k
  loop
    if x.old is distinct from x.one or x.other is distinct from x.new
       or x.none is distinct from x.new then
      raise exception 'table by version: %', x;
    end if;
    if x.new is distinct from x.one then
      n := n + 1;
      if x.c = 'DK' and (x.one, x.new) = (13, 15) then continue; end if;
      if (x.one, x.new) is distinct from (16, 18) then
        raise exception 'unexpected change of an age: %', x;
      end if;
    end if;
  end loop;
  -- 676 codes, null and '': the 46 named countries keep their age but DK.
  if n <> 678 - 46 + 1 then
    raise exception 'countries with a new age: %', n;
  end if;
  if (select array_agg(public.motion_consent_age(c, new_v) order by i)
      from unnest(array['DK', 'NO', 'TR', 'ZZ', null, 'dk'])
        with ordinality k(c, i))
     is distinct from array[15, 13, 18, 18, 18, 15] then
    raise exception 'the accepted ages are not in the table';
  end if;

  -- Accounts from before the change, each with a paid membership.
  for x in select * from (values
    (1, ym13, 'DK', old_v, false), (2, ym17, 'ZZ', old_v, false),
    (3, ym17, 'TR', old_v, true),  (4, ym13, 'NO', old_v, false),
    -- the same people with the new table
    (11, ym13, 'DK', new_v, true), (12, ym17, 'ZZ', new_v, true),
    (13, ym17, 'TR', new_v, true), (14, ym13, 'NO', new_v, false),
    (15, ym15, 'DK', new_v, false), (16, ym14, 'DK', new_v, true)
  ) as v(id, ym, country, version, closed) loop
    insert into auth.users
      (id, instance_id, aud, role, email, encrypted_password,
       raw_user_meta_data, created_at, updated_at)
    values
      (pg_temp.o57(x.id), '00000000-0000-0000-0000-000000000000',
       'authenticated', 'authenticated', 'o2057-' || x.id || '@motion.test',
       'x', jsonb_build_object('motion_age', jsonb_build_object(
         'birth_year_month', x.ym, 'country', x.country,
         'policy_version', x.version)), now(), now());
    insert into public.motion_entitlements values (pg_temp.o57(x.id),
      'ostinato', 'apple', 'p', 'o57-' || x.id, 'active',
      now() + interval '30 days', now());
    if public.motion_account_restricted(pg_temp.o57(x.id)) <> x.closed then
      raise exception 'restriction of case %', x;
    end if;
    if (select class = '02' from public.motion_unconsented_classes(
          pg_temp.o57(x.id))) is not distinct from x.closed then
      raise exception 'class of case %', x;
    end if;
    -- Nobody has a parent's answer yet: needing one and being closed agree.
    if public.motion_account_needs_parent(pg_temp.o57(x.id)) <> x.closed then
      raise exception 'need of a parent of case %', x;
    end if;
  end loop;
  if public.motion_account_needs_parent(gen_random_uuid())
     or public.motion_account_needs_parent(null) then
    raise exception 'an account without a stated age needs a parent';
  end if;
  if has_function_privilege('anon',
       'public.motion_account_needs_parent(uuid)', 'execute')
     or has_function_privilege('authenticated',
       'public.motion_account_needs_parent(uuid)', 'execute')
     or not has_function_privilege('service_role',
       'public.motion_account_needs_parent(uuid)', 'execute') then
    raise exception 'who may ask whether an account needs a parent';
  end if;

  -- An account that never stated an age is not restricted by the server: old
  -- app versions keep their result. It states its age once and gets the band
  -- of the table its app shows.
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password, created_at,
     updated_at)
  select pg_temp.o57(i), '00000000-0000-0000-0000-000000000000',
    'authenticated', 'authenticated', 'o2057-' || i || '@motion.test', 'x',
    now(), now() from generate_series(21, 23) i;
  insert into public.motion_entitlements values (pg_temp.o57(22), 'ostinato',
    'apple', 'p', 'o57-22', 'active', now() + interval '30 days', now());
  if public.motion_account_restricted(pg_temp.o57(21)) then
    raise exception 'an undeclared account is restricted';
  end if;
  for x in select * from (values (21, old_v, 'teen', false),
    (22, new_v, 'parental_consent_required', true)) as v(id, version, band, closed)
  loop
    set local role authenticated;
    perform set_config('request.jwt.claims', json_build_object(
      'sub', pg_temp.o57(x.id), 'role', 'authenticated')::text, true);
    got := public.motion_record_age_declaration(ym14, 'DK', x.version);
    reset role;
    perform set_config('request.jwt.claims', '', true);
    if got <> x.band
       or public.motion_account_restricted(pg_temp.o57(x.id)) <> x.closed then
      raise exception 'late statement %: %', x, got;
    end if;
  end loop;

  -- Nobody lost an account or a paid right, and the approval opens again.
  select string_agg(d::text, '|' order by d.user_id) into before_ages
    from public.motion_age_declarations d;
  select string_agg(e::text, '|' order by e.user_id) into before_paid
    from public.motion_entitlements e where e.state = 'active';
  before_users := (select count(*) from auth.users
    where email like 'o2057-%');
  if before_users <> 13 or (select count(*) from public.motion_entitlements
      where original_transaction_id like 'o57-%' and state = 'active') <> 11 then
    raise exception 'an account or a membership is missing';
  end if;
  perform public.motion_purge_unconsented_accounts();
  insert into public.motion_parental_consents
      (user_id, status, parent_email_digest, expires_at)
    values (pg_temp.o57(22), 'approved', repeat('a', 64),
      now() + interval '7 days');
  if public.motion_account_restricted(pg_temp.o57(22)) then
    raise exception 'the approval did not open the account';
  end if;
  if before_ages is distinct from (select string_agg(d::text, '|'
        order by d.user_id) from public.motion_age_declarations d)
     or before_paid is distinct from (select string_agg(e::text, '|'
        order by e.user_id) from public.motion_entitlements e
        where e.state = 'active')
     or (select count(*) from auth.users where email like 'o2057-%') <> 13 then
    raise exception 'a statement, membership or account changed';
  end if;
end;
$test$;

-- O2-057: a parent takes the approval back: limited again, the day of the
-- approval and of the withdrawal stay, and so do account and membership.
do $test$
declare
  who uuid := pg_temp.o57(16);
  approved timestamptz := now() - interval '40 days';
  back timestamptz := now() - interval '1 day';
  raw text := repeat('e', 43);
  kid uuid := pg_temp.o57(31);
  c record;
  paid text;
begin
  if not public.motion_account_restricted(who) then
    raise exception 'the case must start restricted';
  end if;
  insert into public.motion_parental_consents
      (user_id, status, parent_email_digest, token_digest, manage_digest,
       expires_at, approved_at)
    values (who, 'pending', repeat('b', 64), repeat('e1', 32),
      repeat('e1', 32), now() + interval '7 days', now());
  if (select approved_at from public.motion_parental_consents
      where user_id = who) is not null then
    raise exception 'a request carries the day of an approval';
  end if;
  update public.motion_parental_consents set status = 'approved',
      token_digest = null, parent_email_digest = null, decided_at = approved
    where user_id = who;
  if public.motion_account_restricted(who) then
    raise exception 'the approval did not open the account';
  end if;
  -- The link of the mail lives on the need, not on the answer: it stays while
  -- the account is of that age and ends with it (here: 14, then 15, in DK).
  if not public.motion_account_needs_parent(who) then
    raise exception 'an approved child needs no parent';
  end if;
  update public.motion_age_declarations set birth_year_month =
    to_char(current_date - interval '15 years 2 months', 'YYYY-MM')
    where user_id = who;
  if public.motion_account_needs_parent(who) then
    raise exception 'the link outlives the need of a parent';
  end if;
  update public.motion_age_declarations set birth_year_month =
    to_char(current_date - interval '14 years 2 months', 'YYYY-MM')
    where user_id = who;
  select string_agg(e::text, '|') into paid from public.motion_entitlements e
    where e.user_id = who;
  update public.motion_parental_consents set status = 'withdrawn',
      parent_email_digest = null, decided_at = back, approved_at = null
    where user_id = who;
  select * into c from public.motion_parental_consents where user_id = who;
  if c.approved_at is distinct from approved or c.decided_at <> back then
    raise exception 'the records of the approval did not stay: %', c;
  end if;
  if not public.motion_account_restricted(who) then
    raise exception 'the account is not limited again';
  end if;
  if not exists (select 1 from auth.users where id = who)
     or not exists (select 1 from public.motion_age_declarations
       where user_id = who)
     or paid is null or paid is distinct from (select string_agg(e::text, '|')
       from public.motion_entitlements e where e.user_id = who) then
    raise exception 'a withdrawal removed something';
  end if;
  begin
    update public.motion_parental_consents set status = 'approved'
      where user_id = who;
    raise exception 'a withdrawn approval came back';
  exception when check_violation then null;
  end;

  -- The device way: the approval comes with the sign-up.
  insert into public.motion_device_consents (device_token_digest, status,
      parent_email_digest, link_digest, expires_at, decided_at)
    values (encode(sha256(convert_to(raw, 'UTF8')), 'hex'), 'approved', null,
      repeat('e2', 32), now() + interval '7 days', now());
  insert into auth.users (id, instance_id, aud, role, email,
      encrypted_password, raw_user_meta_data, created_at, updated_at)
    values (kid, '00000000-0000-0000-0000-000000000000', 'authenticated',
      'authenticated', 'o2057-31@motion.test', 'x', jsonb_build_object(
        'motion_age', jsonb_build_object('birth_year_month',
          to_char(current_date - interval '10 years', 'YYYY-MM'),
          'country', 'DK', 'policy_version', '2026-12-22.1',
          'device_consent_token', raw)), now(), now());
  select * into c from public.motion_parental_consents where user_id = kid;
  if c.status is distinct from 'approved' or c.approved_at is null then
    raise exception 'the device approval has no day: %', c;
  end if;

  -- No client reads the column.
  if has_column_privilege('authenticated', 'public.motion_parental_consents',
       'approved_at', 'select')
     or has_column_privilege('anon', 'public.motion_parental_consents',
       'approved_at', 'select') then
    raise exception 'a client can read approved_at';
  end if;
end;
$test$;

rollback;
