-- Oilgate Vacation Rentals - Lodgify Booking Push-Back & Double-Booking Prevention
ALTER TABLE public.ovr_bookings
  ADD COLUMN IF NOT EXISTS lodgify_booking_id text,
  ADD COLUMN IF NOT EXISTS lodgify_sync_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS lodgify_sync_error text,
  ADD COLUMN IF NOT EXISTS lodgify_synced_at timestamptz,
  ADD COLUMN IF NOT EXISTS paypal_order_id text;

CREATE INDEX IF NOT EXISTS idx_ovr_bookings_lodgify_booking_id
  ON public.ovr_bookings (lodgify_booking_id) WHERE lodgify_booking_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ovr_bookings_paypal_order_id
  ON public.ovr_bookings (paypal_order_id) WHERE paypal_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ovr_bookings_lodgify_sync_status
  ON public.ovr_bookings (lodgify_sync_status) WHERE lodgify_sync_status IN ('pending', 'failed');