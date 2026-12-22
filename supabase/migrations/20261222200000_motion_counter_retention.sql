-- O2-090: request counters are kept at most 30 days, and the deletion receipt
-- three years counted in UTC.
--
-- What was there already: the receipt job (20261203010000), the mail counters
-- and day salts (motion_consent_housekeeping, two days) and the observation
-- counters (motion_purge_old_observations, two days). Without a job: the
-- counters of the store endpoints (motion_edge_rate_limits), and the day
-- counters inside a parent request (account and device).
--
-- Applying this removes and changes no row, and schedules nothing. No role
-- gains a right; the server role loses the right to start the receipt job.

set local lock_timeout = '5s';

-- 1) The counters. The age is FIXED and there is no argument, so no call can
--    remove a younger counter. 28 days, not 30: with a daily run a counter is
--    never older than 30 days, even when one run is missed. A counter exactly
--    28 days old stays. A window lasts minutes, so no limit gets looser.
--      * a counter of a store endpoint: the row goes. The rules for unused
--        accounts also read it as a sign of use (motion_unconsented_classes,
--        motion_idle_count). So its day, without the number, is first kept as
--        the last day of use, app 'unknown', unless a later app day is there.
--        This can only keep an account longer, never shorter: an account with
--        an 'unknown' day stays out of the removal list, as a use that no app
--        reported already does;
--      * the day counter of a parent request: the number becomes 0. The row
--        stays with its answer and its times; the number already counts for
--        nothing after its own day. The day counts from its first second, so
--        the 28th day after it is the first one that clears it.
--    A row that somebody else holds at that moment is left for the next day,
--    so the job does not wait for a request or an account deletion.
--    Returns how many counters went. One transaction: a run that is cut
--    leaves everything as it was.
create function public.motion_purge_old_request_counters()
returns integer
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_rows integer;
  v_all integer := 0;
begin
  with old as (
    select r.user_id, r.endpoint,
        (r.window_start at time zone 'utc')::date as day
      from public.motion_edge_rate_limits r
      join auth.users u on u.id = r.user_id
      where r.window_start < now() - interval '28 days'
      for update of r skip locked
      for key share of u skip locked
  ), kept as (
    insert into public.motion_account_app_days as d (user_id, app_id, last_day)
      select o.user_id, 'unknown', max(o.day) from old o
        where not exists (select 1 from public.motion_account_app_days y
          where y.user_id = o.user_id and y.last_day >= o.day)
        group by o.user_id
      on conflict (user_id, app_id) do update set last_day = excluded.last_day
        where d.last_day < excluded.last_day
  )
  delete from public.motion_edge_rate_limits r using old
    where r.user_id = old.user_id and r.endpoint = old.endpoint;
  get diagnostics v_rows = row_count; v_all := v_all + v_rows;
  with old as (
    select c.user_id from public.motion_parental_consents c
      where c.requests_day < current_date - 27 and c.requests_today <> 0
      for update skip locked
  )
  update public.motion_parental_consents c set requests_today = 0
    from old where c.user_id = old.user_id;
  get diagnostics v_rows = row_count; v_all := v_all + v_rows;
  with old as (
    select c.device_token_digest from public.motion_device_consents c
      where c.requests_day < current_date - 27 and c.requests_today <> 0
      for update skip locked
  )
  update public.motion_device_consents c set requests_today = 0
    from old where c.device_token_digest = old.device_token_digest;
  get diagnostics v_rows = row_count; v_all := v_all + v_rows;
  return v_all;
end;
$$;

-- 2) Its schedule, daily 03:47 UTC, registered switched OFF (same helper as
--    the housekeeping). This migration does not call it.
create function public.motion_schedule_request_counter_purge()
returns text
language sql
security definer
set search_path = ''
as $$
  select public.motion_schedule_switched_off('motion-purge-request-counters',
    '47 3 * * *', 'select public.motion_purge_old_request_counters()');
$$;

-- 3) The receipt job: three years in UTC, whatever the time zone of the
--    session is (a change to summer time could move the limit by an hour).
alter function public.motion_purge_old_deletion_receipts()
  set timezone = 'UTC';

-- 4) Rights: the owner only. pg_cron runs both jobs as the owner.
revoke all on function
  public.motion_purge_old_request_counters(),
  public.motion_schedule_request_counter_purge(),
  public.motion_purge_old_deletion_receipts(),
  public.motion_schedule_receipt_purge()
  from public, anon, authenticated, service_role;
