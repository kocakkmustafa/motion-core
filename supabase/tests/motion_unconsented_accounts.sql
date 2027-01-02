-- O2-054: accounts that wait for a parent's approval. Who is protected, what
-- the count shows, that the old name and the housekeeping delete nobody, that
-- nobody may run the deletion, and what makes a run refuse. Run against a
-- disposable local Supabase only (psql -v ON_ERROR_STOP=1; everything rolls
-- back). Inside one transaction now() does not move, so rows are aged by
-- writing the times. Two sessions at the same moment and real pg_cron are in
-- unconsented_accounts_local.py.
--
-- Every account below starts as a candidate that could be deleted and differs
-- from it in ONE thing: without the rule under test it would be class 18.
begin;
set local timezone = 'UTC';

-- 1) As installed: nobody may delete, clients may do nothing.
do $test$
declare
  f text;
  r text;
begin
  foreach f in array array[
    'public.motion_cleanup_approve(integer, text, jsonb)',
    'public.motion_cleanup_begin(bigint, text[], text[], text[], timestamptz, timestamptz)',
    'public.motion_cleanup_delete_one(bigint, text[], text)'] loop
    -- Nobody is on the list of rights at all, the owner included.
    if (select p.proacl is null or exists (select 1 from aclexplode(p.proacl))
        from pg_proc p where p.oid = f::regprocedure) then
      raise exception 'somebody is granted %', f;
    end if;
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if has_function_privilege(r, f, 'execute') then
        raise exception '% may execute %', r, f;
      end if;
    end loop;
  end loop;
  foreach f in array array[
    'public.motion_unconsented_classes(uuid)',
    'public.motion_unconsented_list()',
    'public.motion_cleanup_plan(text[], text[])',
    'public.motion_cleanup_stops()'] loop
    if has_function_privilege('service_role', f, 'execute') then
      raise exception 'service_role may execute %', f;
    end if;
  end loop;
  foreach f in array array['motion_account_app_days', 'motion_account_holds',
      'motion_parent_mail_attempts', 'motion_cleanup_notices',
      'motion_cleanup_marks', 'motion_unconsented_counts',
      'motion_cleanup_lists', 'motion_cleanup_runs'] loop
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if has_table_privilege(r, 'public.' || f,
           'select, insert, update, delete') then
        raise exception '% has rights on %', r, f;
      end if;
    end loop;
  end loop;
  foreach f in array array['motion_cleanup_lists', 'motion_cleanup_runs'] loop
    if exists (select 1 from pg_class c, aclexplode(c.relacl) a
        where c.oid = ('public.' || f || '_id_seq')::regclass
          and a.grantee <> c.relowner) then
      raise exception 'somebody has rights on the numbers of %', f;
    end if;
  end loop;
end;
$test$;

-- 2) No function is left that deletes accounts by a time limit: read in the
-- INSTALLED functions, comments and spacing removed.
do $test$
declare
  found text;
begin
  select string_agg(p.proname, ', ' order by p.proname collate "C") into found
    from pg_proc p
    where p.pronamespace not in
        ('auth'::regnamespace, 'pg_catalog'::regnamespace)
      and regexp_replace(regexp_replace(p.prosrc, '--[^\n]*', '', 'g'),
        '[[:space:]"]+', ' ', 'g')
        ~* '(delete from|truncate)( table)?( only)? auth ?\. ?users';
  if found is distinct from
     'motion_cleanup_delete_one, motion_reapply_deleted_accounts' then
    raise exception 'functions that delete accounts: %', found;
  end if;
end;
$test$;

