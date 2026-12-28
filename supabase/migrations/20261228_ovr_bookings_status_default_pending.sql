-- Forward migration: enforce pending default on ovr_bookings.status and backfill unpaid rows.
-- Unexecuted in CI/agent runs; apply only after owner review and approval.

alter table public.ovr_bookings
  alter column status set default 'pending';

update public.ovr_bookings
set
  status = case payment_status
    when 'failed' then 'failed'
    when 'canceled' then 'canceled'
    when 'refunded' then 'refunded'
    when 'pending_payment' then 'pending'
    when 'processing' then 'pending'
    else 'pending'
  end,
  updated_at = now()
where coalesce(payment_status, '') <> 'paid'
  and status is distinct from case payment_status
    when 'failed' then 'failed'
    when 'canceled' then 'canceled'
    when 'refunded' then 'refunded'
    when 'pending_payment' then 'pending'
    when 'processing' then 'pending'
    else 'pending'
  end;
