-- O2-057: the accepted country ages (Denmark 15, unknown or unlisted country
-- 18; Norway stays 13, Turkey stays 18).
--
-- An age is judged by the table it was stated with: every declaration carries
-- `policy_version`. Whoever stated an age with the table '2026-10-21.1' (all
-- accounts and all app versions from before this change) keeps the result that
-- table gives, so no account becomes restricted, or open, by this migration.
-- Every other version, also an unknown one, gets the table below.
--
-- The table is a copy of packages/motion_account/lib/src/motion_age_policy.dart;
-- a package test compares the newest definition here with it. A later change
-- of an age is a new version there and a new migration here, and it keeps
-- every older table that accounts were asked with.
--
-- It deletes no account, changes no row and gives no client a new right. The
-- rules of the unapproved accounts change, so their 30 days start again. It
-- can be applied twice.
--
-- Order: apply this before an app version with the new table is published. In
-- the other order the app keeps a person limited whom the server calls open,
-- and the request to the parent answers "not needed".

set local lock_timeout = '5s';

-- 0) Only on top of the earlier migrations. Without them, "create or replace"
--    below would CREATE these functions, open to every role.
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.motion_consent_age(text)',
    'public.motion_age_band(text, text, date)',
    'public.motion_account_restricted(uuid)',
    'public.motion_store_age_declaration(uuid, text, text, text, text)',
    'public.motion_unconsented_classes(uuid)'] loop
    if to_regprocedure(f) is null then
      raise exception 'an earlier migration is missing: %', f;
    end if;
  end loop;
  if not exists (select 1 from pg_catalog.pg_trigger
      where tgname = 'motion_consent_refusal_final') then
    raise exception 'migration 20261222170000 is missing';
  end if;
end;
$$;

-- 1) The table, by version. motion_consent_age(text) is the first table and
--    stays as it is.
create or replace function public.motion_consent_age(
  p_country text,
  p_policy_version text
)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case when p_policy_version = '2026-10-21.1'
    then public.motion_consent_age(p_country)
    else case upper(coalesce(p_country, ''))
      when 'AT' then 14 when 'BE' then 13 when 'BG' then 14 when 'HR' then 16
      when 'CY' then 14 when 'CZ' then 15 when 'DK' then 15 when 'EE' then 13
      when 'FI' then 13 when 'FR' then 15 when 'DE' then 16 when 'GR' then 15
      when 'HU' then 16 when 'IE' then 16 when 'IT' then 14 when 'LV' then 13
      when 'LT' then 14 when 'LU' then 16 when 'MT' then 13 when 'NL' then 16
      when 'PL' then 16 when 'PT' then 13 when 'RO' then 16 when 'SK' then 16
      when 'SI' then 15 when 'ES' then 14 when 'SE' then 13 when 'IS' then 13
      when 'LI' then 16 when 'NO' then 13 when 'GB' then 13 when 'CH' then 16
      when 'US' then 13 when 'CA' then 14 when 'BR' then 16 when 'MX' then 18
      when 'AR' then 16 when 'KR' then 14 when 'CN' then 14 when 'JP' then 16
      when 'IN' then 18 when 'ID' then 18 when 'SA' then 18 when 'AE' then 18
      when 'TR' then 18 when 'AU' then 16
      else 18
    end
  end;
$$;

-- 2) The bands. The rule moves here; the form without a version, which only
--    knows the first table, calls it.
create or replace function public.motion_age_band(
  p_birth_year_month text,
  p_country text,
  p_today date,
  p_policy_version text
)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when public.motion_age_years(p_birth_year_month, p_today) < 13
      then 'blocked'
    when public.motion_age_years(p_birth_year_month, p_today)
         < public.motion_consent_age(p_country, p_policy_version)
      then 'parental_consent_required'
    when public.motion_age_years(p_birth_year_month, p_today) < 18
      then 'teen'
    else 'adult'
  end;
$$;

create or replace function public.motion_age_band(
  p_birth_year_month text,
  p_country text,
  p_today date
)
returns text
language sql
immutable
set search_path = ''
as $$
  select public.motion_age_band(
    p_birth_year_month, p_country, p_today, '2026-10-21.1');
$$;

revoke all on function public.motion_consent_age(text, text)
  from public, anon, authenticated;
revoke all on function public.motion_age_band(text, text, date, text)
  from public, anon, authenticated;

