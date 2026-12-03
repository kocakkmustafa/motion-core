-- OST-188: the account-less device consent request (request_device) shares the
-- 13+ request path's ceilings. ADDITIVE ONLY: the OST-075 functions
-- (motion_consent_slot_keys, motion_device_consent_request_capped,
-- motion_device_consent_mail_failed), the day-salt table and
-- motion_consent_ip_key stay exactly as they are, so an edge function from
-- before this migration keeps working (OST-133 still uses the salt).
-- Apply to live only from main, in the OST-CORE-002 order: THIS migration
-- first, the edge function that calls the v2 functions after.
--
-- What changes for the device path (the edge passes the keys):
--   * ONE global counter for both paths: the key `g:<UTC day>` of the 13+ path
--     (ceiling 300 a day). The old device-only counter `g:all` (500) is no
--     longer taken by v2 (a narrowing from 300 + 500 to 300 in total, on
--     purpose).
--   * ONE address key for both paths: `i:<hex>`, an HMAC-SHA256 of the platform
--     address computed by the edge with the server key (IPv4 per address, IPv6
--     per /64). The database never sees an address, only this digest; it checks
--     the shape of both keys and nothing else.
-- Parent address (`p:`) and device token (`d:`) counters are as in OST-075.
-- Counters share the day-keyed append-only table of OST-053; days older than
-- yesterday are deleted by request_capped_v2 itself (every key family), by the
-- purge job once scheduled, and by the 13+ path's best-effort purge (address
-- keys only). Engineering defaults, not legal advice.

-- The counter keys of one request, in ONE fixed order (sorted by key: every
-- transaction takes its counter rows in the same order, no deadlock).
create function public.motion_consent_slot_keys_v2(
  p_parent_digest text,
  p_device_digest text,
  p_address_key text,
  p_global_key text,
  p_day date,
  p_parent_limit integer,
  p_device_limit integer,
  p_address_limit integer,
  p_global_limit integer
)
returns table (counter_key text, slot_limit integer)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_parent_digest !~ '^[0-9a-f]{64}$'
     or p_device_digest !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid_digest' using errcode = '22023';
  end if;
  if abs(p_day - (now() at time zone 'utc')::date) > 1 then
    raise exception 'invalid_mail_day' using errcode = '22023';
  end if;
  -- The global key IS the day's key: a caller cannot name another counter.
  if p_global_key is distinct from 'g:' || to_char(p_day, 'YYYY-MM-DD') then
    raise exception 'invalid_global_key' using errcode = '22023';
  end if;
  if p_address_key is not null and p_address_key !~ '^i:[0-9a-f]{64}$' then
    raise exception 'invalid_address_key' using errcode = '22023';
  end if;
  return query
    select k.counter_key, k.slot_limit from (
      values
        ('p:' || p_parent_digest, p_parent_limit),
        ('d:' || p_device_digest, p_device_limit),
        (p_global_key, p_global_limit)
    ) as k(counter_key, slot_limit)
    union all
    select p_address_key, p_address_limit where p_address_key is not null
    order by 1;
end;
$$;

revoke all on function public.motion_consent_slot_keys_v2(
  text, text, text, text, date, integer, integer, integer, integer
) from public, anon, authenticated;

-- Claim of the device row (the existing state-guarded upsert, which also
-- enforces the 10 minute rule) AND the day's slots, in ONE transaction; the
-- outcomes are those of motion_device_consent_request_capped:
-- 'ok' | 'limit' (claim rolled back, nothing counted) | 'too_soon' |
-- 'approved' | 'denied' | 'withdrawn'.
create function public.motion_device_consent_request_capped_v2(
  p_device_digest text,
  p_parent_digest text,
  p_link_digest text,
  p_locale text,
  p_expires_at timestamptz,
  p_address_key text,
  p_global_key text,
  p_day date,
  p_parent_limit integer default 5,
  p_device_limit integer default 5,
  p_address_limit integer default 20,
  p_global_limit integer default 300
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
    -- Retention without the purge job (which is not scheduled yet): counters
    -- older than yesterday (UTC) go with the first slot call that sees them,
    -- every family of key (the day-salt path of OST-075 did the same). A small
    -- day-keyed table: nothing is locked when there is nothing to delete.
    delete from public.motion_consent_mail_counters
      where day < (now() at time zone 'utc')::date - 1;
    for v_key in
      select * from public.motion_consent_slot_keys_v2(
        p_parent_digest, p_device_digest, p_address_key, p_global_key, p_day,
        p_parent_limit, p_device_limit, p_address_limit, p_global_limit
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

revoke all on function public.motion_device_consent_request_capped_v2(
  text, text, text, text, timestamptz, text, text, date,
  integer, integer, integer, integer
) from public, anon, authenticated;
grant execute on function public.motion_device_consent_request_capped_v2(
  text, text, text, text, timestamptz, text, text, date,
  integer, integer, integer, integer
) to service_role;

-- The mail could not be sent: drop the claim of that (never delivered) link
-- and give the slots back on the day they were reserved, in one transaction
-- (the existing unclaim, then the counters in key order, never below zero).
create function public.motion_device_consent_mail_failed_v2(
  p_device_digest text,
  p_link_digest text,
  p_parent_digest text,
  p_address_key text,
  p_global_key text,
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
    select * from public.motion_consent_slot_keys_v2(
      p_parent_digest, p_device_digest, p_address_key, p_global_key, p_day,
      1, 1, 1, 1
    )
  loop
    update public.motion_consent_mail_counters
      set count = greatest(count - 1, 0)
      where counter_key = v_key.counter_key and day = p_day;
  end loop;
end;
$$;

revoke all on function public.motion_device_consent_mail_failed_v2(
  text, text, text, text, text, date
) from public, anon, authenticated;
grant execute on function public.motion_device_consent_mail_failed_v2(
  text, text, text, text, text, date
) to service_role;
