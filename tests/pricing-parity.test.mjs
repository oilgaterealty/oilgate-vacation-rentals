import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_TAX_RATE,
  PROPERTIES as CLIENT_PROPERTIES,
  calculateSecurityDepositCents,
  calculateStayQuote,
  getLengthOfStayDiscount as clientGetDiscount,
  resolveNightlyRateCents
} from '../payments/payments-core.js';

import {
  DEFAULT_TAX_RATE as SERVER_TAX_RATE,
  PRETAX_NIGHTLY_RATES_CENTS,
  PROPERTIES as SERVER_PROPERTIES,
  calculateDirectStayPricing,
  getLengthOfStayDiscount as serverGetDiscount
} from '../supabase/functions/_shared/pricing.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRICES_DATA = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/prices.json'), 'utf8'));

function addDaysIso(isoDate, deltaDays) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

// 12 standard scenarios (3 Akron properties x 1, 3, 7, 28 nights, 2 guests, tiered deposit)
const TWELVE_SCENARIOS = [
  // 603326 — Oakdale / Unit 1 ($125.00 pre-tax base)
  { propertyId: '603326', nights: 1, baseCents: 12500, discountRate: 0, subtotalCents: 12500, taxCents: 1531, depositCents: 10000, totalCents: 24031, formattedTotal: '$240.31' },
  { propertyId: '603326', nights: 3, baseCents: 12500, discountRate: 0, subtotalCents: 37500, taxCents: 4594, depositCents: 10000, totalCents: 52094, formattedTotal: '$520.94' },
  { propertyId: '603326', nights: 7, baseCents: 12500, discountRate: 0.20, subtotalCents: 70000, taxCents: 8575, depositCents: 50000, totalCents: 128575, formattedTotal: '$1,285.75' },
  { propertyId: '603326', nights: 28, baseCents: 12500, discountRate: 0.35, subtotalCents: 227500, taxCents: 27869, depositCents: 100000, totalCents: 355369, formattedTotal: '$3,553.69' },

  // 603323 — Oakdale / Unit 2 ($130.00 pre-tax base)
  { propertyId: '603323', nights: 1, baseCents: 13000, discountRate: 0, subtotalCents: 13000, taxCents: 1593, depositCents: 10000, totalCents: 24593, formattedTotal: '$245.93' },
  { propertyId: '603323', nights: 3, baseCents: 13000, discountRate: 0, subtotalCents: 39000, taxCents: 4778, depositCents: 10000, totalCents: 53778, formattedTotal: '$537.78' },
  { propertyId: '603323', nights: 7, baseCents: 13000, discountRate: 0.20, subtotalCents: 72800, taxCents: 8918, depositCents: 50000, totalCents: 131718, formattedTotal: '$1,317.18' },
  { propertyId: '603323', nights: 28, baseCents: 13000, discountRate: 0.35, subtotalCents: 236600, taxCents: 28984, depositCents: 100000, totalCents: 365584, formattedTotal: '$3,655.84' },

  // 728474 — Oilgate at Parkgate ($130.00 pre-tax base)
  { propertyId: '728474', nights: 1, baseCents: 13000, discountRate: 0, subtotalCents: 13000, taxCents: 1593, depositCents: 10000, totalCents: 24593, formattedTotal: '$245.93' },
  { propertyId: '728474', nights: 3, baseCents: 13000, discountRate: 0, subtotalCents: 39000, taxCents: 4778, depositCents: 10000, totalCents: 53778, formattedTotal: '$537.78' },
  { propertyId: '728474', nights: 7, baseCents: 13000, discountRate: 0.20, subtotalCents: 72800, taxCents: 8918, depositCents: 50000, totalCents: 131718, formattedTotal: '$1,317.18' },
  { propertyId: '728474', nights: 28, baseCents: 13000, discountRate: 0.35, subtotalCents: 236600, taxCents: 28984, depositCents: 100000, totalCents: 365584, formattedTotal: '$3,655.84' }
];

test('canonical pre-tax base nightly rates match across client and server', () => {
  assert.equal(DEFAULT_TAX_RATE, 0.1225);
  assert.equal(SERVER_TAX_RATE, 0.1225);

  const expectedRates = { '603326': 12500, '603323': 13000, '728474': 13000 };
  for (const [id, cents] of Object.entries(expectedRates)) {
    assert.equal(CLIENT_PROPERTIES[id].baseNightlyUsd * 100, cents);
    assert.equal(CLIENT_PROPERTIES[id].fallbackNightlyUsd * 100, cents);
    assert.equal(SERVER_PROPERTIES[id].nightlyCents, cents);
    assert.equal(PRETAX_NIGHTLY_RATES_CENTS[id], cents);
    assert.equal(resolveNightlyRateCents(id, PRICES_DATA), cents, `prices.json baseRate resolution for ${id}`);
    assert.equal(resolveNightlyRateCents(id, null), cents, `fallback resolution for ${id}`);
  }
});

test('resolveNightlyRateCents ignores tax-inclusive averageNightly and uses pre-tax baseRate', () => {
  const syntheticPrices = {
    properties: {
      '603326': {
        channels: {
          direct: {
            averageNightly: 99.99,
            nightlyPrices: [
              { date: '2027-03-01', baseRate: 125, effectiveNightly: 99.99 },
              { date: '2027-03-02', baseRate: 129, effectiveNightly: 99.99 }
            ]
          }
        }
      },
      '728474': {
        channels: {
          direct: {
            averageNightly: 88.88
          }
        }
      }
    }
  };
  assert.equal(resolveNightlyRateCents('603326', syntheticPrices), 12500);
  assert.equal(resolveNightlyRateCents('728474', syntheticPrices), 13000);
});