-- 3) Synthetic accounts.
create function pg_temp.uid(n integer) returns uuid language sql as $$
  select ('0a540000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.dig(n integer) returns text language sql as $$
  select encode(sha256(convert_to(pg_temp.uid(n)::text, 'UTF8')), 'hex') $$;
create function pg_temp.ym(months integer) returns text language sql as $$
  select to_char((now() at time zone 'utc')::date
    - make_interval(months => months), 'YYYY-MM') $$;
-- 14.5 years old in Germany (limit 16), all 60 days ago, one app, a notice of
-- 20 days: class 18 and ready.
create function pg_temp.candidate(n integer) returns void
language plpgsql as $$
begin
  insert into auth.users (id, instance_id, aud, role, email,
      encrypted_password, raw_user_meta_data, created_at, updated_at,
      last_sign_in_at, email_confirmed_at)
    values (pg_temp.uid(n), '00000000-0000-0000-0000-000000000000',
      'authenticated', 'authenticated', 'o2054-' || n || '@motion.test', 'x',
      '{}', now() - interval '60 days', now(), now() - interval '60 days',
      now() - interval '60 days');
  insert into public.motion_age_declarations
      (user_id, birth_year_month, country, policy_version, declared_at)
    values (pg_temp.uid(n), pg_temp.ym(174), 'DE', 'v1',
      now() - interval '60 days');
  insert into public.motion_account_app_days (user_id, app_id, last_day)
    values (pg_temp.uid(n), 'ostinato',
      (now() at time zone 'utc')::date - 59);
  insert into public.motion_cleanup_notices (user_id, sent_at, delivered)
    values (pg_temp.uid(n), now() - interval '20 days', true);
end $$;
create function pg_temp.consent(n integer, s text, asked integer, ends integer)
returns void language sql as $$
  insert into public.motion_parental_consents (user_id, status,
      parent_email_digest, token_digest, requested_at, expires_at, decided_at)
    values (pg_temp.uid(n), s, 'x', repeat(chr(97 + n % 6), 63) || n / 6,
      now() - make_interval(days => asked),
      now() - make_interval(days => ends),
      case when s in ('approved', 'denied', 'withdrawn')
        then now() - make_interval(days => ends) end) $$;
create function pg_temp.pays(n integer, app text, s text, ends integer)
returns void language sql as $$
  insert into public.motion_entitlements
    values (pg_temp.uid(n), app, 'apple', 'p', 't' || n, s,
      now() + make_interval(days => ends), now()) $$;
-- the class, with a + when the account could be deleted now
create function pg_temp.class_of(n integer) returns text language sql as $$
  select c.class || case when c.ready then '+' else '' end
  from public.motion_unconsented_classes(pg_temp.uid(n)) c $$;
create temp table want (n integer primary key, class text, what text);

-- Nothing is known yet: everybody is kept.
do $test$
declare
  x record;
begin
  if exists (select 1 from auth.users) then
    raise exception 'the database under test must hold no account';
  end if;
  -- no mark: each is written by hand when it is true
  if exists (select 1 from public.motion_cleanup_marks) then
    raise exception 'marks after the installation';
  end if;
  perform pg_temp.candidate(1);
  for x in select * from (values
    (1, '15', 'no rule start',
      $$select 1$$),
    (2, '21', 'no app reports',
      $$insert into public.motion_cleanup_marks values ('mail_attempts', now() - interval '100 days'), ('rule_start', now() - interval '90 days')$$),
    (3, '21', 'one of the five apps does not report',
      $$insert into public.motion_cleanup_marks select 'reports_' || a, now() - interval '100 days' from unnest(array['ostinato', 'gravita', 'choreia', 'jablab']) a$$),
    (4, '21', 'one day older than full reporting',
      $$insert into public.motion_cleanup_marks values ('reports_lissom', now() - interval '59 days')$$),
    (5, '18+', 'the plain candidate',
      $$update public.motion_cleanup_marks set since = now() - interval '100 days' where name = 'reports_lissom'$$),
    (6, '17', 'no record of asked parents',
      $$delete from public.motion_cleanup_marks where name = 'mail_attempts'$$),
    (7, '17', 'older than the record of asked parents',
      $$insert into public.motion_cleanup_marks values ('mail_attempts', now() - interval '59 days')$$),
    (8, '15', 'rule start 5 days ago',
      $$update public.motion_cleanup_marks set since = now() - interval '100 days' where name = 'mail_attempts'; update public.motion_cleanup_marks set since = now() - interval '5 days' where name = 'rule_start'$$),
    (9, '18+', 'the plain candidate again',
      $$update public.motion_cleanup_marks set since = now() - interval '90 days' where name = 'rule_start'$$),
    (10, '15', 'the 30 days began under other rules',
      $$update public.motion_cleanup_marks set rules = repeat('0', 64) where name = 'rule_start'$$),
    (11, '18+', 'the plain candidate once more',
      $$update public.motion_cleanup_marks set rules = public.motion_unconsented_fingerprint() where name = 'rule_start'$$)
  ) as v(step, class, what, change) order by step loop
    execute x.change;
    if pg_temp.class_of(1) is distinct from x.class then
      raise exception '%: want %, got %', x.what, x.class,
        pg_temp.class_of(1);
    end if;
  end loop;
end;
$test$;
insert into want values (1, '18+', 'the plain candidate');

-- One account per rule. $U = the account.
do $test$
declare
  x record;
  got text;
  bad text := '';
begin
  for x in select * from (values
    (2, '01', 'no age stated',
      $$delete from public.motion_age_declarations where user_id = $U$$),
    (3, '02', 'has reached the age',
      $$update public.motion_age_declarations set birth_year_month = pg_temp.ym(200) where user_id = $U$$),
    (4, '03', 'approved', $$select pg_temp.consent(4, 'approved', 50, 43)$$),
    (5, '04', 'denied', $$select pg_temp.consent(5, 'denied', 50, 43)$$),
    (6, '04', 'withdrawn', $$select pg_temp.consent(6, 'withdrawn', 50, 40)$$),
    (7, '07', 'no country',
      $$update public.motion_age_declarations set country = null where user_id = $U$$),
    (8, '07', 'New Zealand, 15 years',
      $$update public.motion_age_declarations set country = 'NZ', birth_year_month = pg_temp.ym(186) where user_id = $U$$),
    (9, '07', 'UK instead of GB',
      $$update public.motion_age_declarations set country = 'UK' where user_id = $U$$),
    (10, '08', 'reaches the age next month',
      $$update public.motion_age_declarations set birth_year_month = pg_temp.ym(192) where user_id = $U$$),
    (11, '09', 'membership active', $$select pg_temp.pays(11, 'ostinato', 'active', 9)$$),
    (12, '09', 'membership in grace, another app', $$select pg_temp.pays(12, 'choreia', 'grace', 1)$$),
    (13, '09', 'membership ended long ago', $$select pg_temp.pays(13, 'gravita', 'expired', -200)$$),
    (14, '09', 'purchase refunded', $$select pg_temp.pays(14, 'ostinato', 'revoked', -50)$$),
    (15, '10', 'trial',
      $$insert into public.motion_trial_ledger (user_id, store, app_id, original_transaction_id) values ($U, 'apple', 'lissom', 't15')$$),
    (16, '11', 'store review, ended',
      $$insert into public.motion_store_review_access (user_id, granted_at, expires_at) values ($U, now() - interval '80 days', now() - interval '1 day')$$),
    (17, '12', 'has a profile',
      $$insert into public.motion_profiles (user_id) values ($U)$$),
    (18, '12', 'open before the age was stated',
      $$update auth.users set created_at = now() - interval '62 days' where id = $U$$),
    (19, '13', 'blocked', $$update auth.users set banned_until = now() where id = $U$$),
    (20, '13', 'anonymous', $$update auth.users set is_anonymous = true where id = $U$$),
    (21, '13', 'soft-deleted', $$update auth.users set deleted_at = now() where id = $U$$),
    (22, '13', 'administrator', $$update auth.users set is_super_admin = true where id = $U$$),
    (23, '13', 'other role', $$update auth.users set role = 'other' where id = $U$$),
    (24, '13', 'single sign-on', $$update auth.users set is_sso_user = true where id = $U$$),
    (25, '14', 'link still open', $$select pg_temp.consent(25, 'pending', 50, -1)$$),
    (26, '15', 'age stated exactly 30 days ago',
      $$update public.motion_age_declarations set declared_at = now() - interval '720 hours' where user_id = $U; update auth.users set created_at = now() - interval '721 hours' where id = $U$$),
    (27, '15', '30 days less one second',
      $$update public.motion_age_declarations set declared_at = now() - interval '719 hours 59 minutes 59 seconds' where user_id = $U; update auth.users set created_at = now() - interval '721 hours' where id = $U$$),
    (28, '18+', '30 days and one second',
      $$update public.motion_age_declarations set declared_at = now() - interval '720 hours 1 second' where user_id = $U; update auth.users set created_at = now() - interval '721 hours' where id = $U$$),
    (29, '16', 'signed in 29 days ago',
      $$update auth.users set last_sign_in_at = now() - interval '29 days' where id = $U$$),
    (30, '16', 'session refreshed 3 days ago',
      $$insert into auth.sessions (id, user_id, created_at, updated_at, refreshed_at) values (gen_random_uuid(), $U, now() - interval '59 days', now() - interval '59 days', (now() - interval '3 days') at time zone 'utc')$$),
    (31, '16', 'used until yesterday, then signed out',
      $$update public.motion_account_app_days set last_day = (now() at time zone 'utc')::date - 1 where user_id = $U$$),
    (32, '16', 'purchase check 2 days ago',
      $$insert into public.motion_edge_rate_limits (user_id, endpoint, window_start) values ($U, 'verify-purchase', now() - interval '2 days')$$),
    (33, '17', 'request ran out unanswered', $$select pg_temp.consent(33, 'expired', 50, 43); delete from public.motion_parent_mail_attempts where user_id = $U$$),
    (34, '17', 'pending past its end', $$select pg_temp.consent(34, 'pending', 50, 43)$$),
    (35, '17', 'the mail failed 55 days ago, the request row is gone',
      $$select pg_temp.consent(35, 'pending', 0, -7); delete from public.motion_parental_consents where user_id = $U; update public.motion_parent_mail_attempts set first_day = first_day - 55, last_day = last_day - 55 where user_id = $U$$),
    (36, '20', 'used in two apps, the second long ago',
      $$insert into public.motion_account_app_days values ($U, 'lissom', (now() at time zone 'utc')::date - 58)$$),
    (37, '21', 'no app day',
      $$delete from public.motion_account_app_days where user_id = $U$$),
    (38, '21', 'one use not recorded properly',
      $$insert into public.motion_account_app_days values ($U, 'unknown', (now() at time zone 'utc')::date - 58)$$),
    (39, '22', 'legal hold, 3 years old',
      $$insert into public.motion_account_holds values ($U, 'legal', (now() at time zone 'utc')::date - 1095)$$),
    (40, '22', 'support hold',
      $$insert into public.motion_account_holds values ($U, 'support')$$),
    (41, '18', 'no notice',
      $$delete from public.motion_cleanup_notices where user_id = $U$$),
    (42, '18', 'notice 13 days ago',
      $$update public.motion_cleanup_notices set sent_at = now() - interval '13 days' where user_id = $U$$),
    (43, '18', 'notice bounced',
      $$update public.motion_cleanup_notices set delivered = false where user_id = $U$$),
    (44, '18', 'e-mail address not confirmed',
      $$update auth.users set email_confirmed_at = null where id = $U$$),
    (45, '18', 'used on the day after the notice',
      $$update public.motion_cleanup_notices set sent_at = now() - interval '45 days' where user_id = $U; update public.motion_account_app_days set last_day = (now() at time zone 'utc')::date - 44 where user_id = $U$$),
    (46, '18+', 'notice exactly 14 days ago',
      $$update public.motion_cleanup_notices set sent_at = now() - interval '14 days' where user_id = $U$$),
    (47, '05', 'under 13 without approval',
      $$update public.motion_age_declarations set birth_year_month = pg_temp.ym(132) where user_id = $U$$),
    (48, '19', 'an account without any date of creation',
      $$update auth.users set created_at = null where id = $U$$),
    (49, '22', 'hold with a reason nobody knows',
      $$insert into public.motion_account_holds values ($U, 'other')$$),
    (50, '12', 'has stored practice',
      $$insert into public.motion_ostinato_progress (user_id, course_id, lesson_id, generation, deleted, version_tag, seq, device_id, written_at, format, payload_chars, payload) values ($U, 'x', 'x', 0, false, 'x', 1, $U, now(), 2, 1, 'x')$$),
    (51, '18', 'hold lifted: the notice starts again',
      $$insert into public.motion_account_holds values ($U, 'support'); delete from public.motion_account_holds where user_id = $U$$),
    (52, '18', 'notice 60 days ago',
      $$update public.motion_cleanup_notices set sent_at = now() - interval '60 days' where user_id = $U; update auth.users set created_at = now() - interval '70 days', last_sign_in_at = now() - interval '70 days' where id = $U; update public.motion_age_declarations set declared_at = now() - interval '70 days' where user_id = $U; update public.motion_account_app_days set last_day = last_day - 10 where user_id = $U$$)
  ) as v(n, class, what, change) loop
    perform pg_temp.candidate(x.n);
    if pg_temp.class_of(x.n) is distinct from '18+' then
      raise exception 'account % does not start as a candidate: %', x.n,
        pg_temp.class_of(x.n);
    end if;
    execute replace(x.change, '$U',
      quote_literal(pg_temp.uid(x.n)) || '::uuid');
    insert into want values (x.n, x.class, x.what);
    got := pg_temp.class_of(x.n);
    if got is distinct from x.class then
      bad := bad || format(E'\n  %s: want %s, got %s', x.what, x.class, got);
    end if;
  end loop;
  if bad <> '' then raise exception 'wrong class:%', bad; end if;
end;
$test$;

-- Class 06: the table refuses an unknown status today; a later status must not
-- fall into "delete".
create function pg_temp.new_status() returns void language plpgsql as $$
declare
  c text;
begin
  set constraints all immediate;
  for c in select conname from pg_constraint
      where conrelid = 'public.motion_parental_consents'::regclass
        and contype = 'c' and pg_get_constraintdef(oid) like '%approved%' loop
    execute format('alter table public.motion_parental_consents '
      || 'drop constraint %I', c);
  end loop;
  update public.motion_parental_consents set status = 'paused'
    where user_id = pg_temp.uid(33);
end $$;
do $test$
begin
  begin
    perform pg_temp.new_status();
    if pg_temp.class_of(33) <> '06' then
      raise exception 'unknown status: %', pg_temp.class_of(33);
    end if;
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
end;
$test$;

-- The end of a month: on 31 May in UTC it is already June in the east, and
-- somebody born in June may have reached the age there.
create function pg_temp.patch(f text, old text, new text) returns void
language plpgsql as $$
declare
  body text := pg_get_functiondef(f::regprocedure);
begin
  if strpos(body, old) = 0 then raise exception 'nothing to patch'; end if;
  execute replace(body, old, new);
end $$;
do $test$
begin
  begin
    update public.motion_age_declarations
      set birth_year_month = '2011-06', country = 'AU'
      where user_id = pg_temp.uid(1);
    perform pg_temp.patch('public.motion_unconsented_classes(uuid)',
      '(now() at time zone ''utc'')::date as today',
      'date ''2027-05-31'' as today');
    if pg_temp.class_of(1) is distinct from '08' then
      raise exception 'month edge: %', pg_temp.class_of(1);
    end if;
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
end;
$test$;

-- Every country the age table names is known to class 07, and no other.
do $test$
declare
  named text;
  c text;
  listed text := '';
  class text;
begin
  select string_agg(m[1], ',' order by m[1]) into named from (
    select regexp_matches(prosrc, 'when ''([A-Z]{2})''', 'g') as m
    from pg_proc where oid = 'public.motion_consent_age(text)'::regprocedure
  ) x;
  -- both tables, the first and the one of today (O2-057)
  if named is distinct from (select string_agg(m[1], ',' order by m[1]) from (
    select regexp_matches(prosrc, 'when ''([A-Z]{2})''', 'g') as m from pg_proc
    where oid = 'public.motion_consent_age(text,text)'::regprocedure) x) then
    raise exception 'the two age tables name different countries';
  end if;
  begin
    -- 13 years: under every limit but 13, and there no parent is needed
    update public.motion_age_declarations set birth_year_month = pg_temp.ym(160)
      where user_id = pg_temp.uid(1);
    for c in select chr(a) || chr(b) from generate_series(65, 90) a,
        generate_series(65, 90) b order by 1 loop
      update public.motion_age_declarations set country = c
        where user_id = pg_temp.uid(1);
      class := pg_temp.class_of(1);
      if class <> '07' then listed := listed || ',' || c; end if;
    end loop;
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
  if named is null or substr(listed, 2) <> named then
    raise exception E'countries\nage table %\nrule      %', named,
      substr(listed, 2);
  end if;
end;
$test$;

-- 4) The count: every account once, all classes, numbers only, no change; and
-- days do not depend on the session's time zone.
create function pg_temp.everything() returns text language plpgsql as $$
declare
  t text;
  h text;
  r text := '';
