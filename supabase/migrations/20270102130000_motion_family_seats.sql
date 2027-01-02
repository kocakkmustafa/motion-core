-- Places in a family plan (docs/97-FAMILY-PLAN-CONTRACT.md). One row per taken
-- place: first an open invitation, later the person who joined. An owner has
-- three places per app; the key and the check on `seat` make a fourth one
-- impossible, whatever the function in front does.
-- A right is not stored here: the owner's verified purchase gives it each time
-- it is asked for.
-- Server only: row level security without a policy, nothing for the client
-- roles. The one reader and writer is _shared/motion_family_seats.ts, which
-- takes the person from the verified session.
-- Two accounts hang on a row, both with cascade, on purpose: with the owner's
-- account the group is gone, with the member's account the place is free again.
-- Of the invitation code only the SHA-256 is kept.
create table public.motion_family_seats (
  owner_user_id uuid not null references auth.users (id) on delete cascade,
  app_id varchar(20) not null check
    (app_id in ('ostinato', 'gravita', 'choreia', 'jablab', 'lissom')),
  seat smallint not null check (seat >= 1 and seat <= 3),
  seat_id uuid not null unique,
  label varchar(40),
  invite_digest varchar(64) unique,
  invite_expires_at timestamptz,
  member_user_id uuid references auth.users (id) on delete cascade,
  joined_at timestamptz,
  primary key (owner_user_id, app_id, seat),
  constraint motion_family_seats_one_place unique (member_user_id, app_id),
  constraint motion_family_seats_shape check (
    (member_user_id is null and joined_at is null
      and invite_digest is not null and invite_expires_at is not null)
    or (member_user_id is not null and joined_at is not null
      and invite_digest is null and invite_expires_at is null)
  )
);

alter table public.motion_family_seats enable row level security;
revoke all on public.motion_family_seats from anon, authenticated;
grant select, insert, update, delete on public.motion_family_seats
  to service_role;
