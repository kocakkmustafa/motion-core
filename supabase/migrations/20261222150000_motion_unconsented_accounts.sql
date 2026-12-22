-- O2-054: accounts that wait for a parent's approval: count them, protect
-- them, and prepare a deletion that nobody can run yet.
--
-- What this migration does
--   * motion_purge_unconsented_accounts(interval) keeps its name and form but
--     no longer deletes an account: it only does the housekeeping and answers
--     0, whatever interval it is given.
--   * motion_unconsented_classes() is the ONE place that decides what an
--     account is. The count and the deletion both read it. The first match
--     wins; class 18 (candidate) states every condition positively, and what
--     is not recognised is class 19 and is kept.
--   * motion_unconsented_count() is read only and returns class names and
--     numbers, never a person.
--   * The deletion (motion_cleanup_approve, _begin, _delete_one) is delivered
--     WITHOUT the right to execute for ANY role, the owner and service_role
--     included. Giving that right is a separate, approved live step.
--   * motion_idle_count() (O2-055) counts accounts without use for six months.
--     Numbers only; nothing here or elsewhere deletes such an account.
--   * Two schedules can be registered; they are registered switched OFF. This
--     migration calls neither of them.
--
-- Fixed on purpose, no parameter anywhere: more than 30 days, two lists at
-- least 7 days apart, a notice 14 to 60 days old, at most 10 accounts in a
-- run. All days are UTC on the database clock. Engineering defaults, not legal
-- advice. See docs/compliance/YAS-VELI-VE-SAKLAMA.md.

-- Do not queue behind a long transaction and hold up sign-ins: fail, try again.
set local lock_timeout = '5s';

-- 1) Tables. Server only: row level security without a policy, no grant.

-- In which app an account was used, last day only (one row per app, no
-- history). 'unknown' = a use that could not be recorded properly.
create table public.motion_account_app_days (
  user_id uuid not null references auth.users(id) on delete cascade,
  app_id text not null check (app_id in
    ('ostinato', 'gravita', 'choreia', 'jablab', 'lissom', 'unknown')),
  last_day date not null default (now() at time zone 'utc')::date,
  primary key (user_id, app_id)
);

-- A hold keeps the account out of the clean-up. It has no end date: it is
-- removed by hand. Known reasons: 'legal', 'support'. Another reason is
-- accepted here on purpose (it keeps the account) and stops every run.
-- No free text: never write a name or a story here.
create table public.motion_account_holds (
  user_id uuid not null references auth.users(id) on delete cascade,
  reason text not null check (reason ~ '^[a-z_]{1,20}$'),
  entered_on date not null default (now() at time zone 'utc')::date,
  primary key (user_id, reason)
);

-- "A parent was asked at some time": days only, no address. It stays when the
-- request row is removed after a mail that seemed to fail. The key is checked
-- at once (that locks the account); only a sign-up, which writes before the
-- account row exists, puts the check off to its end.
create table public.motion_parent_mail_attempts (
  user_id uuid primary key references auth.users(id) on delete cascade
    deferrable initially immediate,
  first_day date not null default (now() at time zone 'utc')::date,
  last_day date not null default (now() at time zone 'utc')::date
);

-- The notice before a deletion. delivered = the mail did not bounce.
create table public.motion_cleanup_notices (
  user_id uuid primary key references auth.users(id) on delete cascade,
  sent_at timestamptz not null default now(),
  delivered boolean not null default false
);

-- Since when something is true. A missing mark means "not yet", and then
-- every account is kept. 'rule_start': the 30 days cannot begin earlier.
-- 'mail_attempts': every attempt is recorded BEFORE the mail leaves; written by
-- hand once the function that claims first is in use everywhere.
-- 'reports_<app>': that app reports its use at every start, and versions that
-- do not can no longer sign in. rules: the rules at that moment (see
-- motion_unconsented_fingerprint); 'rule_start' counts only while they are the
-- same, so changed rules start the 30 days again.
create table public.motion_cleanup_marks (
  name text primary key check (name in
    ('rule_start', 'mail_attempts', 'reports_ostinato', 'reports_gravita',
     'reports_choreia', 'reports_jablab', 'reports_lissom')),
  since timestamptz not null default now(),
  rules text not null check (rules ~ '^[0-9a-f]{64}$')
);

