// Shared server-authoritative direct-stay pricing for Oilgate Vacation Rentals.
// Used by both create-payment-intent and paypal-capture-order so Stripe and PayPal/Venmo
// always compute identical pre-tax base rates, length-of-stay discounts, and single 12.25% tax.

export const DEFAULT_TAX_RATE = 0.1225;

export interface DirectPropertyConfig {
  id: string;
  name: string;
  streetAddress: string;
  nightlyCents: number;
  maxGuests: number;
}

export const PROPERTIES: Record<string, DirectPropertyConfig> = {
  '603326': {
    id: '603326',
    name: 'Oakdale / Unit 1',
    streetAddress: '205 Oakdale Ave, Unit 1, Akron, OH 44302',
    nightlyCents: 12500,
    maxGuests: 6
  },
  '603323': {
    id: '603323',
    name: 'Oakdale / Unit 2',
    streetAddress: '205 Oakdale Ave, Unit 2, Akron, OH 44302',
    nightlyCents: 13000,
    maxGuests: 6
  },
  '728474': {
    id: '728474',
    name: 'Oilgate at Parkgate',
    streetAddress: '1535 Parkgate Ave, Akron, OH 44313',
    nightlyCents: 13000,
    maxGuests: 6
  }
};

export const PRETAX_NIGHTLY_RATES_CENTS: Record<string, number> = {
  '603326': PROPERTIES['603326'].nightlyCents,
  '603323': PROPERTIES['603323'].nightlyCents,
  '728474': PROPERTIES['728474'].nightlyCents
};

export interface LengthOfStayDiscount {
  discountRate: number;
  discountPercent: number;
  discountLabel: string | null;
}

export function getLengthOfStayDiscount(nights: number): LengthOfStayDiscount {
  const safeNights = Number.isFinite(nights) ? Math.max(0, Math.round(nights)) : 0;
  if (safeNights >= 28) {
    return {
      discountRate: 0.35,
      discountPercent: 35,
      discountLabel: 'Monthly discount (35% off)'
    };
  }
  if (safeNights >= 7) {
    return {
      discountRate: 0.20,
      discountPercent: 20,
      discountLabel: 'Weekly discount (20% off)'
    };
  }
  return {
    discountRate: 0,
    discountPercent: 0,
    discountLabel: null
  };
}

export interface DirectStayPricingInput {
  propertyId: string;
  nights: number;
  taxRate?: number;
  checkoutMode?: string;
  depositAmountCents?: number;
}

export interface DirectStayPricingResult {
  nightlyRateCents: number;
  rawLodgingSubtotalCents: number;
  stayDiscountRate: number;
  stayDiscountPercent: number;
  stayDiscountLabel: string | null;
  stayDiscountCents: number;
  lodgingSubtotalCents: number;
  cleaningFeeCents: number;
  taxRate: number;
  estimatedTaxCents: number;
  stayTotalCents: number;
  depositAmountCents: number;
  totalCents: number;
}

export function calculateDirectStayPricing(input: DirectStayPricingInput): DirectStayPricingResult {
  const safeTaxRate =
    typeof input.taxRate === 'number' && Number.isFinite(input.taxRate) && input.taxRate >= 0 && input.taxRate <= 0.35
      ? input.taxRate
      : DEFAULT_TAX_RATE;
  const safeDepositCents =
    typeof input.depositAmountCents === 'number' && Number.isFinite(input.depositAmountCents) && input.depositAmountCents > 0
      ? Math.round(input.depositAmountCents)
      : 0;

  if (input.checkoutMode === 'security_deposit_only') {
    return {
      nightlyRateCents: 0,
      rawLodgingSubtotalCents: 0,
      stayDiscountRate: 0,
      stayDiscountPercent: 0,
      stayDiscountLabel: null,
      stayDiscountCents: 0,
      lodgingSubtotalCents: 0,
      cleaningFeeCents: 0,
      taxRate: safeTaxRate,
      estimatedTaxCents: 0,
      stayTotalCents: 0,
      depositAmountCents: safeDepositCents,
      totalCents: safeDepositCents
    };
  }

  const prop = PROPERTIES[String(input.propertyId)];
  const nightlyRateCents = prop ? prop.nightlyCents : 0;
  const safeNights = Number.isFinite(input.nights) ? Math.max(0, Math.round(input.nights)) : 0;
  const rawLodgingSubtotalCents = nightlyRateCents * safeNights;
  const discount = getLengthOfStayDiscount(safeNights);
  const stayDiscountCents = Math.round(rawLodgingSubtotalCents * discount.discountRate);
  const lodgingSubtotalCents = rawLodgingSubtotalCents - stayDiscountCents;
  const cleaningFeeCents = 0;
  const estimatedTaxCents = Math.round(lodgingSubtotalCents * safeTaxRate);
  const stayTotalCents = lodgingSubtotalCents + cleaningFeeCents + estimatedTaxCents;
  const totalCents = stayTotalCents + safeDepositCents;

  return {
    nightlyRateCents,
    rawLodgingSubtotalCents,
    stayDiscountRate: discount.discountRate,
    stayDiscountPercent: discount.discountPercent,
    stayDiscountLabel: discount.discountLabel,
    stayDiscountCents,
    lodgingSubtotalCents,
    cleaningFeeCents,
    taxRate: safeTaxRate,
    estimatedTaxCents,
    stayTotalCents,
    depositAmountCents: safeDepositCents,
    totalCents
  };
}
