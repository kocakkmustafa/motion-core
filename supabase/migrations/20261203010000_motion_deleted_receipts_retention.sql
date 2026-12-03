-- OST-166: the deletion receipt is kept at most three years.
--
-- The receipt (a digest of a deleted account's random id) lets each app clear
-- its own on-device files after an account deletion, even when the device only
-- comes online later. Until now it had no time and was never removed. This
-- migration is additive only: one column, one index and two server-only
-- functions. No existing column, function or trigger changes, and no client
-- role gains anything (the table stays unreadable for anon and authenticated;
-- motion_was_account_deleted keeps its signature and body).
--
-- Existing receipts: the real deletion time of a receipt written before this
-- migration is unknown, so every existing row takes the time of this migration
-- (the column default is evaluated once when the column is added). Those
-- receipts are therefore kept up to three years from the migration, a little
-- longer than three years from their deletion. That is deliberate: it errs on
-- the side of keeping a receipt, never of removing one early.
alter table public.motion_deleted_account_receipts
  add column created_at timestamptz not null default now();

create index motion_deleted_account_receipts_created_at_idx
  on public.motion_deleted_account_receipts (created_at);

-- Removes the receipts older than three years. The age is FIXED: the function
-- takes no argument, so no call, however wrong, can remove a receipt younger
-- than three years. A receipt exactly three years old stays (the cut is
-- strictly older). Returns the number of receipts removed.
create function public.motion_purge_old_deletion_receipts()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  delete from public.motion_deleted_account_receipts
    where created_at < now() - interval '3 years';
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.motion_purge_old_deletion_receipts()
  from public, anon, authenticated;
grant execute on function public.motion_purge_old_deletion_receipts()
  to service_role;

-- Registers the daily purge (03:17 UTC) with pg_cron. This migration does NOT
-- call it: automatic deletion on a live project starts only when an operator
-- enables pg_cron there and calls this function (a separate, approved action).
-- Idempotent: the job has a fixed name, so calling it again replaces the same
-- job and never adds a second. Without pg_cron it changes nothing and says so.
create function public.motion_schedule_receipt_purge()
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    return 'pg_cron not installed';
  end if;
  perform cron.schedule(
    'motion-purge-deletion-receipts',
    '17 3 * * *',
    'select public.motion_purge_old_deletion_receipts()'
  );
  return 'scheduled';
end;
$$;

revoke all on function public.motion_schedule_receipt_purge()
  from public, anon, authenticated;
grant execute on function public.motion_schedule_receipt_purge()
  to service_role;