-- 3) The restriction: as in 20261029120000 and 20261222170000, by version. An
--    account that never stated an age is not restricted here, as before: old
--    app versions keep their result. The sync and the purchase ask for the age
--    themselves, and new app versions ask at the first opening.
create or replace function public.motion_account_restricted(p_user_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_role text := nullif(current_setting('request.jwt.claims', true), '')::jsonb
    ->> 'role';
begin
  if v_role is not null
     and v_role <> 'service_role'
     and p_user_id is distinct from (select auth.uid()) then
    raise exception 'motion_restriction_not_own_account'
      using errcode = '42501';
  end if;
  return public.motion_account_needs_parent(p_user_id)
    and not exists (
      select 1 from public.motion_parental_consents c
      where c.user_id = p_user_id and c.status = 'approved'
    );
end;
$$;

-- Is this account of an age that needs a parent, whatever the parent said? The
-- restriction asks it, and the link that takes an approval back: once nobody
-- has to approve any more, there is nothing left to take back and the link
-- ends. No stated age: false.
create or replace function public.motion_account_needs_parent(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select public.motion_age_band(d.birth_year_month, d.country,
             current_date, d.policy_version)
             in ('blocked', 'parental_consent_required')
    from public.motion_age_declarations d
    where d.user_id = p_user_id
  ), false);
$$;

revoke all on function public.motion_account_needs_parent(uuid)
  from public, anon, authenticated;
grant execute on function public.motion_account_needs_parent(uuid)
  to service_role;

