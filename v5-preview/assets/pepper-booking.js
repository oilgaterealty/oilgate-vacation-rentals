export const UNIT_CATALOG = {
  '603326': { id: '603326', slug: 'unit-1-at-oilgate-at-oakdale', name: 'Oakdale Unit 1', maxGuests: 6 },
  '603323': { id: '603323', slug: 'unit-2-at-oilgate-at-oakdale', name: 'Oakdale Unit 2', maxGuests: 7 },
  '728474': { id: '728474', slug: 'oilgate-at-parkgate', name: 'Parkgate', maxGuests: 5 },
};

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WORD_NUMS = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11,
  twelve: 12, thirteen: 13, fourteen: 14,
};
const MONTH_MAP = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2,
  apr: 3, april: 3, may: 4, jun: 5, june: 5, jul: 6, july: 6,
  aug: 7, august: 7, sep: 8, sept: 8, september: 8,
  oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

const NON_BOOKING_GUARD_RE = /\b(cancel|refund|pet|pets|dog|dogs|cat|cats|park(?:ing)?|wi-?fi|tv|kitchen|smok(?:e|ing)|weed|cannabis|part(?:y|ies)|quiet|noise|check[- ]?in\s+time|check[- ]?out\s+time|early\s+check|late\s+check)\b/i;

export function toIsoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function parseIsoDate(isoStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(isoStr || ''))) return null;
  const [y, m, d] = isoStr.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function addDaysIso(isoStr, days) {
  const dt = parseIsoDate(isoStr);
  if (!dt) return null;
  dt.setDate(dt.getDate() + days);
  return toIsoDate(dt);
}

export function formatShortDate(isoStr) {
  const dt = parseIsoDate(isoStr);
  return dt ? dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : isoStr;
}