begin
  foreach t in array array['auth.users', 'auth.sessions',
      'public.motion_age_declarations', 'public.motion_parental_consents',
      'public.motion_entitlements', 'public.motion_trial_ledger',
      'public.motion_profiles', 'public.motion_store_review_access',
      'public.motion_account_app_days', 'public.motion_account_holds',
      'public.motion_parent_mail_attempts', 'public.motion_cleanup_notices',
      'public.motion_deleted_account_receipts'] loop
    execute format('select md5(coalesce(string_agg(x::text, ''|'' '
      || 'order by x::text), '''')) from %s x', t) into h;
    r := r || h;
  end loop;
  return r;
end $$;
do $test$
declare
  before text := pg_temp.everything();
  counted text;
  wanted text;
  shown text;
  zone text;
begin
  select string_agg(c.class || '=' || c.n, ' ' order by c.class) into counted
    from public.motion_unconsented_count() c where c.class ~ '^\d\d$';
  select string_agg(z.c || '=' || (select count(*) from want w
      where left(w.class, 2) = z.c), ' ' order by z.c) into wanted
    from (select lpad(g::text, 2, '0') as c from generate_series(1, 22) g) z;
  if counted is distinct from wanted then
    raise exception E'count\n%\nwanted\n%', counted, wanted;
  end if;
  if (select sum(c.n) from public.motion_unconsented_count() c
        where c.class ~ '^\d\d$') <> (select count(*) from auth.users)
     or (select c.n from public.motion_unconsented_count() c
        where c.class = 'all') <> (select count(*) from auth.users)
     or (select c.n from public.motion_unconsented_count() c
        where c.class = 'ready')
        <> (select count(*) from want where class = '18+') then
    raise exception 'totals of the count';
  end if;
  select string_agg(c::text, ' ') into shown
    from public.motion_unconsented_count() c;
  if shown ~* '[0-9a-f]{8}-|@|[0-9a-f]{32}|[0-9]{4}-[0-9]{2}' then
    raise exception 'more than names and numbers: %', shown;
  end if;
  if pg_temp.everything() <> before then
    raise exception 'the count changed data';
  end if;
  if (select provolatile from pg_proc where oid =
        'public.motion_unconsented_count()'::regprocedure) <> 's' then
    raise exception 'the count must be STABLE (it cannot write then)';
  end if;
  foreach zone in array array['Pacific/Kiritimati', 'Pacific/Pago_Pago',
      'Europe/Berlin'] loop
    perform set_config('timezone', zone, true);
    if exists (select 1 from want w
        where pg_temp.class_of(w.n) is distinct from w.class) then
      raise exception 'the time zone % changes a class', zone;
    end if;
  end loop;
  perform set_config('timezone', 'UTC', true);
  -- '30 days' in a zone with a clock change is not 720 hours: the rule brings
  -- its own time zone.
  if not (select 'TimeZone=UTC' = any (proconfig) from pg_proc where oid =
        'public.motion_unconsented_classes(uuid)'::regprocedure) then
    raise exception 'the rule must run in UTC';
  end if;
  -- The scheduled half stores the same numbers and nothing else.
  if public.motion_unconsented_count_store() <> 25 then
    raise exception 'rows of the stored count';
  end if;
  if pg_temp.everything() <> before
     or exists (select 1 from public.motion_unconsented_count() c
        left join public.motion_unconsented_counts s on s.class = c.class
        where s.n is distinct from c.n) then
    raise exception 'storing the count';
  end if;
  delete from public.motion_unconsented_counts;
end;
$test$;

-- Six months without use (O2-055): one account per rule, each one day over six
-- months idle and different in one thing. The count changes nothing.
create function pg_temp.idle() returns text language sql as $$
  select coalesce(string_agg(c.class || '=' || c.n, ' ' order by c.class), '')
  from public.motion_idle_count() c where c.class like 'i%' and c.n > 0 $$;
do $test$
declare
  x record;
  got text;
  before text;
  over timestamptz := now() - interval '6 months' - interval '1 day';
begin
  if (select provolatile from pg_proc where oid =
        'public.motion_idle_count()'::regprocedure) <> 's' then
    raise exception 'the idle count must be STABLE (it cannot write then)';
  end if;
  begin
    delete from auth.users;
    update public.motion_cleanup_marks set since = now() - interval '400 days'
      where name like 'reports%';
    for x in select * from (values
      ('i11', 'six months and a day', 'select 1'),
      ('i01', 'six months less a day', $$update auth.users set last_sign_in_at = now() - interval '6 months' + interval '1 day'$$),
      ('i11', 'never signed in: the day of creation counts', $$update auth.users set last_sign_in_at = null$$),
      ('i01', 'never signed in, created six months less a day ago', $$update auth.users set last_sign_in_at = null, created_at = now() - interval '6 months' + interval '1 day'$$),
      ('i01', 'signed in a year ago, session refreshed yesterday', $$update auth.users set last_sign_in_at = now() - interval '1 year', created_at = now() - interval '1 year'; insert into auth.sessions (id, user_id, created_at, updated_at, refreshed_at) select gen_random_uuid(), id, now() - interval '1 year', now() - interval '1 year', (now() - interval '1 day') at time zone 'utc' from auth.users$$),
      ('i01', 'app used yesterday', $$update public.motion_account_app_days set last_day = (now() at time zone 'utc')::date - 1$$),
      ('i01', 'purchase check yesterday', $$insert into public.motion_edge_rate_limits (user_id, endpoint, window_start) values ($U, 'verify-purchase', now() - interval '1 day')$$),
      ('i02', 'no date of creation', $$update auth.users set created_at = null$$),
      ('i03', 'hold', $$insert into public.motion_account_holds values ($U, 'legal')$$),
      ('i04', 'paid in another app, long ago', $$select pg_temp.pays(200, 'choreia', 'expired', -300)$$),
      ('i05', 'trial', $$insert into public.motion_trial_ledger (user_id, store, app_id, original_transaction_id) values ($U, 'apple', 'lissom', 't200')$$),
      ('i06', 'store review', $$insert into public.motion_store_review_access (user_id, granted_at, expires_at) values ($U, now() - interval '80 days', now() - interval '1 day')$$),
      ('i07', 'blocked', $$update auth.users set banned_until = now()$$),
      ('i08', 'parent link open', $$select pg_temp.consent(200, 'pending', 1, -6)$$),
      ('i09', 'used in two apps', $$insert into public.motion_account_app_days select $U, 'lissom', last_day from public.motion_account_app_days$$),
      ('i10', 'no app day', $$delete from public.motion_account_app_days$$),
      ('i10', 'one use not recorded properly', $$insert into public.motion_account_app_days select $U, 'unknown', last_day from public.motion_account_app_days$$),
      ('i10', 'older than full reporting', $$update public.motion_cleanup_marks set since = now() - interval '1 day' where name = 'reports_lissom'$$),
      ('i10', 'one app does not report', $$delete from public.motion_cleanup_marks where name = 'reports_lissom'$$)
    ) as v(class, what, change) loop
      begin
        perform pg_temp.candidate(200);
        update auth.users set created_at = over, last_sign_in_at = over;
        update public.motion_account_app_days
          set last_day = (over at time zone 'utc')::date - 1;
        execute replace(x.change, '$U',
          quote_literal(pg_temp.uid(200)) || '::uuid');
        before := pg_temp.everything();
        got := pg_temp.idle();
        if got <> x.class || '=1' or (select c.n
            from public.motion_idle_count() c where c.class = 'all') <> 1 then
          raise exception '%: want %, got %', x.what, x.class, got;
        end if;
        if pg_temp.everything() <> before then
          raise exception 'the idle count changed data';
        end if;
        raise exception using errcode = 'P0099';
      exception when sqlstate 'P0099' then null;
      end;
    end loop;
    -- The end of August and six months: idle on 1 March, not on 28 February.
    perform pg_temp.candidate(200);
    update auth.users set created_at = '2026-08-31 12:00+00',
      last_sign_in_at = '2026-08-31 12:00+00';
    update public.motion_account_app_days set last_day = '2026-08-30';
    perform pg_temp.patch('public.motion_idle_count()', 'now()',
      'timestamptz ''2027-02-28 13:00+00''');
    if pg_temp.idle() <> 'i01=1' then raise exception '28 February'; end if;
    perform pg_temp.patch('public.motion_idle_count()', '2027-02-28', '2027-03-01');
    if pg_temp.idle() not in ('i10=1', 'i11=1') then
      raise exception '1 March: %', pg_temp.idle();
    end if;
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
end;
$test$;

