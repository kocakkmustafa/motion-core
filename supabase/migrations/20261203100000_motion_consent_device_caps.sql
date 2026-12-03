-- OST-075 (DEN-GV-01): ceilings for the account-less device consent request
-- (request_device) and one atomic claim + slot call. ADDITIVE ONLY: the
-- earlier functions (motion_consent_mail_slot, motion_consent_mail_slot_release,
-- motion_device_consent_request, motion_device_consent_unclaim) stay exactly as
-- they are, so an edge function from before this migration keeps working.
-- Apply to live only from main, in the OST-CORE-002 order, before the edge
-- function that calls the new functions.
--
-- Ceilings per UTC day (defaults live in the edge function, which passes them):
--   parent address 5 · device token 5 · IP block 20 · everyone (global) 500.
-- IP block = IPv4 /24 or IPv6 /48, read by the edge from cf-connecting-ip. It
-- is digested HERE with a random per-day salt (extensions.gen_random_bytes):
-- neither the address, nor the block, nor an unsalted digest is stored; salt
-- and counters of a day are deleted after two days. Engineering defaults, not
-- legal advice.

-- One random salt per UTC day, server-only.
create table public.motion_consent_daily_salt (
  day date primary key,
  salt bytea not null
);

alter table public.motion_consent_daily_salt enable row level security;
revoke all on public.motion_consent_daily_salt from public, anon, authenticated;
grant select, insert, delete on public.motion_consent_daily_salt
  to service_role;

