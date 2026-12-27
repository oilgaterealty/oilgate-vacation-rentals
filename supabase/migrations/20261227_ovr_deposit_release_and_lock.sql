-- Oilgate Vacation Rentals — Security Deposit Release Timestamp & Atomic Pre-Stripe Refund Lock
-- Adds deposit_released_at to public.ovr_security_deposits (matching public.ovr_bookings),
-- backfills it from refunded_at for refunded_full rows, and expands the deposit_status CHECK
-- constraint to include 'refund_processing' for atomic pre-Stripe claims.
-- Safe to run repeatedly on the dedicated OVR Supabase project.

-- 1. Add deposit_released_at column idempotently
alter table public.ovr_security_deposits
  add column if not exists deposit_released_at timestamptz;

-- 2. Backfill deposit_released_at from refunded_at for already-completed full refunds
update public.ovr_security_deposits
set deposit_released_at = refunded_at
where deposit_status = 'refunded_full'
  and deposit_released_at is null
  and refunded_at is not null;

-- 3. Expand deposit_status CHECK constraint on public.ovr_security_deposits to include 'refund_processing'
do $$
declare
  c_name text;
begin
  for c_name in
    select conname
    from pg_constraint
    where conrelid = 'public.ovr_security_deposits'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%deposit_status%'
  loop
    execute format('alter table public.ovr_security_deposits drop constraint if exists %I', c_name);
  end loop;

  alter table public.ovr_security_deposits
    add constraint ovr_security_deposits_deposit_status_check
    check (
      deposit_status in (
        'pending',
        'collected',
        'inspection_pending',
        'refund_processing',
        'refunded_full',
        'refunded_partial',
        'retained',
        'failed'
      )
    );
end $$;
