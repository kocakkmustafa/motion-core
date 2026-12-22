-- O2-021: fingerprint of the previous-version sample. Only the columns that
-- exist at 20261029120000 are read, so the same query runs before and after
-- the remaining migrations; equal output = no sample row lost or rewritten.
-- Of auth.users only the columns the sample sets are read; of the public
-- tables, every column.
-- One line per table: fp|<table>|<rows>|<md5 of the ordered rows>.
select 'fp|' || t || '|' || n || '|' || coalesce(h, '-') from (
  select 'auth.users' as t, count(*) as n,
         md5(string_agg(row(instance_id, id, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)::text, ',' order by id)) as h
    from auth.users where id::text like '0a210000-%'
  union all
  select 'motion_profiles', count(*), md5(string_agg(row(user_id, display_name, created_at, updated_at)::text, ',' order by user_id))
    from public.motion_profiles
  union all
  select 'motion_age_declarations', count(*), md5(string_agg(row(user_id, birth_year_month, country, policy_version, declared_at)::text, ',' order by user_id))
    from public.motion_age_declarations
  union all
  select 'motion_parental_consents', count(*), md5(string_agg(row(user_id, status, parent_email_digest, token_digest, locale,
           requested_at, expires_at, decided_at, requests_today, requests_day)::text, ',' order by user_id))
    from public.motion_parental_consents
  union all
  select 'motion_entitlements', count(*), md5(string_agg(row(user_id, app_id, store, product_id, original_transaction_id,
           state, expires_at, verified_at)::text, ',' order by original_transaction_id))
    from public.motion_entitlements
  union all
  select 'motion_trial_ledger', count(*), md5(string_agg(row(user_id, scope, store, app_id, original_transaction_id, started_at)::text,
           ',' order by original_transaction_id))
    from public.motion_trial_ledger
  union all
  select 'motion_store_review_access', count(*), md5(string_agg(row(user_id, granted_at, expires_at, purpose)::text, ',' order by user_id))
    from public.motion_store_review_access
  union all
  select 'motion_deleted_account_receipts', count(*), md5(string_agg(user_id_digest, ',' order by user_id_digest))
    from public.motion_deleted_account_receipts
) s order by 1;