-- 'i:<digest>' counter key of an IP block on a day, or null (no block, or on a
-- give-back a salt that is already gone). p_create makes the day's salt; the
-- first creation of a day also drops salts and counters older than two days,
-- so nothing outlives its purpose even if the purge job never runs.
create function public.motion_consent_ip_key(
  p_ip_prefix text,
  p_day date,
  p_create boolean
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_salt bytea;
  v_rows integer;
begin
  if p_ip_prefix is null or p_ip_prefix = '' then
    return null;
  end if;
  if p_ip_prefix !~ '^[0-9a-f.:]{1,45}$' then
    raise exception 'invalid_ip_prefix' using errcode = '22023';
  end if;
  select salt into v_salt from public.motion_consent_daily_salt
    where day = p_day;
  if v_salt is null and p_create then
    insert into public.motion_consent_daily_salt (day, salt)
      values (p_day, extensions.gen_random_bytes(16))
      on conflict (day) do nothing;
    get diagnostics v_rows = row_count;
    select salt into v_salt from public.motion_consent_daily_salt
      where day = p_day;
    if v_rows > 0 then
      delete from public.motion_consent_daily_salt
        where day < (now() at time zone 'utc')::date - 1;
      delete from public.motion_consent_mail_counters
        where day < (now() at time zone 'utc')::date - 1;
    end if;
  end if;
  if v_salt is null then
    return null;
  end if;
  return 'i:' || encode(
    sha256(v_salt || convert_to(p_ip_prefix, 'UTF8')), 'hex'
  );
end;
$$;

revoke all on function public.motion_consent_ip_key(text, date, boolean)
  from public, anon, authenticated;

-- The counter keys of one request, in ONE fixed order (sorted by key, then
-- every transaction takes its counter rows in the same order: no deadlock).
create function public.motion_consent_slot_keys(
  p_parent_digest text,
  p_device_digest text,
  p_ip_prefix text,
  p_day date,
  p_create boolean,
  p_parent_limit integer,
  p_device_limit integer,
  p_ip_limit integer,
  p_global_limit integer
)
returns table (counter_key text, slot_limit integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ip text;
begin
  if p_parent_digest !~ '^[0-9a-f]{64}$'
     or p_device_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_digest' using errcode = '22023';
  end if;
  if abs(p_day - (now() at time zone 'utc')::date) > 1 then
    raise exception 'invalid_mail_day' using errcode = '22023';
  end if;
  v_ip := public.motion_consent_ip_key(p_ip_prefix, p_day, p_create);
  return query
    select k.counter_key, k.slot_limit from (
      values
        ('p:' || p_parent_digest, p_parent_limit),
        ('d:' || p_device_digest, p_device_limit),
        ('g:all', p_global_limit)
    ) as k(counter_key, slot_limit)
    union all
    select v_ip, p_ip_limit where v_ip is not null
    order by 1;
end;
$$;

revoke all on function public.motion_consent_slot_keys(
  text, text, text, date, boolean, integer, integer, integer, integer
) from public, anon, authenticated;

-- Claim of the device row (the existing state-guarded upsert, which also
-- enforces the 10 minute rule) AND the day's four slots, in ONE transaction.
--  * 'ok'      claim made, every slot taken: the edge sends the mail.
--  * 'limit'   a ceiling is reached: the claim is rolled back, nothing counted.
--  * 'too_soon' | 'approved' | 'denied' | 'withdrawn': refused by the state
--    guard, nothing claimed, nothing counted.
-- Same-device requests queue on the device row, so only one of them wins the
-- claim and the others read the new state: no race on the 10 minute rule and
-- no slot is held by a loser.
create function public.motion_device_consent_request_capped(
  p_device_digest text,
  p_parent_digest text,
  p_link_digest text,
  p_locale text,
  p_expires_at timestamptz,
  p_ip_prefix text,
  p_day date,
  p_parent_limit integer default 5,
  p_device_limit integer default 5,
  p_ip_limit integer default 20,
  p_global_limit integer default 500
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_outcome text;
  v_key record;
  v_count integer;
begin
  begin
    v_outcome := public.motion_device_consent_request(
      p_device_digest, p_parent_digest, p_link_digest, p_locale, p_expires_at
    );
    if v_outcome <> 'ok' then
      return v_outcome;
    end if;
    for v_key in
      select * from public.motion_consent_slot_keys(
        p_parent_digest, p_device_digest, p_ip_prefix, p_day, true,
        p_parent_limit, p_device_limit, p_ip_limit, p_global_limit
      )
    loop
      -- No positive ceiling, no slot.
      if v_key.slot_limit is null or v_key.slot_limit <= 0 then
        raise exception 'motion_mail_limit' using errcode = 'P0014';
      end if;
      insert into public.motion_consent_mail_counters as c
        (counter_key, day, count)
      values (v_key.counter_key, p_day, 1)
      on conflict (counter_key, day) do update set count = c.count + 1
        where c.count < v_key.slot_limit
      returning c.count into v_count;
      if not found then
        raise exception 'motion_mail_limit' using errcode = 'P0014';
      end if;
    end loop;
  exception when sqlstate 'P0014' then
    -- The block's changes (the claim included) are rolled back.
    return 'limit';
  end;
  return 'ok';
end;
$$;

revoke all on function public.motion_device_consent_request_capped(
  text, text, text, text, timestamptz, text, date,
  integer, integer, integer, integer
) from public, anon, authenticated;
grant execute on function public.motion_device_consent_request_capped(
  text, text, text, text, timestamptz, text, date,
  integer, integer, integer, integer
) to service_role;

-- The mail could not be sent: drop the claim of that (never delivered) link
-- and give the four slots back on the day they were reserved, in one
-- transaction (the existing unclaim, then the counters in key order, never
-- below zero).
create function public.motion_device_consent_mail_failed(
  p_device_digest text,
  p_link_digest text,
  p_parent_digest text,
  p_ip_prefix text,
  p_day date
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_key record;
begin
  perform public.motion_device_consent_unclaim(p_device_digest, p_link_digest);
  for v_key in
    select * from public.motion_consent_slot_keys(
      p_parent_digest, p_device_digest, p_ip_prefix, p_day, false, 1, 1, 1, 1
    )
  loop
    update public.motion_consent_mail_counters
      set count = greatest(count - 1, 0)
      where counter_key = v_key.counter_key and day = p_day;
  end loop;
end;
$$;

revoke all on function public.motion_device_consent_mail_failed(
  text, text, text, text, date
) from public, anon, authenticated;
grant execute on function public.motion_device_consent_mail_failed(
  text, text, text, text, date
) to service_role;

-- The purge job (scheduled separately) also removes the day salts: salts and
-- mail counters share one horizon (older than yesterday, UTC). Same body as
-- before otherwise.
create or replace function public.motion_purge_unconsented_accounts(
  p_older_than interval default interval '30 days'
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
  v_withdrawn integer;
begin
  update public.motion_parental_consents
    set status = 'expired', token_digest = null
    where status = 'pending' and expires_at < now();
  update public.motion_device_consents
    set status = 'expired', link_digest = null
    where status = 'pending' and expires_at < now();
  delete from public.motion_device_consents
    where created_at < now() - p_older_than;
  -- Mail counters are day keyed and append-only; only old days go.
  delete from public.motion_consent_mail_counters
    where day < (now() at time zone 'utc')::date - 1;
  delete from public.motion_consent_daily_salt
    where day < (now() at time zone 'utc')::date - 1;
  with doomed as (
    select d.user_id
    from public.motion_age_declarations d
    left join public.motion_parental_consents c on c.user_id = d.user_id
    where public.motion_age_band(d.birth_year_month, d.country, current_date)
            in ('blocked', 'parental_consent_required')
      and coalesce(c.status, 'none') not in ('approved', 'withdrawn')
      and d.declared_at < now() - p_older_than
  )
  delete from auth.users u using doomed where u.id = doomed.user_id;
  get diagnostics v_count = row_count;
  delete from auth.users u
    using public.motion_parental_consents c
    where c.user_id = u.id
      and c.status = 'withdrawn'
      and c.decided_at < now() - p_older_than;
  get diagnostics v_withdrawn = row_count;
  return v_count + v_withdrawn;
end;
$$;
