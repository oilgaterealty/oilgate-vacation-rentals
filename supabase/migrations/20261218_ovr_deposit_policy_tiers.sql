-- Oilgate Vacation Rentals - Canonical 3-Tier Refundable Security Deposit Matrix
-- Owner-locked Dec 18, 2026: 1-6 nights = $100, 7-27 nights = $500, 28+ nights = $1,000.
-- Safe to run repeatedly on Oilgate Realty Supabase project (ylvgptemlfdjcnjmhgta).

create table if not exists public.ovr_deposit_policy_tiers (
  tier_code text primary key,
  min_nights integer not null check (min_nights >= 1),
  max_nights integer null check (max_nights is null or max_nights >= min_nights),
  deposit_cents integer not null check (deposit_cents >= 0),
  label text not null,
  description text not null,
  policy_summary text not null default 'Refundable after checkout inspection as long as house rules are followed.',
  release_window_days integer not null default 5 check (release_window_days >= 0),
  active boolean not null default true,
  sort_order integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.ovr_deposit_policy_tiers enable row level security;

drop policy if exists "ovr_deposit_policy_tiers_public_select" on public.ovr_deposit_policy_tiers;
create policy "ovr_deposit_policy_tiers_public_select"
  on public.ovr_deposit_policy_tiers
  for select
  to anon, authenticated
  using (active = true);

revoke all on public.ovr_deposit_policy_tiers from anon, authenticated;
grant select on public.ovr_deposit_policy_tiers to anon, authenticated;
grant all on public.ovr_deposit_policy_tiers to service_role;

insert into public.ovr_deposit_policy_tiers (
  tier_code,
  min_nights,
  max_nights,
  deposit_cents,
  label,
  description,
  policy_summary,
  release_window_days,
  active,
  sort_order,
  updated_at
)
values
  (
    'short_stay',
    1,
    6,
    10000,
    '1–6 nights',
    '$100 refundable security deposit',
    'Refundable after checkout inspection as long as house rules are followed (released within 5 days after checkout inspection).',
    5,
    true,
    1,
    now()
  ),
  (
    'weekly_stay',
    7,
    27,
    50000,
    '7–27 nights',
    '$500 refundable security deposit',
    'Refundable after checkout inspection as long as house rules are followed (released within 5 days after checkout inspection).',
    5,
    true,
    2,
    now()
  ),
  (
    'monthly_stay',
    28,
    null,
    100000,
    '28+ nights',
    '$1,000 refundable security deposit',
    'Refundable after checkout inspection as long as house rules are followed (released within 5 days after checkout inspection).',
    5,
    true,
    3,
    now()
  )
on conflict (tier_code) do update set
  min_nights = excluded.min_nights,
  max_nights = excluded.max_nights,
  deposit_cents = excluded.deposit_cents,
  label = excluded.label,
  description = excluded.description,
  policy_summary = excluded.policy_summary,
  release_window_days = excluded.release_window_days,
  active = excluded.active,
  sort_order = excluded.sort_order,
  updated_at = now();