-- One source: no second function carries the rule.
do $test$
declare
  names text;
begin
  select string_agg(proname, ', ' order by proname collate "C") into names
    from pg_proc where pronamespace = 'public'::regnamespace
      and prosrc like '%parental_consent_required%';
  if names is distinct from 'motion_account_needs_parent, motion_age_band, '
     || 'motion_unconsented_classes' then
    raise exception 'the rule stands in: %', names;
  end if;
end;
$test$;

-- 5) The old name and the housekeeping: no account changes, whatever the
-- interval; what they promise is done.
do $test$
declare
  users_before bigint := (select count(*) from auth.users);
  today date := (now() at time zone 'utc')::date;
begin
  if public.motion_purge_unconsented_accounts() <> 0
     or public.motion_purge_unconsented_accounts(interval '30 days') <> 0
     or public.motion_purge_unconsented_accounts(interval '0 days') <> 0
     or public.motion_purge_unconsented_accounts(interval '-90 days') <> 0
     or public.motion_purge_unconsented_accounts(null) <> 0 then
    raise exception 'the old name must answer 0';
  end if;
  if (select count(*) from auth.users) <> users_before
     or exists (select 1 from public.motion_deleted_account_receipts) then
    raise exception 'the old name deleted an account';
  end if;
  insert into public.motion_device_consents
      (device_token_digest, status, locale, created_at, expires_at)
    values
      (repeat('1', 64), 'approved', 'en', now() - interval '31 days', now()),
      (repeat('2', 64), 'approved', 'en', now() - interval '30 days', now()),
      (repeat('3', 64), 'pending', 'en', now() - interval '7 days',
        now() - interval '1 second');
  update public.motion_parental_consents set token_digest = repeat('4', 64),
      status = 'pending', expires_at = now() - interval '1 second'
    where user_id = pg_temp.uid(34);
  insert into public.motion_consent_mail_counters (counter_key, day, count)
    values ('p:o2054-old', today - 2, 1), ('p:o2054-new', today - 1, 1);
  insert into public.motion_consent_daily_salt (day, salt)
    values (today - 2, '\x00');
  insert into public.motion_cleanup_lists (taken_at, list_hash, n, rules)
    values (now() - interval '46 days', repeat('5', 64), 0, repeat('6', 64)),
           (now() - interval '44 days', repeat('7', 64), 0, repeat('6', 64));
  perform public.motion_consent_housekeeping();
  if (select string_agg(left(device_token_digest, 1) || status, ' '
        order by device_token_digest) from public.motion_device_consents)
        is distinct from '2approved 3expired' then
    raise exception 'device requests';
  end if;
  if (select status || coalesce(token_digest, '-')
        from public.motion_parental_consents
        where user_id = pg_temp.uid(34)) <> 'expired-' then
    raise exception 'an overdue link stayed open';
  end if;
  if (select string_agg(counter_key, ' ')
        from public.motion_consent_mail_counters
        where counter_key like 'p:o2054%') is distinct from 'p:o2054-new'
     or exists (select 1 from public.motion_consent_daily_salt
        where day < today - 1) then
    raise exception 'mail counters or salts';
  end if;
  if (select string_agg(left(list_hash, 1), '')
        from public.motion_cleanup_lists) is distinct from '7' then
    raise exception 'the list of 44 days must stay, the one of 46 must go';
  end if;
  if (select count(*) from auth.users) <> users_before then
    raise exception 'housekeeping deleted an account';
  end if;
  delete from public.motion_cleanup_lists;