-- Numbers of the scheduled count. Never a person.
create table public.motion_unconsented_counts (
  taken_at timestamptz not null,
  class text not null check (char_length(class) <= 8),
  n bigint not null check (n >= 0),
  rules text not null check (rules ~ '^[0-9a-f]{64}$'),
  primary key (taken_at, class)
);

-- That a list was taken, and its hash. The list itself is kept outside the
-- database.
create table public.motion_cleanup_lists (
  id bigint generated always as identity primary key,
  taken_at timestamptz not null default now(),
  list_hash text not null check (list_hash ~ '^[0-9a-f]{64}$'),
  n integer not null check (n >= 0),
  rules text not null check (rules ~ '^[0-9a-f]{64}$')
);

-- One approval = one run. Numbers and a fingerprint, never a person.
create table public.motion_cleanup_runs (
  id bigint generated always as identity primary key,
  approved_at timestamptz not null default now(),
  n integer not null check (n between 1 and 10),
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  state text not null default 'approved'
    check (state in ('approved', 'running', 'done', 'stopped')),
  started_at timestamptz,
  deleted integer not null default 0,
  kept integer not null default 0
);

alter table public.motion_account_app_days enable row level security;
alter table public.motion_account_holds enable row level security;
alter table public.motion_parent_mail_attempts enable row level security;
alter table public.motion_cleanup_notices enable row level security;
alter table public.motion_cleanup_marks enable row level security;
alter table public.motion_unconsented_counts enable row level security;
alter table public.motion_cleanup_lists enable row level security;
alter table public.motion_cleanup_runs enable row level security;
revoke all on
  public.motion_account_app_days, public.motion_account_holds,
  public.motion_parent_mail_attempts, public.motion_cleanup_notices,
  public.motion_cleanup_marks, public.motion_unconsented_counts,
  public.motion_cleanup_lists, public.motion_cleanup_runs
  from public, anon, authenticated, service_role;
revoke all on sequence
  public.motion_cleanup_lists_id_seq, public.motion_cleanup_runs_id_seq
  from public, anon, authenticated, service_role;

-- 2) What the protections need to know.

-- Records that an account was used in an app today (UTC). An app name that is
-- not known is recorded as 'unknown', which keeps the account.
create function public.motion_note_app_day(p_user_id uuid, p_app_id text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_app text := case when p_app_id in
      ('ostinato', 'gravita', 'choreia', 'jablab', 'lissom')
    then p_app_id else 'unknown' end;
begin
  insert into public.motion_account_app_days as d (user_id, app_id)
    values (p_user_id, v_app)
    on conflict (user_id, app_id) do update set last_day = excluded.last_day
      where d.last_day < excluded.last_day;
end;
$$;

-- A lifted hold starts the notice again: a new one, and 14 more days.
create function public.motion_hold_lifted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.motion_cleanup_notices n where n.user_id = old.user_id;
  return null;
end;
$$;

create trigger motion_hold_lifted
after delete or update on public.motion_account_holds
for each row execute function public.motion_hold_lifted();

-- Every claim of a parent mail is recorded in the claim's own transaction,
-- so before the mail is sent. It fails closed: no record, no claim. A claim
-- is a row with a link digest; a sign-up on a device approval writes a consent
-- without one (and before the account row exists) and is not an attempt.
create function public.motion_record_parent_mail_attempt()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.motion_parent_mail_attempts as a (user_id)
    values (new.user_id)
    on conflict (user_id) do update set last_day = excluded.last_day
      where a.last_day < excluded.last_day;
  return new;
end;
$$;

create trigger motion_record_parent_mail_attempt
after insert or update of token_digest on public.motion_parental_consents
for each row when (new.token_digest is not null) execute function public.motion_record_parent_mail_attempt();

insert into public.motion_parent_mail_attempts (user_id, first_day, last_day)
  select c.user_id, (c.requested_at at time zone 'utc')::date,
         (c.requested_at at time zone 'utc')::date
  from public.motion_parental_consents c;

-- As before (20261117100000), and one thing more: a sign-up that brings a
-- parent's approval from the device was preceded by a question to a parent,
-- also when the age band no longer uses that approval.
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
begin
  if p_birth_year_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then
    raise exception 'invalid_birth_year_month' using errcode = '22023';
  end if;
  v_band := public.motion_age_band(
    p_birth_year_month, upper(p_country), current_date
  );
  if v_band = 'blocked' then
    -- Nested on purpose: the consume call has a side effect and must run
    -- only for an under-13 declaration.
    if not public.motion_consume_device_consent(p_user_id, p_device_token)
    then
      raise exception 'motion_minimum_age' using errcode = 'P0013';
    end if;
  elsif p_device_token <> '' then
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

-- 3) The rules, once.

