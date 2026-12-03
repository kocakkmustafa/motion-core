-- OST-060 (KARAR H-22): which database functions the client roles may execute.
--
-- `motion_was_account_deleted(uuid)` is executable by `anon` ON PURPOSE: every
-- Motion app reads its deletion receipt with a session-less client (so the
-- receipt stays readable after Auth discarded an expired session), and the
-- frozen apps (pinned to an older Core) do the same. Revoking it would leave
-- the local account files of a deleted account on those devices forever. This
-- file pins the rest of the boundary so that nothing else is added: any NEW
-- function that anon (or authenticated) can run, any table access for anon, or
-- any widening of the receipt lookup fails here.
--
-- Scope: this proves the state of a LOCAL stack (supabase/config.toml has
-- auto_expose_new_tables = false). A hosted project with Supabase's default
-- privileges can grant more (e.g. EXECUTE on motion_account_restricted to
-- anon); that is a live read, not something this file can show.
--
-- Known, accepted pure helpers: four functions of the age/consent migrations
-- were created without a REVOKE, so PostgreSQL's default PUBLIC EXECUTE
-- reaches anon and authenticated. They read no table, take plain arguments and
-- are only called from SECURITY DEFINER functions or triggers (the clients
-- never call them). Closing them needs a migration (REVOKE ... FROM PUBLIC /
-- anon), which H-22 did not ask for; they are listed here, separately and with
-- this reason, so that any OTHER function still fails the test. The lists are
-- checked in both directions: a listed function must exist and hold the listed
-- grant (step 0), so the migration that closes the helpers (OST-191) fails
-- this test until it removes their names from the helper list in the same
-- change; a rename or a lost grant is caught the same way.
--
-- Run against a disposable local Supabase only (psql -v ON_ERROR_STOP=1;
-- everything rolls back).
begin;

-- 1) Allow-lists. Extension-owned functions are not ours and are skipped.
--    Functions are compared by OID (the text form of a regprocedure depends on
--    the search_path).
do $test$
declare
  unexpected text;
  -- The lists are signatures (text), resolved below: a name that no longer
  -- exists must fail with its own message, not with a bare cast error.
  anon_sigs text[] := array[
    'public.motion_was_account_deleted(uuid)'
  ];
  helper_sigs text[] := array[
    'public.motion_consent_age(text)',
    'public.motion_age_years(text, date)',
    'public.motion_age_band(text, text, date)',
    'public.motion_consent_no_revive()'
  ];
  authenticated_sigs text[] := array[
    'public.motion_was_account_deleted(uuid)',
    'public.motion_has_active_membership(text)',
    'public.motion_account_restricted(uuid)',
    'public.motion_record_age_declaration(text, text, text)'
  ];
  anon_ok oid[];
  helper_ok oid[];
  authenticated_ok oid[];
  sig text;
begin
  -- 0) The lists must match the database in BOTH directions. A function that
  --    is executable but not listed fails in 1) below; a listed function that
  --    no longer exists (renamed, dropped) or no longer has the listed grant
  --    (revoked: the list is stale, or the grant was lost by accident) fails
  --    here, so the lists cannot drift away from the real boundary.
  foreach sig in array anon_sigs || helper_sigs || authenticated_sigs loop
    if to_regprocedure(sig) is null then
      raise exception 'allow-listed function does not exist (renamed or dropped? update the list): %', sig;
    end if;
  end loop;
  anon_ok := array(select to_regprocedure(s)::oid from unnest(anon_sigs) s);
  helper_ok := array(select to_regprocedure(s)::oid from unnest(helper_sigs) s);
  authenticated_ok := array(
    select to_regprocedure(s)::oid from unnest(authenticated_sigs) s);

  foreach sig in array anon_sigs || helper_sigs loop
    if not has_function_privilege('anon', to_regprocedure(sig), 'execute') then
      raise exception 'listed for anon but anon cannot execute it (stale list entry or lost grant): %', sig;
    end if;
  end loop;
  foreach sig in array authenticated_sigs || helper_sigs loop
    if not has_function_privilege('authenticated', to_regprocedure(sig), 'execute') then
      raise exception 'listed for authenticated but authenticated cannot execute it (stale list entry or lost grant): %', sig;
    end if;
  end loop;

  select string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text)
    into unexpected
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.prokind = 'f'
    and not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_proc'::regclass and d.objid = p.oid
        and d.deptype = 'e'
    )
    and has_function_privilege('anon', p.oid, 'execute')
    and p.oid <> all (anon_ok || helper_ok);
  if unexpected is not null then
    raise exception 'anon can execute functions that are not on the allow-list: %',
      unexpected;
  end if;

  if not has_function_privilege('anon',
       'public.motion_was_account_deleted(uuid)', 'execute') then
    raise exception 'anon must keep motion_was_account_deleted (all apps read their deletion receipt without a session)';
  end if;

  select string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text)
    into unexpected
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.prokind = 'f'
    and not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_proc'::regclass and d.objid = p.oid
        and d.deptype = 'e'
    )
    and has_function_privilege('authenticated', p.oid, 'execute')
    and p.oid <> all (authenticated_ok || helper_ok);
  if unexpected is not null then
    raise exception 'authenticated can execute functions that are not on the allow-list: %',
      unexpected;
  end if;