end;
$test$;

-- 6) App days and the record of asked parents.
do $test$
declare
  today date := (now() at time zone 'utc')::date;
begin
  begin
    perform public.motion_note_app_day(pg_temp.uid(37), 'choreia');
    perform public.motion_note_app_day(pg_temp.uid(37), 'choreia');
    perform public.motion_note_app_day(pg_temp.uid(37), 'somethingelse');
    perform public.motion_note_app_day(pg_temp.uid(37), null);
    perform public.motion_note_app_day(pg_temp.uid(36), 'lissom');
    if (select string_agg(app_id || (last_day = today), ' ' order by app_id)
        from public.motion_account_app_days
        where user_id = pg_temp.uid(37))
       is distinct from 'choreiatrue unknowntrue'
       or not exists (select 1 from public.motion_account_app_days
         where user_id = pg_temp.uid(36) and app_id = 'lissom'
           and last_day = today) then
      raise exception 'app days';
    end if;
    -- a claim records the attempt, and it outlives the request row
    if public.motion_consent_request_claim(pg_temp.uid(41), repeat('a', 64),
         repeat('b', 64), repeat('c', 64), 'en',
         now() + interval '7 days') <> 'ok' then
      raise exception 'claim';
    end if;
    delete from public.motion_parental_consents
      where user_id = pg_temp.uid(41);
    if not exists (select 1 from public.motion_parent_mail_attempts
         where user_id = pg_temp.uid(41) and first_day = today) then
      raise exception 'the attempt was not recorded or did not stay';
    end if;
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
end;
$test$;

-- A sign-up that brings an approval from the device: a parent was asked,
-- whatever the age band says about it by then. Without one nothing is recorded.
do $test$
declare
  n integer;
begin
  begin
    for n in 80..82 loop
      insert into auth.users (id, instance_id, aud, role, email,
          encrypted_password, raw_user_meta_data, created_at, updated_at)
        values (pg_temp.uid(n), '00000000-0000-0000-0000-000000000000',
          'authenticated', 'authenticated', 'o2054-' || n || '@motion.test',
          'x', jsonb_build_object('motion_age', jsonb_strip_nulls(
            jsonb_build_object('birth_year_month', pg_temp.ym(174),
              'country', 'DE', 'policy_version', 'v1', 'device_consent_token',
              case n when 80 then repeat('t', 32) when 81 then '' end))),
          now(), now());
    end loop;
    set constraints all immediate;
    if (select string_agg(right(user_id::text, 2), ',')
          from public.motion_parent_mail_attempts
          where user_id in (pg_temp.uid(80), pg_temp.uid(81), pg_temp.uid(82)))
       is distinct from '80' then
      raise exception 'approval brought by a sign-up';
    end if;
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
end;
$test$;

-- 6b) The real call by the server role is refused, not only the listed right.
do $test$
declare
  f text;
  m text;
begin
  foreach f in array array[
    'motion_cleanup_approve(1, ''x'', ''{}''::jsonb)',
    'motion_cleanup_begin(1, array[''x''], array[''x''], array[''x''], now(), now())',
    'motion_cleanup_delete_one(1, array[''x''], ''x'')'] loop
    begin
      set local role service_role;
      execute 'select public.' || f;
      raise exception 'service_role could call %', f;
    exception when insufficient_privilege then
      get stacked diagnostics m = message_text;
      if m <> 'permission denied for function ' || split_part(f, '(', 1) then
        raise exception 'refused for another reason: %', m;
      end if;
    end;
  end loop;
  if current_user = 'service_role' then
    raise exception 'the role was not given back';
  end if;
end;
$test$;

-- 7) A run. Only for this test, and rolled back: the right to execute.
do $test$
declare
  f text;
