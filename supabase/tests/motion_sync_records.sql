-- OST-012 dilim 2: eşitleme kayıt tablosu (public.motion_sync_records).
-- Yalnız sunucu erişimi: RLS açık, politika yok, anon/authenticated hiçbir şey
-- yapamaz; service_role yazar. Birincil anahtar çakışması reddedilir, zorunlu
-- alanlar not null. Yalnız tek kullanımlık yerel Supabase'de koşar
-- (psql -v ON_ERROR_STOP=1; her şey geri alınır).
begin;

-- 1) Tablo var, RLS açık, politika yok, istemci rolleri erişemez.
do $test$
declare
  t constant text := 'public.motion_sync_records';
  r text;
begin
  if to_regclass(t) is null then
    raise exception '% must exist', t;
  end if;
  if not (select c.relrowsecurity from pg_class c where c.oid = t::regclass) then
    raise exception '% must have row level security enabled', t;
  end if;
  if exists (select 1 from pg_policy where polrelid = t::regclass) then
    raise exception '% must have no policy (server-only)', t;
  end if;
  foreach r in array array['anon', 'authenticated'] loop
    if has_table_privilege(r, t, 'select,insert,update,delete,truncate,references,trigger')
       or has_any_column_privilege(r, t, 'select,insert,update,references') then
      raise exception '% must not be reachable by %', t, r;
    end if;
  end loop;
  if not has_table_privilege('service_role', t, 'select,insert,update,delete') then
    raise exception 'service_role must reach %', t;
  end if;
end;
$test$;

-- 2) service_role yazar ve okur; anon/authenticated okuyamaz ve yazamaz.
do $test$
declare
  r text;
  denied boolean;
  n integer;
  uid constant uuid := '00000000-0000-0000-0000-0000000000a1';
begin
  set local role service_role;
  insert into public.motion_sync_records
    (user_id, app, kind, course_id, lesson_id, payload, generation, updated_at, device_id)
    values (uid, 'ostinato', 'practice_record', 'c1', 'l1', '{"runs":3}', 0, 1000, 'dev-a');
  select count(*) into n from public.motion_sync_records where user_id = uid;
  if n <> 1 then
    raise exception 'service_role must read its row back (got %)', n;
  end if;
  update public.motion_sync_records set generation = 1, deleted = true where user_id = uid;
  if not (select deleted from public.motion_sync_records where user_id = uid) then
    raise exception 'tombstone must be writable';
  end if;
  reset role;

  foreach r in array array['anon', 'authenticated'] loop
    execute format('set local role %I', r);
    denied := false;
    begin
      perform 1 from public.motion_sync_records limit 1;
    exception when insufficient_privilege then
      denied := true;
    end;
    if not denied then
      raise exception '% must not read sync records', r;
    end if;
    denied := false;
    begin
      insert into public.motion_sync_records
        (user_id, app, kind, course_id, lesson_id, generation, updated_at, device_id)
        values (uid, 'ostinato', 'lesson_check', 'c1', 'l2', 0, 1, 'dev-a');
    exception when insufficient_privilege then
      denied := true;
    end;
    if not denied then
      raise exception '% must not insert sync records', r;
    end if;
    reset role;
  end loop;
end;
$test$;

-- 3) Birincil anahtar (user_id, app, kind, course_id, lesson_id) çakışmayı reddeder;
--    başka kind/uygulama/kullanıcı aynı kurs-ders için ayrı satırdır.
do $test$
declare
  refused boolean := false;
  uid constant uuid := '00000000-0000-0000-0000-0000000000b1';
begin
  insert into public.motion_sync_records
    (user_id, app, kind, course_id, lesson_id, generation, updated_at, device_id)
    values (uid, 'ostinato', 'practice_record', 'c1', 'l1', 0, 1, 'dev-a');
  begin
    insert into public.motion_sync_records
      (user_id, app, kind, course_id, lesson_id, generation, updated_at, device_id)
      values (uid, 'ostinato', 'practice_record', 'c1', 'l1', 5, 9, 'dev-b');
  exception when unique_violation then
    refused := true;
  end;
  if not refused then
    raise exception 'duplicate primary key must be rejected';
  end if;
  insert into public.motion_sync_records
    (user_id, app, kind, course_id, lesson_id, generation, updated_at, device_id)
    values (uid, 'ostinato', 'lesson_check', 'c1', 'l1', 0, 1, 'dev-a'),
           (uid, 'other',    'practice_record', 'c1', 'l1', 0, 1, 'dev-a');
end;
$test$;

-- 4) Zorunlu alanlar not null; negatif nesil reddedilir; deleted varsayılanı false.
do $test$
declare
  col text;
  nullable text;
begin
  foreach col in array array[
    'user_id', 'app', 'kind', 'course_id', 'lesson_id',
    'generation', 'updated_at', 'device_id', 'deleted'
  ] loop
    select is_nullable into nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'motion_sync_records'
        and column_name = col;
    if nullable is distinct from 'NO' then
      raise exception 'column % must be not null', col;
    end if;
  end loop;
  begin
    insert into public.motion_sync_records
      (user_id, app, kind, course_id, lesson_id, generation, updated_at, device_id)
      values ('00000000-0000-0000-0000-0000000000c1', 'ostinato', 'practice_record',
              'c', 'l', -1, 1, 'd');
    raise exception 'negative generation must be rejected';
  exception when check_violation then
    null;
  end;
  insert into public.motion_sync_records
    (user_id, app, kind, course_id, lesson_id, generation, updated_at, device_id)
    values ('00000000-0000-0000-0000-0000000000c2', 'ostinato', 'practice_record',
            'c', 'l', 0, 1, 'd');
  if (select deleted from public.motion_sync_records
      where user_id = '00000000-0000-0000-0000-0000000000c2') then
    raise exception 'deleted must default to false';
  end if;
end;
$test$;

rollback;
