-- Oilgate Vacation Rentals — PayPal & Venmo Security Deposit Schema and Refund Support
-- Repeatable migration safe to run after 20261210_universal_payments_deposits.sql
-- and 20261210_universal_payments_auto_refund.sql.

-- 1. Extend public.ovr_security_deposits with PayPal/Venmo payment & refund tracking columns
alter table public.ovr_security_deposits
  add column if not exists payment_method_type text not null default 'card',
  add column if not exists paypal_order_id text,
  add column if not exists paypal_capture_id text,
  add column if not exists paypal_refund_id text;

-- 2. Extend public.ovr_bookings with PayPal capture & refund tracking columns
alter table public.ovr_bookings
  add column if not exists paypal_capture_id text,
  add column if not exists paypal_refund_id text;

-- 3. Partial unique index on paypal_capture_id for idempotent deposit persistence & refund lookups
create unique index if not exists ovr_security_deposits_paypal_capture_id_uniq
  on public.ovr_security_deposits (paypal_capture_id)
  where paypal_capture_id is not null and paypal_capture_id <> '';

-- 4. Lookup index on paypal_order_id for standalone & stay-linked PayPal deposit reconciliation
create index if not exists idx_ovr_security_deposits_paypal_order_id
  on public.ovr_security_deposits (paypal_order_id)
  where paypal_order_id is not null and paypal_order_id <> '';

-- 5. Keep Row-Level Security strictly enforced (service_role only)
alter table public.ovr_security_deposits enable row level security;
revoke all on table public.ovr_security_deposits from anon, authenticated;
