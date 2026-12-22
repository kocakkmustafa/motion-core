-- O2-090: request counters are kept at most 30 days, and the deletion receipt
-- three years counted in UTC.
--
-- What was there already: the receipt job (20261203010000), the mail counters
-- and day salts (motion_consent_housekeeping, two days) and the observation
-- counters (motion_purge_old_observations, two days). Without a job: the
-- counters of the store endpoints (motion_edge_rate_limits), and the day
-- counter inside a parent request.
--
-- Applying this removes and changes no row, and schedules nothing. No role
-- gains a right; the server role loses the right to start the receipt job.

set local lock_timeout = '5s';

-- 1) The counters. The age is FIXED and there is no argument, so no call can
--    remove a younger counter. 28 days, not 30: with a daily run a counter is
--    never older than 30 days, even when one run is missed. A counter exactly
--    28 days old stays. A window lasts minutes, so no limit gets looser.
--      * a counter of a store endpoint: the row goes;
--      * the day counter of a parent request: the number becomes 0. The row
--        stays with its answer and its times; the number already counts for
--        nothing after its own day.
--    A row that somebody else holds at that moment is left for the next day,
--    so the job never waits for a request or an account deletion.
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
    select r.user_id, r.endpoint from public.motion_edge_rate_limits r
      where r.window_start < now() - interval '28 days'
      for update skip locked
  )
  delete from public.motion_edge_rate_limits r using old
    where r.user_id = old.user_id and r.endpoint = old.endpoint;
  get diagnostics v_rows = row_count; v_all := v_all + v_rows;
  with old as (
    select c.user_id from public.motion_parental_consents c
      where c.requests_day < current_date - 28 and c.requests_today <> 0
      for update skip locked
  )
  update public.motion_parental_consents c set requests_today = 0
    from old where c.user_id = old.user_id;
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
