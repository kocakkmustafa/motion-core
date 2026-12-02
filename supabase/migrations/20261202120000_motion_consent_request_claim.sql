-- OST-053: claim the account consent row BEFORE the mail goes out (13+ path).
--
-- Until now `request` read the row, sent the mail and only then wrote the
-- row, so N parallel requests for one account all saw "nothing pending" and
-- sent N mails. These two server-only functions give the 13+ path the same
-- claim-first order the device path already has (migration 12):
--   * motion_consent_request_claim: ONE state-guarded upsert on the account
--     row. PostgreSQL locks the conflicting row; a waiting request evaluates
--     the guard again against the committed row, so exactly one wins.
--   * motion_consent_request_unclaim: the mail could not be sent; the row goes
--     back to the snapshot taken before the claim, and the request is not
--     counted. With no earlier row there is no snapshot: the caller removes
--     the row its own claim created (guarded by user, link digest and status).
-- Additive only: two new functions, no table, column or existing function
-- changes. Server only (service_role), like the device functions.

-- Answers: 'ok' (the row is now pending with the new link and the request is
-- counted), 'approved', 'withdrawn' (final, row untouched), 'too_soon' (a
-- pending request younger than 10 minutes), 'daily_limit' (the per-account
-- limit of the UTC day, or no positive limit), 'gone' (the row vanished
-- under the call). A withdrawn row never reaches the update, so the
-- no-revive trigger stays what stops a withdrawn consent coming back.
create function public.motion_consent_request_claim(
  p_user_id uuid,
  p_parent_digest text,
  p_token_digest text,
  p_manage_digest text,
  p_locale text,
  p_expires_at timestamptz,
  p_day_limit integer default 5
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_day date := (now() at time zone 'utc')::date;
  v_status text;
  v_requested timestamptz;
begin
  -- No positive limit, no claim (the first insert would otherwise count 1).
  if p_day_limit is null or p_day_limit <= 0 then
    return 'daily_limit';
  end if;
  insert into public.motion_parental_consents as c
    (user_id, status, parent_email_digest, token_digest, manage_digest,
     locale, requested_at, expires_at, decided_at, requests_today,
     requests_day)
  values
    (p_user_id, 'pending', p_parent_digest, p_token_digest, p_manage_digest,
     p_locale, now(), p_expires_at, null, 1, v_day)
  on conflict (user_id) do update
    set status = 'pending',
        parent_email_digest = excluded.parent_email_digest,
        token_digest = excluded.token_digest,
        manage_digest = excluded.manage_digest,
        locale = excluded.locale,
        requested_at = now(),
        expires_at = excluded.expires_at,
        decided_at = null,
        requests_today = case
          when c.requests_day = v_day then c.requests_today + 1
          else 1 end,
        requests_day = v_day
    where (c.status in ('denied', 'expired')
           or (c.status = 'pending'
               and c.requested_at <= now() - interval '10 minutes'))
      and (case when c.requests_day = v_day then c.requests_today else 0 end)
          < p_day_limit;
  if found then
    return 'ok';
  end if;
  select status, requested_at into v_status, v_requested
    from public.motion_parental_consents where user_id = p_user_id;
  if not found then
    return 'gone';
  end if;
  if v_status = 'approved' then
    return 'approved';
  end if;
  if v_status = 'withdrawn' then
    return 'withdrawn';
  end if;
  if v_status = 'pending' and v_requested > now() - interval '10 minutes' then
    return 'too_soon';
  end if;
  return 'daily_limit';
end;
$$;

revoke all on function public.motion_consent_request_claim(
  uuid, text, text, text, text, timestamptz, integer
) from public, anon, authenticated;
grant execute on function public.motion_consent_request_claim(
  uuid, text, text, text, text, timestamptz, integer
) to service_role;

-- The mail could not be sent. Only a row that is still pending AND carries
-- this very link digest changes (nobody could have decided on a link that was
-- never delivered). p_prev is the snapshot of the row taken before the claim
-- (status, digests, locale, requested_at, expires_at, decided_at,
-- requests_today, requests_day). Without a complete snapshot (an object that
-- names every one of those keys) nothing is restored.
create function public.motion_consent_request_unclaim(
  p_user_id uuid,
  p_token_digest text,
  p_prev jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.motion_parental_consents
    set status = coalesce(p_prev ->> 'status', status),
        parent_email_digest = p_prev ->> 'parent_email_digest',
        token_digest = p_prev ->> 'token_digest',
        manage_digest = p_prev ->> 'manage_digest',
        locale = coalesce(p_prev ->> 'locale', locale),
        requested_at = coalesce(
          (p_prev ->> 'requested_at')::timestamptz, requested_at),
        expires_at = coalesce((p_prev ->> 'expires_at')::timestamptz, now()),
        decided_at = (p_prev ->> 'decided_at')::timestamptz,
        requests_today = coalesce((p_prev ->> 'requests_today')::integer, 0),
        requests_day = coalesce((p_prev ->> 'requests_day')::date, requests_day)
    where jsonb_typeof(p_prev) = 'object'
      and p_prev ?& array[
        'status', 'parent_email_digest', 'token_digest', 'manage_digest',
        'locale', 'requested_at', 'expires_at', 'decided_at',
        'requests_today', 'requests_day']
      and user_id = p_user_id
      and token_digest = p_token_digest
      and status = 'pending';
end;
$$;

revoke all on function public.motion_consent_request_unclaim(uuid, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.motion_consent_request_unclaim(uuid, text, jsonb)
  to service_role;