end;
$test$;

-- 1b) anon touches no table at all (table- or column-level), and every
--     SECURITY DEFINER function has a fixed search_path (the usual Supabase
--     advisor finding).
do $test$
declare
  offenders text;
begin
  select string_agg(c.oid::regclass::text, ', ' order by c.oid::regclass::text)
    into offenders
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relkind in ('r', 'p', 'v', 'm', 'f')
    and (
      has_table_privilege('anon', c.oid,
        'select,insert,update,delete,truncate,references,trigger')
      or has_any_column_privilege('anon', c.oid,
        'select,insert,update,references')
    );
  if offenders is not null then
    raise exception 'anon has table or column privileges on: %', offenders;
  end if;

  select string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text)
    into offenders
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.prokind = 'f'
    and p.prosecdef
    and not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_proc'::regclass and d.objid = p.oid
        and d.deptype = 'e'
    )
    and not exists (
      select 1 from unnest(coalesce(p.proconfig, '{}'::text[])) as setting
      where setting like 'search_path=%'
    );
  if offenders is not null then
    raise exception 'SECURITY DEFINER functions without a fixed search_path: %',
      offenders;
  end if;
end;
$test$;

-- 2) What anon can learn from the receipt lookup: a yes/no for a UUID it
--    already holds, and nothing that tells a live account from one that never
--    existed (both are false).
do $test$
declare
  alive uuid := 'aaaaaaaa-6000-4600-8600-aaaaaaaaaaaa';
  gone uuid := 'bbbbbbbb-6000-4600-8600-bbbbbbbbbbbb';
  never uuid := 'cccccccc-6000-4600-8600-cccccccccccc';
  answer boolean;
  rejected boolean := false;
  msg text;
  state text;
begin
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password,
     raw_user_meta_data, created_at, updated_at)
  values
    (alive, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'priv-alive@motion.test', 'x', '{}'::jsonb, now(), now()),
    (gone, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'priv-gone@motion.test', 'x', '{}'::jsonb, now(), now());
  delete from auth.users where id = gone;

  set local role anon;

  if public.motion_was_account_deleted(gone) is not true then
    raise exception 'anon: a deleted account must read true';
  end if;
  if public.motion_was_account_deleted(alive) is distinct from false then
    raise exception 'anon: a live account must read false';
  end if;
  if public.motion_was_account_deleted(never) is distinct from false then
    raise exception 'anon: an unknown id must read false (same as a live account)';
  end if;
  -- NULL input is a plain false, never an error that tells something else.
  answer := public.motion_was_account_deleted(null);
  if answer is distinct from false then
    raise exception 'anon: a null id must read false, got %', answer;
  end if;

  -- An invalid id fails at the type, with the caller's own text and nothing
  -- of ours: no table, schema, digest or function internals in the message.
  begin
    execute 'select public.motion_was_account_deleted(''not-a-uuid'')';
  exception when invalid_text_representation then
    get stacked diagnostics msg = message_text, state = returned_sqlstate;
    rejected := true;
    if msg ~* '(receipt|digest|sha256|auth\.|public\.|motion_|search_path|convert_to)' then
      raise exception 'the error text leaks internals: %', msg;
    end if;
  end;
  if not rejected then
    raise exception 'an invalid uuid must be rejected with 22P02';
  end if;

  -- The receipt table and the account table themselves stay closed.
  begin
    perform 1 from public.motion_deleted_account_receipts limit 1;
    raise exception 'anon must not read the receipt table';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform 1 from auth.users limit 1;
    raise exception 'anon must not read auth.users';
  exception when insufficient_privilege then
    null;
  end;

  reset role;
end;
$test$;

-- 3) The lookup keeps its shape: STABLE, SECURITY DEFINER (anon cannot read
--    the receipt table itself, so an invoker function would stop working),
--    fixed search_path, a single uuid argument, a boolean result. A changed
--    body or signature must be a conscious change, not an accident.
do $test$
declare
  f record;
begin
  select p.provolatile, p.prosecdef, p.prorettype::regtype::text as ret,
         p.proconfig, pg_get_function_arguments(p.oid) as args
    into f
  from pg_proc p
  where p.oid = 'public.motion_was_account_deleted(uuid)'::regprocedure;
  if f.provolatile <> 's' or not f.prosecdef or f.ret <> 'boolean'
     or f.args <> 'p_user_id uuid'
     or f.proconfig is null
     or not exists (
       select 1 from unnest(f.proconfig) as setting
       where setting like 'search_path=%'
     ) then
    raise exception 'motion_was_account_deleted changed shape: %', to_jsonb(f);
  end if;
end;
$test$;

rollback;
