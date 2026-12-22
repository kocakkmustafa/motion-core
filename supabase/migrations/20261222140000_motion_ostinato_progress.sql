-- O2-082: Ostinato lesson progress, one row per account, course and lesson.
-- Server only: row level security without a policy, nothing for the client
-- roles. The one reader and writer is the service function of O2-083, which
-- takes the owner from the verified session: service_role passes over row level
-- security, so the database does not separate accounts on that path.
-- A deleted lesson keeps its row as a mark without a payload. Rows are meant to
-- leave only with the account, so no delete is granted here; a project's own
-- default privileges can still give service_role more (docs/85 allows no revoke
-- from it), so the live rights are read back after this file is applied.
-- Columns: docs/sync/O2-082-D-progress-table-and-service.md.
create table public.motion_ostinato_progress (
  user_id uuid not null references auth.users (id) on delete cascade,
  course_id varchar(8) not null,
  lesson_id varchar(40) not null,
  generation integer not null check (generation >= 0 and generation <= 1000000),
  deleted boolean not null,
  version_tag varchar(64) not null,
  seq bigint not null check (seq >= 1),
  device_id uuid not null,
  written_at timestamptz not null,
  format integer not null check (format >= 2 and format <= 1000),
  payload_chars integer not null check (payload_chars >= 0 and payload_chars <= 16384),
  payload varchar(16384),
  primary key (user_id, course_id, lesson_id),
  constraint motion_ostinato_progress_shape check (
    (deleted = true and payload is null and payload_chars = 0)
    or (deleted = false and payload is not null and payload_chars > 0)
  )
);

alter table public.motion_ostinato_progress enable row level security;
revoke all on public.motion_ostinato_progress from anon, authenticated;
grant select, insert, update on public.motion_ostinato_progress to service_role;