begin
  if not (select rolsuper from pg_roles where rolname = current_user) then
    begin
      perform public.motion_cleanup_delete_one(1, array['x'], 'x');
      raise exception 'the owner could call the deletion';
    exception when insufficient_privilege then null;
    end;
  end if;
  foreach f in array array[
    'public.motion_cleanup_approve(integer, text, jsonb)',
    'public.motion_cleanup_begin(bigint, text[], text[], text[], timestamptz, timestamptz)',
    'public.motion_cleanup_delete_one(bigint, text[], text)'] loop
    execute format('grant execute on function %s to current_user', f);
  end loop;
end;
$test$;
-- These accounts stop every run; each comes back below, alone.
delete from auth.users where id in (select pg_temp.uid(n) from want
  where left(class, 2) in ('05', '13', '19') or n = 49);
delete from want where left(class, 2) in ('05', '13', '19') or n = 49;
delete from public.motion_deleted_account_receipts;

create function pg_temp.statement() returns jsonb language sql as $$
  select jsonb_build_object('scope', 'test', 'numbers_per_class', 'test',
    'memberships', '0', 'other_apps', 'none', 'backup', 'today',
    'log_receipt', 'test', 'written_at', now()) $$;
create function pg_temp.refused(why text, statement text) returns void
language plpgsql as $$
begin
  begin
    execute statement;
  exception when sqlstate 'P0015' then
    if sqlerrm not like '%' || why || '%' then
      raise exception 'refused with "%", expected "%"', sqlerrm, why;
    end if;
    return;
  end;
  raise exception 'NOT refused: %', why;
end $$;
create temp table keep (old text[], new text[]);
create function pg_temp.plan() returns text[] language sql as $$
  select public.motion_cleanup_plan(old, new) from keep $$;

do $test$
declare
  l text[] := public.motion_unconsented_list();
begin
  -- a list holds the candidates, ready or not, as digests
  if cardinality(l) <> (select count(*)
        from public.motion_unconsented_classes() c where c.class = '18')
     or l[1] !~ '^[0-9a-f]{64}$' then
    raise exception 'list';
  end if;
  insert into keep values (l, l);
  -- first seen today, 6 days and 23 hours ago: nobody
  perform pg_temp.refused('old_list', 'select pg_temp.plan()');
  update public.motion_cleanup_lists set taken_at = now() - interval '167 hours';
  perform pg_temp.refused('old_list', 'select pg_temp.plan()');
  update public.motion_cleanup_lists set taken_at = now() - interval '168 hours';
  -- the newer list must be of today
  perform pg_temp.refused('new_list', 'select pg_temp.plan()');
  perform public.motion_unconsented_list();
  -- a changed or a missing list
  perform pg_temp.refused('old_list', 'select public.motion_cleanup_plan('
    || 'old || repeat(''9'', 64), new) from keep');
  perform pg_temp.refused('new_list',
    'select public.motion_cleanup_plan(old, new[2:]) from keep');
  perform pg_temp.refused('old_list',
    'select public.motion_cleanup_plan(null, new) from keep');
  -- too old
  update public.motion_cleanup_lists set taken_at = now() - interval '46 days'
    where taken_at < now();
  perform pg_temp.refused('old_list', 'select pg_temp.plan()');
  update public.motion_cleanup_lists set taken_at = now() - interval '8 days'
    where taken_at < now();
  -- only who is ready
  if pg_temp.plan() is distinct from (select array_agg(d order by d collate "C")
       from (select pg_temp.dig(n) as d from want where class = '18+') x) then
    raise exception 'plan';
  end if;
  -- on today's list only: not in the plan
  begin
    perform pg_temp.candidate(60);
    l := public.motion_unconsented_list();
    if pg_temp.class_of(60) <> '18+' or not pg_temp.dig(60) = any (l)
       or pg_temp.dig(60) = any (select unnest(
         public.motion_cleanup_plan(old, l)) from keep) then
      raise exception 'an account of only one list is in the plan';
    end if;
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
end;
$test$;

-- Reasons to stop, one at a time; nothing else is wrong each time.
create function pg_temp.stops() returns text language sql as $$
  select coalesce(string_agg(s, ','), 'none')
  from public.motion_cleanup_stops() s $$;
do $test$
declare
  x record;
  got text;
