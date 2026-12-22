-- O2-056: a parent's refusal restricts the shared account, it does not delete
-- it (decision 18). The function motion-parental-consent stores such a refusal
-- only when MOTION_CONSENT_REFUSAL is "keep"; the switch is OFF by default.
--
-- What this migration does
--   * A finished refusal is final: status `denied` with no link left. A new
--     request, or a race with one, cannot turn it back (claim function and
--     trigger). A `denied` row that still carries its link belongs to a denial
--     whose account delete was cut off; it behaves as before.
--   * The housekeeping also removes the keyed digest of the parent's address
--     from every row that no longer waits for an answer, and counts the 30
--     days of a refused device request from the refusal.
--   * An approval given on the device is not lost when the child turns 13
--     between the request and the sign-up.
--   * Two older functions get the search path pg_catalog, pg_temp.
--
-- It deletes no account and changes no row when it is applied. It gives no
-- new right to execute: every function keeps the grants it has. It can be
-- applied twice.

set local lock_timeout = '5s';

-- 0) Only on top of the earlier migrations. Without them, "create or replace"
--    below would CREATE these functions, open to every role.
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.motion_consent_no_revive()',
    'public.motion_consent_request_claim(uuid, text, text, text, text, timestamptz, integer)',
    'public.motion_consent_housekeeping()',
    'public.motion_store_age_declaration(uuid, text, text, text, text)'] loop
    if to_regprocedure(f) is null then
      raise exception 'an earlier migration is missing: %', f;
    end if;
  end loop;
end;
$$;

-- 1) Final means final. Same function as for a withdrawal; the message names
--    the status, and stays motion_consent_withdrawn for a withdrawn row.
create or replace function public.motion_consent_no_revive()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'motion_consent_%', old.status using errcode = '23514';
end;
$$;

create or replace trigger motion_consent_refusal_final
before update on public.motion_parental_consents
for each row
when (old.status = 'denied' and old.token_digest is null
      and (new.status <> 'denied' or new.token_digest is not null))
execute function public.motion_consent_no_revive();

-- 2) The claim: as in 20261202120000, except that a finished refusal is not
--    claimable and answers 'denied'.
create or replace function public.motion_consent_request_claim(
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
  v_token text;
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
    where (c.status = 'expired'
           or (c.status = 'denied' and c.token_digest is not null)
           or (c.status = 'pending'
               and c.requested_at <= now() - interval '10 minutes'))
      and (case when c.requests_day = v_day then c.requests_today else 0 end)
          < p_day_limit;
  if found then
    return 'ok';
  end if;
  select status, requested_at, token_digest
    into v_status, v_requested, v_token
    from public.motion_parental_consents where user_id = p_user_id;
  if not found then
    return 'gone';
  end if;
  if v_status in ('approved', 'withdrawn') then
    return v_status;
  end if;
  if v_status = 'denied' and v_token is null then
    return 'denied';
  end if;
  if v_status = 'pending' and v_requested > now() - interval '10 minutes' then
    return 'too_soon';
  end if;
  return 'daily_limit';
end;
$$;

-- 3) The housekeeping: as in 20261222150000, plus
--    * the two updates that remove parent_email_digest. That digest is needed
--      only while a request waits for its answer. They run after the expiry,
--      so one run is enough, and they also clean rows from before this
--      migration;
--    * a refused device request stays 30 days from the refusal, not from the
--      first request, which can be weeks older.
create or replace function public.motion_consent_housekeeping()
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
  update public.motion_parental_consents
    set parent_email_digest = null
    where status <> 'pending' and parent_email_digest is not null;
  get diagnostics v_rows = row_count; v_all := v_all + v_rows;
  update public.motion_device_consents
    set parent_email_digest = null
    where status <> 'pending' and parent_email_digest is not null;
  get diagnostics v_rows = row_count; v_all := v_all + v_rows;
  delete from public.motion_device_consents
    where case when status = 'denied'
      then coalesce(decided_at, created_at) else created_at end
        < now() - interval '30 days';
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

-- 4) The declaration at sign-up: as in 20261222150000, except that an approval
--    given on the device also counts for a child who was under 13 when the
--    parent was asked and is 13 now. Before, it was lost, and the parent was
--    asked a second time. A brother or sister on the same device who was 13
--    or older at the request cannot use it. (Children who were both under 13
--    are not told apart, as before.)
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
  v_device_counts boolean;
  v_approved boolean := false;
begin
  if p_birth_year_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then
    raise exception 'invalid_birth_year_month' using errcode = '22023';
  end if;
  v_band := public.motion_age_band(
    p_birth_year_month, upper(p_country), current_date
  );
  -- One day of slack: the device decides by its own date, the row has UTC.
  v_device_counts := v_band = 'blocked'
    or (v_band not in ('teen', 'adult') and exists (
      select 1 from public.motion_device_consents d
        where d.device_token_digest
                = encode(sha256(convert_to(p_device_token, 'UTF8')), 'hex')
          and public.motion_age_band(p_birth_year_month, upper(p_country),
                (d.created_at at time zone 'utc')::date - 1) = 'blocked'));
  -- The consume call has a side effect: it runs only for these children.
  if v_device_counts then
    v_approved := public.motion_consume_device_consent(
      p_user_id, p_device_token);
  end if;
  if v_band = 'blocked' and not v_approved then
    raise exception 'motion_minimum_age' using errcode = 'P0013';
  end if;
  if v_band <> 'blocked' and not v_approved and p_device_token <> '' then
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

-- 5) Fixed search path in the form the newer functions use. Both bodies name
--    every object with its schema.
alter function public.motion_account_restricted(uuid)
  set search_path = pg_catalog, pg_temp;
alter function public.motion_record_age_declaration(text, text, text)
  set search_path = pg_catalog, pg_temp;
