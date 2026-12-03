-- OST-056 (H-2): has the account that a store purchase is bound to been
-- deleted?
--
-- A store purchase carries the account marker of the account that bought it:
-- Apple's appAccountToken is that account's UUID, Google's obfuscated account
-- id is the SHA-256 hex of the UUID. A deleted account leaves a receipt, the
-- same SHA-256 hex of its UUID (motion_deleted_account_receipts). The answer
-- therefore needs only the receipt's primary key: one indexed lookup, never a
-- scan of auth.users. Only the server (service_role) may ask; no client role
-- may learn which accounts were deleted through this function.
--
-- Additive: one new function, nothing existing changes. A malformed marker is
-- simply "not deleted" (never an error that tells anything).
create function public.motion_marker_account_deleted(p_store text, p_marker text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when p_marker is null then false
    when p_store = 'apple' and p_marker ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then exists (
        select 1 from public.motion_deleted_account_receipts
        where user_id_digest = encode(
          sha256(convert_to(lower(p_marker), 'UTF8')), 'hex')
      )
    when p_store = 'google' and p_marker ~* '^[0-9a-f]{64}$'
      then exists (
        select 1 from public.motion_deleted_account_receipts
        where user_id_digest = lower(p_marker)
      )
    else false
  end;
$$;

-- Supabase's default privileges can hand a new function to anon and
-- authenticated: take them away explicitly, then grant the server only.
revoke all on function public.motion_marker_account_deleted(text, text)
  from public, anon, authenticated;
grant execute on function public.motion_marker_account_deleted(text, text)
  to service_role;