begin
  perform public.motion_unconsented_count_store();
  if pg_temp.stops() <> 'no_count_of_last_month' then
    raise exception 'a count of today is no comparison: %', pg_temp.stops();
  end if;
  update public.motion_unconsented_counts set taken_at = now() - interval '46 days';
  if pg_temp.stops() <> 'no_count_of_last_month' then
    raise exception 'a count of 46 days is no comparison: %', pg_temp.stops();
  end if;
  update public.motion_unconsented_counts set taken_at = now() - interval '20 days';
  if pg_temp.stops() <> 'none' then
    raise exception 'no reason expected: %', pg_temp.stops();
  end if;
  for x in select * from (values
    ('class_05_not_empty',
      $$select pg_temp.candidate(70); update public.motion_age_declarations set birth_year_month = pg_temp.ym(132) where user_id = pg_temp.uid(70)$$),
    ('class_06_not_empty,rules_changed,dropped_to_zero_unexplained', $$select pg_temp.new_status()$$),
    ('class_13_not_empty',
      $$select pg_temp.candidate(70); update auth.users set banned_until = now() where id = pg_temp.uid(70)$$),
    ('class_19_not_empty',
      $$select pg_temp.candidate(70); update auth.users set created_at = null where id = pg_temp.uid(70)$$),
    ('unknown_hold_reason',
      $$insert into public.motion_account_holds values (pg_temp.uid(40), 'whatever')$$),
    ('unknown_linked_table',
      $$create table public.motion_something_new (user_id uuid references auth.users(id) on delete cascade)$$),
    ('unknown_linked_table',
      $$create table public.motion_something_new (user_id uuid references auth.users(id) on delete set null)$$),
    ('unknown_linked_table',
      $$alter table public.motion_profiles drop constraint motion_profiles_user_id_fkey, add foreign key (user_id) references auth.users(id)$$),
    ('rules_changed,dropped_to_zero_unexplained',
      $$select pg_temp.patch('public.motion_consent_age(text)', '''FR'' then 15', '''FR'' then 14')$$),
    ('grew_too_fast',
      $$update public.motion_unconsented_counts set n = 2 where class = '18'$$),
    ('dropped_to_zero_unexplained',
      $$insert into public.motion_account_holds select c.user_id, 'support' from public.motion_unconsented_classes() c where c.class = '18'$$),
    ('classes_do_not_add_up,rules_changed,dropped_to_zero_unexplained',
      $$select pg_temp.patch('public.motion_unconsented_classes(uuid)', 'when paid then ''09''', 'when paid then ''99''')$$)
  ) as v(why, change) loop
    begin
      execute x.change;
      got := pg_temp.stops();
      if got <> x.why then
        raise exception 'expected %, got %', x.why, got;
      end if;
      raise exception using errcode = 'P0099';
    exception when sqlstate 'P0099' then null;
    end;
  end loop;
end;
$test$;

-- Newer auth services only: a person sent by a company's directory would stay
-- behind with name and mail address, so one such row stops every run.
do $test$
begin
  if to_regclass('auth.scim_users') is null then
    raise notice 'auth.scim_users is not there: its stop is not tried';
    return;
  end if;
  begin
    execute $$insert into auth.sso_providers (id) values (pg_temp.uid(900))$$;
    execute $$insert into auth.scim_users (id, sso_provider_id, resource)
      values (pg_temp.uid(901), pg_temp.uid(900), '{"userName": "invented"}')$$;
    if pg_temp.stops() <> 'directory_user_stays_behind' then
      raise exception 'a directory user must stop the run: %', pg_temp.stops();
    end if;
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
end;
$test$;

-- The same on every version of the auth service: where the directory does not
-- exist, a table of ours takes its place in the installed function. Empty it
-- is accepted although it only lets go of a deleted account; with one row it
-- is not.
create function pg_temp.directory() returns void language plpgsql as $$
begin
  if to_regclass('auth.scim_users') is null then
    create table public.motion_test_directory (
      user_id uuid references auth.users (id) on delete set null);
    perform pg_temp.patch('public.motion_cleanup_stops()',
      'auth.scim_users', 'public.motion_test_directory');
  end if;
end $$;
create function pg_temp.directory_row(p_user uuid) returns void
language plpgsql as $$
begin
  if to_regclass('auth.scim_users') is null then
    insert into public.motion_test_directory values (p_user);
  else
    execute 'insert into auth.sso_providers (id) values ($1)'
      using pg_temp.uid(900);
    execute 'insert into auth.scim_users (id, sso_provider_id, resource, user_id)'
      || ' values ($1, $2, ''{"userName": "invented"}'', $3)'
      using pg_temp.uid(901), pg_temp.uid(900), p_user;
  end if;
end $$;
do $test$
begin
  begin
    perform pg_temp.directory();
    if pg_temp.stops() <> 'none' then
      raise exception 'an empty directory must not stop a run: %', pg_temp.stops();
    end if;
    perform pg_temp.directory_row(null);
    if pg_temp.stops() <> 'directory_user_stays_behind' then
      raise exception 'a directory user must stop the run: %', pg_temp.stops();
    end if;
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
end;
$test$;

-- The approval: number, fingerprint and six filled lines.
create function pg_temp.approval(n integer, h text, s jsonb) returns text
language sql as $$
  select format('select public.motion_cleanup_approve(%L, %L, %L)', n, h, s) $$;
do $test$
declare
  p text[] := pg_temp.plan();
  h text := public.motion_digest_list_hash(p);
  s jsonb := pg_temp.statement();
  k text;
begin
  if h <> encode(sha256(convert_to(array_to_string(p, E'\n'), 'UTF8')), 'hex')
  then
    raise exception 'the fingerprint is not the SHA-256 of the sorted lines';
  end if;
  foreach k in array array['scope', 'numbers_per_class', 'memberships',
      'other_apps', 'backup', 'log_receipt'] loop
    perform pg_temp.refused('statement_line: ' || k, pg_temp.approval(3, h, s - k));
    perform pg_temp.refused('statement_line: ' || k,
      pg_temp.approval(3, h, s || jsonb_build_object(k, ' ')));
  end loop;
  perform pg_temp.refused('statement_age', pg_temp.approval(3, h,
    s || jsonb_build_object('written_at', now() - interval '48 hours')));
  perform pg_temp.refused('statement_age',
    pg_temp.approval(3, h, s - 'written_at'));
  perform pg_temp.refused('statement_line', pg_temp.approval(3, h, null));
  perform pg_temp.refused('approval_invalid', pg_temp.approval(11, h, s));
  perform pg_temp.refused('approval_invalid', pg_temp.approval(0, h, s));
  perform pg_temp.refused('approval_invalid', pg_temp.approval(3, null, s));
end;
$test$;

create function pg_temp.approve(age interval) returns bigint
language plpgsql as $$
declare
  r bigint;
begin
  r := public.motion_cleanup_approve(cardinality(pg_temp.plan()),
    public.motion_digest_list_hash(pg_temp.plan()), pg_temp.statement());
  update public.motion_cleanup_runs set approved_at = approved_at - age
    where id = r;
  return r;
end $$;
-- everything right, unless a case changes one argument
create function pg_temp.start(r bigint, l text[] default null,
  no_log boolean default false, clock interval default '0',
  backup interval default '29 hours') returns text[] language sql as $$
  select public.motion_cleanup_begin(r, old, new,
    case when no_log then null else coalesce(l,
      (select coalesce(array_agg(user_id_digest), '{}')
         from public.motion_deleted_account_receipts)) end,
    clock_timestamp() + clock, now() - backup) from keep $$;

-- What the start refuses. Each time everything else is right.
do $test$
declare
  before text := pg_temp.everything();
  r bigint := pg_temp.approve('47 hours');
  late bigint := pg_temp.approve('48 hours');
  other bigint;
  x record;
begin
  perform pg_temp.refused('not_approved', 'select pg_temp.start(999999)');
  perform pg_temp.refused('not_approved', format('select pg_temp.start(%s)', late));
  for x in select * from (values
    ('log_incomplete', 'no_log => true'),
    ('log_ahead', 'l => array[repeat(''d'', 64)]'),
    ('clock', 'clock => ''-6 minutes'''), ('clock', 'clock => ''6 minutes'''),
    ('clock', 'clock => null'),
    ('backup', 'backup => ''31 hours'''), ('backup', 'backup => null'),
    ('backup', 'backup => ''-1 hour''')
  ) as v(why, arg) loop
    perform pg_temp.refused(x.why,
      format('select pg_temp.start(%s, %s)', r, x.arg));
  end loop;
  -- a receipt the log does not have; a null in the log does not hide it
  insert into public.motion_deleted_account_receipts (user_id_digest)
    values (repeat('d', 64));
  perform pg_temp.refused('log_incomplete',
    format('select pg_temp.start(%s, l => ''{}'')', r));
  perform pg_temp.refused('log_incomplete',
    format('select pg_temp.start(%s, l => array[null]::text[])', r));
  delete from public.motion_deleted_account_receipts;
  -- the list changed by one after the approval
  insert into public.motion_account_holds values (pg_temp.uid(46), 'support');
  perform pg_temp.refused('list_changed', format('select pg_temp.start(%s)', r));
  delete from public.motion_account_holds where user_id = pg_temp.uid(46);
  -- (lifting it took the notice; put it back for the next case)
  insert into public.motion_cleanup_notices
    values (pg_temp.uid(46), now() - interval '14 days', true);
  -- the same number, other people
  other := public.motion_cleanup_approve(3, repeat('0', 64), pg_temp.statement());
  perform pg_temp.refused('list_changed', format('select pg_temp.start(%s)', other));
  -- a reason to stop
  update public.motion_unconsented_counts set n = 0 where class = '18';
  perform pg_temp.refused('grew_too_fast', format('select pg_temp.start(%s)', r));
  update public.motion_unconsented_counts set n = 9 where class = '18';
  if pg_temp.everything() <> before then
    raise exception 'a refused start changed data';
  end if;
end;
$test$;

-- 10 accounts are allowed, 11 are not.
do $test$
declare
  extra integer;
  l text[];
  r bigint;
begin
  foreach extra in array array[7, 8] loop
    begin
      for i in 1..extra loop perform pg_temp.candidate(100 + i); end loop;
      l := public.motion_unconsented_list();
      insert into public.motion_cleanup_lists (taken_at, list_hash, n, rules)
        select now() - interval '8 days', public.motion_digest_list_hash(l),
          cardinality(l), public.motion_unconsented_fingerprint();
      update keep set old = l, new = l;
      if cardinality(pg_temp.plan()) <> extra + 3 then
        raise exception 'plan of %', cardinality(pg_temp.plan());
      end if;
      insert into public.motion_cleanup_runs (n, fingerprint)
        values (10, public.motion_digest_list_hash(pg_temp.plan()))
        returning id into r;
      if extra = 7 then
        perform pg_temp.start(r);
      else
        perform pg_temp.refused('too_many', format('select pg_temp.start(%s)', r));
      end if;
      raise exception using errcode = 'P0099';
    exception when sqlstate 'P0099' then null;
    end;
  end loop;
end;
$test$;

-- The deletion itself.
create function pg_temp.del(r bigint, p text[], d text) returns text
language sql as $$
  select format('select public.motion_cleanup_delete_one(%s, %L, %L)', r, p, d) $$;
do $test$
declare
  r bigint := pg_temp.approve('0');
  second bigint := pg_temp.approve('0');
  p text[] := pg_temp.plan();
  users_before bigint := (select count(*) from auth.users);
  lost text;
  got text;
begin
  perform pg_temp.refused('not_running', pg_temp.del(r, p, pg_temp.dig(1)));
  p := pg_temp.start(r);
  -- the approval works once; a second run does not start beside it
  perform pg_temp.refused('not_approved', format('select pg_temp.start(%s)', r));
  perform pg_temp.refused('other_run', format('select pg_temp.start(%s)', second));
  -- somebody who is not on the list, also with a list that was changed
  perform pg_temp.refused('not_on_list', pg_temp.del(r, p, pg_temp.dig(41)));
  perform pg_temp.refused('not_on_list',
    pg_temp.del(r, p || pg_temp.dig(41), pg_temp.dig(41)));
  perform pg_temp.refused('not_on_list',
    pg_temp.del(r, p || null::text, pg_temp.dig(41)));
  perform pg_temp.refused('not_on_list', pg_temp.del(r, null, pg_temp.dig(1)));
  perform pg_temp.refused('not_on_list', pg_temp.del(r, p, null));
  -- no receipt, no deletion (the trigger is there but writes nothing)
  begin
    execute 'create or replace function public.motion_record_deleted_account()'
      || ' returns trigger language plpgsql as ''begin return old; end''';
    perform pg_temp.refused('no_receipt', pg_temp.del(r, p, pg_temp.dig(1)));
    if not exists (select 1 from auth.users where id = pg_temp.uid(1)) then
      raise exception 'deleted without a receipt';
    end if;
    -- gone without a trace is not "deleted by its owner"
    delete from auth.users where id = pg_temp.uid(46);
    perform pg_temp.refused('no_receipt', pg_temp.del(r, p, pg_temp.dig(46)));
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
  -- a receipt that is already there: this is a restored database
  begin
    insert into public.motion_deleted_account_receipts (user_id_digest)
      values (pg_temp.dig(1));
    perform pg_temp.refused('receipt_before', pg_temp.del(r, p, pg_temp.dig(1)));
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
  -- too late
  begin
    update public.motion_cleanup_runs
      set started_at = now() - interval '15 minutes' where id = r;
    perform pg_temp.refused('not_running', pg_temp.del(r, p, pg_temp.dig(1)));
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
  -- a reason to stop that came up after the start: refused, the account stays
  begin
    perform pg_temp.directory();
    perform pg_temp.directory_row(pg_temp.uid(1));
    perform pg_temp.refused('stop: directory_user_stays_behind',
      pg_temp.del(r, p, pg_temp.dig(1)));
    if not exists (select 1 from auth.users where id = pg_temp.uid(1))
       or (select state || deleted || kept from public.motion_cleanup_runs
             where id = r) <> 'running00' then
      raise exception 'a reason to stop during the run did not keep the account';
    end if;
    raise exception using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
  -- paid after the approval: kept
  perform pg_temp.pays(28, 'ostinato', 'active', 9);
  -- (one statement each: a statement does not see its own function's changes)
  got := public.motion_cleanup_delete_one(r, p, pg_temp.dig(28));
  if got <> 'kept' or not exists (select 1 from auth.users where id = pg_temp.uid(28)) then
    raise exception 'somebody who paid meanwhile was deleted';
  end if;
  -- the approved candidate goes, alone, with a receipt
  got := public.motion_cleanup_delete_one(r, p, pg_temp.dig(1));
  if got <> 'deleted'
     or exists (select 1 from auth.users where id = pg_temp.uid(1))
     or not public.motion_was_account_deleted(pg_temp.uid(1))
     or (select count(*) from auth.users) <> users_before - 1 then
    raise exception 'deletion';
  end if;
  -- deleted by its owner meanwhile
  delete from auth.users where id = pg_temp.uid(46);
  got := public.motion_cleanup_delete_one(r, p, pg_temp.dig(46));
  if got <> 'gone'
     or (select state || deleted || kept from public.motion_cleanup_runs
           where id = r) <> 'done12' then
    raise exception 'end of the run';
  end if;
  perform pg_temp.refused('not_running', pg_temp.del(r, p, pg_temp.dig(1)));
  -- every other account is still there
  select string_agg(w.what, ', ') into lost from want w
    where w.n not in (1, 46) and not exists (
      select 1 from auth.users u where u.id = pg_temp.uid(w.n));
  if lost is not null then raise exception 'also gone: %', lost; end if;
  -- a stopped approval cannot start, a finished run cannot be changed
  perform public.motion_cleanup_stop(second);
  perform public.motion_cleanup_stop(r);
  perform pg_temp.refused('not_approved', format('select pg_temp.start(%s)', second));
  if (select state from public.motion_cleanup_runs where id = r) <> 'done' then
    raise exception 'stop changed a finished run';
  end if;
end;
$test$;

-- 8) The schedules: none after the installation; without pg_cron they say so.
do $test$
declare
  a text;
  b text;
  jobs text;
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if exists (select 1 from cron.job where jobname in
        ('motion-unconsented-count', 'motion-consent-housekeeping')) then
      raise exception 'the installation registered a schedule';
    end if;
  else
    a := public.motion_schedule_unconsented_count();
    b := public.motion_schedule_consent_housekeeping();
    if a <> 'pg_cron not installed' or b <> 'pg_cron not installed' then
      raise exception 'without pg_cron: %, %', a, b;
    end if;
    begin
      create extension pg_cron;
    exception when others then
      raise notice 'pg_cron cannot be created here (%); see unconsented_accounts_local.py', sqlerrm;
      return;
    end;
  end if;
  for i in 1..2 loop
    a := public.motion_schedule_unconsented_count();
    b := public.motion_schedule_consent_housekeeping();
    if a <> 'registered, switched off' or b <> a then
      raise exception 'registering: %, %', a, b;
    end if;
    select string_agg(concat_ws('|', jobname, schedule, command, active), E'\n'
        order by jobname collate "C") into jobs from cron.job
      where jobname in ('motion-unconsented-count', 'motion-consent-housekeeping');
    if jobs is distinct from
       'motion-consent-housekeeping|17 4 * * *|select public.motion_consent_housekeeping()|f'
       || E'\n'
       || 'motion-unconsented-count|7 4 1 * *|select public.motion_unconsented_count_store()|f'
    then
      raise exception E'schedules, call %:\n%', i, jobs;
    end if;
    -- somebody switches one on: registering again switches it off
    perform cron.alter_job(jobid, active := true) from cron.job
      where jobname = 'motion-consent-housekeeping';
  end loop;
end;
$test$;

rollback;
