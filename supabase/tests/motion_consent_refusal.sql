-- O2-056: a parent's refusal or withdrawal restricts the shared account at once
-- and deletes nothing; a finished refusal is final; the housekeeping leaves no
-- digest of a parent on a decided or expired row; an approval given on the
-- device also counts at 13 or older. Run against a disposable local Supabase
-- only (psql -v ON_ERROR_STOP=1; everything rolls back).
begin;

create function pg_temp.uid(n integer) returns uuid language sql as $$
  select ('00000000-0000-4000-8056-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.signup(n integer, months integer, token text)
returns void language sql as $$
  insert into auth.users (id, instance_id, aud, role, email,
      encrypted_password, raw_user_meta_data, created_at, updated_at)
    values (pg_temp.uid(n), '00000000-0000-0000-0000-000000000000',
      'authenticated', 'authenticated', 'o2056-' || n || '@motion.test', 'x',
      jsonb_build_object('motion_age', jsonb_strip_nulls(jsonb_build_object(
        'birth_year_month',
          to_char(current_date - make_interval(months => months), 'YYYY-MM'),
        'country', 'DE', 'policy_version', 'v1',
        'device_consent_token', token))),
      now(), now()) $$;
create function pg_temp.device(token text, s text, days integer)
returns void language sql as $$
  insert into public.motion_device_consents (device_token_digest, status,
      link_digest, locale, created_at, expires_at)
    values (encode(sha256(convert_to(token, 'UTF8')), 'hex'), s,
      md5(token), 'en', now() - make_interval(days => days), now()) $$;
-- What the app's own session can do with the account right now.
create function pg_temp.can_write(n integer) returns boolean
language plpgsql as $$
begin
  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', pg_temp.uid(n), 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin
    update public.motion_profiles set display_name = 'again'
      where user_id = auth.uid();
    if not found then raise exception 'no profile row to write'; end if;
    reset role;
    perform set_config('request.jwt.claims', '', true);
    return true;
  exception when insufficient_privilege then
    reset role;
    perform set_config('request.jwt.claims', '', true);
    return false;
  end;
end $$;
-- Everything of the account that a refusal must not touch.
create function pg_temp.kept(n integer) returns text language sql as $$
  select jsonb_build_object(
    'user', (select to_jsonb(u) from auth.users u where id = pg_temp.uid(n)),
    'profile', (select to_jsonb(p) from public.motion_profiles p
      where user_id = pg_temp.uid(n)),
    'age', (select to_jsonb(d) from public.motion_age_declarations d
      where user_id = pg_temp.uid(n)),
    'rights', (select jsonb_agg(to_jsonb(e) order by app_id)
      from public.motion_entitlements e where user_id = pg_temp.uid(n)),
    'trials', (select jsonb_agg(to_jsonb(t) order by app_id)
      from public.motion_trial_ledger t where user_id = pg_temp.uid(n)))::text
  $$;

-- 1) Refusal and withdrawal: restricted in the same moment, the session still
-- open; the account, its rights in two apps and other accounts unchanged.
do $test$
declare
  n integer;
  s text;
  before text;
  users_before bigint;
  receipts_before bigint;
