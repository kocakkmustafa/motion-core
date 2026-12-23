-- O2-057: when a parent takes an approval back, the row keeps the day of the
-- approval beside the day of the withdrawal (`decided_at`). Until now the
-- withdrawal wrote over it, and nothing showed that an approval had existed.
--
-- One nullable column and one trigger. A trigger, because an approval is
-- written in two places: by the function motion-parental-consent and by
-- motion_consume_device_consent. Rows that are approved when this is applied
-- get the day they were decided. No other row changes, no account is deleted,
-- no client can read the column. The rules of the unapproved accounts look at
-- the columns of this table, so their 30 days start again. It can be applied
-- twice.

set local lock_timeout = '5s';

alter table public.motion_parental_consents
  add column if not exists approved_at timestamptz;

create or replace function public.motion_consent_keep_approval()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'approved' then
    new.approved_at := coalesce(new.decided_at, now());
  elsif tg_op = 'UPDATE' then
    -- A withdrawal keeps it, whatever the update says about it.
    new.approved_at := old.approved_at;
  else
    new.approved_at := null;
  end if;
  return new;
end;
$$;

revoke all on function public.motion_consent_keep_approval()
  from public, anon, authenticated;

create or replace trigger motion_consent_keep_approval
before insert or update on public.motion_parental_consents
for each row execute function public.motion_consent_keep_approval();

update public.motion_parental_consents
  set approved_at = decided_at
  where status = 'approved' and approved_at is null;
