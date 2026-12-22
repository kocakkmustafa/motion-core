-- OST-053: rules of motion_consent_request_claim / motion_consent_request_unclaim
-- (the 13+ consent `request`: claim the account row BEFORE the mail).
-- Run against a disposable local Supabase only (same harness as the other
-- files here: psql -v ON_ERROR_STOP=1; everything rolls back).
begin;

do $test$
declare
  teen uuid := '66666666-6666-4666-8666-666666666666';
  teen2 uuid := '77777777-7777-4777-8777-777777777777';
  ym_teen text := to_char(current_date - interval '14 years 2 months', 'YYYY-MM');
  utc_day date := (now() at time zone 'utc')::date;
  outcome text;
  r public.motion_parental_consents%rowtype;
  first_token text := repeat('a', 64);
  second_token text := repeat('b', 64);
  third_token text := repeat('c', 64);
  prev jsonb;
begin
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password,
     raw_user_meta_data, created_at, updated_at)
  values
    (teen, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'claim-teen@motion.test', 'x',
     jsonb_build_object('motion_age', jsonb_build_object(
       'birth_year_month', ym_teen, 'country', 'DE',
       'policy_version', '2026-10-21.1')),
     now(), now()),
    (teen2, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'claim-teen2@motion.test', 'x',
     jsonb_build_object('motion_age', jsonb_build_object(
       'birth_year_month', ym_teen, 'country', 'DE',
       'policy_version', '2026-10-21.1')),
     now(), now());

  -- No row: the first claim writes a pending row and counts one request.
  outcome := public.motion_consent_request_claim(
    teen, repeat('p', 64), first_token, first_token, 'tr',
    now() + interval '7 days', 5);
  if outcome <> 'ok' then
    raise exception 'first claim answered %', outcome;
  end if;
  select * into r from public.motion_parental_consents where user_id = teen;
  if r.status <> 'pending' or r.requests_today <> 1
     or r.requests_day <> utc_day or r.token_digest <> first_token
     or r.manage_digest <> first_token or r.locale <> 'tr'
     or r.parent_email_digest <> repeat('p', 64) or r.decided_at is not null then
    raise exception 'first claim wrote an unexpected row: %', to_jsonb(r);
  end if;

  -- A fresh pending request is too_soon and changes nothing.
  outcome := public.motion_consent_request_claim(
    teen, repeat('q', 64), second_token, second_token, 'en',
    now() + interval '7 days', 5);
  if outcome <> 'too_soon' then
    raise exception 'second claim answered %', outcome;
  end if;
  select * into r from public.motion_parental_consents where user_id = teen;
  if r.token_digest <> first_token or r.requests_today <> 1 then
    raise exception 'a refused claim changed the row: %', to_jsonb(r);
  end if;

  -- After ten minutes a resend replaces the link and counts again.
  update public.motion_parental_consents
    set requested_at = now() - interval '11 minutes' where user_id = teen;
  outcome := public.motion_consent_request_claim(
    teen, repeat('q', 64), second_token, second_token, 'en',
    now() + interval '7 days', 5);
  select * into r from public.motion_parental_consents where user_id = teen;
  if outcome <> 'ok' or r.token_digest <> second_token
     or r.requests_today <> 2 or r.parent_email_digest <> repeat('q', 64) then
    raise exception 'resend answered % row %', outcome, to_jsonb(r);
  end if;

  -- The per-account day limit: refused, row untouched; a new UTC day resets.
  update public.motion_parental_consents
    set requested_at = now() - interval '11 minutes', requests_today = 5
    where user_id = teen;
  outcome := public.motion_consent_request_claim(
    teen, repeat('q', 64), third_token, third_token, 'en',
    now() + interval '7 days', 5);
  select * into r from public.motion_parental_consents where user_id = teen;
  if outcome <> 'daily_limit' or r.token_digest <> second_token
     or r.requests_today <> 5 then
    raise exception 'day limit answered % row %', outcome, to_jsonb(r);
  end if;
  update public.motion_parental_consents
    set requests_day = utc_day - 1 where user_id = teen;
  outcome := public.motion_consent_request_claim(
    teen, repeat('q', 64), third_token, third_token, 'en',
    now() + interval '7 days', 5);
  select * into r from public.motion_parental_consents where user_id = teen;
  if outcome <> 'ok' or r.requests_today <> 1 or r.requests_day <> utc_day then
    raise exception 'a new day did not reset the count: % %', outcome,
      to_jsonb(r);
  end if;

  -- No positive limit, no claim.
  update public.motion_parental_consents
    set requested_at = now() - interval '11 minutes' where user_id = teen;
  if public.motion_consent_request_claim(
       teen, repeat('q', 64), repeat('d', 64), repeat('d', 64), 'en',
       now() + interval '7 days', 0) <> 'daily_limit'
     or public.motion_consent_request_claim(
       teen, repeat('q', 64), repeat('d', 64), repeat('d', 64), 'en',
       now() + interval '7 days', null) <> 'daily_limit' then
    raise exception 'a claim was granted without a positive limit';
  end if;

  -- Approved and withdrawn are final answers; the rows stay as they are.
  update public.motion_parental_consents
    set status = 'approved', decided_at = now() where user_id = teen;
  if public.motion_consent_request_claim(
       teen, repeat('q', 64), repeat('e', 64), repeat('e', 64), 'en',
       now() + interval '7 days', 5) <> 'approved' then
    raise exception 'approved row was claimed';
  end if;
  update public.motion_parental_consents
    set status = 'withdrawn' where user_id = teen;
  if public.motion_consent_request_claim(
       teen, repeat('q', 64), repeat('e', 64), repeat('e', 64), 'en',
       now() + interval '7 days', 5) <> 'withdrawn' then
    raise exception 'withdrawn row was claimed';
  end if;
  select * into r from public.motion_parental_consents where user_id = teen;
  if r.status <> 'withdrawn' or r.token_digest <> third_token then
    raise exception 'a refused claim changed the withdrawn row: %', to_jsonb(r);
  end if;

  -- An expired row, and a denial whose account delete was cut off (its link is
  -- still there), can be claimed again. A finished denial can not (O2-056).
  delete from public.motion_parental_consents where user_id = teen;
  insert into public.motion_parental_consents
    (user_id, status, parent_email_digest, token_digest, expires_at)
    values (teen, 'denied', repeat('p', 64), third_token,
            now() + interval '1 day');
  if public.motion_consent_request_claim(
       teen, repeat('q', 64), first_token, first_token, 'en',
       now() + interval '7 days', 5) <> 'ok' then
    raise exception 'denied row was not claimable';
  end if;
  update public.motion_parental_consents
    set status = 'expired', token_digest = null where user_id = teen;
  if public.motion_consent_request_claim(
       teen, repeat('q', 64), second_token, second_token, 'en',
       now() + interval '7 days', 5) <> 'ok' then
    raise exception 'expired row was not claimable';
  end if;
  delete from public.motion_parental_consents where user_id = teen;
  insert into public.motion_parental_consents
    (user_id, status, expires_at) values (teen, 'denied', now());
  if public.motion_consent_request_claim(
       teen, repeat('q', 64), first_token, first_token, 'en',
       now() + interval '7 days', 5) <> 'denied' then
    raise exception 'a finished denial was claimed';
  end if;
  delete from public.motion_parental_consents where user_id = teen;
  perform public.motion_consent_request_claim(
    teen, repeat('q', 64), second_token, second_token, 'en',
    now() + interval '7 days', 5);

  -- Unclaim: only the still pending row with that very link digest changes.
  select to_jsonb(c) into prev
    from (select 'pending' as status, repeat('o', 64) as parent_email_digest,
                 repeat('o', 64) as token_digest,
                 repeat('o', 64) as manage_digest, 'de' as locale,
                 now() - interval '20 minutes' as requested_at,
                 now() + interval '3 days' as expires_at,
                 null::timestamptz as decided_at, 2 as requests_today,
                 utc_day as requests_day) c;
  perform public.motion_consent_request_unclaim(teen, third_token, prev);
  select * into r from public.motion_parental_consents where user_id = teen;
  if r.token_digest <> second_token then
    raise exception 'unclaim with a foreign link digest changed the row';
  end if;
  perform public.motion_consent_request_unclaim(teen, second_token, prev);
  select * into r from public.motion_parental_consents where user_id = teen;
  if r.status <> 'pending' or r.token_digest <> repeat('o', 64)
     or r.parent_email_digest <> repeat('o', 64) or r.locale <> 'de'
     or r.requests_today <> 2 or r.requested_at > now() - interval '19 minutes'
     or r.expires_at < now() + interval '2 days' then
    raise exception 'unclaim did not restore the snapshot: %', to_jsonb(r);
  end if;
  -- It is not pending with our digest any more: a second unclaim is a no-op.
  update public.motion_parental_consents set status = 'approved'
    where user_id = teen;
  perform public.motion_consent_request_unclaim(teen, repeat('o', 64), prev);
  select * into r from public.motion_parental_consents where user_id = teen;
  if r.status <> 'approved' then
    raise exception 'unclaim touched a row that is not pending';
  end if;

  -- No positive limit and no row yet: the answer is daily_limit and nothing is
  -- created (the first insert would otherwise count one request).
  if public.motion_consent_request_claim(
       teen2, repeat('q', 64), first_token || 'x', first_token || 'x', 'en',
       now() + interval '7 days', 0) <> 'daily_limit'
     or public.motion_consent_request_claim(
       teen2, repeat('q', 64), first_token || 'x', first_token || 'x', 'en',
       now() + interval '7 days', -1) <> 'daily_limit'
     or public.motion_consent_request_claim(
       teen2, repeat('q', 64), first_token || 'x', first_token || 'x', 'en',
       now() + interval '7 days', null) <> 'daily_limit'
     or exists (
       select 1 from public.motion_parental_consents where user_id = teen2) then
    raise exception 'a claim without a positive limit created a row';
  end if;

  -- Unclaim without a snapshot restores nothing (the caller removes a row it
  -- created itself): the claimed row stays as it is.
  outcome := public.motion_consent_request_claim(
    teen2, repeat('q', 64), first_token || 'x', first_token || 'x', 'en',
    now() + interval '7 days', 5);
  if outcome <> 'ok' then
    raise exception 'claim for the second account answered %', outcome;
  end if;
  perform public.motion_consent_request_unclaim(
    teen2, first_token || 'x', null);
  select * into r from public.motion_parental_consents where user_id = teen2;
  if r.status <> 'pending' or r.token_digest <> first_token || 'x'
     or r.requests_today <> 1 then
    raise exception 'unclaim without a snapshot changed the row: %', to_jsonb(r);
  end if;
  -- A snapshot that is not a complete object restores nothing either.
  perform public.motion_consent_request_unclaim(
    teen2, first_token || 'x', 'null'::jsonb);
  perform public.motion_consent_request_unclaim(
    teen2, first_token || 'x', '{}'::jsonb);
  perform public.motion_consent_request_unclaim(
    teen2, first_token || 'x', '[1]'::jsonb);
  perform public.motion_consent_request_unclaim(
    teen2, first_token || 'x', '{"status":"approved","token_digest":null}'::jsonb);
  select * into r from public.motion_parental_consents where user_id = teen2;
  if r.status <> 'pending' or r.token_digest <> first_token || 'x'
     or r.requests_today <> 1 then
    raise exception 'an incomplete snapshot changed the row: %', to_jsonb(r);
  end if;
  -- Another account naming this link digest changes nothing: the account is
  -- part of the guard (a complete snapshot, the right digest, the wrong user).
  perform public.motion_consent_request_unclaim(teen, first_token || 'x', prev);
  select * into r from public.motion_parental_consents where user_id = teen2;
  if r.status <> 'pending' or r.token_digest <> first_token || 'x'
     or r.requests_today <> 1 or r.locale <> 'en' then
    raise exception 'unclaim by another account changed the row: %', to_jsonb(r);
  end if;
  -- A snapshot of a row that had no link (denied: digests null, decided_at
  -- set) restores those nulls too.
  perform public.motion_consent_request_unclaim(
    teen2, first_token || 'x',
    jsonb_build_object(
      'status', 'denied', 'parent_email_digest', repeat('p', 64),
      'token_digest', null, 'manage_digest', null, 'locale', 'en',
      'requested_at', now() - interval '2 hours',
      'expires_at', now() + interval '1 day',
      'decided_at', now() - interval '1 hour',
      'requests_today', 3, 'requests_day', utc_day));
  select * into r from public.motion_parental_consents where user_id = teen2;
  if r.status <> 'denied' or r.token_digest is not null
     or r.manage_digest is not null or r.decided_at is null
     or r.requests_today <> 3 or r.parent_email_digest <> repeat('p', 64) then
    raise exception 'a snapshot with nulls was not restored: %', to_jsonb(r);
  end if;
end;
$test$;

-- Server only: neither client role may call either function.
do $test$
begin
  set local role authenticated;
  begin
    perform public.motion_consent_request_claim(
      gen_random_uuid(), 'x', 'y', 'z', 'en', now(), 5);
    raise exception 'authenticated called the claim function';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.motion_consent_request_unclaim(gen_random_uuid(), 'y', null);
    raise exception 'authenticated called the unclaim function';
  exception when insufficient_privilege then
    null;
  end;
  reset role;
  set local role anon;
  begin
    perform public.motion_consent_request_claim(
      gen_random_uuid(), 'x', 'y', 'z', 'en', now(), 5);
    raise exception 'anon called the claim function';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.motion_consent_request_unclaim(gen_random_uuid(), 'y', null);
    raise exception 'anon called the unclaim function';
  exception when insufficient_privilege then
    null;
  end;
  reset role;
end;
$test$;

rollback;
