-- OST-191 (follow-up of OST-060 / H-22): close the four pure helper functions
-- that the age/consent migrations created without a REVOKE, so PostgreSQL's
-- default PUBLIC EXECUTE (and Supabase's default privileges) reached anon and
-- authenticated.
--
-- Nothing a client uses changes. The helpers read no table and take plain
-- arguments; the usage scan shows their only callers are SECURITY DEFINER
-- functions (they run with the owner's rights, which a REVOKE from PUBLIC does
-- not touch) and one trigger function (a trigger function's EXECUTE right is
-- checked when the trigger is created, not when it fires). No Dart, TypeScript
-- or edge-function code calls them. Additive in effect: no function, signature
-- or body changes, only who may call them.
--
-- Apply to live only from main, in the OST-CORE-002 order. Rollback, should
-- something call them after all: GRANT EXECUTE ... TO <role> for the role that
-- needs it.
revoke all on function public.motion_consent_age(text)
  from public, anon, authenticated;
revoke all on function public.motion_age_years(text, date)
  from public, anon, authenticated;
revoke all on function public.motion_age_band(text, text, date)
  from public, anon, authenticated;
revoke all on function public.motion_consent_no_revive()
  from public, anon, authenticated;
