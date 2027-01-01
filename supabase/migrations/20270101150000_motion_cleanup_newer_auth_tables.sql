-- O2-054: the clean-up of unconfirmed accounts knows two newer tables of the
-- auth service. Without this every run on such a project stops with
-- 'unknown_linked_table'.
--   * auth.mfa_recovery_code_sets: goes with the account (cascade), and its
--     codes go with it. Known from now on.
--   * auth.scim_users (people sent by a company's directory): does NOT go with
--     the account, only its link is emptied. It is accepted while it is empty;
--     one row in it is a reason of its own to stop.
-- A table nobody judged still stops every run, and so does a known one that no
-- longer goes with the account.
--
-- Works the same where these tables do not exist yet. Applying this removes
-- and changes no row, schedules nothing and gives no right: the function
-- keeps its owner-only rights.

set local lock_timeout = '5s';

-- Why a run may not start now, whoever is on the list. Read only; also part
-- of the monthly check. Empty = no reason. There is no way to override one.
create or replace function public.motion_cleanup_stops()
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
  v_rows boolean;
  v_scim oid := to_regclass('auth.scim_users');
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
      and not (k.confdeltype = 'n' and k.conrelid is not distinct from v_scim)
      and (k.confdeltype <> 'c' or s.nspname || '.' || r.relname not in (
        'auth.identities', 'auth.mfa_factors',
        'auth.mfa_recovery_code_sets', 'auth.oauth_authorizations',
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
  -- This one lets go of a deleted account and keeps its name and mail address.
  -- So it is accepted only while it is empty.
  if v_scim is not null then
    execute 'select exists (select 1 from auth.scim_users)' into v_rows;
    if v_rows then
      return next 'directory_user_stays_behind';
    end if;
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
