// Saved fake Lodgify v2 quote and availability fixtures (no network).

export const ROOM_TYPE_BY_PROPERTY = Object.freeze({
  '603326': 670117,
  '603323': 670114,
  '728474': 795590
});

export function addDaysIso(isoDate, deltaDays) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

export function depositForNights(nights) {
  if (nights >= 28) return 100000;
  if (nights >= 7) return 50000;
  return 10000;
}

export const CANONICAL_18_STAYS = Object.freeze([
  // Unit 1 603326
  { propertyId: '603326', roomTypeId: 670117, arrival: '2027-02-01', departure: '2027-02-04', nights: 3, guests: 2, roomRateCents: 37500, discountCents: 0, discountName: null, taxCents: 4594, stayTotalCents: 42094, depositCents: 10000 },
  { propertyId: '603326', roomTypeId: 670117, arrival: '2027-02-01', departure: '2027-02-08', nights: 7, guests: 2, roomRateCents: 87500, discountCents: -17500, discountName: 'Weekly discount', taxCents: 8575, stayTotalCents: 78575, depositCents: 50000 },
  { propertyId: '603326', roomTypeId: 670117, arrival: '2027-02-01', departure: '2027-03-03', nights: 30, guests: 2, roomRateCents: 375800, discountCents: -180384, discountName: 'Monthly discount', taxCents: 23938, stayTotalCents: 219354, depositCents: 100000 },
  { propertyId: '603326', roomTypeId: 670117, arrival: '2027-06-11', departure: '2027-06-12', nights: 1, guests: 2, roomRateCents: 30200, discountCents: 0, discountName: null, taxCents: 3699, stayTotalCents: 33899, depositCents: 10000 },
  { propertyId: '603326', roomTypeId: 670117, arrival: '2027-06-11', departure: '2027-06-14', nights: 3, guests: 2, roomRateCents: 76100, discountCents: 0, discountName: null, taxCents: 9322, stayTotalCents: 85422, depositCents: 10000 },
  { propertyId: '603326', roomTypeId: 670117, arrival: '2027-06-11', departure: '2027-06-18', nights: 7, guests: 2, roomRateCents: 137600, discountCents: -27520, discountName: 'Weekly discount', taxCents: 13485, stayTotalCents: 123565, depositCents: 50000 },
  // Unit 2 603323
  { propertyId: '603323', roomTypeId: 670114, arrival: '2027-02-01', departure: '2027-02-04', nights: 3, guests: 2, roomRateCents: 39000, discountCents: 0, discountName: null, taxCents: 4777, stayTotalCents: 43777, depositCents: 10000 },
  { propertyId: '603323', roomTypeId: 670114, arrival: '2027-02-01', departure: '2027-02-08', nights: 7, guests: 2, roomRateCents: 91000, discountCents: -18200, discountName: 'Weekly discount', taxCents: 8918, stayTotalCents: 81718, depositCents: 50000 },
  { propertyId: '603323', roomTypeId: 670114, arrival: '2027-02-01', departure: '2027-03-03', nights: 30, guests: 2, roomRateCents: 390000, discountCents: -187200, discountName: 'Monthly discount', taxCents: 24843, stayTotalCents: 227643, depositCents: 100000 },
  { propertyId: '603323', roomTypeId: 670114, arrival: '2027-06-11', departure: '2027-06-12', nights: 1, guests: 2, roomRateCents: 29200, discountCents: 0, discountName: null, taxCents: 3577, stayTotalCents: 32777, depositCents: 10000 },
  { propertyId: '603323', roomTypeId: 670114, arrival: '2027-06-11', departure: '2027-06-14', nights: 3, guests: 2, roomRateCents: 73600, discountCents: 0, discountName: null, taxCents: 9016, stayTotalCents: 82616, depositCents: 10000 },
  { propertyId: '603323', roomTypeId: 670114, arrival: '2027-06-11', departure: '2027-06-18', nights: 7, guests: 2, roomRateCents: 133200, discountCents: -26640, discountName: 'Weekly discount', taxCents: 13053, stayTotalCents: 119613, depositCents: 50000 },
  // Parkgate 728474
  { propertyId: '728474', roomTypeId: 795590, arrival: '2027-02-01', departure: '2027-02-04', nights: 3, guests: 2, roomRateCents: 39000, discountCents: 0, discountName: null, taxCents: 4777, stayTotalCents: 43777, depositCents: 10000 },
  { propertyId: '728474', roomTypeId: 795590, arrival: '2027-02-01', departure: '2027-02-08', nights: 7, guests: 2, roomRateCents: 91000, discountCents: -18200, discountName: 'Weekly discount', taxCents: 8918, stayTotalCents: 81718, depositCents: 50000 },
  { propertyId: '728474', roomTypeId: 795590, arrival: '2027-02-01', departure: '2027-03-03', nights: 30, guests: 2, roomRateCents: 390000, discountCents: -187200, discountName: 'Monthly discount', taxCents: 24843, stayTotalCents: 227643, depositCents: 100000 },
  { propertyId: '728474', roomTypeId: 795590, arrival: '2027-06-11', departure: '2027-06-12', nights: 1, guests: 2, roomRateCents: 26700, discountCents: 0, discountName: null, taxCents: 3271, stayTotalCents: 29971, depositCents: 10000 },
  { propertyId: '728474', roomTypeId: 795590, arrival: '2027-06-11', departure: '2027-06-14', nights: 3, guests: 2, roomRateCents: 67400, discountCents: 0, discountName: null, taxCents: 8257, stayTotalCents: 75657, depositCents: 10000 },
  { propertyId: '728474', roomTypeId: 795590, arrival: '2027-06-11', departure: '2027-06-18', nights: 7, guests: 2, roomRateCents: 122200, discountCents: -24440, discountName: 'Weekly discount', taxCents: 11975, stayTotalCents: 109735, depositCents: 50000 }
]);

