-- OST-054: per-user rate limit of the store verification endpoints
-- (motion-check-membership, motion-verify-purchase).
--
-- One row per (account, endpoint): a fixed window and a counter. The edge
-- function asks motion_edge_rate_slot before it reads a table or asks a store;
-- the answer is 0 (go on) or the seconds until the window ends (refuse with
-- 429 and Retry-After). The count/limit/window values live in the edge
-- function, not here.
--
-- Fixed window: across a window boundary one account can see up to twice the
-- limit within one window length; it is a brake on abuse and runaway clients,
-- not a hard cap per sliding window.
--
-- Retention: the row holds only the account id, the endpoint name, a window
-- start and a counter, and it goes with the account (foreign key cascade).
-- Server only: row level security is on with no policy; service_role can read
-- the table (diagnostics, tests) and call the function, which does every write.
create table public.motion_edge_rate_limits (
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null check (char_length(endpoint) between 1 and 40),
  window_start timestamptz not null default now(),
  count integer not null default 1,
  primary key (user_id, endpoint)
);

alter table public.motion_edge_rate_limits enable row level security;
revoke all on public.motion_edge_rate_limits from public, anon, authenticated;
-- Explicit server access (auto_expose_new_tables=false grants nothing).
grant select on public.motion_edge_rate_limits to service_role;

-- Take one call on (account, endpoint), atomically: ONE
-- insert ... on conflict do update ... where. The row lock makes concurrent
-- calls queue and each re-evaluates the WHERE on the committed row, so exactly
-- `p_limit` calls win per window. A refused call changes nothing.
-- Returns 0 when allowed, else the seconds left in the window (1..window).
-- No positive limit: never allowed (the first insert would otherwise count 1).
-- A missing (null) user id, a bad endpoint name or a window that is not
-- positive is an error (22023); an id that is not an account fails the foreign
-- key (23503). Never an "allowed": the edge function treats any error as a
-- limiter failure (it lets the call go on and logs one line).
create function public.motion_edge_rate_slot(
  p_user_id uuid,
  p_endpoint text,
  p_limit integer,
  p_window_seconds integer
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_window interval;
  v_start timestamptz;
begin
  if p_user_id is null
     or p_endpoint is null
     or char_length(p_endpoint) not between 1 and 40
     or p_window_seconds is null
     or p_window_seconds <= 0 then
    raise exception 'invalid_rate_slot' using errcode = '22023';
  end if;
  if p_limit is null or p_limit <= 0 then
    return p_window_seconds;
  end if;
  v_window := make_interval(secs => p_window_seconds);
  insert into public.motion_edge_rate_limits as c
    (user_id, endpoint, window_start, count)
  values (p_user_id, p_endpoint, now(), 1)
  on conflict (user_id, endpoint) do update
    set window_start = case
          when c.window_start <= now() - v_window then now()
          else c.window_start end,
        count = case
          when c.window_start <= now() - v_window then 1
          else c.count + 1 end
    where c.window_start <= now() - v_window or c.count < p_limit;
  if found then
    return 0;
  end if;
  select r.window_start into v_start
    from public.motion_edge_rate_limits r
    where r.user_id = p_user_id and r.endpoint = p_endpoint;
  return least(
    p_window_seconds,
    greatest(
      1,
      ceil(extract(epoch from (v_start + v_window - now())))::integer));
end;
$$;

revoke all on function public.motion_edge_rate_slot(uuid, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.motion_edge_rate_slot(uuid, text, integer, integer)
  to service_role;
