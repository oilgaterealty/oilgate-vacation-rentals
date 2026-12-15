-- Oilgate Vacation Rentals — Guest Payment Profiles (Oilgate ID + Save Card)
-- Safe to run repeatedly on Oilgate Realty Supabase project (ylvgptemlfdjcnjmhgta).

create table if not exists public.guest_payment_profiles (
  id uuid primary key default gen_random_uuid(),
  ogid_user_id text not null unique,
  email text not null,
  full_name text,
  phone text,
  stripe_customer_id text,
  avatar_url text,
  avatar_color text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_guest_payment_profiles_email
  on public.guest_payment_profiles (lower(email));

create index if not exists idx_guest_payment_profiles_stripe_customer
  on public.guest_payment_profiles (stripe_customer_id)
  where stripe_customer_id is not null;

alter table public.guest_payment_profiles enable row level security;

drop policy if exists "guest_payment_profiles_self_select" on public.guest_payment_profiles;
create policy "guest_payment_profiles_self_select"
  on public.guest_payment_profiles for select to authenticated
  using (auth.uid()::text = ogid_user_id);

drop policy if exists "guest_payment_profiles_self_insert" on public.guest_payment_profiles;
create policy "guest_payment_profiles_self_insert"
  on public.guest_payment_profiles for insert to authenticated
  with check (auth.uid()::text = ogid_user_id);

drop policy if exists "guest_payment_profiles_self_update" on public.guest_payment_profiles;
create policy "guest_payment_profiles_self_update"
  on public.guest_payment_profiles for update to authenticated
  using (auth.uid()::text = ogid_user_id)
  with check (auth.uid()::text = ogid_user_id);

drop policy if exists "guest_payment_profiles_service_all" on public.guest_payment_profiles;
create policy "guest_payment_profiles_service_all"
  on public.guest_payment_profiles for all to service_role
  using (true) with check (true);