// Extra boundary & rate-change stays
export const BOUNDARY_STAYS = Object.freeze({
  sixNights: {
    propertyId: '603326', roomTypeId: 670117, arrival: '2027-02-01', departure: '2027-02-07', nights: 6, guests: 2,
    roomRateCents: 75000, discountCents: 0, discountName: null, taxCents: 9188, stayTotalCents: 84188, depositCents: 10000
  },
  sevenNights: {
    propertyId: '603326', roomTypeId: 670117, arrival: '2027-02-01', departure: '2027-02-08', nights: 7, guests: 2,
    roomRateCents: 87500, discountCents: -17500, discountName: 'Weekly discount', taxCents: 8575, stayTotalCents: 78575, depositCents: 50000
  },
  twentySevenNights: {
    propertyId: '603326', roomTypeId: 670117, arrival: '2027-02-01', departure: '2027-02-28', nights: 27, guests: 2,
    roomRateCents: 337500, discountCents: -67500, discountName: 'Weekly discount', taxCents: 33075, stayTotalCents: 303075, depositCents: 50000
  },
  twentyEightNights: {
    propertyId: '603326', roomTypeId: 670117, arrival: '2027-02-01', departure: '2027-03-01', nights: 28, guests: 2,
    roomRateCents: 350000, discountCents: -168000, discountName: 'Monthly discount', taxCents: 22295, stayTotalCents: 204295, depositCents: 100000
  },
  rateChangeCrossing: {
    propertyId: '603326', roomTypeId: 670117, arrival: '2027-05-30', departure: '2027-06-03', nights: 4, guests: 2,
    // 2 nights @ $125 + 2 nights @ $210 = $670 room rate, 0 discount, 12.25% tax = $82.08
    roomRateCents: 67000, discountCents: 0, discountName: null, taxCents: 8208, stayTotalCents: 75208, depositCents: 10000,
    prices: [
      { uid: 'rate-may', description: '2 nights @ $125.00', amount: 250.00 },
      { uid: 'rate-jun', description: '2 nights @ $210.00', amount: 420.00 }
    ]
  },
  busyDateStay: {
    propertyId: '728474', roomTypeId: 795590, arrival: '2027-07-02', departure: '2027-07-05', nights: 3, guests: 2,
    roomRateCents: 99000, discountCents: 0, discountName: null, taxCents: 12128, stayTotalCents: 111128, depositCents: 10000
  }
});

