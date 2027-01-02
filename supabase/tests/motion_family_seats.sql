-- Family plan (docs/97-FAMILY-PLAN-CONTRACT.md): what the database itself
-- keeps, whatever the function in front does: three places, one place per
-- person and app, a code used once, no half rows, no access for the client
-- roles, and what an account deletion takes along. Run against a disposable
-- local Supabase only (psql -v ON_ERROR_STOP=1; everything rolls back).
begin;

create function pg_temp.uid(n integer) returns uuid language sql as $$
  select ('0a970000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;

insert into auth.users
  (id, instance_id, aud, role, email, encrypted_password, created_at, updated_at)
select pg_temp.uid(n), '00000000-0000-0000-0000-000000000000', 'authenticated',
  'authenticated', 'family-' || n || '@motion.test', 'x', now(), now()
from generate_series(1, 9) n;

-- An open invitation, as a record to change.
create function pg_temp.invite(owner integer, place integer, change jsonb default '{}')
returns void language sql as $$
  insert into public.motion_family_seats
  select * from jsonb_populate_record(null::public.motion_family_seats,
    jsonb_build_object('owner_user_id', pg_temp.uid(owner), 'app_id', 'ostinato',
      'seat', place, 'seat_id', gen_random_uuid(),
      'invite_digest', encode(sha256(convert_to(owner || '-' || place, 'UTF8')), 'hex'),
      'invite_expires_at', now() + interval '7 days') || change) $$;
create function pg_temp.joined(member integer) returns jsonb language sql as $$
  select jsonb_build_object('member_user_id', pg_temp.uid(member),
    'joined_at', now(), 'invite_digest', null, 'invite_expires_at', null) $$;

do $test$
declare
  c record;
  state text;
  name text;
begin
  -- The server role does everything the function needs.
  set local role service_role;
  perform pg_temp.invite(1, 1, pg_temp.joined(2));
  perform pg_temp.invite(1, 2, pg_temp.joined(3));
  perform pg_temp.invite(1, 3);
  reset role;

  for c in select * from (values
    ('a fourth place', 1, 4, '{}'::jsonb, '23514', 'motion_family_seats_seat_check'),
    ('place 0', 4, 0, '{}', '23514', 'motion_family_seats_seat_check'),
    ('a taken place', 1, 2, '{"invite_digest": "x"}', '23505', 'motion_family_seats_pkey'),
    ('a person in a second plan', 4, 1, pg_temp.joined(2), '23505', 'motion_family_seats_one_place'),
    ('a code twice', 4, 1, (select jsonb_build_object('invite_digest', invite_digest)
      from public.motion_family_seats where invite_digest is not null), '23505',
      'motion_family_seats_invite_digest_key'),
    ('neither invited nor joined', 4, 1, '{"invite_digest": null, "invite_expires_at": null}', '23514',
      'motion_family_seats_shape'),
    ('an invitation without an end', 4, 1, '{"invite_expires_at": null}', '23514', 'motion_family_seats_shape'),
    ('joined, and the code still good', 4, 1, pg_temp.joined(5) || '{"invite_digest": "x"}', '23514',
      'motion_family_seats_shape'),
    ('joined without a time', 4, 1, pg_temp.joined(5) || '{"joined_at": null}', '23514', 'motion_family_seats_shape'),
    ('an app we do not have', 4, 1, '{"app_id": "motion_plus"}', '23514', 'motion_family_seats_app_id_check'),
    ('a person who does not exist', 4, 1, pg_temp.joined(99), '23503', 'motion_family_seats_member_user_id_fkey'),
    ('an owner who does not exist', 98, 1, '{}', '23503', 'motion_family_seats_owner_user_id_fkey')
  ) as v(what, owner, place, change, want_state, want_name) loop
    state := 'none';
    name := '';
    begin
      perform pg_temp.invite(c.owner, c.place, c.change);
      set constraints all immediate;
    exception when others then
      get stacked diagnostics state = returned_sqlstate, name = constraint_name;
    end;
    if (state, name) is distinct from (c.want_state, c.want_name) then
      raise exception 'family: %: want % %, got % %', c.what, c.want_state,
        c.want_name, state, name;
    end if;
  end loop;

  -- Another app is another plan: the same person may have a place there.
  perform pg_temp.invite(4, 1, pg_temp.joined(2) || '{"app_id": "gravita"}');
end;
$test$;

-- The client roles: no right, and no row after a grant made by mistake.
do $test$
declare
  broken text;
  r text;
  n bigint;
begin
  select string_agg(v.grantee || ':' || p.priv, ', ') into broken
    from (values ('anon'), ('authenticated')) as v(grantee)
    cross join unnest(array['select', 'insert', 'update', 'references',
      'delete', 'truncate', 'trigger']) as p(priv)
    where case
      when p.priv in ('select', 'insert', 'update', 'references')
        then has_any_column_privilege(v.grantee, 'public.motion_family_seats', p.priv)
      else has_table_privilege(v.grantee, 'public.motion_family_seats', p.priv)
    end;
  if broken is not null then
    raise exception 'family: client role(s) hold rights: %', broken;
  end if;
  grant select, insert, update, delete on public.motion_family_seats
    to anon, authenticated;
  foreach r in array array['anon', 'authenticated'] loop
    perform set_config('request.jwt.claims',
      json_build_object('sub', pg_temp.uid(1), 'role', r)::text, true);
    execute format('set local role %I', r);
    select count(*) into n from public.motion_family_seats;
    if n <> 0 then
      raise exception 'family: after a mistaken grant % reads % row(s)', r, n;
    end if;
    delete from public.motion_family_seats;
    get diagnostics n = row_count;
    if n <> 0 then
      raise exception 'family: after a mistaken grant % deletes % row(s)', r, n;
    end if;
    reset role;
  end loop;
  perform set_config('request.jwt.claims', '', true);
  revoke all on public.motion_family_seats from anon, authenticated;
end;
$test$;

-- Deletion: the member's place is free, nobody else's changes; with the owner
-- the group goes, the members' accounts stay.
do $test$
declare
  left_over text;
begin
  delete from auth.users where id = pg_temp.uid(2);
  select string_agg(app_id || seat, ',' order by app_id, seat) into left_over
    from public.motion_family_seats;
  if left_over is distinct from 'ostinato2,ostinato3' then
    raise exception 'family: after a member left the service: %', left_over;
  end if;
  perform pg_temp.invite(1, 1);
  delete from auth.users where id = pg_temp.uid(1);
  if exists (select 1 from public.motion_family_seats) then
    raise exception 'family: places outlive the owner''s account';
  end if;
  if not exists (select 1 from auth.users where id = pg_temp.uid(3)) then
    raise exception 'family: a member''s account went with the owner''s';
  end if;
end;
$test$;

-- The clean-up of unconfirmed accounts knows both links of this table.
do $test$
begin
  if exists (select 1 from public.motion_cleanup_stops() s
             where s = 'unknown_linked_table') then
    raise exception 'family: the clean-up does not know a linked table';
  end if;
  alter table public.motion_family_seats
    drop constraint motion_family_seats_member_user_id_fkey,
    add foreign key (member_user_id) references auth.users (id);
  if not exists (select 1 from public.motion_cleanup_stops() s
                 where s = 'unknown_linked_table') then
    raise exception 'family: a link that no longer goes with the account is accepted';
  end if;
end;
$test$;

rollback;
