begin;

do $test$
declare
  alice uuid := '11111111-1111-1111-1111-111111111111';
  bob uuid := '22222222-2222-2222-2222-222222222222';
  count_rows integer;
begin
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password, created_at, updated_at)
  values
    (alice, '00000000-0000-0000-0000-000000000000',
      'authenticated', 'authenticated', 'alice@motion.test', 'x', now(), now()),
    (bob, '00000000-0000-0000-0000-000000000000',
      'authenticated', 'authenticated', 'bob@motion.test', 'x', now(), now());

  insert into public.motion_profiles (user_id, display_name)
    values (alice, 'Alice'), (bob, 'Bob');
  insert into public.motion_store_review_access (user_id, expires_at)
    values (alice, now() + interval '30 days');
  insert into public.motion_entitlements
    (user_id, app_id, store, product_id, original_transaction_id,
     state, expires_at, verified_at)
  values
    (alice, 'jablab', 'apple', 'jablab.monthly', 'alice-jab-1',
     'active', now() + interval '30 days', now()),
    (bob, 'gravita', 'google', 'gravita.monthly', 'bob-grav-1',
     'active', now() + interval '30 days', now());

  insert into public.motion_entitlements
    (user_id, app_id, store, product_id, original_transaction_id,
     state, expires_at, verified_at)
  values
    (alice, 'choreia', 'apple', 'choreia.monthly', 'alice-chor-expired',
     'active', now() - interval '1 day', now());

  begin
    insert into public.motion_entitlements
      (user_id, app_id, store, product_id, original_transaction_id,
       state, expires_at, verified_at)
    values
      (alice, 'gravita', 'apple', 'gravita.monthly', 'alice-jab-1',
       'active', now() + interval '30 days', now());
    raise exception 'one store transaction granted two apps';
  exception when unique_violation then
    null;
  end;

  if exists (
    select 1
    from (values ('public.motion_profiles'), ('public.motion_entitlements'),
      ('public.motion_deleted_account_receipts')) as targets(table_name)
    cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) as rights(privilege)
    where not has_table_privilege('service_role', targets.table_name, rights.privilege)
  ) then
    raise exception 'server CRUD privilege boundary failed';
  end if;

  if has_table_privilege('anon', 'public.motion_profiles', 'SELECT')
    or has_table_privilege('anon', 'public.motion_entitlements', 'SELECT')
    or has_column_privilege('authenticated',
      'public.motion_entitlements', 'original_transaction_id', 'SELECT')
    or not has_column_privilege('authenticated',
      'public.motion_entitlements', 'expires_at', 'SELECT')
    or has_table_privilege('anon',
      'public.motion_deleted_account_receipts', 'SELECT')
    or has_table_privilege('authenticated',
      'public.motion_entitlements', 'INSERT')
    or has_table_privilege('authenticated',
      'public.motion_entitlements', 'UPDATE')
    or has_table_privilege('anon',
      'public.motion_store_review_access', 'SELECT')
    or has_table_privilege('authenticated',
      'public.motion_store_review_access', 'SELECT')
    or has_table_privilege('authenticated',
      'public.motion_store_review_access', 'INSERT')
    or not has_table_privilege('service_role',
      'public.motion_store_review_access', 'SELECT')
    or has_function_privilege('anon',
      'public.motion_has_active_membership(text)', 'EXECUTE')
    or not has_function_privilege('authenticated',
      'public.motion_has_active_membership(text)', 'EXECUTE')
  then
    raise exception 'table privilege boundary failed';
  end if;

  set local role authenticated;
  perform set_config('request.jwt.claims',
    json_build_object('sub', alice, 'role', 'authenticated')::text, true);

  select count(*) into count_rows from public.motion_profiles;
  if count_rows <> 1 then
    raise exception 'profile owner read failed: %', count_rows;
  end if;
  select count(*) into count_rows from public.motion_entitlements;
  if count_rows <> 2 then
    raise exception 'entitlement owner read failed: %', count_rows;
  end if;
  if not public.motion_has_active_membership('jablab')
    or public.motion_has_active_membership('gravita')
    or public.motion_has_active_membership('choreia')
    or public.motion_has_active_membership('unknown')
  then
    raise exception 'server-time or app-scoped membership check failed';
  end if;
  select count(*) into count_rows from public.motion_entitlements
    where app_id = 'gravita' and state = 'active' and expires_at > now();
  if count_rows <> 0 then
    raise exception 'JabLab purchase unlocked Gravita';
  end if;
  begin
    insert into public.motion_store_review_access (user_id, expires_at)
      values (bob, now() + interval '1 day');
    raise exception 'client granted store review access';
  exception when insufficient_privilege then
    null;
  end;

  reset role;
  insert into public.motion_entitlements
    (user_id, app_id, store, product_id, original_transaction_id,
     state, expires_at, verified_at)
  values
    (alice, 'motion_plus', 'apple', 'motionplus.monthly',
     'alice-motion-plus-1', 'active', now() + interval '30 days', now());
  set local role authenticated;
  perform set_config('request.jwt.claims',
    json_build_object('sub', alice, 'role', 'authenticated')::text, true);
  if not public.motion_has_active_membership('ostinato')
    or not public.motion_has_active_membership('gravita')
    or not public.motion_has_active_membership('choreia')
    or not public.motion_has_active_membership('jablab')
    or not public.motion_has_active_membership('lissom')
    or public.motion_has_active_membership('unknown')
    or public.motion_has_active_membership('motion_plus')
  then
    raise exception 'Motion+ scope did not cover exactly five apps';
  end if;

  update public.motion_profiles set display_name = 'Wrong'
    where user_id = bob;
  get diagnostics count_rows = row_count;
  if count_rows <> 0 then
    raise exception 'cross-user profile update succeeded';
  end if;
  reset role;

  set local role authenticated;
  perform set_config('request.jwt.claims',
    json_build_object('sub', bob, 'role', 'authenticated')::text, true);
  if not public.motion_has_active_membership('gravita')
    or public.motion_has_active_membership('jablab')
    or public.motion_has_active_membership('ostinato')
  then
    raise exception 'cross-user membership check failed';
  end if;
  reset role;

  delete from auth.users where id = alice;
  select count(*) into count_rows from public.motion_profiles
    where user_id = alice;
  if count_rows <> 0 then
    raise exception 'deleted account retained profile';
  end if;
  select count(*) into count_rows from public.motion_entitlements
    where user_id = alice;
  if count_rows <> 0 then
    raise exception 'deleted account retained entitlement';
  end if;
  select count(*) into count_rows from public.motion_store_review_access
    where user_id = alice;
  if count_rows <> 0 then
    raise exception 'deleted account retained review grant';
  end if;
  if not public.motion_was_account_deleted(alice)
    or public.motion_was_account_deleted(bob)
  then
    raise exception 'deletion receipt did not distinguish users';
  end if;
  set local role anon;
  if not public.motion_was_account_deleted(alice)
    or public.motion_was_account_deleted(bob)
  then
    raise exception 'anonymous deletion receipt lookup failed';
  end if;
  reset role;