test('12/12 standard scenarios achieve $0.00 UI-to-charge parity and single-tax accuracy across client and server', () => {
  const arrival = '2027-04-01';
  let parityCount = 0;
  let singleTaxCount = 0;

  for (const s of TWELVE_SCENARIOS) {
    const departure = addDaysIso(arrival, s.nights);
    const clientQuote = calculateStayQuote({
      propertyId: s.propertyId,
      arrival,
      departure,
      guests: 2,
      pricesData: PRICES_DATA,
      includeDeposit: true
    });
    assert.equal(clientQuote.ok, true, `${s.propertyId} ${s.nights}n client quote should succeed`);

    const depositCalc = calculateSecurityDepositCents({ nights: s.nights });
    const serverQuote = calculateDirectStayPricing({
      propertyId: s.propertyId,
      nights: s.nights,
      taxRate: SERVER_TAX_RATE,
      checkoutMode: 'stay_with_deposit',
      depositAmountCents: depositCalc.depositCents
    });

    // Check discount tiers match
    assert.deepEqual(clientGetDiscount(s.nights), serverGetDiscount(s.nights));
    assert.equal(clientQuote.stayDiscountRate, s.discountRate);
    assert.equal(serverQuote.stayDiscountRate, s.discountRate);

    // Check exact expected cent breakdown
    assert.equal(clientQuote.nightlyRateCents, s.baseCents, `${s.propertyId} ${s.nights}n client nightly`);
    assert.equal(clientQuote.lodgingSubtotalCents, s.subtotalCents, `${s.propertyId} ${s.nights}n client subtotal`);
    assert.equal(clientQuote.cleaningFeeCents, 0, `${s.propertyId} ${s.nights}n client cleaning fee`);
    assert.equal(clientQuote.estimatedTaxCents, s.taxCents, `${s.propertyId} ${s.nights}n client tax`);
    assert.equal(clientQuote.depositAmountCents, s.depositCents, `${s.propertyId} ${s.nights}n client deposit`);
    assert.equal(clientQuote.totalCents, s.totalCents, `${s.propertyId} ${s.nights}n client total`);
    assert.equal(clientQuote.formatted.total, s.formattedTotal, `${s.propertyId} ${s.nights}n formatted total`);

    // Check exact server parity (Stripe create-payment-intent & PayPal paypal-capture-order)
    assert.equal(serverQuote.nightlyRateCents, clientQuote.nightlyRateCents);
    assert.equal(serverQuote.rawLodgingSubtotalCents, clientQuote.rawLodgingSubtotalCents);
    assert.equal(serverQuote.stayDiscountCents, clientQuote.stayDiscountCents);
    assert.equal(serverQuote.lodgingSubtotalCents, clientQuote.lodgingSubtotalCents);
    assert.equal(serverQuote.cleaningFeeCents, 0);
    assert.equal(serverQuote.estimatedTaxCents, clientQuote.estimatedTaxCents);
    assert.equal(serverQuote.depositAmountCents, clientQuote.depositAmountCents);
    assert.equal(serverQuote.totalCents, clientQuote.totalCents);

    if (clientQuote.totalCents === serverQuote.totalCents) parityCount += 1;
    if (
      clientQuote.estimatedTaxCents === Math.round(clientQuote.lodgingSubtotalCents * 0.1225) &&
      serverQuote.estimatedTaxCents === Math.round(serverQuote.lodgingSubtotalCents * 0.1225)
    ) {
      singleTaxCount += 1;
    }
  }

  assert.equal(parityCount, 12, 'Expected 12/12 UI-to-charge parity');
  assert.equal(singleTaxCount, 12, 'Expected 12/12 single-tax accuracy');
});

test('edge functions share _shared/pricing.ts with zero stale hardcoded nightly rates', () => {
  const cpi = fs.readFileSync(path.join(ROOT, 'supabase/functions/create-payment-intent/index.ts'), 'utf8');
  const pco = fs.readFileSync(path.join(ROOT, 'supabase/functions/paypal-capture-order/index.ts'), 'utf8');

  assert.match(cpi, /from\s+['"]\.\.\/_shared\/pricing\.ts['"]/);
  assert.match(cpi, /calculateDirectStayPricing\(/);
  assert.doesNotMatch(cpi, /\b(11302|11674|11738)\b/);

  assert.match(pco, /from\s+['"]\.\.\/_shared\/pricing\.ts['"]/);
  assert.match(pco, /calculateDirectStayPricing\(/);
  assert.doesNotMatch(pco, /\b(11302|11674|11738)\b/);
});

test('universal-payments.js hydrates checkout summary, Pay button, and PayPal createOrder from server data.quote', () => {
  const upJs = fs.readFileSync(path.join(ROOT, 'payments/universal-payments.js'), 'utf8');
  assert.match(upJs, /hydrateQuoteFromServer\(data\.quote\)/);
  assert.match(upJs, /getMatchingServerQuote\(\)/);
  assert.match(upJs, /data-up-discount-row/);
  assert.match(upJs, /mountPaypalVenmoButtons\(activeQuote\)/);
  assert.match(upJs, /value:\s*\(latestQuote\.totalCents\s*\/\s*100\)\.toFixed\(2\)/);
});