-- 4) The declaration: as in 20261222170000, by version.
create or replace function public.motion_store_age_declaration(
  p_user_id uuid,
  p_birth_year_month text,
  p_country text,
  p_policy_version text,
  p_device_token text default null
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_band text;
  v_device_counts boolean;
  v_approved boolean := false;
begin
  if p_birth_year_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then
    raise exception 'invalid_birth_year_month' using errcode = '22023';
  end if;
  v_band := public.motion_age_band(
    p_birth_year_month, upper(p_country), current_date, p_policy_version
  );
  -- One day of slack: the device decides by its own date, the row has UTC.
  v_device_counts := v_band = 'blocked'
    or (v_band not in ('teen', 'adult') and exists (
      select 1 from public.motion_device_consents d
        where d.device_token_digest
                = encode(sha256(convert_to(p_device_token, 'UTF8')), 'hex')
          and public.motion_age_band(p_birth_year_month, upper(p_country),
                (d.created_at at time zone 'utc')::date - 1) = 'blocked'));
  -- The consume call has a side effect: it runs only for these children.
  if v_device_counts then
    v_approved := public.motion_consume_device_consent(
      p_user_id, p_device_token);
  end if;
  if v_band = 'blocked' and not v_approved then
    raise exception 'motion_minimum_age' using errcode = 'P0013';
  end if;
  if v_band <> 'blocked' and not v_approved and p_device_token <> '' then
    set constraints public.motion_parent_mail_attempts_user_id_fkey deferred;
    insert into public.motion_parent_mail_attempts (user_id)
      values (p_user_id) on conflict (user_id) do nothing;
  end if;
  insert into public.motion_age_declarations
    (user_id, birth_year_month, country, policy_version)
  values (p_user_id, p_birth_year_month, upper(p_country), p_policy_version);
  return v_band;
end;
$$;

-- 5) The unapproved accounts: as in 20261222150000, by version.
create or replace function public.motion_unconsented_classes(p_user_id uuid default null)
returns table (user_id uuid, class text, ready boolean)
language sql
stable
security definer
set search_path = ''
set timezone = 'UTC'
as $$
  with t as (
    select (now() at time zone 'utc')::date as today,
      (select m.since from public.motion_cleanup_marks m
         where m.name = 'rule_start'
           and m.rules = public.motion_unconsented_fingerprint()
      ) as rule_start,
      (select m.since from public.motion_cleanup_marks m
         where m.name = 'mail_attempts') as attempts_since,
      -- the day ALL five apps report, or null while one is missing
      (select case when count(*) = 5 then max(m.since) end
         from public.motion_cleanup_marks m
         where m.name like 'reports\_%') as reports_since
  ), f as (
    select u.id, u.created_at, t.rule_start, t.attempts_since,
      t.reports_since, d.user_id is not null as declared, d.declared_at,
      c.status, c.expires_at,
      -- The countries the age table really names. For every other code the
      -- table only assumes an age, so those accounts are kept (class 07).
      coalesce(d.country = any (string_to_array(
        'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT '
        || 'RO SK SI ES SE IS LI NO GB CH US CA BR MX AR KR CN JP IN ID SA '
        || 'AE TR AU', ' ')), false) as listed,
      case when d.user_id is not null then public.motion_age_band(
        d.birth_year_month, d.country, t.today, d.policy_version)
        end as band,
      -- Only month and year of birth are known: look one month ahead, from
      -- tomorrow, because in the east it already is.
      case when d.user_id is not null then public.motion_age_band(
        d.birth_year_month, d.country,
        (t.today + 1 + interval '1 month')::date, d.policy_version)
        end as band_next,
      exists (select 1 from public.motion_account_holds h
        where h.user_id = u.id) as held,
      exists (select 1 from public.motion_entitlements e
        where e.user_id = u.id) as paid,
      exists (select 1 from public.motion_trial_ledger l
        where l.user_id = u.id) as trial,
      exists (select 1 from public.motion_store_review_access r
        where r.user_id = u.id) as review,
      exists (select 1 from public.motion_profiles p
        where p.user_id = u.id)
        or exists (select 1 from public.motion_ostinato_progress p
        where p.user_id = u.id) as profile,
      exists (select 1 from public.motion_parent_mail_attempts a
        where a.user_id = u.id) as asked,
      exists (select 1 from public.motion_edge_rate_limits x
        where x.user_id = u.id and x.endpoint = 'verify-purchase'
          and x.window_start >= now() - interval '30 days') as buying,
      (select count(*) from public.motion_account_app_days y
        where y.user_id = u.id and y.app_id <> 'unknown') as apps,
      exists (select 1 from public.motion_account_app_days y
        where y.user_id = u.id and y.app_id = 'unknown') as app_unknown,
      coalesce(u.is_anonymous, false) or coalesce(u.is_sso_user, false)
        or coalesce(u.is_super_admin, false) or u.deleted_at is not null
        or u.banned_until is not null
        or u.role is distinct from 'authenticated' as special,
      -- An app day counts until its end.
      greatest(u.created_at, u.last_sign_in_at,
        (select max(greatest(s.created_at, s.updated_at,
             s.refreshed_at at time zone 'utc'))
           from auth.sessions s where s.user_id = u.id),
        (select (max(y.last_day) + 1)::timestamp at time zone 'utc'
           from public.motion_account_app_days y where y.user_id = u.id)
      ) as last_seen,
      n.sent_at,
      coalesce(n.delivered, false) and u.email_confirmed_at is not null
        as noticed
    from auth.users u
    cross join t
    left join public.motion_age_declarations d on d.user_id = u.id
    left join public.motion_parental_consents c on c.user_id = u.id
    left join public.motion_cleanup_notices n on n.user_id = u.id
    where p_user_id is null or u.id = p_user_id
  ), k as (
    select f.*, case
      when held then '22'
      when not declared then '01'
      when band in ('teen', 'adult') then '02'
      when status = 'approved' then '03'
      when status in ('denied', 'withdrawn') then '04'
      when band is distinct from 'parental_consent_required' then '05'
      when status is not null and status not in ('pending', 'expired')
        then '06'
      when not listed then '07'
      when band_next is distinct from 'parental_consent_required' then '08'
      when paid then '09'
      when trial then '10'
      when review then '11'
      when profile or created_at < declared_at - interval '1 day' then '12'
      when special then '13'
      when status = 'pending' and expires_at >= now() then '14'
      when rule_start is null
        or greatest(declared_at, rule_start) >= now() - interval '30 days'
        then '15'
      when last_seen >= now() - interval '30 days' or buying then '16'
      when status is not null or asked or attempts_since is null
        or created_at < attempts_since then '17'
      when apps >= 2 then '20'
      when apps = 0 or app_unknown or reports_since is null
        or created_at < reports_since then '21'
      when band = 'parental_consent_required' and listed
        and declared_at < now() - interval '30 days'
        and rule_start < now() - interval '30 days'
        and created_at is not null
        and last_seen < now() - interval '30 days'
        and apps = 1 then '18'
      else '19'
    end as class
    from f
  )
  select k.id, k.class,
    coalesce(k.class = '18' and k.noticed
      and k.sent_at <= now() - interval '14 days'
      and k.sent_at > now() - interval '60 days'
      and k.last_seen < k.sent_at, false)
  from k;
$$;
