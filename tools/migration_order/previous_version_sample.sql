-- O2-021 "previous version" sample: synthetic, person-free rows loaded on a
-- LOCAL disposable database that holds only the migrations up to the frozen
-- apps' last known migration (20261029120000). No real account, address,
-- transaction or token: ids are fixed synthetic UUIDs, digests are sha256 of
-- fixed placeholder words, transaction ids are "synthetic-*".
-- Every table that exists at that version gets at least one row, so the
-- remaining migrations run against non-empty tables (as they would live).
begin;

insert into auth.users (instance_id, id, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
values
  ('00000000-0000-0000-0000-000000000000', '0a210000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', '{}', '{}', '2026-10-01 10:00:00+00', '2026-10-01 10:00:00+00'),
  ('00000000-0000-0000-0000-000000000000', '0a210000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', '{}', '{}', '2026-10-02 10:00:00+00', '2026-10-02 10:00:00+00'),
  ('00000000-0000-0000-0000-000000000000', '0a210000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', '{}', '{}', '2026-10-03 10:00:00+00', '2026-10-03 10:00:00+00');

-- Sign-up path of the previous version: the trigger moves motion_age out of the
-- metadata into motion_age_declarations (user 4).
insert into auth.users (instance_id, id, aud, role, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
values
  ('00000000-0000-0000-0000-000000000000', '0a210000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', '{}',
   '{"motion_age": {"birth_year_month": "2000-01", "country": "DE", "policy_version": "sample-v1"}}',
   '2026-10-04 10:00:00+00', '2026-10-04 10:00:00+00');

insert into public.motion_profiles (user_id, display_name, created_at, updated_at) values
  ('0a210000-0000-4000-8000-000000000001', 'sample-one', '2026-10-01 10:00:00+00', '2026-10-01 10:00:00+00'),
  ('0a210000-0000-4000-8000-000000000002', '', '2026-10-02 10:00:00+00', '2026-10-02 10:00:00+00'),
  ('0a210000-0000-4000-8000-000000000003', 'sample-three', '2026-10-03 10:00:00+00', '2026-10-03 10:00:00+00');

insert into public.motion_age_declarations (user_id, birth_year_month, country, policy_version, declared_at) values
  ('0a210000-0000-4000-8000-000000000001', '1990-05', 'TR', 'sample-v1', '2026-10-01 10:00:00+00'),
  ('0a210000-0000-4000-8000-000000000002', '2014-03', 'US', 'sample-v1', '2026-10-02 10:00:00+00');

-- A pending and an approved e-mail-link consent (the status set before the
-- 20261117 migration widens it).
insert into public.motion_parental_consents
  (user_id, status, parent_email_digest, token_digest, locale, requested_at, expires_at, decided_at, requests_today, requests_day)
values
  ('0a210000-0000-4000-8000-000000000002', 'pending', encode(extensions.digest('synthetic-parent-a', 'sha256'), 'hex'),
   encode(extensions.digest('synthetic-token-a', 'sha256'), 'hex'), 'en', '2026-10-02 10:00:00+00', '2026-10-09 10:00:00+00', null, 1, '2026-10-02'),
  ('0a210000-0000-4000-8000-000000000003', 'approved', encode(extensions.digest('synthetic-parent-b', 'sha256'), 'hex'),
   null, 'tr', '2026-10-03 10:00:00+00', '2026-10-10 10:00:00+00', '2026-10-03 11:00:00+00', 2, '2026-10-03');

insert into public.motion_entitlements (user_id, app_id, store, product_id, original_transaction_id, state, expires_at, verified_at) values
  ('0a210000-0000-4000-8000-000000000001', 'motion_plus', 'apple', 'sample.product.monthly', 'synthetic-apple-1', 'active', '2026-11-01 10:00:00+00', '2026-10-01 10:05:00+00'),
  ('0a210000-0000-4000-8000-000000000003', 'motion_plus', 'google', 'sample.product.yearly', 'synthetic-google-1', 'expired', '2026-10-05 10:00:00+00', '2026-10-03 10:05:00+00');

insert into public.motion_trial_ledger (user_id, scope, store, app_id, original_transaction_id, started_at) values
  ('0a210000-0000-4000-8000-000000000001', 'motion_plus', 'apple', 'lissom', 'synthetic-apple-1', '2026-10-01 10:05:00+00');

insert into public.motion_store_review_access (user_id, granted_at, expires_at, purpose) values
  ('0a210000-0000-4000-8000-000000000003', '2026-10-03 10:00:00+00', '2026-11-03 10:00:00+00', 'store_review');

insert into public.motion_deleted_account_receipts (user_id_digest) values
  (encode(extensions.digest('synthetic-deleted-account', 'sha256'), 'hex'));

commit;
