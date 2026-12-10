-- Oilgate Vacation Rentals — Option A Refundable Security Deposits & Lodgify Channel Sync Migration
-- Safe to run repeatedly on the dedicated OVR Supabase project after 20261210_universal_payments.sql.

-- 1. Extend public.ovr_bookings with channel tracking and collected security deposit fields
alter table public.ovr_bookings
  add column if not exists channel_source text not null default 'direct'
    check (channel_source in ('direct', 'airbnb', 'vrbo', 'booking_com', 'lodgify')),
  add column if not exists lodgify_reservation_id text,
  add column if not exists checkout_mode text not null default 'stay_with_deposit'
    check (checkout_mode in ('stay_only', 'stay_with_deposit', 'security_deposit_only')),
  add column if not exists deposit_amount_cents integer not null default 0
    check (deposit_amount_cents >= 0),
  add column if not exists deposit_status text not null default 'pending'
    check (deposit_status in ('not_applicable', 'pending', 'collected', 'inspection_pending', 'refunded_full', 'refunded_partial', 'retained', 'failed')),
  add column if not exists deposit_payment_intent_id text,
  add column if not exists deposit_charge_id text,
  add column if not exists deposit_refund_id text,
  add column if not exists refunded_amount_cents integer not null default 0
    check (refunded_amount_cents >= 0),
  add column if not exists inspection_notes text,
  add column if not exists inspected_at timestamptz,
  add column if not exists refunded_at timestamptz;

create index if not exists idx_ovr_bookings_lodgify_reservation
  on public.ovr_bookings (lodgify_reservation_id);

create index if not exists idx_ovr_bookings_deposit_status
  on public.ovr_bookings (deposit_status, updated_at desc);

-- 2. Dedicated public.ovr_security_deposits table for direct stays and standalone Lodgify/OTA deposit links
create table if not exists public.ovr_security_deposits (
  id uuid primary key default gen_random_uuid(),
  deposit_ref text not null unique,
  booking_id uuid references public.ovr_bookings(id) on delete set null,
  booking_ref text,
  property_id text not null check (property_id in ('603326', '603323', '728474')),
  channel_source text not null default 'direct'
    check (channel_source in ('direct', 'airbnb', 'vrbo', 'booking_com', 'lodgify')),
  lodgify_reservation_id text,
  arrival date,
  departure date,
  guest_name text not null,
  guest_email text not null,
  guest_phone text,
  deposit_amount_cents integer not null check (deposit_amount_cents > 0),
  currency text not null default 'usd',
  capture_method text not null default 'automatic' check (capture_method = 'automatic'),
  stripe_mode text not null default 'test' check (stripe_mode in ('test', 'live')),
  deposit_status text not null default 'pending'
    check (deposit_status in ('pending', 'collected', 'inspection_pending', 'refunded_full', 'refunded_partial', 'retained', 'failed')),
  deposit_payment_intent_id text unique,
  deposit_charge_id text,
  deposit_refund_id text,
  refunded_amount_cents integer not null default 0
    check (refunded_amount_cents >= 0 and refunded_amount_cents <= deposit_amount_cents),
  inspection_notes text,
  inspected_at timestamptz,
  refunded_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_ovr_security_deposits_lodgify_res
  on public.ovr_security_deposits (lodgify_reservation_id);

create index if not exists idx_ovr_security_deposits_status
  on public.ovr_security_deposits (deposit_status, created_at desc);

create index if not exists idx_ovr_security_deposits_property_dates
  on public.ovr_security_deposits (property_id, arrival, departure);

-- 3. Extend public.ovr_payment_events for charge/refund correlation
alter table public.ovr_payment_events
  add column if not exists charge_id text,
  add column if not exists refund_id text;

create index if not exists idx_ovr_payment_events_charge
  on public.ovr_payment_events (charge_id);

create index if not exists idx_ovr_payment_events_refund
  on public.ovr_payment_events (refund_id);

-- 4. Strict Row-Level Security: browser anon/authenticated roles have zero direct access
alter table public.ovr_security_deposits enable row level security;
revoke all on table public.ovr_security_deposits from anon, authenticated;
