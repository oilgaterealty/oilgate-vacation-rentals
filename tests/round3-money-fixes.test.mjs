import test from 'node:test';
import assert from 'node:assert/strict';

import { createStrictFakeSupabase } from './fixtures/strict-fake-db.mjs';

const SUPABASE_URL = 'https://ylvgptemlfdjcnjmhgta.supabase.co';

// ============================================================
// Finding 17: Strict fake DB on_conflict target, seed validation, typed filters
// ============================================================

test('Finding 17a: ignore-duplicates with on_conflict=deposit_payment_intent_id rejects colliding deposit_ref with 409', () => {
  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [
        {
          deposit_ref: 'DEP-COLLIDE-1',
          property_id: '603326',
          guest_name: 'Fake Guest One',
          guest_email: 'guest1@example.invalid',
          deposit_amount_cents: 10000,
          deposit_payment_intent_id: 'paypal:ORD-EXISTING-1'
        }
      ]
    }
  });

  const res = db.handleRequest(
    `${SUPABASE_URL}/rest/v1/ovr_security_deposits?on_conflict=deposit_payment_intent_id`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Prefer: 'return=representation,resolution=ignore-duplicates'
      },
      body: JSON.stringify({
        deposit_ref: 'DEP-COLLIDE-1',
        property_id: '603326',
        guest_name: 'Fake Guest Two',
        guest_email: 'guest2@example.invalid',
        deposit_amount_cents: 10000,
        deposit_payment_intent_id: 'paypal:ORD-NEW-2'
      })
    }
  );
  assert.equal(res.status, 409, 'colliding deposit_ref must NOT be silently ignored by on_conflict=deposit_payment_intent_id');
});

test('Finding 17b: ignore-duplicates without on_conflict does not silently swallow unique conflicts', () => {
  const db = createStrictFakeSupabase({
    seed: {
      ovr_security_deposits: [
        {
          deposit_ref: 'DEP-NOCONF-1',
          property_id: '603326',
          guest_name: 'Fake Guest One',
          guest_email: 'guest1@example.invalid',
          deposit_amount_cents: 10000,
          deposit_payment_intent_id: 'pi_existing_1'
        }
      ]
    }
  });

  const res = db.handleRequest(`${SUPABASE_URL}/rest/v1/ovr_security_deposits`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Prefer: 'resolution=ignore-duplicates'
    },
    body: JSON.stringify({
      deposit_ref: 'DEP-NOCONF-1',
      property_id: '603326',
      guest_name: 'Fake Guest Two',
      guest_email: 'guest2@example.invalid',
      deposit_amount_cents: 10000,
      deposit_payment_intent_id: 'pi_new_2'
    })
  });
  assert.equal(res.status, 409, 'ignore-duplicates without on_conflict must return 409 on non-PK unique conflict');
});

test('Finding 17c: createStrictFakeSupabase validates seeded rows immediately', () => {
  assert.throws(
    () =>
      createStrictFakeSupabase({
        seed: {
          ovr_bookings: [
            {
              booking_ref: 'OVR-BAD-SEED',
              property_id: '603326',
              arrival: '2027-02-01',
              departure: '2027-02-04',
              nights: 3,
              guests: 2,
              guest_name: 'Fake Guest',
              guest_email: 'fake@example.invalid',
              nightly_rate_cents: 10000,
              lodging_subtotal_cents: 30000,
              total_cents: 30000,
              not_a_real_column: 123
            }
          ]
        }
      }),
    /not_a_real_column/
  );

  assert.throws(
    () =>
      createStrictFakeSupabase({
        seed: {
          ovr_loyalty_accounts: [
            { oilgate_user_id: 'u1', guest_email: 'u1@example.invalid', referral_code: 'REF1', points_balance: -5 }
          ]
        }
      }),
    /points_balance/
  );

  assert.throws(
    () =>
      createStrictFakeSupabase({
        seed: {
          ovr_payment_events: [
            { stripe_event_id: 'evt_dup', event_type: 'a' },
            { stripe_event_id: 'evt_dup', event_type: 'b' }
          ]
        }
      }),
    /unique/i
  );
});

test('Finding 17d: strict fake DB compares filters by type and rejects malformed typed literals', async () => {
  const db = createStrictFakeSupabase({
    seed: {
      ovr_loyalty_accounts: [
        { oilgate_user_id: 'u-typed', guest_email: 'typed@example.invalid', referral_code: 'REFTYPED', points_balance: 10000 }
      ]
    }
  });

  const badInt = db.handleRequest(`${SUPABASE_URL}/rest/v1/ovr_loyalty_accounts?points_balance=eq.notanumber`);
  assert.equal(badInt.status, 400);

  const okInt = db.handleRequest(`${SUPABASE_URL}/rest/v1/ovr_loyalty_accounts?points_balance=eq.10000`);
  assert.equal(okInt.status, 200);
  const okRows = await okInt.json();
  assert.equal(okRows.length, 1);

  const badBool = db.handleRequest(`${SUPABASE_URL}/rest/v1/ovr_loyalty_accounts?welcome_bonus_unlocked=eq.yes`);
  assert.equal(badBool.status, 400);

  const inRes = db.handleRequest(`${SUPABASE_URL}/rest/v1/ovr_loyalty_accounts?oilgate_user_id=in.(u-typed,other)`);
  assert.equal(inRes.status, 200);
  assert.equal((await inRes.json()).length, 1);
});

test('Finding 17e: create-payment-intent explicitly passes on_conflict target on booking & deposit inserts', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(
    new URL('../supabase/functions/create-payment-intent/index.ts', import.meta.url),
    'utf8'
  );
  assert.match(src, /\/rest\/v1\/ovr_bookings\?on_conflict=stripe_payment_intent_id/);
  assert.match(src, /\/rest\/v1\/ovr_security_deposits\?on_conflict=deposit_payment_intent_id/);
});
