-- Rollback for 20261228_ovr_bookings_status_default_pending.sql
-- Restores the prior column default ('confirmed') on public.ovr_bookings.status.
-- Stored outside supabase/migrations/ so automated migration runners do not auto-execute it.
-- Note: Backfilled unpaid row statuses are intentionally left accurate rather than reverted to 'confirmed'.

alter table public.ovr_bookings
  alter column status set default 'confirmed';
