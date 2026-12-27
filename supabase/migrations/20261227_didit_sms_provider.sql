-- Oilgate Vacation Rentals - Add sms_provider column to guest_id_verifications
-- Matches writes in supabase/functions/didit-create-session/index.ts.
-- Safe to run repeatedly.

alter table public.guest_id_verifications
  add column if not exists sms_provider text;
