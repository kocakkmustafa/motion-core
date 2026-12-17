-- Eşitleme kayıt tablosu: hesap başına, uygulama + tür + (kurs, ders) başına tek
-- satır. Sıra: nesil > updated_at (UTC ms) > cihaz; silme mezar taşıdır.
-- Yalnız sunucu (service role) erişir: RLS açık, politika yok, istemci rolleri kapalı.
create table public.motion_sync_records (
  user_id uuid not null,
  app text not null,
  kind text not null,
  course_id text not null,
  lesson_id text not null,
  payload jsonb,
  generation bigint not null check (generation >= 0),
  updated_at bigint not null check (updated_at >= 0),
  device_id text not null,
  deleted boolean not null default false,
  primary key (user_id, app, kind, course_id, lesson_id)
);

alter table public.motion_sync_records enable row level security;
revoke all on public.motion_sync_records from anon, authenticated;