-- A hash of everything the rules are made of: the age table, the class rules
-- and the shape of the consent table. Changed = a new count is needed.
create function public.motion_unconsented_fingerprint()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select encode(sha256(convert_to(
    (select string_agg(pg_get_functiondef(p.oid), E'\n'
         order by p.proname collate "C", p.oid::regprocedure::text collate "C")
       from pg_catalog.pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('motion_consent_age', 'motion_age_years',
           'motion_age_band', 'motion_unconsented_classes'))
    || E'\n' ||
    (select string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
         || ' ' || a.attnotnull::text, E'\n' order by a.attnum)
       from pg_catalog.pg_attribute a
       where a.attrelid = 'public.motion_parental_consents'::regclass
         and a.attnum > 0 and not a.attisdropped)
    || E'\n' ||
    (select string_agg(pg_get_constraintdef(k.oid), E'\n'
         order by k.conname collate "C")
       from pg_catalog.pg_constraint k
       where k.conrelid = 'public.motion_parental_consents'::regclass),
    'UTF8')), 'hex');
$$;

alter table public.motion_cleanup_marks
  alter column rules set default public.motion_unconsented_fingerprint();

-- class: see motion_unconsented_count for the names. ready: a candidate whose
-- notice is 14 to 60 days old, arrived, and was followed by no use.
create function public.motion_unconsented_classes(p_user_id uuid default null)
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
      -- table only assumes 16, so those accounts are kept (class 07).
      coalesce(d.country = any (string_to_array(
        'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT '
        || 'RO SK SI ES SE IS LI NO GB CH US CA BR MX AR KR CN JP IN ID SA '
        || 'AE TR AU', ' ')), false) as listed,
      case when d.user_id is not null then public.motion_age_band(
        d.birth_year_month, d.country, t.today) end as band,
      -- Only month and year of birth are known: look one month ahead, from
      -- tomorrow, because in the east it already is.
      case when d.user_id is not null then public.motion_age_band(
        d.birth_year_month, d.country,
        (t.today + 1 + interval '1 month')::date) end as band_next,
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

-- 4) The count. STABLE: it cannot write. One row per class, zeros included.
create function public.motion_unconsented_count()
returns table (class text, label text, n bigint)
language sql
stable
security definer
set search_path = ''
as $$
  with k as materialized (
    select c.class, c.ready from public.motion_unconsented_classes() c
  )
  select z.class, z.label,
    (select count(*) from k where k.class = z.class)
  from (values
    ('01', 'no age stated'),
    ('02', 'no consent needed'),
    ('03', 'approved'),
    ('04', 'parent said no'),
    ('05', 'under 13 without approval: look'),
    ('06', 'unknown consent status: look'),
    ('07', 'country unknown or not in the age table'),
    ('08', 'at the age limit'),
    ('09', 'paid now or before, any app'),
    ('10', 'trial'),
    ('11', 'store review'),
    ('12', 'was open before the age was stated, or has stored practice'),
    ('13', 'special account: look'),
    ('14', 'parent link open'),
    ('15', 'inside 30 days'),
    ('16', 'used in the last 30 days'),
    ('17', 'a parent was asked, or that cannot be ruled out'),
    ('18', 'candidate'),
    ('19', 'not recognised: look'),
    ('20', 'used in two or more apps'),
    ('21', 'app not known'),
    ('22', 'legal or support hold')
  ) as z(class, label)
  union all
  select 'ready', 'candidates whose notice has run out',
    (select count(*) from k where k.ready)
  union all
  select 'all', 'all accounts', (select count(*) from auth.users)
  union all
  select 'receipts', 'deletion receipts',
    (select count(*) from public.motion_deleted_account_receipts)
  order by 1;
$$;

-- What the schedule runs: the count, stored as numbers.
create function public.motion_unconsented_count_store()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer;
begin
  insert into public.motion_unconsented_counts (taken_at, class, n, rules)
    select now(), c.class, c.n, public.motion_unconsented_fingerprint()
    from public.motion_unconsented_count() c;
  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;

