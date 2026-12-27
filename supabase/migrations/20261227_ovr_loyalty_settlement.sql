-- Oilgate Vacation Rentals - Idempotent Post-Stay Loyalty Settlement & Ledger Guards
-- Safe to run repeatedly on Oilgate Realty Supabase project (ylvgptemlfdjcnjmhgta).
-- Enforces unique ledger entries per (oilgate_user_id, booking_ref, entry_type),
-- single-use welcome_bonus per account, and transactional post-checkout settlement.

-- 1. Unique constraint on ovr_loyalty_ledger(oilgate_user_id, booking_ref, entry_type)
--    so repeated settlement runs never double-credit stay_earn, welcome_bonus, or referral_bonus.
do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'ovr_loyalty_ledger_user_booking_entry_uniq'
      and conrelid = 'public.ovr_loyalty_ledger'::regclass
  ) then
    alter table public.ovr_loyalty_ledger
      add constraint ovr_loyalty_ledger_user_booking_entry_uniq
      unique (oilgate_user_id, booking_ref, entry_type);
  end if;
end $$;

-- 2. Partial unique index ensuring welcome_bonus is awarded at most once per loyalty account
--    even across multiple bookings or concurrent settlement runs.
create unique index if not exists idx_ovr_loyalty_ledger_welcome_bonus_once
  on public.ovr_loyalty_ledger (oilgate_user_id)
  where (entry_type = 'welcome_bonus' and status = 'awarded');

-- 3. Track post-checkout loyalty settlement timestamp on ovr_bookings so scheduled
--    sweeps advance cleanly through completed direct stays without stalling.
alter table public.ovr_bookings
  add column if not exists loyalty_settled_at timestamptz;

create index if not exists idx_ovr_bookings_loyalty_settlement_due
  on public.ovr_bookings (departure asc)
  where (
    payment_status = 'paid'
    and channel_source = 'direct'
    and claim_hold = false
    and loyalty_settled_at is null
  );

-- 4. Helper to generate a unique OG-XXXXXX referral code when auto-provisioning
--    a loyalty account for a signed-in booking guest who has not yet opened account.html.
create or replace function public.ovr_generate_referral_code(p_seed text)
returns text
language plpgsql
as $$
declare
  v_prefix text;
  v_suffix text;
  v_code text;
  v_attempt integer := 0;
begin
  v_prefix := substr(regexp_replace(upper(coalesce(p_seed, '')), '[^A-Z]', '', 'g'), 1, 3);
  loop
    v_attempt := v_attempt + 1;
    v_suffix := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    if length(v_prefix) >= 2 then
      v_code := 'OG-' || v_prefix || substr(v_suffix, 1, 4);
    else
      v_code := 'OG-' || v_suffix;
    end if;
    exit when not exists (
      select 1 from public.ovr_loyalty_accounts where referral_code = v_code
    ) or v_attempt >= 10;
  end loop;
  return v_code;
end;
$$;

