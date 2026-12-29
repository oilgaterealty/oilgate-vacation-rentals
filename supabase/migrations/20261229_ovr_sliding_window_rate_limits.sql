-- Atomic PostgreSQL sliding-window rate limiter table and RPC for Oilgate Vacation Rentals.
-- Forward migration (do not execute against live data without owner review).

begin;

create table if not exists public.oilgate_rate_limit_hits (
  id bigserial primary key,
  scope text not null,
  key_hash text not null,
  hit_at timestamptz not null default now()
);

create index if not exists idx_oilgate_rate_limit_hits_lookup
  on public.oilgate_rate_limit_hits (scope, key_hash, hit_at desc);

create index if not exists idx_oilgate_rate_limit_hits_prune
  on public.oilgate_rate_limit_hits (hit_at);

alter table public.oilgate_rate_limit_hits enable row level security;

revoke all on table public.oilgate_rate_limit_hits from public, anon, authenticated;
revoke all on sequence public.oilgate_rate_limit_hits_id_seq from public, anon, authenticated;

create or replace function public.oilgate_check_rate_limit(
  p_scope text,
  p_key_hash text,
  p_window_seconds integer,
  p_max_requests integer
)
returns table (
  allowed boolean,
  remaining integer,
  retry_after_seconds integer
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_window integer := greatest(1, coalesce(p_window_seconds, 60));
  v_max integer := greatest(1, coalesce(p_max_requests, 1));
  v_cutoff timestamptz := v_now - make_interval(secs => v_window);
  v_count integer;
  v_oldest timestamptz;
  v_retry integer;
begin
  if coalesce(btrim(p_scope), '') = '' or coalesce(btrim(p_key_hash), '') = '' then
    raise exception 'rate limit scope and key_hash are required';
  end if;

  perform pg_advisory_xact_lock(hashtext(p_scope || ':' || p_key_hash));

  delete from public.oilgate_rate_limit_hits
   where scope = p_scope
     and key_hash = p_key_hash
     and hit_at <= v_cutoff;

  delete from public.oilgate_rate_limit_hits
   where ctid in (
     select ctid
       from public.oilgate_rate_limit_hits
      where hit_at < v_now - interval '24 hours'
      limit 200
   );

  select count(*)::integer, min(hit_at)
    into v_count, v_oldest
    from public.oilgate_rate_limit_hits
   where scope = p_scope
     and key_hash = p_key_hash
     and hit_at > v_cutoff;

  if v_count >= v_max then
    v_retry := greatest(
      1,
      ceil(extract(epoch from ((v_oldest + make_interval(secs => v_window)) - v_now)))::integer
    );
    return query select false, 0, v_retry;
    return;
  end if;

  insert into public.oilgate_rate_limit_hits (scope, key_hash, hit_at)
  values (p_scope, p_key_hash, v_now);

  return query select true, greatest(0, v_max - v_count - 1), 0;
end;
$$;

revoke all on function public.oilgate_check_rate_limit(text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.oilgate_check_rate_limit(text, text, integer, integer) to service_role;

notify pgrst, 'reload schema';

commit;
