-- Oilgate Vacation Rentals - Guest Account, Loyalty Points & Affiliate Referral Schema
-- Safe to run repeatedly on Oilgate Realty Supabase project (ylvgptemlfdjcnjmhgta).
-- Rules: 100 pts per $1 spent; 2,000 pts = $1 redeemed (5% back, up to 100% of stay);
-- awarded only after stay completes; forfeitable on rule violations/damage;
-- $25 welcome bonus (2,500 cents / 50,000 pts) unlocked after first completed stay or referral.

-- 1. Loyalty Accounts
create table if not exists public.ovr_loyalty_accounts (
  id uuid primary key default gen_random_uuid(),
  oilgate_user_id text not null unique,
  guest_email text not null,
  points_balance integer not null default 0 check (points_balance >= 0),
  lifetime_points_earned integer not null default 0 check (lifetime_points_earned >= 0),
  pending_welcome_bonus_cents integer not null default 2500 check (pending_welcome_bonus_cents >= 0),
  welcome_bonus_unlocked boolean not null default false,
  referral_code text not null unique,
  tier text not null default 'Member',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_ovr_loyalty_accounts_email
  on public.ovr_loyalty_accounts (lower(guest_email));

create index if not exists idx_ovr_loyalty_accounts_ref_code
  on public.ovr_loyalty_accounts (referral_code);

alter table public.ovr_loyalty_accounts enable row level security;

drop policy if exists "ovr_loyalty_accounts_self_select" on public.ovr_loyalty_accounts;
create policy "ovr_loyalty_accounts_self_select"
  on public.ovr_loyalty_accounts for select to authenticated
  using (auth.uid()::text = oilgate_user_id);

drop policy if exists "ovr_loyalty_accounts_service_all" on public.ovr_loyalty_accounts;
create policy "ovr_loyalty_accounts_service_all"
  on public.ovr_loyalty_accounts for all to service_role
  using (true) with check (true);

-- 2. Loyalty Ledger (100 pts/$1 earned, 2,000 pts = $1 redeemed, post-checkout award, violation forfeit)
create table if not exists public.ovr_loyalty_ledger (
  id uuid primary key default gen_random_uuid(),
  oilgate_user_id text not null,
  booking_ref text,
  entry_type text not null check (
    entry_type in ('stay_earn', 'welcome_bonus', 'referral_bonus', 'redemption', 'forfeit_violation', 'adjustment')
  ),
  points_delta integer not null,
  usd_value_cents integer not null default 0,
  status text not null default 'pending_checkout' check (
    status in ('pending_checkout', 'awarded', 'forfeited', 'redeemed')
  ),
  note text,
  created_at timestamptz not null default now()
);

create index if not exists idx_ovr_loyalty_ledger_user_created
  on public.ovr_loyalty_ledger (oilgate_user_id, created_at desc);

create index if not exists idx_ovr_loyalty_ledger_booking_ref
  on public.ovr_loyalty_ledger (booking_ref) where booking_ref is not null;

alter table public.ovr_loyalty_ledger enable row level security;

drop policy if exists "ovr_loyalty_ledger_self_select" on public.ovr_loyalty_ledger;
create policy "ovr_loyalty_ledger_self_select"
  on public.ovr_loyalty_ledger for select to authenticated
  using (auth.uid()::text = oilgate_user_id);

drop policy if exists "ovr_loyalty_ledger_service_all" on public.ovr_loyalty_ledger;
create policy "ovr_loyalty_ledger_service_all"
  on public.ovr_loyalty_ledger for all to service_role
  using (true) with check (true);

-- 3. Affiliate Referrals (50,000 pts = $25 reward per completed referral)
create table if not exists public.ovr_referrals (
  id uuid primary key default gen_random_uuid(),
  referrer_user_id text not null,
  referral_code text not null,
  referred_email text,
  booking_ref text,
  status text not null default 'clicked' check (
    status in ('clicked', 'booked', 'completed', 'awarded', 'forfeited')
  ),
  reward_points integer not null default 50000 check (reward_points >= 0),
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create index if not exists idx_ovr_referrals_referrer
  on public.ovr_referrals (referrer_user_id, created_at desc);

create index if not exists idx_ovr_referrals_code
  on public.ovr_referrals (referral_code);

alter table public.ovr_referrals enable row level security;

drop policy if exists "ovr_referrals_self_select" on public.ovr_referrals;
create policy "ovr_referrals_self_select"
  on public.ovr_referrals for select to authenticated
  using (auth.uid()::text = referrer_user_id);

drop policy if exists "ovr_referrals_service_all" on public.ovr_referrals;
create policy "ovr_referrals_service_all"
  on public.ovr_referrals for all to service_role
  using (true) with check (true);

-- 4. Ensure public.ovr_bookings links cleanly to oilgate_user_id / guest_email and exposes account fields
alter table public.ovr_bookings
  add column if not exists oilgate_user_id text,
  add column if not exists check_in date,
  add column if not exists check_out date,
  add column if not exists unit_name text,
  add column if not exists deposit_cents integer not null default 10000,
  add column if not exists id_verified boolean not null default false,
  add column if not exists door_code_eligible boolean not null default false,
  add column if not exists status text not null default 'confirmed';

update public.ovr_bookings
set
  check_in = coalesce(check_in, arrival),
  check_out = coalesce(check_out, departure),
  unit_name = coalesce(unit_name, case property_id
    when '603326' then 'Oakdale / Unit 1'
    when '603323' then 'Oakdale / Unit 2'
    when '728474' then 'Oilgate at Parkgate'
    else property_id
  end),
  deposit_cents = case
    when deposit_amount_cents > 0 then deposit_amount_cents
    else deposit_cents
  end,
  id_verified = (id_verified or id_verification_status = 'approved'),
  status = coalesce(nullif(status, ''), case payment_status
    when 'paid' then 'confirmed'
    else payment_status
  end)
where check_in is null or check_out is null or unit_name is null;

create index if not exists idx_ovr_bookings_oilgate_user
  on public.ovr_bookings (oilgate_user_id) where oilgate_user_id is not null;

create index if not exists idx_ovr_bookings_guest_email_lower
  on public.ovr_bookings (lower(guest_email));