-- O2-055: accounts without use for six months. A count and nothing else: there
-- is no list, no deletion and no schedule for it. STABLE: it cannot write. Who
-- practises offline looks idle to the server, so 'i11' is an upper limit.
create function public.motion_idle_count()
returns table (class text, label text, n bigint)
language sql
stable
security definer
set search_path = ''
set timezone = 'UTC'
as $$
  with t as (
    select case when count(*) = 5 then max(m.since) end as reports_since
    from public.motion_cleanup_marks m where m.name like 'reports\_%'
  ), f as (
    select u.created_at, t.reports_since,
      greatest(u.created_at, u.last_sign_in_at,
        (select max(greatest(s.created_at, s.updated_at,
             s.refreshed_at at time zone 'utc'))
           from auth.sessions s where s.user_id = u.id),
        (select (max(y.last_day) + 1)::timestamp at time zone 'utc'
           from public.motion_account_app_days y where y.user_id = u.id),
        (select max(x.window_start) from public.motion_edge_rate_limits x
           where x.user_id = u.id)
      ) as last_seen,
      exists (select 1 from public.motion_account_holds h
        where h.user_id = u.id) as held,
      exists (select 1 from public.motion_entitlements e
        where e.user_id = u.id) as paid,
      exists (select 1 from public.motion_trial_ledger l
        where l.user_id = u.id) as trial,
      exists (select 1 from public.motion_store_review_access r
        where r.user_id = u.id) as review,
      exists (select 1 from public.motion_parental_consents c
        where c.user_id = u.id and c.status = 'pending'
          and c.expires_at >= now()) as link_open,
      coalesce(u.is_anonymous, false) or coalesce(u.is_sso_user, false)
        or coalesce(u.is_super_admin, false) or u.deleted_at is not null
        or u.banned_until is not null
        or u.role is distinct from 'authenticated' as special,
      (select count(*) from public.motion_account_app_days y
        where y.user_id = u.id and y.app_id <> 'unknown') as apps,
      exists (select 1 from public.motion_account_app_days y
        where y.user_id = u.id and y.app_id = 'unknown') as app_unknown
    from auth.users u cross join t
  ), k as materialized (
    select case
      when created_at is null then 'i02'
      when last_seen >= now() - interval '6 months' then 'i01'
      when held then 'i03'
      when paid then 'i04'
      when trial then 'i05'
      when review then 'i06'
      when special then 'i07'
      when link_open then 'i08'
      when apps >= 2 then 'i09'
      when apps = 0 or app_unknown or reports_since is null
        or created_at < reports_since then 'i10'
      else 'i11'
    end as class
    from f
  )
  select z.class, z.label,
    (select count(*) from k where k.class = z.class)
  from (values
    ('i01', 'used in the last six months'),
    ('i02', 'last use not known'),
    ('i03', 'idle, out: legal or support hold'),
    ('i04', 'idle, out: paid now or before, any app'),
    ('i05', 'idle, out: trial'),
    ('i06', 'idle, out: store review'),
    ('i07', 'idle, out: special account'),
    ('i08', 'idle, out: parent link open'),
    ('i09', 'idle, out: used in two or more apps'),
    ('i10', 'idle, out: app not known'),
    ('i11', 'idle, none of these')
  ) as z(class, label)
  union all
  select 'all', 'all accounts', (select count(*) from auth.users)
  order by 1;
$$;

-- 5) Housekeeping. It never touches an account.
create function public.motion_consent_housekeeping()
returns integer
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_day date := (now() at time zone 'utc')::date;
  v_rows integer;
  v_all integer := 0;
begin
  update public.motion_parental_consents
    set status = 'expired', token_digest = null
    where status = 'pending' and expires_at < now();
  get diagnostics v_rows = row_count; v_all := v_all + v_rows;
  update public.motion_device_consents
    set status = 'expired', link_digest = null
    where status = 'pending' and expires_at < now();
  get diagnostics v_rows = row_count; v_all := v_all + v_rows;
  delete from public.motion_device_consents
    where created_at < now() - interval '30 days';
  get diagnostics v_rows = row_count; v_all := v_all + v_rows;
  delete from public.motion_consent_mail_counters where day < v_day - 1;
  get diagnostics v_rows = row_count; v_all := v_all + v_rows;
  delete from public.motion_consent_daily_salt where day < v_day - 1;
  get diagnostics v_rows = row_count; v_all := v_all + v_rows;
  delete from public.motion_cleanup_lists
    where taken_at < now() - interval '45 days';
  get diagnostics v_rows = row_count; v_all := v_all + v_rows;
  delete from public.motion_unconsented_counts
    where taken_at < now() - interval '400 days';
  get diagnostics v_rows = row_count; v_all := v_all + v_rows;
  return v_all;
