-- Oilgate Vacation Rentals — Universal Online Payments Schema
-- Safe to run repeatedly on the dedicated OVR Supabase project.

create table if not exists public.ovr_bookings (
  id uuid primary key default gen_random_uuid(),
  booking_ref text not null unique,
  property_id text not null check (property_id in ('603326', '603323', '728474')),
  arrival date not null,
  departure date not null,
  nights integer not null check (nights between 1 and 90),
  guests integer not null check (guests between 1 and 6),
  guest_name text not null,
  guest_email text not null,
  guest_phone text,
  nightly_rate_cents integer not null check (nightly_rate_cents > 0),
  lodging_subtotal_cents integer not null check (lodging_subtotal_cents > 0),
  cleaning_fee_cents integer not null default 0 check (cleaning_fee_cents = 0),
  estimated_tax_cents integer not null default 0 check (estimated_tax_cents >= 0),
  total_cents integer not null check (total_cents > 0),
  currency text not null default 'usd',
  stripe_payment_intent_id text unique,
  stripe_mode text not null default 'test' check (stripe_mode in ('test', 'live')),
  payment_status text not null default 'pending_payment' check (
    payment_status in ('pending_payment', 'processing', 'paid', 'failed', 'canceled', 'refunded')
  ),
  payment_method_type text,
  agreed_terms_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ovr_bookings_dates_valid check (departure > arrival)
);

create index if not exists idx_ovr_bookings_property_dates
  on public.ovr_bookings (property_id, arrival, departure);

create index if not exists idx_ovr_bookings_status
  on public.ovr_bookings (payment_status, created_at desc);

create table if not exists public.ovr_payment_events (
  id uuid primary key default gen_random_uuid(),
  stripe_event_id text not null unique,
  event_type text not null,
  payment_intent_id text,
  payload_summary jsonb not null default '{}'::jsonb,
  received_at timestamptz not null default now()
);

create index if not exists idx_ovr_payment_events_pi
  on public.ovr_payment_events (payment_intent_id);

-- Strict Row-Level Security: browser anon/authenticated roles have zero direct access
-- to guest PII or payment status mutations. Edge Functions use service_role only.
alter table public.ovr_bookings enable row level security;
alter table public.ovr_payment_events enable row level security;

revoke all on table public.ovr_bookings from anon, authenticated;
revoke all on table public.ovr_payment_events from anon, authenticated;