export function buildLodgifyQuotePayload(stay, overrides = {}) {
  const priceTypes = [
    {
      type: 0,
      description: 'Room rate',
      subtotal: Number((stay.roomRateCents / 100).toFixed(2)),
      prices: stay.prices || [
        { uid: 'room-rate', description: `${stay.nights} ${stay.nights === 1 ? 'night' : 'nights'}`, amount: Number((stay.roomRateCents / 100).toFixed(2)) }
      ]
    }
  ];
  if (stay.discountCents < 0) {
    priceTypes.push({
      type: 1,
      description: 'Promotion',
      subtotal: Number((stay.discountCents / 100).toFixed(2)),
      prices: [
        { uid: 'promo', description: stay.discountName || 'Discount', amount: Number((stay.discountCents / 100).toFixed(2)) }
      ]
    });
  }
  priceTypes.push({
    type: 2,
    description: 'Fees',
    subtotal: Number(((stay.feesCents || 0) / 100).toFixed(2)),
    prices: []
  });
  priceTypes.push({
    type: 4,
    description: 'Taxes',
    subtotal: Number((stay.taxCents / 100).toFixed(2)),
    prices: [
      { uid: 'tax', description: 'Lodging & sales tax (12.25%)', amount: Number((stay.taxCents / 100).toFixed(2)) }
    ]
  });

  const item = {
    property_id: Number(stay.propertyId),
    date_arrival: stay.arrival,
    date_departure: stay.departure,
    currency_code: 'USD',
    amount_gross: Number((stay.stayTotalCents / 100).toFixed(2)),
    room_types: [
      {
        room_type_id: Number(stay.roomTypeId || ROOM_TYPE_BY_PROPERTY[stay.propertyId]),
        people: Number(stay.guests || 2),
        price_types: priceTypes
      }
    ],
    ...overrides
  };
  return [item];
}

export function stayKey(propertyId, arrival, departure, guests = 2) {
  return `${propertyId}|${arrival}|${departure}|${guests}`;
}

export function buildAllStaysMap() {
  const map = new Map();
  for (const s of CANONICAL_18_STAYS) {
    map.set(stayKey(s.propertyId, s.arrival, s.departure, s.guests), s);
  }
  for (const s of Object.values(BOUNDARY_STAYS)) {
    map.set(stayKey(s.propertyId, s.arrival, s.departure, s.guests), s);
  }
  return map;
}

export function createJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

export function createFakeLodgifyFetch({
  staysMap = buildAllStaysMap(),
  unavailableKeys = new Set(),
  quoteHandler = null,
  availabilityHandler = null
} = {}) {
  return async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.hostname !== 'api.lodgify.com') {
      throw new Error(`Unexpected non-Lodgify URL in fake fetch: ${u.toString()}`);
    }

    if (u.pathname.startsWith('/v2/availability/')) {
      const propertyId = u.pathname.split('/').pop();
      const start = u.searchParams.get('start') || '';
      const end = u.searchParams.get('end') || '';
      if (availabilityHandler) return availabilityHandler({ url: u, init, propertyId, start, end });
      const dep = addDaysIso(end, 1);
      const isBlocked = unavailableKeys.has(`${propertyId}|${start}|${dep}`) || unavailableKeys.has(`${propertyId}|${start}`);
      return createJsonResponse([
        {
          property_id: Number(propertyId),
          periods: [{ start, end, available: isBlocked ? 0 : 1 }]
        }
      ]);
    }

    if (u.pathname.startsWith('/v2/quote/')) {
      const propertyId = u.pathname.split('/').pop();
      const arrival = u.searchParams.get('arrival') || '';
      const departure = u.searchParams.get('departure') || '';
      const guests = Number(u.searchParams.get('roomTypes[0].People') || 2);
      const roomTypeId = Number(u.searchParams.get('roomTypes[0].Id') || 0);
      if (quoteHandler) return quoteHandler({ url: u, init, propertyId, arrival, departure, guests, roomTypeId });
      const stay = staysMap.get(stayKey(propertyId, arrival, departure, guests));
      if (!stay) {
        return createJsonResponse([], 200);
      }
      return createJsonResponse(buildLodgifyQuotePayload(stay));
    }

    return createJsonResponse({ error: `Unhandled fake Lodgify route: ${u.pathname}` }, 404);
  };
}