function parseNumberToken(tok) {
  if (!tok) return null;
  const low = String(tok).toLowerCase().trim();
  if (Object.prototype.hasOwnProperty.call(WORD_NUMS, low)) return WORD_NUMS[low];
  const n = Number(low);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseDurationNights(m) {
  const weekMatch = m.match(/\b(a|an|one|\d{1,2})\s+weeks?\b/i);
  if (weekMatch) {
    const w = parseNumberToken(weekMatch[1]);
    if (w && w >= 1 && w <= 4) return w * 7;
  }
  const nightMatch = m.match(/(?:\b(?:just|only|for)\s+)?\b(a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|\d{1,2})\s+(?:nights?|days?)\b/i);
  if (nightMatch) {
    const n = parseNumberToken(nightMatch[1]);
    if (n && n >= 1 && n <= 30) return n;
  }
  return null;
}

function parseGuestsCount(m) {
  const gMatch = m.match(/\b(\d{1,2}|one|two|three|four|five|six|seven)\s+(?:guests?|people|adults?|persons?)\b/i)
    || m.match(/\b(?:for|party\s+of|family\s+of|group\s+of)\s+(\d{1,2}|one|two|three|four|five|six|seven)\b(?!\s*(?:nights?|days?|weeks?|months?))/i);
  if (!gMatch) return null;
  const n = parseNumberToken(gMatch[1]);
  return n && n >= 1 && n <= 12 ? Math.min(7, n) : null;
}

function makeFutureDate(year, monthIdx, day, baseToday) {
  const d = new Date(year, monthIdx, day);
  if (d.getMonth() !== monthIdx || d.getDate() !== day) return null;
  return d < baseToday ? new Date(year + 1, monthIdx, day) : d;
}

function parseExplicitDates(m, baseToday) {
  const yr = baseToday.getFullYear();

  const isoRange = m.match(/\b(\d{4}-\d{2}-\d{2})\s*(?:to|thru|through|-|\u2013|\u2014)\s*(\d{4}-\d{2}-\d{2})\b/);
  if (isoRange) {
    const d1 = parseIsoDate(isoRange[1]);
    const d2 = parseIsoDate(isoRange[2]);
    if (d1 && d2 && d2 > d1) {
      const nights = Math.round((d2 - d1) / 86400000);
      if (nights >= 1 && nights <= 30) return { checkin: toIsoDate(d1), checkout: toIsoDate(d2), nights };
    }
  }
  const isoSingle = m.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (isoSingle) {
    const d1 = parseIsoDate(isoSingle[1]);
    if (d1) return { checkin: toIsoDate(d1), checkout: null, nights: null };
  }

  const monPat = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
  const monRangeRe = new RegExp(`\\b(${monPat})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:to|thru|through|-|\\u2013|\\u2014)\\s*(?:(${monPat})\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'i');
  const monRange = m.match(monRangeRe);
  if (monRange) {
    const m1 = MONTH_MAP[monRange[1].toLowerCase()];
    const day1 = Number(monRange[2]);
    const m2 = monRange[3] ? MONTH_MAP[monRange[3].toLowerCase()] : m1;
    const day2 = Number(monRange[4]);
    const d1 = makeFutureDate(yr, m1, day1, baseToday);
    if (d1) {
      let d2 = new Date(d1.getFullYear(), m2, day2);
      if (d2 <= d1) d2 = new Date(d1.getFullYear() + 1, m2, day2);
      const nights = Math.round((d2 - d1) / 86400000);
      if (nights >= 1 && nights <= 30) return { checkin: toIsoDate(d1), checkout: toIsoDate(d2), nights };
    }
  }

  const monSingleRe = new RegExp(`\\b(${monPat})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'i');
  const monSingle = m.match(monSingleRe);
  if (monSingle) {
    const d1 = makeFutureDate(yr, MONTH_MAP[monSingle[1].toLowerCase()], Number(monSingle[2]), baseToday);
    if (d1) return { checkin: toIsoDate(d1), checkout: null, nights: null };
  }

  const slashRange = m.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s*(?:to|thru|through|-|\u2013|\u2014)\s*(?:(\d{1,2})\/)?(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (slashRange) {
    const m1 = Number(slashRange[1]) - 1;
    const day1 = Number(slashRange[2]);
    const y1 = slashRange[3] ? (slashRange[3].length === 2 ? 2000 + Number(slashRange[3]) : Number(slashRange[3])) : yr;
    const m2 = slashRange[4] ? Number(slashRange[4]) - 1 : m1;
    const day2 = Number(slashRange[5]);
    const d1 = slashRange[3] ? new Date(y1, m1, day1) : makeFutureDate(yr, m1, day1, baseToday);
    if (d1 && m1 >= 0 && m1 <= 11) {
      let d2 = new Date(d1.getFullYear(), m2, day2);
      if (d2 <= d1) d2 = new Date(d1.getFullYear() + 1, m2, day2);
      const nights = Math.round((d2 - d1) / 86400000);
      if (nights >= 1 && nights <= 30) return { checkin: toIsoDate(d1), checkout: toIsoDate(d2), nights };
    }
  }

  const slashSingle = m.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (slashSingle) {
    const m1 = Number(slashSingle[1]) - 1;
    const day1 = Number(slashSingle[2]);
    if (m1 >= 0 && m1 <= 11 && day1 >= 1 && day1 <= 31) {
      const y1 = slashSingle[3] ? (slashSingle[3].length === 2 ? 2000 + Number(slashSingle[3]) : Number(slashSingle[3])) : yr;
      const d1 = slashSingle[3] ? new Date(y1, m1, day1) : makeFutureDate(yr, m1, day1, baseToday);
      if (d1) return { checkin: toIsoDate(d1), checkout: null, nights: null };
    }
  }

  if (/\btonight\b/i.test(m)) return { checkin: toIsoDate(baseToday), checkout: null, nights: 1 };
  if (/\btomorrow\b/i.test(m)) {
    const d = new Date(baseToday.getFullYear(), baseToday.getMonth(), baseToday.getDate() + 1);
    return { checkin: toIsoDate(d), checkout: null, nights: null };
  }

  const wkndMatch = m.match(/\b(this|next|coming)\s+weekend\b/i);
  if (wkndMatch) {
    let deltaToFri = (5 - baseToday.getDay() + 7) % 7;
    if (wkndMatch[1].toLowerCase() === 'next') deltaToFri = deltaToFri === 0 ? 7 : deltaToFri + 7;
    const d = new Date(baseToday.getFullYear(), baseToday.getMonth(), baseToday.getDate() + deltaToFri);
    return { checkin: toIsoDate(d), checkout: null, nights: 2 };
  }

  const wdMatch = m.match(/\b(next|this|coming)?\s*(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)\b/i);
  if (wdMatch) {
    const modifier = (wdMatch[1] || '').toLowerCase();
    const targetIdx = WEEKDAYS.findIndex(w => w.startsWith(wdMatch[2].toLowerCase().slice(0, 3)));
    if (targetIdx >= 0) {
      let delta = (targetIdx - baseToday.getDay() + 7) % 7;
      if (delta === 0) delta = 7;
      if (modifier === 'next' && delta === 1) delta += 7;
      const d = new Date(baseToday.getFullYear(), baseToday.getMonth(), baseToday.getDate() + delta);
      return { checkin: toIsoDate(d), checkout: null, nights: null };
    }
  }

  return null;
}

function detectUnitMention(m) {
  if (/parkgate/.test(m)) return '728474';
  if (/unit\s*2|oakdale\s*2|upper|penthouse/.test(m)) return '603323';
  if (/unit\s*1|oakdale\s*1|first\s*floor|coffered/.test(m)) return '603326';
  return null;
}

export function parseStayIntent(message = '', pendingStay = null, now = new Date()) {
  const m = String(message || '').normalize('NFKC').trim().toLowerCase();
  if (!m || /(?:\d[ -]*?){13,19}/.test(m) || NON_BOOKING_GUARD_RE.test(m)) {
    return { matched: false, stay: pendingStay };
  }

  const baseToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dateInfo = parseExplicitDates(m, baseToday);
  const durationNights = parseDurationNights(m);
  const guests = parseGuestsCount(m);
  const unitId = detectUnitMention(m);
  const hasBookingVerb = /\b(stay|book|booking|reserve|reservation|room|unit|home|house|available|availability|open|getaway|trip|visit|weekend|tonight|tomorrow)\b/i.test(m);

  if (dateInfo && (hasBookingVerb || dateInfo.checkout || durationNights || guests || unitId || pendingStay?.checkin || /\b(next|this|coming|tonight|tomorrow)\b/i.test(m))) {
    const nights = durationNights || dateInfo.nights || pendingStay?.nights || 1;
    const checkout = durationNights
      ? addDaysIso(dateInfo.checkin, nights)
      : (dateInfo.checkout || addDaysIso(dateInfo.checkin, nights));
    const finalUnitId = unitId || pendingStay?.unitId || null;
    const finalUnit = finalUnitId ? UNIT_CATALOG[finalUnitId] : null;
    return {
      matched: true,
      stay: {
        checkin: dateInfo.checkin,
        checkout,
        nights,
        guests: guests || pendingStay?.guests || 2,
        unitId: finalUnit ? finalUnit.id : null,
        unitSlug: finalUnit ? finalUnit.slug : null,
        explicitDuration: Boolean(durationNights || dateInfo.checkout),
      },
    };
  }

  if (pendingStay?.checkin && (durationNights || guests || unitId)) {
    const words = m.split(/\s+/).filter(Boolean).length;
    if (words <= 10 || Boolean(durationNights)) {
      const nights = durationNights || pendingStay.nights || 1;
      const finalUnitId = unitId || pendingStay.unitId || null;
      const finalUnit = finalUnitId ? UNIT_CATALOG[finalUnitId] : null;
      return {
        matched: true,
        stay: {
          checkin: pendingStay.checkin,
          checkout: addDaysIso(pendingStay.checkin, nights),
          nights,
          guests: guests || pendingStay.guests || 2,
          unitId: finalUnit ? finalUnit.id : null,
          unitSlug: finalUnit ? finalUnit.slug : null,
          explicitDuration: true,
        },
      };
    }
  }

  if (!pendingStay?.checkin && durationNights && m.split(/\s+/).filter(Boolean).length <= 6) {
    return {
      matched: true,
      needsCheckin: true,
      stay: {
        checkin: null,
        checkout: null,
        nights: durationNights,
        guests: guests || 2,
        unitId: unitId || null,
        unitSlug: unitId && UNIT_CATALOG[unitId] ? UNIT_CATALOG[unitId].slug : null,
      },
    };
  }

  return { matched: false, stay: pendingStay };
}

export function buildDirectBookingUrl(stay, basePath = '/direct/index.html') {
  const params = new URLSearchParams();
  if (stay?.checkin) params.set('checkin', stay.checkin);
  if (stay?.checkout) params.set('checkout', stay.checkout);
  if (stay?.guests) params.set('guests', String(stay.guests));
  if (stay?.unitSlug) params.set('unit', stay.unitSlug);
  const qs = params.toString();
  return qs ? `${basePath}?${qs}#availability` : `${basePath}#availability`;
}

export function buildStayReply(stay, pricing = null, options = {}) {
  const basePath = options.basePath || '/direct/index.html';
  const unit = stay?.unitId ? UNIT_CATALOG[stay.unitId] : null;
  const nightlyNum = Number((unit && pricing?.byProperty?.[unit.id]) || pricing?.directAvg || 115.41);
  const nightlyStr = Number.isFinite(nightlyNum) ? nightlyNum.toFixed(2) : '115.41';

  if (!stay?.checkin || !stay?.checkout) {
    const n = stay?.nights || 1;
    const nightWord = n === 1 ? '1 night' : `${n} nights`;
    return {
      text: `Got it \u2014 ${nightWord}! Tell me which check-in date you'd like (like "next Friday" or "Jan 2"), or tap below to pick your dates directly. Direct stays average $${nightlyStr}/night with no cleaning fees, ever.`,
      cta: { label: 'Pick dates & Reserve \u2192', href: buildDirectBookingUrl(stay, basePath) },
      allowedAmounts: [`$${nightlyStr}`],
    };
  }

  const nights = stay.nights || 1;
  const nightWord = nights === 1 ? '1 night' : `${nights} nights`;
  const inLabel = formatShortDate(stay.checkin);
  const outLabel = formatShortDate(stay.checkout);
  const estTotal = (nightlyNum * nights).toFixed(2);
  const guestsLabel = stay.guests ? ` for ${stay.guests} ${stay.guests === 1 ? 'guest' : 'guests'}` : '';
  const unitLine = unit
    ? `${unit.name} (up to ${unit.maxGuests} guests)`
    : 'our three private 3-bedroom Akron homes \u2014 Oakdale Unit 1 (up to 6 guests), Oakdale Unit 2 (up to 7 guests), and Parkgate (up to 5 guests)';
  const rateLine = nights === 1
    ? `Direct stays average $${nightlyStr}/night (est. ~$${estTotal} before tax) with no cleaning fees, ever.`
    : `Direct stays average $${nightlyStr}/night (est. ~$${estTotal} for ${nightWord} before tax) with no cleaning fees, ever.`;
  const hint = stay.explicitDuration ? '' : ' Need a different length or guest count? Just reply (like "2 nights" or "4 guests") and I will update your link.';

  return {
    text: `${inLabel} \u2013 ${outLabel} (${nightWord}${guestsLabel}) at ${unitLine}. ${rateLine} Tap below to check live availability and Reserve with your dates pre-filled.${hint}`,
    cta: {
      label: `Reserve ${inLabel} \u2013 ${outLabel} (${nightWord}) \u2192`,
      href: buildDirectBookingUrl(stay, basePath),
    },
    allowedAmounts: [`$${nightlyStr}`, `$${estTotal}`],
  };
}

export function isHostEscalationReply(data) {
  if (!data || typeof data !== 'object') return false;
  if (data.needs_host === true || data.queued === true) return true;
  if (data.intent === 'stuck_question' || data.animation === 'stuck' || data.live === false) return true;
  return typeof data.reply === 'string' && /double-check that with the host|ask the host|tap\s+message\s+host|leave\s+(?:your\s+)?email\s+or\s+phone|sent your question to the host/i.test(data.reply);
}