begin
  for n in 1..2 loop
    s := case n when 1 then 'denied' else 'withdrawn' end;
    perform pg_temp.signup(n, 174, null);
    insert into public.motion_parental_consents
        (user_id, status, manage_digest, expires_at, decided_at)
      values (pg_temp.uid(n), 'approved', repeat(n::text, 64), now(), now());
    insert into public.motion_profiles (user_id, display_name)
      values (pg_temp.uid(n), 'Teen');
    insert into public.motion_entitlements values
      (pg_temp.uid(n), 'ostinato', 'apple', 'p', 'o2056-a' || n, 'active',
        now() + interval '20 days', now()),
      (pg_temp.uid(n), 'lissom', 'google', 'p', 'o2056-b' || n, 'active',
        now() + interval '20 days', now());
    insert into public.motion_trial_ledger
        (user_id, store, app_id, original_transaction_id)
      values (pg_temp.uid(n), 'apple', 'ostinato', 'o2056-a' || n);
    if not pg_temp.can_write(n) then
      raise exception '% : approved, but restricted', s;
    end if;
    if n = 1 then
      -- A new link is open when the parent refuses.
      update public.motion_parental_consents
        set status = 'pending', token_digest = repeat('9', 64),
            parent_email_digest = repeat('8', 64), decided_at = null
        where user_id = pg_temp.uid(n);
    end if;
    before := pg_temp.kept(n);
    select count(*) into users_before from auth.users;
    select count(*) into receipts_before
      from public.motion_deleted_account_receipts;
    -- The one update the function makes (motion-parental-consent).
    if n = 1 then
      update public.motion_parental_consents
        set status = 'denied', decided_at = now(), token_digest = null,
            manage_digest = null, parent_email_digest = null
        where user_id = pg_temp.uid(n) and status = 'pending';
    else
      update public.motion_parental_consents
        set status = 'withdrawn', decided_at = now(),
            parent_email_digest = null
        where user_id = pg_temp.uid(n) and status = 'approved';
    end if;
    if pg_temp.can_write(n)
       or not public.motion_account_restricted(pg_temp.uid(n)) then
      raise exception '% : the open session can still write', s;
    end if;
    perform public.motion_consent_housekeeping();
    perform public.motion_purge_unconsented_accounts();
    if pg_temp.kept(n) is distinct from before then
      raise exception '% changed the account: % / %',
        s, before, pg_temp.kept(n);
    end if;
    if (select count(*) from auth.users) <> users_before
       or (select count(*) from public.motion_deleted_account_receipts)
          <> receipts_before then
      raise exception '% deleted an account', s;
    end if;
    -- 04: a parent has decided; never 18, the candidates for deletion.
    if (select class from public.motion_unconsented_classes(pg_temp.uid(n)))
       is distinct from '04' then
      raise exception '% : class %', s,
        (select class from public.motion_unconsented_classes(pg_temp.uid(n)));
    end if;
  end loop;
end;
$test$;

-- 2) A finished refusal is final, for the claim and for any other write.
do $test$
declare
  before jsonb;
  s text;
begin
  select to_jsonb(c) into before from public.motion_parental_consents c
    where user_id = pg_temp.uid(1);
  if public.motion_consent_request_claim(pg_temp.uid(1), 'p', repeat('7', 64),
       repeat('7', 64), 'en', now() + interval '7 days', 5) <> 'denied' then
    raise exception 'a new request on a refusal';
  end if;
  foreach s in array array['pending', 'approved', 'expired', 'withdrawn'] loop
    begin
      update public.motion_parental_consents set status = s
        where user_id = pg_temp.uid(1);
      raise exception 'a refusal went to %', s;
    exception when check_violation then
      if sqlerrm <> 'motion_consent_denied' then raise; end if;
    end;
  end loop;
  -- Nor in two steps, by first giving it a link again.
  begin
    update public.motion_parental_consents set token_digest = repeat('7', 64)
      where user_id = pg_temp.uid(1);
    raise exception 'a refusal got a link';
  exception when check_violation then null;
  end;
  if to_jsonb((select c from public.motion_parental_consents c
       where user_id = pg_temp.uid(1))) <> before then
    raise exception 'the refusal changed';
  end if;
  -- The message for a withdrawn row is what it was.
  begin
    update public.motion_parental_consents set status = 'approved'
      where user_id = pg_temp.uid(2);
    raise exception 'a withdrawal was undone';
  exception when check_violation then
    if sqlerrm <> 'motion_consent_withdrawn' then raise; end if;
  end;
  -- Deleting the account itself still works; its row goes with it.
  delete from auth.users where id = pg_temp.uid(1);
  if exists (select 1 from public.motion_parental_consents
       where user_id = pg_temp.uid(1)) then
    raise exception 'the refusal outlived its account';
  end if;
end;
$test$;

-- 3) A denial whose account delete was cut off keeps its link and behaves as
-- before: the link can be opened again, and a new request can replace it.
do $test$
declare
  n integer;
begin
  for n in 3..4 loop
    perform pg_temp.signup(n, 174, null);
    insert into public.motion_parental_consents
        (user_id, status, token_digest, expires_at, decided_at)
      values (pg_temp.uid(n), 'denied', repeat(n::text, 64),
        now() + interval '1 day', now());
  end loop;
  update public.motion_parental_consents
    set status = 'pending', decided_at = null where user_id = pg_temp.uid(3);
  if public.motion_consent_request_claim(pg_temp.uid(4), 'p', repeat('6', 64),
       repeat('6', 64), 'en', now() + interval '7 days', 5) <> 'ok' then
    raise exception 'an unfinished denial was not claimable';
  end if;
end;
$test$;

