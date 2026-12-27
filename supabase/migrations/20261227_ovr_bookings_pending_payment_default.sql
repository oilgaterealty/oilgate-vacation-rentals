-- Oilgate Vacation Rentals - Default ovr_bookings.status to pending_payment
-- Prevents unpaid bookings from defaulting to 'confirmed' and exposing private street addresses.
-- Safe to run repeatedly.

alter table public.ovr_bookings
  alter column status set default 'pending_payment';

update public.ovr_bookings
set status = 'pending_payment'
where coalesce(payment_status, '') <> 'paid'
  and (status is null or status = 'confirmed');