-- 5. Transactional, idempotent post-stay loyalty settlement RPC.
--    Atomically credits stay_earn (100 pts/$1), unlocks welcome_bonus (50,000 pts / $25)
--    once per account, and awards eligible referral_bonus (50,000 pts / $25) + referrer
--    welcome_bonus (if not yet unlocked) while blocking pre-checkout, claim_hold,
--    deducted deposit, forfeiture, and self-referral payouts.
create or replace function public.ovr_settle_stay_loyalty(
  p_booking_ref text,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking public.ovr_bookings%rowtype;
  v_checkout_date date;
  v_today_utc date := (p_now at time zone 'UTC')::date;
  v_has_claim_hold boolean := false;
  v_has_deposit_deduction boolean := false;
  v_has_forfeit boolean := false;
  v_deposit_cents integer := 0;
  v_stay_spend_cents integer := 0;
  v_stay_earn_points integer := 0;
  v_stay_earn_usd_cents integer := 0;
  v_guest_user_id text := null;
  v_guest_email text := null;
  v_guest_acct public.ovr_loyalty_accounts%rowtype;
  v_referral public.ovr_referrals%rowtype;
  v_referrer_acct public.ovr_loyalty_accounts%rowtype;
  v_has_referral boolean := false;
  v_referrer_points integer := 50000;
  v_inserted_id uuid;
  v_stay_earn_awarded boolean := false;
  v_guest_welcome_awarded boolean := false;
  v_referral_bonus_awarded boolean := false;
  v_referrer_welcome_awarded boolean := false;
  v_referral_blocked_self boolean := false;
  v_lock_id text;
begin
  if coalesce(trim(p_booking_ref), '') = '' then
    return jsonb_build_object('ok', false, 'skipped', true, 'reason', 'missing_booking_ref');
  end if;

  -- Lock the booking row to serialize concurrent settlement attempts for the same stay.
  select *
    into v_booking
    from public.ovr_bookings
   where booking_ref = p_booking_ref
   for update;

  if not found then
    return jsonb_build_object('ok', false, 'skipped', true, 'reason', 'booking_not_found');
  end if;

  if v_booking.payment_status <> 'paid' then
    return jsonb_build_object('ok', true, 'skipped', true, 'reason', 'not_paid');
  end if;

  if v_booking.channel_source <> 'direct' or v_booking.checkout_mode = 'security_deposit_only' then
    return jsonb_build_object('ok', true, 'skipped', true, 'reason', 'not_direct_stay');
  end if;

  if lower(coalesce(v_booking.status, '')) in ('cancelled', 'canceled', 'refunded', 'forfeited', 'failed') then
    return jsonb_build_object('ok', true, 'skipped', true, 'reason', 'booking_not_completed');
  end if;

  v_checkout_date := coalesce(v_booking.check_out, v_booking.departure);
  if v_checkout_date is null or v_checkout_date >= v_today_utc then
    return jsonb_build_object('ok', true, 'skipped', true, 'reason', 'checkout_not_passed');
  end if;

  -- Check claim_hold and deducted/retained deposit across ovr_bookings and ovr_security_deposits.
  select
    coalesce(v_booking.claim_hold, false)
      or exists (
        select 1
          from public.ovr_security_deposits d
         where (d.booking_ref = v_booking.booking_ref or d.booking_id = v_booking.id)
           and d.claim_hold = true
      ),
    lower(coalesce(v_booking.deposit_status, '')) in ('deducted', 'retained', 'refunded_partial', 'partially_refunded')
      or exists (
        select 1
          from public.ovr_security_deposits d
         where (d.booking_ref = v_booking.booking_ref or d.booking_id = v_booking.id)
           and lower(coalesce(d.deposit_status, '')) in ('deducted', 'retained', 'refunded_partial', 'partially_refunded')
      ),
    exists (
      select 1
        from public.ovr_loyalty_ledger l
       where l.booking_ref = v_booking.booking_ref
         and (l.entry_type = 'forfeit_violation' or l.status = 'forfeited')
    )
  into v_has_claim_hold, v_has_deposit_deduction, v_has_forfeit;

  if v_has_claim_hold then
    return jsonb_build_object('ok', true, 'skipped', true, 'reason', 'claim_hold');
  end if;

  if v_has_deposit_deduction then
    return jsonb_build_object('ok', true, 'skipped', true, 'reason', 'deposit_deducted');
  end if;

  if v_has_forfeit then
    return jsonb_build_object('ok', true, 'skipped', true, 'reason', 'forfeited');
  end if;

  -- Resolve guest loyalty identity (prefer oilgate_user_id; fallback to normalized guest_email match).
  v_guest_email := nullif(lower(trim(coalesce(v_booking.guest_email, ''))), '');
  if v_guest_email = 'pending@example.invalid' or v_guest_email like '%.invalid' then
    v_guest_email := null;
  end if;

  v_guest_user_id := nullif(trim(coalesce(v_booking.oilgate_user_id, '')), '');
  if v_guest_user_id is null and v_guest_email is not null then
    select oilgate_user_id
      into v_guest_user_id
      from public.ovr_loyalty_accounts
     where lower(guest_email) = v_guest_email
     limit 1;
  end if;

  -- Auto-provision loyalty account if booking has a verified oilgate_user_id without an account row yet.
  if v_guest_user_id is not null and not exists (
    select 1 from public.ovr_loyalty_accounts where oilgate_user_id = v_guest_user_id
  ) then
    insert into public.ovr_loyalty_accounts (
      oilgate_user_id,
      guest_email,
      points_balance,
      lifetime_points_earned,
      pending_welcome_bonus_cents,
      welcome_bonus_unlocked,
      referral_code,
      tier
    ) values (
      v_guest_user_id,
      coalesce(v_guest_email, 'guest@oilgaterealty.com'),
      0,
      0,
      2500,
      false,
      public.ovr_generate_referral_code(coalesce(v_booking.guest_name, v_guest_email, 'OG')),
      'Member'
    )
    on conflict (oilgate_user_id) do nothing;
  end if;

  -- Look up any pending referral for this booking.
  select *
    into v_referral
    from public.ovr_referrals
   where booking_ref = v_booking.booking_ref
     and status in ('booked', 'completed')
   for update;
  v_has_referral := found;

  -- Lock involved loyalty accounts in deterministic order to prevent deadlocks.
  for v_lock_id in
    select distinct uid
      from unnest(array[
        v_guest_user_id,
        case when v_has_referral then v_referral.referrer_user_id else null end
      ]) as uid
     where uid is not null
     order by uid asc
  loop
    perform 1
      from public.ovr_loyalty_accounts
     where oilgate_user_id = v_lock_id
     for update;
  end loop;

  -- 1. Credit stay_earn (100 pts per $1 spent = 1 pt per cent, excluding refundable deposit)
  --    and unlock guest welcome_bonus (50,000 pts / $25) once.
  if v_guest_user_id is not null then
    select *
      into v_guest_acct
      from public.ovr_loyalty_accounts
     where oilgate_user_id = v_guest_user_id;

    if found then
      v_deposit_cents := greatest(0, coalesce(v_booking.deposit_amount_cents, v_booking.deposit_cents, 0));
      if coalesce(v_booking.total_cents, 0) > 0 then
        v_stay_spend_cents := greatest(0, v_booking.total_cents - v_deposit_cents);
      else
        v_stay_spend_cents := greatest(
          0,
          coalesce(v_booking.lodging_subtotal_cents, 0)
            + coalesce(v_booking.cleaning_fee_cents, 0)
            + coalesce(v_booking.estimated_tax_cents, 0)
            - coalesce(v_booking.points_discount_cents, 0)
        );
      end if;

      v_stay_earn_points := greatest(0, v_stay_spend_cents);
      v_stay_earn_usd_cents := floor(v_stay_earn_points / 20.0)::integer;

      if v_stay_earn_points > 0 then
        v_inserted_id := null;
        insert into public.ovr_loyalty_ledger (
          oilgate_user_id,
          booking_ref,
          entry_type,
          points_delta,
          usd_value_cents,
          status,
          note
        ) values (
          v_guest_user_id,
          v_booking.booking_ref,
          'stay_earn',
          v_stay_earn_points,
          v_stay_earn_usd_cents,
          'awarded',
          format('Stay points earned (5%% back) on booking %s', v_booking.booking_ref)
        )
        on conflict do nothing
        returning id into v_inserted_id;

        if v_inserted_id is not null then
          update public.ovr_loyalty_accounts
             set points_balance = points_balance + v_stay_earn_points,
                 lifetime_points_earned = lifetime_points_earned + v_stay_earn_points,
                 updated_at = p_now
           where oilgate_user_id = v_guest_user_id;
          v_stay_earn_awarded := true;
        end if;
      end if;

      if not v_guest_acct.welcome_bonus_unlocked then
        v_inserted_id := null;
        insert into public.ovr_loyalty_ledger (
          oilgate_user_id,
          booking_ref,
          entry_type,
          points_delta,
          usd_value_cents,
          status,
          note
        ) values (
          v_guest_user_id,
          v_booking.booking_ref,
          'welcome_bonus',
          50000,
          2500,
          'awarded',
          format('$25 Welcome Bonus unlocked after completed stay %s', v_booking.booking_ref)
        )
        on conflict do nothing
        returning id into v_inserted_id;

        if v_inserted_id is not null then
          update public.ovr_loyalty_accounts
             set points_balance = points_balance + 50000,
                 lifetime_points_earned = lifetime_points_earned + 50000,
                 welcome_bonus_unlocked = true,
                 pending_welcome_bonus_cents = 0,
                 updated_at = p_now
           where oilgate_user_id = v_guest_user_id;
          v_guest_welcome_awarded := true;
        end if;
      end if;
    end if;
  end if;

  -- 2. Settle eligible referral_bonus (50,000 pts / $25) and unlock referrer welcome_bonus once.
  if v_has_referral then
    select *
      into v_referrer_acct
      from public.ovr_loyalty_accounts
     where oilgate_user_id = v_referral.referrer_user_id;

    if found then
      -- Defense-in-depth self-referral check at settlement time.
      if (v_guest_user_id is not null and v_referrer_acct.oilgate_user_id = v_guest_user_id)
         or (v_guest_email is not null and lower(trim(coalesce(v_referrer_acct.guest_email, ''))) = v_guest_email)
         or (
           nullif(lower(trim(coalesce(v_referral.referred_email, ''))), '') is not null
           and lower(trim(coalesce(v_referrer_acct.guest_email, ''))) = lower(trim(v_referral.referred_email))
         )
      then
        update public.ovr_referrals
           set status = 'forfeited'
         where id = v_referral.id;
        v_referral_blocked_self := true;
      else
        v_referrer_points := case
          when coalesce(v_referral.reward_points, 0) > 0 then v_referral.reward_points
          else 50000
        end;

        v_inserted_id := null;
        insert into public.ovr_loyalty_ledger (
          oilgate_user_id,
          booking_ref,
          entry_type,
          points_delta,
          usd_value_cents,
          status,
          note
        ) values (
          v_referrer_acct.oilgate_user_id,
          v_booking.booking_ref,
          'referral_bonus',
          v_referrer_points,
          floor(v_referrer_points / 20.0)::integer,
          'awarded',
          format('$25 Refer & Earn bonus for completed friend stay %s', v_booking.booking_ref)
        )
        on conflict do nothing
        returning id into v_inserted_id;

        if v_inserted_id is not null then
          update public.ovr_loyalty_accounts
             set points_balance = points_balance + v_referrer_points,
                 lifetime_points_earned = lifetime_points_earned + v_referrer_points,
                 updated_at = p_now
           where oilgate_user_id = v_referrer_acct.oilgate_user_id;
          v_referral_bonus_awarded := true;
        end if;

        update public.ovr_referrals
           set status = 'awarded',
               completed_at = coalesce(completed_at, p_now)
         where id = v_referral.id;

        if not v_referrer_acct.welcome_bonus_unlocked then
          v_inserted_id := null;
          insert into public.ovr_loyalty_ledger (
            oilgate_user_id,
            booking_ref,
            entry_type,
            points_delta,
            usd_value_cents,
            status,
            note
          ) values (
            v_referrer_acct.oilgate_user_id,
            v_booking.booking_ref,
            'welcome_bonus',
            50000,
            2500,
            'awarded',
            format('$25 Welcome Bonus unlocked after completed friend referral %s', v_booking.booking_ref)
          )
          on conflict do nothing
          returning id into v_inserted_id;

          if v_inserted_id is not null then
            update public.ovr_loyalty_accounts
               set points_balance = points_balance + 50000,
                   lifetime_points_earned = lifetime_points_earned + 50000,
                   welcome_bonus_unlocked = true,
                   pending_welcome_bonus_cents = 0,
                   updated_at = p_now
             where oilgate_user_id = v_referrer_acct.oilgate_user_id;
            v_referrer_welcome_awarded := true;
          end if;
        end if;
      end if;
    end if;
  end if;

  update public.ovr_bookings
     set loyalty_settled_at = coalesce(loyalty_settled_at, p_now),
         updated_at = p_now
   where id = v_booking.id;

  return jsonb_build_object(
    'ok', true,
    'skipped', false,
    'booking_ref', v_booking.booking_ref,
    'guest_user_id', v_guest_user_id,
    'stay_earn_awarded', v_stay_earn_awarded,
    'stay_earn_points', case when v_stay_earn_awarded then v_stay_earn_points else 0 end,
    'guest_welcome_bonus_awarded', v_guest_welcome_awarded,
    'referral_bonus_awarded', v_referral_bonus_awarded,
    'referral_bonus_points', case when v_referral_bonus_awarded then v_referrer_points else 0 end,
    'referrer_welcome_bonus_awarded', v_referrer_welcome_awarded,
    'referral_blocked_self', v_referral_blocked_self
  );
end;
$$;

revoke all on function public.ovr_settle_stay_loyalty(text, timestamptz) from public;
revoke all on function public.ovr_settle_stay_loyalty(text, timestamptz) from anon;
revoke all on function public.ovr_settle_stay_loyalty(text, timestamptz) from authenticated;
grant execute on function public.ovr_settle_stay_loyalty(text, timestamptz) to service_role;

revoke all on function public.ovr_generate_referral_code(text) from public;
revoke all on function public.ovr_generate_referral_code(text) from anon;
revoke all on function public.ovr_generate_referral_code(text) from authenticated;
grant execute on function public.ovr_generate_referral_code(text) to service_role;
