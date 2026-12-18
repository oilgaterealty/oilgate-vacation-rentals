-- Enforce idempotency on PayPal order captures at the database level
CREATE UNIQUE INDEX IF NOT EXISTS ovr_bookings_paypal_order_id_uniq
  ON public.ovr_bookings (paypal_order_id)
  WHERE paypal_order_id IS NOT NULL AND paypal_order_id <> '';
