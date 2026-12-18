-- Oilgate Vacation Rentals - Didit Post-Payment Photo ID + Selfie Verification
-- Safe to run repeatedly on Oilgate Realty Supabase project (ylvgptemlfdjcnjmhgta).

create table if not exists public.guest_id_verifications (
  id uuid primary key default gen_random_uuid(),
  booking_ref text,
  guest_email text not null,
  guest_phone text,
  guest_name text,
  oilgate_user_id text,
  didit_session_id text unique,
  didit_url text,
  status text not null default 'pending' check (
    status in ('pending', 'in_progress', 'approved', 'declined', 'in_review', 'expired', 'abandoned', 'pending_setup')
  ),
  verified_full_name text,
  verified_at timestamptz,
  notification_sent_at timestamptz,
  sms_sent_at timestamptz,
  sms_status text not null default 'not_requested',
  door_code_eligible boolean not null default false,
  last_webhook_event_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_guest_id_verifications_booking_ref
  on public.guest_id_verifications (booking_ref) where booking_ref is not null;

create index if not exists idx_guest_id_verifications_email
  on public.guest_id_verifications (lower(guest_email));

create index if not exists idx_guest_id_verifications_oilgate_user
  on public.guest_id_verifications (oilgate_user_id) where oilgate_user_id is not null;

alter table public.guest_id_verifications enable row level security;

drop policy if exists "guest_id_verifications_self_select" on public.guest_id_verifications;
create policy "guest_id_verifications_self_select"
  on public.guest_id_verifications for select to authenticated
  using (oilgate_user_id is not null and auth.uid()::text = oilgate_user_id);

drop policy if exists "guest_id_verifications_service_all" on public.guest_id_verifications;
create policy "guest_id_verifications_service_all"
  on public.guest_id_verifications for all to service_role
  using (true) with check (true);

-- Repeat Oilgate ID guests who already passed Didit do not have to verify again
alter table public.guest_payment_profiles
  add column if not exists id_verified boolean not null default false,
  add column if not exists id_verified_at timestamptz,
  add column if not exists didit_last_session_id text;

-- Track ID verification & door-code activation eligibility on bookings
alter table public.ovr_bookings
  add column if not exists id_verification_status text not null default 'pending',
  add column if not exists door_code_eligible boolean not null default false,
  add column if not exists didit_session_id text;