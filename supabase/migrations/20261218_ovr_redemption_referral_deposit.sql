-- Oilgate Vacation Rentals - Points Redemption, Referral Capture & Dynamic Deposit Tracking
-- Safe to run repeatedly on Oilgate Realty Supabase project (ylvgptemlfdjcnjmhgta).

-- 1. Add property_address, referral_code, points redemption, and deposit release columns to public.ovr_bookings
alter table public.ovr_bookings
  add column if not exists property_address text,
  add column if not exists referral_code text,
  add column if not exists points_redeemed integer not null default 0 check (points_redeemed >= 0),
  add column if not exists points_discount_cents integer not null default 0 check (points_discount_cents >= 0),
  add column if not exists deposit_released_at timestamptz,
  add column if not exists deposit_refund_id text;

-- 2. Expand deposit_status CHECK constraint on public.ovr_bookings to support
--    both legacy Stripe/auto-refund states and guest-facing states:
--    'held' | 'inspection_pending' | 'released' | 'deducted' | 'none'
do $$
declare
  c_name text;
begin
  for c_name in
    select conname
    from pg_constraint
    where conrelid = 'public.ovr_bookings'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%deposit_status%'
  loop
    execute format('alter table public.ovr_bookings drop constraint if exists %I', c_name);
  end loop;
end $$;

alter table public.ovr_bookings
  add constraint ovr_bookings_deposit_status_check
  check (
    deposit_status in (
      'not_applicable',
      'none',
      'pending',
      'collected',
      'held',
      'inspection_pending',
      'refunded_full',
      'refunded_partial',
      'released',
      'retained',
      'deducted',
      'failed'
    )
  );

-- 3. Backfill verified street addresses & deposit_released_at on existing bookings
update public.ovr_bookings
set
  property_address = coalesce(property_address, case property_id
    when '603326' then '205 Oakdale Ave, Unit 1, Akron, OH 44302'
    when '603323' then '205 Oakdale Ave, Unit 2, Akron, OH 44302'
    when '728474' then '1535 Parkgate Ave, Akron, OH 44313'
    else null
  end),
  deposit_released_at = coalesce(deposit_released_at, refunded_at)
where property_address is null or (deposit_released_at is null and refunded_at is not null);

-- 4. Indexes for referral tracking & redemption lookups
create index if not exists idx_ovr_bookings_referral_code
  on public.ovr_bookings (referral_code) where referral_code is not null;

create unique index if not exists idx_ovr_referrals_booking_ref_unique
  on public.ovr_referrals (booking_ref) where booking_ref is not null;