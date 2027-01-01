-- Short opaque guest payment links (/p/<code> -> sealed AES-GCM token)
-- Service-role only: anon and authenticated roles have no access.
create table if not exists public.ovr_guest_links (
  code text primary key check (code ~ '^[A-Za-z0-9_-]{6,16}$'),
  sealed_token text not null,
  kind text not null check (kind in ('deposit', 'quote')),
  property_id text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_ovr_guest_links_expires_at
  on public.ovr_guest_links (expires_at);

alter table public.ovr_guest_links enable row level security;

revoke all on table public.ovr_guest_links from anon, authenticated;
