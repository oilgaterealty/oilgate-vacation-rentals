-- Oilgate Vacation Rentals — Stay-Tied Automatic Security Deposit Refund Migration
-- Eliminates manual refunds on clean stays: deposits auto-refund after checkout + delay
-- unless a host activates 1-click "Pause Auto-Refund (Damage Claim)" (claim_hold = true).
-- Safe to run repeatedly on the dedicated OVR Supabase project after 20261210_universal_payments_deposits.sql.

-- 1. Extend public.ovr_security_deposits with stay-tied scheduling & damage claim hold columns
alter table public.ovr_security_deposits
  add column if not exists checkin_date date,
  add column if not exists checkout_date date,
  add column if not exists auto_refund_at timestamptz,
  add column if not exists claim_hold boolean not null default false,
  add column if not exists claim_hold_reason text,
  add column if not exists claim_hold_at timestamptz,
  add column if not exists claim_hold_by text,
  add column if not exists auto_refund_attempted_at timestamptz,
  add column if not exists auto_refund_error text,
  add column if not exists stripe_refund_id text;

-- 2. Extend public.ovr_bookings with matching auto-refund & claim-hold tracking columns
alter table public.ovr_bookings
  add column if not exists auto_refund_at timestamptz,
  add column if not exists claim_hold boolean not null default false,
  add column if not exists claim_hold_reason text,
  add column if not exists claim_hold_at timestamptz,
  add column if not exists claim_hold_by text,
  add column if not exists stripe_refund_id text;

-- 3. Idempotent backfill for any existing rows
update public.ovr_security_deposits
set
  checkin_date = coalesce(checkin_date, arrival),
  checkout_date = coalesce(checkout_date, departure),
  auto_refund_at = coalesce(
    auto_refund_at,
    case
      when coalesce(checkout_date, departure) is not null
        then ((coalesce(checkout_date, departure)::timestamp + interval '16 hours' + interval '48 hours') at time zone 'UTC')
      else null
    end
  ),
  stripe_refund_id = coalesce(stripe_refund_id, deposit_refund_id)
where
  checkin_date is null
  or checkout_date is null
  or (auto_refund_at is null and coalesce(checkout_date, departure) is not null)
  or (stripe_refund_id is null and deposit_refund_id is not null);

update public.ovr_bookings
set
  auto_refund_at = coalesce(
    auto_refund_at,
    case
      when deposit_amount_cents > 0 and departure is not null
        then ((departure::timestamp + interval '16 hours' + interval '48 hours') at time zone 'UTC')
      else null
    end
  ),
  stripe_refund_id = coalesce(stripe_refund_id, deposit_refund_id)
where
  (auto_refund_at is null and deposit_amount_cents > 0 and departure is not null)
  or (stripe_refund_id is null and deposit_refund_id is not null);

-- 4. Guarded stay-date validity constraint on public.ovr_security_deposits
do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'ovr_security_deposits_stay_dates_valid'
      and conrelid = 'public.ovr_security_deposits'::regclass
  ) then
    alter table public.ovr_security_deposits
      add constraint ovr_security_deposits_stay_dates_valid
      check (checkout_date is null or checkin_date is null or checkout_date > checkin_date);
  end if;
end
$$;

-- 5. Fast scheduled sweep indexes on (deposit_status, claim_hold, auto_refund_at)
create index if not exists idx_ovr_security_deposits_auto_refund_sweep
  on public.ovr_security_deposits (deposit_status, claim_hold, auto_refund_at);

create index if not exists idx_ovr_security_deposits_auto_refund_due
  on public.ovr_security_deposits (deposit_status, claim_hold, auto_refund_at)
  where deposit_status = 'collected' and claim_hold = false and stripe_refund_id is null;

-- 6. Guarded pg_cron + pg_net hourly schedule setup (never fails if extensions or DB settings are absent)
do $$
declare
  has_cron boolean;
  has_net boolean;
  fn_base_url text;
  cron_secret text;
  existing_job_id bigint;
  post_stmt text;
begin
  select exists(select 1 from pg_extension where extname = 'pg_cron') into has_cron;
  select exists(select 1 from pg_extension where extname = 'pg_net') into has_net;

  if not has_cron or not has_net then
    raise notice 'Skipping pg_cron auto-refund schedule: pg_cron (%) or pg_net (%) not installed.', has_cron, has_net;
    return;
  end if;

  fn_base_url := nullif(trim(coalesce(current_setting('app.settings.supabase_url', true), '')), '');
  cron_secret := nullif(trim(coalesce(current_setting('app.settings.ovr_cron_secret', true), '')), '');

  if fn_base_url is null or cron_secret is null then
    raise notice 'Skipping pg_cron auto-refund schedule: app.settings.supabase_url or app.settings.ovr_cron_secret is not configured.';
    return;
  end if;

  select jobid into existing_job_id
  from cron.job
  where jobname = 'ovr-auto-refund-deposits-hourly'
  limit 1;

  if existing_job_id is not null then
    perform cron.unschedule(existing_job_id);
  end if;

  post_stmt := format(
    $cron$
    select net.http_post(
      url := %L,
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || %L
      ),
      body := '{"source":"pg_cron"}'::jsonb
    );
    $cron$,
    rtrim(fn_base_url, '/') || '/functions/v1/auto-refund-deposits',
    cron_secret
  );

  perform cron.schedule('ovr-auto-refund-deposits-hourly', '0 * * * *', post_stmt);
end
$$;

-- 7. Strict Row-Level Security remains enforced (service_role only)
alter table public.ovr_security_deposits enable row level security;
revoke all on table public.ovr_security_deposits from anon, authenticated;