end;
$$;

-- The old name. The interval is ignored; no account is deleted; always 0.
create or replace function public.motion_purge_unconsented_accounts(
  p_older_than interval default interval '30 days'
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.motion_consent_housekeeping();
  return 0;
end;
$$;

-- 6) Lists, reasons to stop, approval and deletion.

create function public.motion_account_digest(p_user_id uuid)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(p_user_id::text, 'UTF8')), 'hex');
$$;

-- SHA-256 of the sorted digests, one per line.
create function public.motion_digest_list_hash(p_digests text[])
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(coalesce(string_agg(
    x.d, E'\n' order by x.d collate "C"), ''), 'UTF8')), 'hex')
  from (select distinct unnest(p_digests) as d) x;
$$;

-- Digests of today's candidates, ready or not. Records that a list was taken.
create function public.motion_unconsented_list()
returns text[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_list text[];
begin
  select coalesce(array_agg(x.d order by x.d collate "C"), '{}') into v_list
    from (select public.motion_account_digest(c.user_id) as d
            from public.motion_unconsented_classes() c
            where c.class = '18') x;
  insert into public.motion_cleanup_lists (list_hash, n, rules)
    values (public.motion_digest_list_hash(v_list), cardinality(v_list),
            public.motion_unconsented_fingerprint());
  return v_list;
end;
$$;

-- Why a run may not start now, whoever is on the list. Read only; also part
-- of the monthly check. Empty = no reason. There is no way to override one.
create function public.motion_cleanup_stops()
returns setof text
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_now jsonb;
  v_before jsonb;
  v_before_at timestamptz;
  v_before_rules text;
  v_sum bigint;
  v_code text;
begin
  select jsonb_object_agg(c.class, c.n),
         sum(c.n) filter (where c.class ~ '^[0-9]{2}$')
    into v_now, v_sum
    from public.motion_unconsented_count() c;
  if v_sum is distinct from (v_now ->> 'all')::bigint then
    return next 'classes_do_not_add_up';
  end if;
  foreach v_code in array array['05', '06', '13', '19'] loop
    if coalesce((v_now ->> v_code)::bigint, 1) <> 0 then
      return next 'class_' || v_code || '_not_empty';
    end if;
  end loop;
  if exists (select 1 from public.motion_account_holds h
             where h.reason not in ('legal', 'support')) then
    return next 'unknown_hold_reason';
  end if;
  -- A table that hangs on an account and is not known here may hold something
  -- the rules do not look at.
  if exists (
    select 1 from pg_catalog.pg_constraint k
    join pg_catalog.pg_class r on r.oid = k.conrelid
    join pg_catalog.pg_namespace s on s.oid = r.relnamespace
    where k.contype = 'f' and k.confrelid = 'auth.users'::regclass
      and (k.confdeltype <> 'c' or s.nspname || '.' || r.relname not in (
        'auth.identities', 'auth.mfa_factors', 'auth.oauth_authorizations',
        'auth.oauth_consents', 'auth.one_time_tokens', 'auth.sessions',
        'auth.webauthn_challenges', 'auth.webauthn_credentials',
        'public.motion_account_app_days', 'public.motion_account_holds',
        'public.motion_age_declarations', 'public.motion_cleanup_notices',
        'public.motion_edge_rate_limits', 'public.motion_entitlements',
        'public.motion_ostinato_progress',
        'public.motion_parent_mail_attempts',
        'public.motion_parental_consents', 'public.motion_profiles',
        'public.motion_store_review_access', 'public.motion_trial_ledger'))
  ) then
    return next 'unknown_linked_table';
  end if;
  -- Compare with last month's stored count.
  select max(c.taken_at) into v_before_at
    from public.motion_unconsented_counts c
    where c.taken_at <= now() - interval '7 days'
      and c.taken_at > now() - interval '45 days';
  if v_before_at is null then
    return next 'no_count_of_last_month';
    return;
  end if;
  select jsonb_object_agg(c.class, c.n), min(c.rules)
    into v_before, v_before_rules
    from public.motion_unconsented_counts c where c.taken_at = v_before_at;
  if v_before_rules is distinct from public.motion_unconsented_fingerprint()
  then
    return next 'rules_changed';
  end if;
  if (v_now ->> '18')::bigint
     > 2 * coalesce((v_before ->> '18')::bigint, 0) + 3 then
    return next 'grew_too_fast';
  end if;
  if (v_now ->> '18')::bigint = 0
     and coalesce((v_before ->> '18')::bigint, 0) > 0
     and (v_now ->> 'receipts')::bigint
         <= coalesce((v_before ->> 'receipts')::bigint, 0)
     and not exists (select 1 from public.motion_parental_consents p
                     where p.decided_at >= v_before_at) then
    return next 'dropped_to_zero_unexplained';
  end if;
  return;
end;
$$;

-- Who could be deleted: candidates whose notice has run out and who are on
-- BOTH lists. Deletes nothing. Refuses lists the database did not hand out.
create function public.motion_cleanup_plan(p_old text[], p_new text[])
returns text[]
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_rules text := public.motion_unconsented_fingerprint();
  v_plan text[];
begin
  if not exists (select 1 from public.motion_cleanup_lists l
      where l.list_hash = public.motion_digest_list_hash(p_old)
        and l.n = cardinality(p_old) and l.rules = v_rules
        and l.taken_at <= now() - interval '7 days'
        and l.taken_at > now() - interval '45 days') then
    raise exception 'motion_cleanup_old_list' using errcode = 'P0015';
  end if;
  if not exists (select 1 from public.motion_cleanup_lists l
      where l.list_hash = public.motion_digest_list_hash(p_new)
        and l.n = cardinality(p_new) and l.rules = v_rules
        and (l.taken_at at time zone 'utc')::date
            = (now() at time zone 'utc')::date) then
    raise exception 'motion_cleanup_new_list' using errcode = 'P0015';
  end if;
  select coalesce(array_agg(x.d order by x.d collate "C"), '{}') into v_plan
    from (select public.motion_account_digest(c.user_id) as d
            from public.motion_unconsented_classes() c where c.ready) x
    where x.d = any (p_old) and x.d = any (p_new);
  return v_plan;
end;
$$;

-- Writes the approval down: the number, the fingerprint of the list, and six
-- filled lines written within the last 48 hours.
create function public.motion_cleanup_approve(
  p_n integer,
  p_fingerprint text,
  p_statement jsonb
)
returns bigint
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_key text;
  v_written timestamptz := (p_statement ->> 'written_at')::timestamptz;
  v_id bigint;
begin
  if p_n is null or p_n not between 1 and 10
     or p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' then
    raise exception 'motion_cleanup_approval_invalid' using errcode = 'P0015';
  end if;
  foreach v_key in array array['scope', 'numbers_per_class', 'memberships',
      'other_apps', 'backup', 'log_receipt'] loop
    if btrim(coalesce(p_statement ->> v_key, '')) = '' then
      raise exception 'motion_cleanup_statement_line: %', v_key
        using errcode = 'P0015';
    end if;
  end loop;
  if v_written is null or v_written > now() + interval '5 minutes'
     or v_written <= now() - interval '48 hours' then
    raise exception 'motion_cleanup_statement_age' using errcode = 'P0015';
  end if;
  insert into public.motion_cleanup_runs (n, fingerprint)
    values (p_n, p_fingerprint) returning id into v_id;
  return v_id;
end;
$$;

-- Starts the approved run, or refuses with the reason. p_log: the digests of
-- the log kept outside the database (without lines older than three years less
-- three days). Returns the plan.
create function public.motion_cleanup_begin(
  p_run bigint,
  p_old text[],
  p_new text[],
  p_log text[],
  p_operator_time timestamptz,
  p_backup_at timestamptz
)
returns text[]
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_run public.motion_cleanup_runs;
  v_plan text[];
  v_stops text;
begin
  -- Under a stricter level the second look would not see what was committed
  -- while we waited.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'motion_cleanup_isolation' using errcode = 'P0015';
  end if;
  -- One start at a time.
  lock table public.motion_cleanup_runs in share row exclusive mode;
  select * into v_run from public.motion_cleanup_runs r where r.id = p_run;
  if not found or v_run.state <> 'approved'
     or v_run.approved_at <= now() - interval '48 hours' then
    raise exception 'motion_cleanup_not_approved' using errcode = 'P0015';
  end if;
  if exists (select 1 from public.motion_cleanup_runs r
             where r.state = 'running'
               and r.started_at > now() - interval '15 minutes') then
    raise exception 'motion_cleanup_other_run' using errcode = 'P0015';
  end if;
  if p_operator_time is null
     or abs(extract(epoch from clock_timestamp() - p_operator_time)) > 300 then
    raise exception 'motion_cleanup_clock' using errcode = 'P0015';
  end if;
  if p_backup_at is null or p_backup_at > now()
     or p_backup_at < now() - interval '30 hours' then
    raise exception 'motion_cleanup_backup' using errcode = 'P0015';
  end if;
  -- The log must hold every receipt, and nothing the receipts do not hold (a
  -- log that knows more = this is a restored database: replay first).
  if p_log is null or exists (
    select 1 from public.motion_deleted_account_receipts r
    where r.created_at >= now() - interval '3 years' + interval '4 days'
      and not coalesce(r.user_id_digest = any (p_log), false)) then
    raise exception 'motion_cleanup_log_incomplete' using errcode = 'P0015';
  end if;
  if exists (
    select 1 from unnest(p_log) as g(d)
    where not exists (select 1 from public.motion_deleted_account_receipts r
                      where r.user_id_digest = g.d)) then
    raise exception 'motion_cleanup_log_ahead' using errcode = 'P0015';
  end if;
  select string_agg(s, ',') into v_stops
    from public.motion_cleanup_stops() s;
  if v_stops is not null then
    raise exception 'motion_cleanup_stop: %', v_stops using errcode = 'P0015';
  end if;
  v_plan := public.motion_cleanup_plan(p_old, p_new);
  -- At most 10. From 200 accounts on 10 is never more than 5 percent, so the
  -- share needs no rule of its own.
  if cardinality(v_plan) > 10 then
    raise exception 'motion_cleanup_too_many' using errcode = 'P0015';
  end if;
  if cardinality(v_plan) <> v_run.n
     or public.motion_digest_list_hash(v_plan) <> v_run.fingerprint then
    raise exception 'motion_cleanup_list_changed' using errcode = 'P0015';
  end if;
  update public.motion_cleanup_runs
    set state = 'running', started_at = now() where id = p_run;
  return v_plan;
end;
$$;

-- Deletes ONE approved account in its own transaction: lock, look again, then
-- delete. 'deleted' | 'kept' (no longer a ready candidate) | 'gone' (deleted
-- by its owner meanwhile). Anything unexpected is an error: nothing of this
-- call stays, and the caller must stop.
create function public.motion_cleanup_delete_one(
  p_run bigint,
  p_plan text[],
  p_digest text
)
returns text
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
set lock_timeout = '5s'
as $$
declare
  v_run public.motion_cleanup_runs;
  v_user uuid;
  v_ready boolean;
  v_rows integer;
  v_result text;
begin
  -- Under a stricter level the second look would not see what was committed
  -- while we waited.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'motion_cleanup_isolation' using errcode = 'P0015';
  end if;
  select * into v_run from public.motion_cleanup_runs r
    where r.id = p_run for update;
  if not found or v_run.state <> 'running'
     or v_run.started_at <= now() - interval '15 minutes' then
    raise exception 'motion_cleanup_not_running' using errcode = 'P0015';
  end if;
  if not coalesce(p_digest = any (p_plan), false)
     or public.motion_digest_list_hash(p_plan) <> v_run.fingerprint then
    raise exception 'motion_cleanup_not_on_list' using errcode = 'P0015';
  end if;
  -- A row that points to the account (purchase, hold, consent, session) needs
  -- a key share lock on it: with this lock none can be added any more.
  select u.id into v_user from auth.users u
    where public.motion_account_digest(u.id) = p_digest for update;
  if not found then
    if not exists (select 1 from public.motion_deleted_account_receipts r
                   where r.user_id_digest = p_digest) then
      raise exception 'motion_cleanup_no_receipt' using errcode = 'P0015';
    end if;
    v_result := 'gone';
  else
    -- Rows that exist can still be changed: hold them as well.
    perform 1 from public.motion_parental_consents c
      where c.user_id = v_user for update;
    perform 1 from public.motion_age_declarations d
      where d.user_id = v_user for update;
    perform 1 from public.motion_account_app_days y
      where y.user_id = v_user for update;
    perform 1 from public.motion_cleanup_notices n
      where n.user_id = v_user for update;
    perform 1 from public.motion_edge_rate_limits x
      where x.user_id = v_user for update;
    perform 1 from auth.sessions s where s.user_id = v_user for update;
    -- A new statement, so it sees what was committed while we waited.
    select c.ready into v_ready
      from public.motion_unconsented_classes(v_user) c;
    if v_ready is not true then
      v_result := 'kept';
    else
      if exists (select 1 from public.motion_deleted_account_receipts r
                 where r.user_id_digest = p_digest) then
        raise exception 'motion_cleanup_receipt_before' using errcode = 'P0015';
      end if;
      delete from auth.users u where u.id = v_user;
      get diagnostics v_rows = row_count;
      if v_rows <> 1
         or exists (select 1 from auth.users u where u.id = v_user)
         or not exists (select 1 from public.motion_deleted_account_receipts r
                        where r.user_id_digest = p_digest) then
        raise exception 'motion_cleanup_no_receipt' using errcode = 'P0015';
      end if;
      v_result := 'deleted';
    end if;
  end if;
  update public.motion_cleanup_runs
    set deleted = deleted + (v_result = 'deleted')::integer,
        kept = kept + (v_result <> 'deleted')::integer,
        state = case when deleted + kept + 1 >= n then 'done' else state end
    where id = p_run;
  return v_result;
end;
$$;

-- Ends a run early. It can never go on: a new count and approval are needed.
create function public.motion_cleanup_stop(p_run bigint)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.motion_cleanup_runs set state = 'stopped'
    where id = p_run and state in ('approved', 'running');
$$;

-- 7) The schedules, registered switched off. Calling again replaces the same
-- job and switches it off. Without pg_cron nothing changes and it says so.
create function public.motion_schedule_switched_off(
  p_name text,
  p_schedule text,
  p_command text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job bigint;
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    return 'pg_cron not installed';
  end if;
  v_job := cron.schedule(p_name, p_schedule, p_command);
  perform cron.alter_job(v_job, active := false);
  if exists (select 1 from cron.job j where j.jobname = p_name and j.active)
     or not exists (select 1 from cron.job j where j.jobid = v_job) then
    raise exception 'motion_schedule_not_off: %', p_name;
  end if;
  return 'registered, switched off';
end;
$$;

-- Monthly, 1st day, 04:07 UTC: numbers only.
create function public.motion_schedule_unconsented_count()
returns text
language sql
security definer
set search_path = ''
as $$
  select public.motion_schedule_switched_off('motion-unconsented-count',
    '7 4 1 * *', 'select public.motion_unconsented_count_store()');
$$;

-- Daily, 04:17 UTC.
create function public.motion_schedule_consent_housekeeping()
returns text
language sql
security definer
set search_path = ''
as $$
  select public.motion_schedule_switched_off('motion-consent-housekeeping',
    '17 4 * * *', 'select public.motion_consent_housekeeping()');
$$;

-- 8) Rights. Internal and operator functions: the owner only.
revoke all on function
  public.motion_record_parent_mail_attempt(),
  public.motion_hold_lifted(),
  public.motion_unconsented_classes(uuid),
  public.motion_unconsented_fingerprint(),
  public.motion_unconsented_list(),
  public.motion_account_digest(uuid),
  public.motion_digest_list_hash(text[]),
  public.motion_cleanup_stops(),
  public.motion_cleanup_plan(text[], text[]),
  public.motion_cleanup_stop(bigint),
  public.motion_schedule_switched_off(text, text, text)
  from public, anon, authenticated, service_role;

revoke all on function
  public.motion_note_app_day(uuid, text),
  public.motion_unconsented_count(),
  public.motion_unconsented_count_store(),
  public.motion_idle_count(),
  public.motion_consent_housekeeping(),
  public.motion_schedule_unconsented_count(),
  public.motion_schedule_consent_housekeeping()
  from public, anon, authenticated;
grant execute on function
  public.motion_note_app_day(uuid, text),
  public.motion_unconsented_count(),
  public.motion_unconsented_count_store(),
  public.motion_idle_count(),
  public.motion_consent_housekeeping(),
  public.motion_schedule_unconsented_count(),
  public.motion_schedule_consent_housekeeping()
  to service_role;

-- The deleting half: nobody, the owner included.
revoke all on function
  public.motion_cleanup_approve(integer, text, jsonb),
  public.motion_cleanup_begin(
    bigint, text[], text[], text[], timestamptz, timestamptz),
  public.motion_cleanup_delete_one(bigint, text[], text)
  from public, anon, authenticated, service_role, current_user;
