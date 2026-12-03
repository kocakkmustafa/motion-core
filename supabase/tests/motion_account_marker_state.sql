-- OST-056 (H-2): which account a store purchase is bound to, and whether that
-- account still exists. A purchase carries the account marker of the account
-- that bought it (Apple: the account's UUID; Google: the SHA-256 hex of it).
-- motion_account_marker_state(store, marker) answers 'exists' (the account is
-- still there: the subscription is NOT handed to another account), 'deleted'
-- (its deletion receipt is there: the subscription may be restored on a new
-- account) or 'unknown' (neither: nothing is handed over). Run against a
-- disposable local Supabase only (psql -v ON_ERROR_STOP=1; everything rolls
-- back).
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
  if public.motion_account_marker_state('apple', alive::text) <> 'exists' then
    raise exception 'apple: a live account must be exists';
  end if;
  if public.motion_account_marker_state('apple', upper(alive::text)) <> 'exists' then
    raise exception 'apple: the marker is matched case-insensitively';
  end if;
  if public.motion_account_marker_state('apple', gone::text) <> 'deleted' then
    raise exception 'apple: a deleted account must be deleted';
  end if;
  if public.motion_account_marker_state('apple', never::text) <> 'unknown' then
    raise exception 'apple: a marker without account or receipt must be unknown';
  end if;
  if public.motion_account_marker_state('apple', 'not-a-uuid') <> 'unknown' then
    raise exception 'apple: a malformed marker must be unknown';
  end if;

  -- Google: the marker is the SHA-256 hex of the account UUID.
  if public.motion_account_marker_state('google', alive_hex) <> 'exists' then
    raise exception 'google: a live account must be exists';
  end if;
  if public.motion_account_marker_state('google', upper(alive_hex)) <> 'exists' then
    raise exception 'google: the marker is matched case-insensitively';
  end if;
  if public.motion_account_marker_state('google', gone_hex) <> 'deleted' then
    raise exception 'google: a deleted account must be deleted';
  end if;
  if public.motion_account_marker_state('google', never_hex) <> 'unknown' then
    raise exception 'google: a marker without account or receipt must be unknown';
  end if;
  if public.motion_account_marker_state('google', 'abc') <> 'unknown' then
    raise exception 'google: a malformed marker must be unknown';
  end if;

  -- Other stores and empty input are never a handover.
  if public.motion_account_marker_state('other', alive::text) <> 'unknown' then
    raise exception 'an unsupported store must be unknown';
  end if;
  if public.motion_account_marker_state('apple', null) <> 'unknown' then
    raise exception 'a null marker must be unknown';
  end if;
end;
$test$;

-- A live account wins over a receipt with the same digest (never handed over
-- while the account stands).
do $test$
declare
  u uuid := 'dddddddd-5600-4560-8560-dddddddddddd';
begin
  insert into auth.users
    (id, instance_id, aud, role, email, encrypted_password,
     raw_user_meta_data, created_at, updated_at)
  values
    (u, '00000000-0000-0000-0000-000000000000', 'authenticated',
     'authenticated', 'marker-both@motion.test', 'x', '{}'::jsonb, now(), now());
  insert into public.motion_deleted_account_receipts (user_id_digest)
    values (encode(sha256(convert_to(u::text, 'UTF8')), 'hex'))
    on conflict do nothing;
  if public.motion_account_marker_state('apple', u::text) <> 'exists' then
    raise exception 'a live account must win over a stale receipt';
  end if;
end;
$test$;

-- Server-only: no client role may ask which accounts exist or were deleted.
do $test$
begin
  if has_function_privilege('anon',
       'public.motion_account_marker_state(text, text)', 'execute')
     or has_function_privilege('authenticated',
       'public.motion_account_marker_state(text, text)', 'execute') then
    raise exception 'motion_account_marker_state must not be executable by clients';
  end if;
  if not has_function_privilege('service_role',
       'public.motion_account_marker_state(text, text)', 'execute') then
    raise exception 'service_role must be able to execute it';
  end if;
end;
$test$;

rollback;