-- 4) Housekeeping: the digest stays only while an answer is awaited.
do $test$
declare
  n integer;
  s text;
begin
  delete from public.motion_parental_consents;
  delete from public.motion_device_consents;
  for n in 10..15 loop
    perform pg_temp.signup(n, 174, null);
    s := (array['pending', 'pending', 'expired', 'approved', 'withdrawn',
      'denied'])[n - 9];
    insert into public.motion_parental_consents
        (user_id, status, parent_email_digest, token_digest, expires_at)
      values (pg_temp.uid(n), s, 'digest', case when s = 'pending'
        then repeat(chr(87 + n), 64) end,
        now() + case n when 10 then interval '1 day' else interval '-1 day' end);
    insert into public.motion_device_consents (device_token_digest, status,
        parent_email_digest, locale, created_at, expires_at)
      values (repeat(chr(87 + n), 64), s, 'digest', 'en',
        now() - interval '1 day',
        now() + case n when 10 then interval '1 day' else interval '-1 day' end);
  end loop;
  perform public.motion_consent_housekeeping();
  if (select string_agg(status, ' ' order by status)
        from public.motion_parental_consents) is distinct from
       'approved denied expired expired pending withdrawn'
     or (select string_agg(status, ' ' order by status)
        from public.motion_device_consents) is distinct from
       'approved denied expired expired pending withdrawn' then
    raise exception 'housekeeping changed a status it must not change';
  end if;
  if (select string_agg(status, ' ') from public.motion_parental_consents
        where parent_email_digest is not null) is distinct from 'pending'
     or (select string_agg(status, ' ') from public.motion_device_consents
        where parent_email_digest is not null) is distinct from 'pending' then
    raise exception 'a digest stayed on a row that waits for nothing';
  end if;
  if public.motion_consent_housekeeping() <> 0 then
    raise exception 'the second run found work';
  end if;

  -- A cut off denial is not finished here: with the switch off, its parent was
  -- told that the account goes, so a new request may ask again, as before.
  for n in 16..17 loop
    perform pg_temp.signup(n, 174, null);
    insert into public.motion_parental_consents (user_id, status,
        token_digest, manage_digest, expires_at, decided_at)
      values (pg_temp.uid(n), 'denied', repeat('g', 62) || n,
        repeat('h', 62) || n,
        now() + case n when 16 then interval '1 day' else interval '-1 day' end,
        now());
  end loop;
  perform public.motion_consent_housekeeping();
  if (select string_agg((token_digest is null)::text || ' ' ||
          (manage_digest is null)::text, ', ' order by user_id)
        from public.motion_parental_consents
        where user_id in (pg_temp.uid(16), pg_temp.uid(17)))
     is distinct from 'false false, false false'
     or not exists (select 1 from auth.users where id = pg_temp.uid(17)) then
    raise exception 'a cut off denial';
  end if;

  -- A refused device request: 30 days from the refusal.
  delete from public.motion_device_consents;
  insert into public.motion_device_consents (device_token_digest, status,
      locale, created_at, expires_at, decided_at)
    values
      (repeat('1', 64), 'denied', 'en', now() - interval '45 days', now(),
        now() - interval '29 days'),
      (repeat('2', 64), 'denied', 'en', now() - interval '45 days', now(),
        now() - interval '31 days'),
      (repeat('3', 64), 'approved', 'en', now() - interval '45 days', now(),
        now() - interval '29 days');
  perform public.motion_consent_housekeeping();
  if (select string_agg(left(device_token_digest, 1), '')
        from public.motion_device_consents) is distinct from '1' then
    raise exception 'the clock of a refused device request';
  end if;
end;
$test$;

-- 5) An approval given on the device also counts for a child who turned 13
-- after the request, once, and only an approval does. Without one the attempt
-- is recorded as before. The sign-up runs on the first day of the next month: a
-- child born 156 months ago is 13 then, and was 12 at every request so far.
do $test$
declare
  n integer;
  body text := pg_get_functiondef('public.motion_store_age_declaration(uuid, text, text, text, text)'::regprocedure);
