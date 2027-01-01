-- O2-054: the deletion of one account asks the reasons to stop again, after it
-- has locked the account. Until now only the start of a run asked them, so a
-- reason that came up during a run (for example a row in a directory table
-- that only lets go of the account) was not seen any more.
--
-- With a reason the call is refused ('motion_cleanup_stop: ...', as at the
-- start): the account stays and the caller has to end the run. Everything else
-- is the text of 20261222150000.
--
-- Applying this removes and changes no row and schedules nothing. Afterwards
-- still no role may run the function, its owner included. PostgreSQL replaces a
-- function only for somebody who may run it, so the owner gets that right for
-- the one statement and loses it again in the same transaction: nobody else
-- ever sees it.

set local lock_timeout = '5s';

grant execute on function
  public.motion_cleanup_delete_one(bigint, text[], text) to current_user;

-- Deletes ONE approved account in its own transaction: lock, look again, then
-- delete. 'deleted' | 'kept' (no longer a ready candidate) | 'gone' (deleted
-- by its owner meanwhile). A reason to stop and anything unexpected is an
-- error: nothing of this call stays, and the caller must stop.
create or replace function public.motion_cleanup_delete_one(
  p_run bigint,
  p_plan text[],
  p_digest text
)
returns text
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
set lock_timeout = '5s'
as $$
declare
  v_run public.motion_cleanup_runs;
  v_user uuid;
  v_ready boolean;
  v_rows integer;
  v_result text;
  v_stops text;
begin
  -- Under a stricter level the second look would not see what was committed
  -- while we waited.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'motion_cleanup_isolation' using errcode = 'P0015';
  end if;
  select * into v_run from public.motion_cleanup_runs r
    where r.id = p_run for update;
  if not found or v_run.state <> 'running'
     or v_run.started_at <= now() - interval '15 minutes' then
    raise exception 'motion_cleanup_not_running' using errcode = 'P0015';
  end if;
  if not coalesce(p_digest = any (p_plan), false)
     or public.motion_digest_list_hash(p_plan) <> v_run.fingerprint then
    raise exception 'motion_cleanup_not_on_list' using errcode = 'P0015';
  end if;
  -- A row that points to the account (purchase, hold, consent, session) needs
  -- a key share lock on it: with this lock none can be added any more.
  select u.id into v_user from auth.users u
    where public.motion_account_digest(u.id) = p_digest for update;
  if not found then
    if not exists (select 1 from public.motion_deleted_account_receipts r
                   where r.user_id_digest = p_digest) then
      raise exception 'motion_cleanup_no_receipt' using errcode = 'P0015';
    end if;
    v_result := 'gone';
  else
    -- Rows that exist can still be changed: hold them as well.
    perform 1 from public.motion_parental_consents c
      where c.user_id = v_user for update;
    perform 1 from public.motion_age_declarations d
      where d.user_id = v_user for update;
    perform 1 from public.motion_account_app_days y
      where y.user_id = v_user for update;
    perform 1 from public.motion_cleanup_notices n
      where n.user_id = v_user for update;
    perform 1 from public.motion_edge_rate_limits x
      where x.user_id = v_user for update;
    perform 1 from auth.sessions s where s.user_id = v_user for update;
    -- A new statement, so it sees what was committed while we waited.
    select c.ready into v_ready
      from public.motion_unconsented_classes(v_user) c;
    if v_ready is not true then
      v_result := 'kept';
    else
      -- The reasons to stop, asked again: the start saw the state before this
      -- lock. A new statement too. With a reason the account stays.
      select string_agg(s, ',') into v_stops
        from public.motion_cleanup_stops() s;
      if v_stops is not null then
        raise exception 'motion_cleanup_stop: %', v_stops
          using errcode = 'P0015';
      end if;
      if exists (select 1 from public.motion_deleted_account_receipts r
                 where r.user_id_digest = p_digest) then
        raise exception 'motion_cleanup_receipt_before' using errcode = 'P0015';
      end if;
      delete from auth.users u where u.id = v_user;
      get diagnostics v_rows = row_count;
      if v_rows <> 1
         or exists (select 1 from auth.users u where u.id = v_user)
         or not exists (select 1 from public.motion_deleted_account_receipts r
                        where r.user_id_digest = p_digest) then
        raise exception 'motion_cleanup_no_receipt' using errcode = 'P0015';
      end if;
      v_result := 'deleted';
    end if;
  end if;
  update public.motion_cleanup_runs
    set deleted = deleted + (v_result = 'deleted')::integer,
        kept = kept + (v_result <> 'deleted')::integer,
        state = case when deleted + kept + 1 >= n then 'done' else state end
    where id = p_run;
  return v_result;
end;
$$;

revoke all on function
  public.motion_cleanup_delete_one(bigint, text[], text)
  from public, anon, authenticated, service_role, current_user;
