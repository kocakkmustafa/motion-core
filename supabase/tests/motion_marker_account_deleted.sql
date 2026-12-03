-- OST-056 (H-2): motion_marker_account_deleted(store, marker) answers whether
-- the account a store purchase is bound to has been deleted, from the deletion
-- receipt only (primary-key lookup). Apple marker = account UUID, Google
-- marker = SHA-256 hex of it. Run against a disposable local Supabase only
-- (psql -v ON_ERROR_STOP=1; everything rolls back).
begin;

do $test$
declare
  alive uuid := 'aaaaaaaa-5600-4560-8560-aaaaaaaaaaaa';
  gone uuid := 'bbbbbbbb-5600-4560-8560-bbbbbbbbbbbb';
  never uuid := 'cccccccc-5600-4560-8560-cccccccccccc';
  alive_hex text := encode(sha256(convert_to(alive::text, 'UTF8')), 'hex');
  gone_hex text := encode(sha256(convert_to(gone::text, 'UTF8')), 'hex');
  never_hex text := encode(sha256(convert_to(never::text, 'UTF8')), 'hex');
begin
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password,
     raw_user_meta_data, created_at, updated_at)
  values
    (alive, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'marker-alive@motion.test', 'x', '{}'::jsonb, now(), now()),
    (gone, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'marker-gone@motion.test', 'x', '{}'::jsonb, now(), now());
  -- A real deletion writes the receipt (trigger on auth.users).
  delete from auth.users where id = gone;

  -- Apple: the marker is the account UUID.
  if public.motion_marker_account_deleted('apple', gone::text) is not true then
    raise exception 'apple: a deleted account must be true';
  end if;
  if public.motion_marker_account_deleted('apple', upper(gone::text)) is not true then
    raise exception 'apple: the marker is matched case-insensitively';
  end if;
  if public.motion_marker_account_deleted('apple', alive::text) is not false then
    raise exception 'apple: a live account must be false';
  end if;
  if public.motion_marker_account_deleted('apple', never::text) is not false then
    raise exception 'apple: an unknown account must be false';
  end if;
  if public.motion_marker_account_deleted('apple', gone_hex) is not false then
    raise exception 'apple: a hex digest is not an Apple marker';
  end if;
  if public.motion_marker_account_deleted('apple', 'not-a-uuid') is not false then
    raise exception 'apple: a malformed marker must be false';
  end if;

  -- Google: the marker is the SHA-256 hex of the account UUID.
  if public.motion_marker_account_deleted('google', gone_hex) is not true then
    raise exception 'google: a deleted account must be true';
  end if;
  if public.motion_marker_account_deleted('google', upper(gone_hex)) is not true then
    raise exception 'google: the marker is matched case-insensitively';
  end if;
  if public.motion_marker_account_deleted('google', alive_hex) is not false then
    raise exception 'google: a live account must be false';
  end if;
  if public.motion_marker_account_deleted('google', never_hex) is not false then
    raise exception 'google: an unknown account must be false';
  end if;
  if public.motion_marker_account_deleted('google', gone::text) is not false then
    raise exception 'google: a plain UUID is not a Google marker';
  end if;
  if public.motion_marker_account_deleted('google', 'abc') is not false then
    raise exception 'google: a malformed marker must be false';
  end if;

  -- Other stores and empty input are never a handover.
  if public.motion_marker_account_deleted('other', gone::text) is not false then
    raise exception 'an unsupported store must be false';
  end if;
  if public.motion_marker_account_deleted('apple', null) is not false then
    raise exception 'a null marker must be false';
  end if;
  if public.motion_marker_account_deleted(null, gone::text) is not false then
    raise exception 'a null store must be false';
  end if;
end;
$test$;

-- The lookup is the receipt's primary key, not a scan.
do $test$
begin
  if not exists (
    select 1 from pg_indexes
    where schemaname = 'public'
      and tablename = 'motion_deleted_account_receipts'
      and indexdef ilike '%user_id_digest%'
  ) then
    raise exception 'the receipt table must be indexed by user_id_digest';
  end if;
end;
$test$;

-- Server-only: no client role may ask which accounts were deleted.
do $test$
begin
  if has_function_privilege('anon',
       'public.motion_marker_account_deleted(text, text)', 'execute') then
    raise exception 'anon must not execute motion_marker_account_deleted';
  end if;
  if has_function_privilege('authenticated',
       'public.motion_marker_account_deleted(text, text)', 'execute') then
    raise exception 'authenticated must not execute motion_marker_account_deleted';
  end if;
  if not has_function_privilege('service_role',
       'public.motion_marker_account_deleted(text, text)', 'execute') then
    raise exception 'service_role must be able to execute it';
  end if;
end;
$test$;

rollback;