begin
  if strpos(body, 'current_date') = 0 then raise exception 'nothing to patch'; end if;
  execute replace(body, 'current_date',
    '(date_trunc(''month'', current_date) + interval ''1 month'')::date');
  perform pg_temp.device(repeat('p', 43), 'approved', 1);
  perform pg_temp.device(repeat('q', 43), 'denied', 1);
  perform pg_temp.device(repeat('r', 43), 'approved', 31);
  perform pg_temp.device(repeat('s', 43), 'approved', 1);
  -- An older sibling comes first and must not get the younger one's approval.
  perform pg_temp.signup(27, 174, repeat('p', 43));
  perform pg_temp.signup(20, 156, repeat('p', 43)); -- approved
  perform pg_temp.signup(21, 156, repeat('p', 43)); -- used up
  perform pg_temp.signup(22, 156, repeat('q', 43)); -- refused
  perform pg_temp.signup(23, 156, repeat('r', 43)); -- too old
  perform pg_temp.signup(24, 300, repeat('s', 43)); -- needs none
  set constraints all immediate;
  if public.motion_account_restricted(pg_temp.uid(20))
     or (select status || ' ' || method || ' ' || manage_digest
         from public.motion_parental_consents where user_id = pg_temp.uid(20))
        is distinct from
        'approved device_token_email ' || md5(repeat('p', 43)) then
    raise exception 'the approval was lost';
  end if;
  foreach n in array array[21, 22, 23, 27] loop
    if not public.motion_account_restricted(pg_temp.uid(n))
       or exists (select 1 from public.motion_parental_consents
         where user_id = pg_temp.uid(n)) then
      raise exception 'account % has an approval nobody gave', n;
    end if;
  end loop;
  if (select string_agg(right(user_id::text, 2), ' ' order by user_id)
        from public.motion_parent_mail_attempts
        where user_id in (select pg_temp.uid(g) from generate_series(20, 27) g))
     is distinct from '21 22 23 24 27' then
    raise exception 'the record of the attempts';
  end if;
  if not exists (select 1 from public.motion_device_consents
       where link_digest = md5(repeat('s', 43)) and status = 'approved') then
    raise exception 'an approval was used where none is needed';
  end if;
  -- The device decides by its own date: on the first UTC day of the new month
  -- a child west of UTC is still 12. One day of slack, not two.
  insert into public.motion_device_consents (device_token_digest, status,
      link_digest, locale, created_at, expires_at)
    select encode(sha256(convert_to(repeat(t, 43), 'UTF8')), 'hex'),
        'approved', md5(t), 'en',
        (date_trunc('month', now() at time zone 'utc') + interval '1 month'
          + make_interval(days => d, mins => 30)) at time zone 'utc', now()
      from (values ('t', 0), ('u', 1)) v (t, d);
  set constraints all deferred;
  perform pg_temp.signup(28, 156, repeat('t', 43));
  perform pg_temp.signup(29, 156, repeat('u', 43));
  if (select string_agg(right(user_id::text, 2), ' ')
        from public.motion_parental_consents
        where user_id in (pg_temp.uid(28), pg_temp.uid(29)))
     is distinct from '28' then
    raise exception 'the day of slack at the 13th birthday';
  end if;
  -- Under 13 nothing changed: with an approval yes, without one no.
  set constraints all deferred;
  perform pg_temp.signup(25, 132, repeat('s', 43));
  begin
    perform pg_temp.signup(26, 132, repeat('q', 43));
    raise exception 'an account under 13 without an approval';
  exception when sqlstate 'P0013' then null;
  end;
end;
$test$;

-- 6) Who may execute what is unchanged; the fixed search paths.
do $test$
declare
  f text;
begin
  foreach f in array array[
    'public.motion_consent_request_claim(uuid, text, text, text, text, timestamptz, integer)',
    'public.motion_store_age_declaration(uuid, text, text, text, text)',
    'public.motion_consent_housekeeping()'] loop
    if has_function_privilege('anon', f, 'execute')
       or has_function_privilege('authenticated', f, 'execute') then
      raise exception 'a client may execute %', f;
    end if;
  end loop;
  foreach f in array array[
    'public.motion_consent_request_claim(uuid, text, text, text, text, timestamptz, integer)',
    'public.motion_consent_housekeeping()'] loop
    if not has_function_privilege('service_role', f, 'execute') then
      raise exception 'the server may no longer execute %', f;
    end if;
  end loop;
  foreach f in array array['public.motion_account_restricted(uuid)',
    'public.motion_record_age_declaration(text, text, text)'] loop
    if not (select 'search_path=pg_catalog, pg_temp' = any (proconfig)
            from pg_proc where oid = f::regprocedure) then
      raise exception 'search path of %', f;
    end if;
  end loop;
end;
$test$;

rollback;
