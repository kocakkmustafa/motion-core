-- O2-021: remove the previous-version sample after its second fingerprint,
-- before supabase/tests/*.sql run on path B (those tests count rows as the
-- table owner and purge stale declarations, so foreign rows would fail them).
-- Deleting the synthetic Auth users cascades to their rows and lets the
-- deletion trigger write receipts; every receipt is removed too (the database
-- is disposable and path A has none). Prints one line: left|<rows>, the rows
-- still in any public table plus synthetic Auth users; it must be 0.
begin;
delete from auth.users where id::text like '0a210000-%';
delete from public.motion_deleted_account_receipts;
commit;

select 'left|' || (
  (select count(*) from auth.users where id::text like '0a210000-%')
  + coalesce((
      select sum((xpath('/row/c/text()',
                 query_to_xml(format('select count(*) as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint)
      from pg_tables where schemaname = 'public'), 0)
);
