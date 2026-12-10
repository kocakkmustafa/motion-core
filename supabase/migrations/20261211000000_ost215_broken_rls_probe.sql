-- OST-215 KANIT: kasıtlı bozuk RLS politikası (geri alınacak, birleşmeyecek).
drop policy motion_profiles_select_own on public.motion_profiles;
create policy motion_profiles_select_own
  on public.motion_profiles for select to authenticated
  using (true);