end;
$test$;

-- O2-082: motion_ostinato_progress is server only, and its limits hold. Other
-- files cover the rest: motion_function_privileges.sql (row level security and
-- the client roles' privileges on every table), motion_account_deletion.sql
-- (every table with a user_id). The service function that must take the owner
-- from the session is O2-083; this block cannot show that part.
do $test$
declare
  a constant uuid := '0a820000-0000-4000-8000-00000000000a';
  b constant uuid := '0a820000-0000-4000-8000-00000000000b';
  -- A valid live record; every case below changes one or two fields of it.
  base jsonb := jsonb_build_object(
    'user_id', a, 'course_id', 'gtr', 'lesson_id', 'gtr-s1-m01-01',
    'generation', 0, 'deleted', false, 'version_tag', 'tag-1', 'seq', 1,
    'device_id', '0a820000-0000-4000-8000-0000000000d1',
    'written_at', '2026-12-22T10:00:00Z', 'format', 2,
    'payload_chars', 2, 'payload', '{}');
  row_b jsonb;
  c record;
  r text;
  q text;
  n bigint;
  state text;
  broken text;
begin
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password, created_at, updated_at)
  values
    (a, '00000000-0000-0000-0000-000000000000', 'authenticated',
      'authenticated', 'progress-a@motion.test', 'x', now(), now()),
    (b, '00000000-0000-0000-0000-000000000000', 'authenticated',
      'authenticated', 'progress-b@motion.test', 'x', now(), now());

  -- The service role writes, for both accounts, the same lesson and tag.
  set local role service_role;
  insert into public.motion_ostinato_progress
    select * from jsonb_populate_record(null::public.motion_ostinato_progress, base);
  insert into public.motion_ostinato_progress
    select * from jsonb_populate_record(null::public.motion_ostinato_progress,
      base || jsonb_build_object('user_id', b));
  select to_jsonb(t) into row_b from public.motion_ostinato_progress t where user_id = b;
  if row_b is null then
    raise exception 'progress: the service role cannot read what it wrote';
  end if;
  begin
    delete from public.motion_ostinato_progress where user_id = a;
    raise exception 'progress: the service role can delete rows';
  exception when insufficient_privilege then
    null;
  end;
  reset role;

  -- Client roles, signed in as A: own row, the other row, every row.
  foreach r in array array['anon', 'authenticated'] loop
    perform set_config('request.jwt.claims',
      json_build_object('sub', a, 'role', r)::text, true);
    foreach q in array array[
      format('select 1 from public.motion_ostinato_progress where user_id = %L', a),
      format('select 1 from public.motion_ostinato_progress where user_id = %L', b),
      'select 1 from public.motion_ostinato_progress',
      format('insert into public.motion_ostinato_progress select * from
        jsonb_populate_record(null::public.motion_ostinato_progress, %L)',
        base || '{"lesson_id": "gtr-s1-m01-02"}'),
      format('insert into public.motion_ostinato_progress select * from
        jsonb_populate_record(null::public.motion_ostinato_progress, %L)',
        base || jsonb_build_object('lesson_id', 'gtr-s1-m01-02', 'user_id', b)),
      format('update public.motion_ostinato_progress set seq = 9 where user_id = %L', a),
      format('update public.motion_ostinato_progress set seq = 9 where user_id = %L', b),
      format('delete from public.motion_ostinato_progress where user_id = %L', a),
      format('delete from public.motion_ostinato_progress where user_id = %L', b),
      'truncate public.motion_ostinato_progress'
    ] loop
      execute format('set local role %I', r);
      begin
        execute q;
        raise exception 'progress: % was allowed: %', r, q;
      exception when insufficient_privilege then
        null;
      end;
      reset role;
    end loop;
  end loop;

  -- A refusal above can have another cause than the missing right (an update
  -- also needs select, row level security also refuses an insert), so the
  -- rights themselves are read as well.
  select string_agg(v.grantee || ':' || p.priv, ', ') into broken
    from (values ('anon'), ('authenticated')) as v(grantee)
    cross join unnest(array['select', 'insert', 'update', 'references',
      'delete', 'truncate', 'trigger', 'maintain']) as p(priv)
    where case
      when p.priv in ('select', 'insert', 'update', 'references')
        then has_any_column_privilege(v.grantee, 'public.motion_ostinato_progress', p.priv)
      else has_table_privilege(v.grantee, 'public.motion_ostinato_progress', p.priv)
    end;
  if broken is not null then
    raise exception 'progress: client role(s) hold rights: %', broken;
  end if;

  -- Second lock: with a grant made by mistake, row level security without a
  -- policy still shows nothing, changes nothing and lets nothing in.
  grant select, insert, update, delete on public.motion_ostinato_progress
    to anon, authenticated;
  foreach r in array array['anon', 'authenticated'] loop
    perform set_config('request.jwt.claims',
      json_build_object('sub', a, 'role', r)::text, true);
    execute format('set local role %I', r);
    select count(*) into n from public.motion_ostinato_progress;
    if n <> 0 then
      raise exception 'progress: after a mistaken grant % reads % row(s)', r, n;
    end if;
    update public.motion_ostinato_progress set seq = 9;
    get diagnostics n = row_count;
    if n <> 0 then
      raise exception 'progress: after a mistaken grant % changes % row(s)', r, n;
    end if;
    delete from public.motion_ostinato_progress;
    get diagnostics n = row_count;
    if n <> 0 then
      raise exception 'progress: after a mistaken grant % deletes % row(s)', r, n;
    end if;
    begin
      insert into public.motion_ostinato_progress
        select * from jsonb_populate_record(null::public.motion_ostinato_progress,
          base || '{"lesson_id": "gtr-s1-m01-02"}');
      raise exception 'progress: after a mistaken grant % inserts a row', r;
    exception when insufficient_privilege then
      null;
    end;
    reset role;
  end loop;
  revoke all on public.motion_ostinato_progress from anon, authenticated;

  -- A forgotten value is an error, never a silent default.
  select string_agg(attname, ', ' order by attname) into broken
    from pg_attribute
    where attrelid = 'public.motion_ostinato_progress'::regclass
      and attnum > 0 and not attisdropped
      and (atthasdef or (not attnotnull and attname <> 'payload'));
  if broken is not null then
    raise exception 'progress: column(s) with a default or without NOT NULL: %', broken;
  end if;

  -- The limits. The constraint name shows that the refusal has the right cause.
  set local role service_role;
  for c in
    select * from (values
      ('course id of 9', '{"course_id": "123456789"}'::jsonb, '22001', ''),
      ('lesson id of 41', jsonb_build_object('lesson_id', repeat('x', 41)), '22001', ''),
      ('tag of 65', jsonb_build_object('version_tag', repeat('x', 65)), '22001', ''),
      ('payload of 16385', jsonb_build_object('payload', repeat('x', 16385)), '22001', ''),
      ('payload_chars 16385', '{"payload_chars": 16385}', '23514', 'motion_ostinato_progress_payload_chars_check'),
      ('payload_chars -1', '{"payload_chars": -1}', '23514', 'motion_ostinato_progress_payload_chars_check'),
      ('generation -1', '{"generation": -1}', '23514', 'motion_ostinato_progress_generation_check'),
      ('generation 1000001', '{"generation": 1000001}', '23514', 'motion_ostinato_progress_generation_check'),
      ('format 1', '{"format": 1}', '23514', 'motion_ostinato_progress_format_check'),
      ('format 1001', '{"format": 1001}', '23514', 'motion_ostinato_progress_format_check'),
      ('seq 0', '{"seq": 0}', '23514', 'motion_ostinato_progress_seq_check'),
      ('mark with a payload', '{"deleted": true, "payload_chars": 0}', '23514', 'motion_ostinato_progress_shape'),
      ('mark with a length', '{"deleted": true, "payload": null}', '23514', 'motion_ostinato_progress_shape'),
      ('live without a payload', '{"payload": null}', '23514', 'motion_ostinato_progress_shape'),
      ('live with length 0', '{"payload_chars": 0}', '23514', 'motion_ostinato_progress_shape'),
      ('second row for one lesson', '{"lesson_id": "gtr-s1-m01-01"}', '23505', 'motion_ostinato_progress_pkey')
    ) as v(label, change, want_state, want_constraint)
  loop
    begin
      insert into public.motion_ostinato_progress
        select * from jsonb_populate_record(null::public.motion_ostinato_progress,
          base || '{"lesson_id": "gtr-s1-m01-03"}' || c.change);
      state := 'accepted';
      broken := '';
    exception when others then
      get stacked diagnostics state = returned_sqlstate, broken = constraint_name;
    end;
    if state <> c.want_state or (c.want_constraint <> '' and broken <> c.want_constraint) then
      raise exception 'progress: % gave % (%), expected % (%)',
        c.label, state, broken, c.want_state, c.want_constraint;
    end if;
  end loop;

  -- The largest values that are allowed, and a deletion mark.
  insert into public.motion_ostinato_progress
    select * from jsonb_populate_record(null::public.motion_ostinato_progress,
      base || jsonb_build_object('course_id', repeat('c', 8),
        'lesson_id', repeat('l', 40), 'version_tag', repeat('f', 64),
        'generation', 1000000, 'format', 1000, 'payload_chars', 16384,
        'payload', repeat('x', 16384)));
  insert into public.motion_ostinato_progress
    select * from jsonb_populate_record(null::public.motion_ostinato_progress,
      base || '{"lesson_id": "gtr-s1-m01-04", "deleted": true, "payload": null, "payload_chars": 0}');

  -- Compare and write in one statement: the current tag changes one row, the
  -- old tag none. B holds the same lesson and the same tag and stays as it was.
  update public.motion_ostinato_progress set version_tag = 'tag-2', seq = 2
    where user_id = a and course_id = 'gtr' and lesson_id = 'gtr-s1-m01-01'
      and version_tag = 'tag-1';
  get diagnostics n = row_count;
  if n <> 1 then
    raise exception 'progress: the current tag changed % rows, expected 1', n;
  end if;
  update public.motion_ostinato_progress set version_tag = 'tag-3', seq = 3
    where user_id = a and course_id = 'gtr' and lesson_id = 'gtr-s1-m01-01'
      and version_tag = 'tag-1';
  get diagnostics n = row_count;
  if n <> 0 then
    raise exception 'progress: an old tag changed % row(s)', n;
  end if;
  reset role;
  if row_b is distinct from
    (select to_jsonb(t) from public.motion_ostinato_progress t where user_id = b)
  then
    raise exception 'progress: a write for A changed the row of B';
  end if;

  -- Account deletion: every row of A goes, B keeps the same row, and a late
  -- write for A is refused.
  delete from auth.users where id = a;
  select count(*) into n from public.motion_ostinato_progress where user_id = a;
  if n <> 0 then
    raise exception 'progress: the deleted account left % row(s)', n;
  end if;
  if row_b is distinct from
    (select to_jsonb(t) from public.motion_ostinato_progress t where user_id = b)
  then
    raise exception 'progress: deleting A changed the row of B';
  end if;
  set local role service_role;
  begin
    insert into public.motion_ostinato_progress
      select * from jsonb_populate_record(null::public.motion_ostinato_progress, base);
    raise exception 'progress: a late write brought back a deleted account';
  exception when foreign_key_violation then
    null;
  end;
  reset role;
end;
$test$;

rollback;
