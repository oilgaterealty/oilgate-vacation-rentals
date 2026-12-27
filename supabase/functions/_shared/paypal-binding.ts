// Signed PayPal custom_id binding helper (Web Crypto HMAC-SHA256).
// Keeps total length <= 127 characters (PayPal Orders v2 custom_id limit).

export interface OrderBindingFields {
  mode: string;
  propertyId: string;
  arrival: string;
  departure: string;
  guests: number;
  totalCents: number;
  depositAmountCents: number;
  pointsDiscountCents: number;
  lodgifyReservationId?: string | null;
  oilgateUserId?: string | null;
  currency: 'USD';
}

const MODE_SHORT: Record<string, string> = {
  stay_with_deposit: 'sd',
  stay_only: 'so',
  security_deposit_only: 'do'
};

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hashReservationTag(resId: string): Promise<string> {
  const clean = String(resId || '').trim();
  if (!clean) return '-';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(clean));
  return toHex(digest).slice(0, 10);
}

async function hmacHex(payload: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return toHex(sig).slice(0, 32);
}

function compactDate(iso: string): string {
  const clean = String(iso || '').trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean.replace(/-/g, '');
  return '-';
}

export async function buildCanonicalPayload(fields: OrderBindingFields): Promise<string> {
  const m = MODE_SHORT[String(fields.mode || '')] || 'xx';
  const prop = String(fields.propertyId || '').trim();
  const arr = compactDate(fields.arrival);
  const dep = compactDate(fields.departure);
  const guests = Math.round(Number(fields.guests) || 0);
  const tot = Math.round(Number(fields.totalCents) || 0);
  const depC = Math.round(Number(fields.depositAmountCents) || 0);
  const ptsC = Math.round(Number(fields.pointsDiscountCents) || 0);
  const resTag = await hashReservationTag(fields.lodgifyReservationId || '');
  const userTag = fields.oilgateUserId
    ? (await hashReservationTag(`ogid:${fields.oilgateUserId}`)).slice(0, 8)
    : '-';
  const cur = String(fields.currency || 'USD').toUpperCase();
  return `v2|${m}|${prop}|${arr}|${dep}|${guests}|${tot}|${depC}|${ptsC}|${resTag}|${userTag}|${cur}`;
}

export async function signOrderBinding(fields: OrderBindingFields, secret: string): Promise<string> {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) throw new Error('Order signing secret is required.');
  const payload = await buildCanonicalPayload(fields);
  const mac = await hmacHex(payload, cleanSecret);
  return `${payload}~${mac}`;
}

export async function derivePaypalRefs(orderId: string): Promise<{ bookingRef: string; depositRef: string }> {
  const clean = String(orderId || '').trim();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`ovr-pp:${clean}`));
  const hex = toHex(digest).slice(0, 16).toUpperCase();
  return {
    bookingRef: `OVR-PP-${hex}`,
    depositRef: `OVR-DEP-PP-${hex}`
  };
}

export async function verifyOrderBinding(
  customId: unknown,
  expected: OrderBindingFields,
  secret: string
): Promise<{ ok: boolean; reason?: string }> {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) return { ok: false, reason: 'missing_signing_secret' };
  const raw = String(customId || '').trim();
  if (!raw || !raw.includes('~')) return { ok: false, reason: 'missing_binding_signature' };
  const sepIdx = raw.lastIndexOf('~');
  const providedPayload = raw.slice(0, sepIdx);
  const providedMac = raw.slice(sepIdx + 1).toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(providedMac)) return { ok: false, reason: 'malformed_binding_mac' };

  const expectedMac = await hmacHex(providedPayload, cleanSecret);
  if (!timingSafeEqualStr(providedMac, expectedMac)) {
    return { ok: false, reason: 'invalid_binding_signature' };
  }

  const expectedPayload = await buildCanonicalPayload(expected);
  if (!timingSafeEqualStr(providedPayload, expectedPayload)) {
    return { ok: false, reason: 'binding_fields_mismatch' };
  }
  return { ok: true };
}
