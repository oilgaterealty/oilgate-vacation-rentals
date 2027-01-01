// Supabase Edge Function: didit-create-session
// Creates or resumes a Didit v3 Photo ID + Selfie verification session post-payment,
// skips repeat verified Oilgate ID guests, triggers SMS + Email notifications cleanly,
// and supports GET status checks for ?didit_return=1 polling.

import { isStaleOp, sha256Hex, transitionOp, tryClaimOp } from '../_shared/op-journal.ts';
import { derivePaypalRefs } from '../_shared/paypal-binding.ts';

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173', 'http://localhost:4173',
  'http://127.0.0.1:3000', 'http://localhost:3000'
]);
const OGID_SUPABASE_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';
const OGID_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFhcGJjanZjc2xhYmxvbmZwdXlkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxNTAyNDIsImV4cCI6MjExMTcyNjI0Mn0.JStGdcXfiqTfa0hmxblTsRut-oS5k_9g8gCl8SxKAYc';
const DEFAULT_RETURN_URL = 'https://vacationrentals.oilgaterealty.com/direct/checkout.html?didit_return=1';
const ALLOWED_RETURN_HOSTS = new Set([
  'vacationrentals.oilgaterealty.com',
  'oilgaterealty.com'
]);
const DIDIT_SESSION_ENDPOINT = 'https://verification.didit.me/v3/session/';
const REQUESTED = 'op_didit:requested';
const RETRYABLE = 'op_didit:retryable';
const CLAIM_TTL_MS = 120_000;

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey',
    'Vary': 'Origin'
  };
}

function jsonResponse(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
  });
}

async function verifyOilgateToken(authHeader: string | null) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const res = await fetch(`${OGID_SUPABASE_URL}/auth/v1/user`, {
      headers: { 'Authorization': `Bearer ${token}`, 'apikey': OGID_ANON_KEY }
    });
    if (!res.ok) return null;
    const u = await res.json();
    if (!u?.id || !u?.email) return null;
    const meta = u.user_metadata || {};
    let fullName = String(meta.full_name || meta.name || '').trim();
    try {
      const meRes = await fetch(`${OGID_SUPABASE_URL}/functions/v1/oilgate-id/me`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (meRes.ok) {
        const me = await meRes.json();
        if (me?.person?.name) fullName = String(me.person.name).trim();
      }
    } catch { /* optional */ }
    return {
      id: String(u.id),
      email: String(u.email).trim().toLowerCase(),
      fullName,
      phone: String(u.phone || meta.phone || '').trim()
    };
  } catch {
    return null;
  }
}

function sanitizeReturnUrl(raw: unknown): string {
  const candidate = String(raw || '').trim();
  if (!candidate) return DEFAULT_RETURN_URL;
  try {
    const parsed = new URL(candidate);
    if (parsed.username || parsed.password) return DEFAULT_RETURN_URL;
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol === 'https:' && ALLOWED_RETURN_HOSTS.has(host)) {
      return parsed.toString();
    }
    if (
      parsed.protocol === 'http:' &&
      (host === '127.0.0.1' || host === 'localhost') &&
      ALLOWED_ORIGINS.has(parsed.origin)
    ) {
      return parsed.toString();
    }
  } catch {
    // fall back to default
  }
  return DEFAULT_RETURN_URL;
}

function normalizeUsPhone(raw: string): string | null {
  const digits = String(raw || '').replace(/\D+/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (digits.length >= 11 && digits.length <= 15) return `+${digits}`;
  return null;
}

function formatDepositAmountText(depositCents: number | null | undefined): string {
  const cents = Number(depositCents);
  if (!Number.isFinite(cents) || cents <= 0) return 'refundable security deposit';
  const dollars = cents / 100;
  const amt = cents % 100 === 0
    ? `${dollars.toLocaleString('en-US')}`
    : `${dollars.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `$${amt} refundable security deposit`;
}

async function sendVerificationSms(phoneE164: string, diditUrl: string, depositCents?: number | null) {
  const depositPhrase = formatDepositAmountText(depositCents);
  const msg = `Oilgate Vacation Rentals \u2014 Action required: Complete your 30-second photo ID check now to activate your smart-lock door code: ${diditUrl} | Check-in is 3:00 PM (door code activates at 2:45 PM on check-in day once verified), check-out 11:00 AM. Free parking & Wi-Fi included; your ${depositPhrase} releases after checkout inspection.`;

  const twSid = Deno.env.get('TWILIO_ACCOUNT_SID') || '';
  const twTok = Deno.env.get('TWILIO_AUTH_TOKEN') || '';
  const twFrom = Deno.env.get('TWILIO_FROM_NUMBER') || '';
  if (twSid && twTok && twFrom) {
    try {
      const form = new URLSearchParams({ To: phoneE164, From: twFrom, Body: msg });
      const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twSid)}/Messages.json`, {
        method: 'POST',
        headers: { 'Authorization': `Basic ${btoa(`${twSid}:${twTok}`)}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString()
      });
      return r.ok ? { sent: true, status: 'sent_twilio' } : { sent: false, status: `failed_twilio_${r.status}` };
    } catch { return { sent: false, status: 'failed_twilio_network' }; }
  }

  const opKey = Deno.env.get('OPENPHONE_API_KEY') || Deno.env.get('QUO_API_KEY') || '';
  const opFrom = Deno.env.get('OPENPHONE_FROM_NUMBER') || Deno.env.get('QUO_FROM_NUMBER') || '';
  if (opKey && opFrom) {
    try {
      const r = await fetch('https://api.openphone.com/v1/messages', {
        method: 'POST',
        headers: { 'Authorization': opKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: msg, from: opFrom, to: [phoneE164] })
      });
      return r.ok ? { sent: true, status: 'sent_openphone' } : { sent: false, status: `failed_openphone_${r.status}` };
    } catch { return { sent: false, status: 'failed_openphone_network' }; }
  }

  const tlxKey = Deno.env.get('TELNYX_API_KEY') || '';
  const tlxFrom = Deno.env.get('TELNYX_FROM_NUMBER') || '';
  if (tlxKey && tlxFrom) {
    try {
      const r = await fetch('https://api.telnyx.com/v2/messages', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${tlxKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: tlxFrom, to: phoneE164, text: msg })
      });
      return r.ok ? { sent: true, status: 'sent_telnyx' } : { sent: false, status: `failed_telnyx_${r.status}` };
    } catch { return { sent: false, status: 'failed_telnyx_network' }; }
  }

  const tbKey = Deno.env.get('TEXTBELT_API_KEY') || '';
  if (tbKey) {
    try {
      const r = await fetch('https://textbelt.com/text', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: phoneE164, message: msg, key: tbKey })
      });
      const d = await r.json().catch(() => ({}));
      return r.ok && d?.success ? { sent: true, status: 'sent_textbelt' } : { sent: false, status: 'failed_textbelt' };
    } catch { return { sent: false, status: 'failed_textbelt_network' }; }
  }

  return { sent: false, status: 'queued' };
}


async function dispatchCloudGoogleVoiceWorker(bookingRef: string, sessionId: string) {
  const pat = (Deno.env.get('GVOICE_DISPATCH_PAT') || '').trim();
  const repo = (Deno.env.get('GVOICE_DISPATCH_REPO') || 'oilgaterealty/oilgate-realty-os').trim();
  if (!pat || !repo) return { dispatched: false, status: 'queued' };
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${pat}`,
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'oilgate-ovr-didit-edge'
      },
      body: JSON.stringify({
        event_type: 'ovr_didit_sms',
        client_payload: { booking_ref: bookingRef || '', session_id: sessionId || '' }
      })
    });
    return r.ok || r.status === 204
      ? { dispatched: true, status: 'dispatched' }
      : { dispatched: false, status: 'queued' };
  } catch {
    return { dispatched: false, status: 'queued' };
  }
}

async function sendVerificationEmail(guestEmail: string, guestName: string, diditUrl: string, bookingRef: string, depositCents?: number | null) {
  const resendKey = Deno.env.get('RESEND_API_KEY') || '';
  const fromEmail = Deno.env.get('OVR_FROM_EMAIL') || 'Oilgate Vacation Rentals <vacationrentals@oilgaterealty.com>';
  if (resendKey && guestEmail) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: fromEmail,
          to: [guestEmail],
          subject: `Complete your 30-sec photo ID check - Oilgate Vacation Rentals${bookingRef ? ` (${bookingRef})` : ''}`,
          html: `<p>Hi ${guestName || 'Guest'},</p><p>Thanks for booking with Oilgate Vacation Rentals! Complete your quick 30-second photo ID + selfie check so your smart-lock door code activates at 2:45 PM on check-in day:</p><p><a href="${diditUrl}" style="display:inline-block;padding:12px 20px;background:#012342;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Verify Photo ID Now &rarr;</a></p><p>Your ${formatDepositAmountText(depositCents)} releases after checkout inspection.</p><p>Direct link: ${diditUrl}</p>`
        })
      });
      if (r.ok) return { sent: true, provider: 'resend' };
      console.error('[didit-create-session] Resend failed', { bookingRef });
      return { sent: false, provider: 'resend', error: 'resend_http_' + r.status };
    } catch {
      console.error('[didit-create-session] Resend exception', { bookingRef });
      return { sent: false, provider: 'resend', error: 'resend_exception' };
    }
  }
  console.warn('[didit-create-session] Resend not configured or missing email', { bookingRef });
  return { sent: false, provider: 'unconfigured' };
}
function bookingDeposit(b: Record<string, unknown>): number | null {
  const value = b.deposit_amount_cents ?? b.deposit_cents;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const dbHeaders: Record<string, string> = {
    'apikey': serviceRoleKey,
    'Authorization': `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    'Prefer': 'return=representation'
  };

  if (req.method === 'GET') {
    const url = new URL(req.url);
    const sessionId = (url.searchParams.get('sessionId') || url.searchParams.get('verificationSessionId') || '').trim();
    const bookingRef = (url.searchParams.get('bookingRef') || url.searchParams.get('booking_ref') || '').trim();
    const email = (url.searchParams.get('email') || '').trim().toLowerCase();
    if (!supabaseUrl || !serviceRoleKey) return jsonResponse({ status: 'pending_setup', configured: false }, 200, origin);

    const fetchBookingSummary = async (ref: string) => {
      const cleanRef = String(ref || '').trim();
      if (!cleanRef) return null;
      try {
        const bRes = await fetch(
          `${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(cleanRef)}&select=booking_ref,property_id,checkout_mode,arrival,departure,nights,guests,total_cents,deposit_cents,deposit_amount_cents,deposit_status,payment_status,lodgify_booking_id,lodgify_reservation_id,id_verification_status,door_code_eligible&limit=1`,
          { headers: dbHeaders }
        );
        if (!bRes.ok) return null;
        const rows = await bRes.json().catch(() => []);
        const b = Array.isArray(rows) && rows[0] ? rows[0] : null;
        if (!b) return null;
        return {
          bookingRef: b.booking_ref || cleanRef,
          propertyId: b.property_id || null,
          checkoutMode: b.checkout_mode || null,
          arrival: b.arrival || null,
          departure: b.departure || null,
          nights: Number.isFinite(Number(b.nights)) ? Number(b.nights) : null,
          guests: Number.isFinite(Number(b.guests)) ? Number(b.guests) : null,
          totalCents: Number.isFinite(Number(b.total_cents)) ? Number(b.total_cents) : null,
          depositCents: bookingDeposit(b),
          depositStatus: b.deposit_status || null,
          paymentStatus: b.payment_status || null,
          lodgifyBookingId: b.lodgify_booking_id || b.lodgify_reservation_id || null,
          idVerificationStatus: b.id_verification_status || null,
          doorCodeEligible: Boolean(b.door_code_eligible || b.id_verification_status === 'approved')
        };
      } catch {
        return null;
      }
    };

    const filters: string[] = [];
    if (sessionId) filters.push(`didit_session_id=eq.${encodeURIComponent(sessionId)}`);
    if (bookingRef) filters.push(`booking_ref=eq.${encodeURIComponent(bookingRef)}`);
    if (email) filters.push(`guest_email=ilike.${encodeURIComponent(email)}`);

    for (const filter of filters) {
      const r = await fetch(`${supabaseUrl}/rest/v1/guest_id_verifications?${filter}&order=created_at.desc&limit=1`, { headers: dbHeaders });
      if (r.ok) {
        const rows = await r.json().catch(() => []);
        if (Array.isArray(rows) && rows.length > 0) {
          const row = rows[0];
          const booking = await fetchBookingSummary(bookingRef || row.booking_ref || '');
          const isApproved = row.status === 'approved' || Boolean(row.door_code_eligible || booking?.doorCodeEligible || booking?.idVerificationStatus === 'approved');
          return jsonResponse({
            found: true, status: isApproved ? 'approved' : row.status,
            ...(sessionId && sessionId === row.didit_session_id ? { sessionId, verificationUrl: row.didit_url } : {}),
            doorCodeEligible: isApproved,
            verifiedAt: row.verified_at, smsStatus: row.sms_status,
            ...(booking ? { booking } : {})
          }, 200, origin);
        }
      }
    }
    if (bookingRef) {
      const booking = await fetchBookingSummary(bookingRef);
      if (booking) {
        const isApproved = Boolean(booking.doorCodeEligible || booking.idVerificationStatus === 'approved');
        return jsonResponse({
          found: true,
          status: isApproved ? 'approved' : (booking.idVerificationStatus || 'pending'),
          doorCodeEligible: isApproved,
          booking
        }, 200, origin);
      }
    }
    if (email) {
      const pRes = await fetch(`${supabaseUrl}/rest/v1/guest_payment_profiles?email=ilike.${encodeURIComponent(email)}&id_verified=eq.true&limit=1`, { headers: dbHeaders });
      if (pRes.ok) {
        const profiles = await pRes.json().catch(() => []);
        if (Array.isArray(profiles) && profiles.length > 0) {
          return jsonResponse({ found: true, alreadyVerified: true, status: 'approved', doorCodeEligible: true, verifiedAt: profiles[0].id_verified_at }, 200, origin);
        }
      }
    }
    return jsonResponse({ found: false, status: 'pending' }, 200, origin);
  }

  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405, origin);
  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { return jsonResponse({ error: 'Invalid JSON body' }, 400, origin); }

  const bookingRef = String(body.bookingRef || '').trim();
  const legacy = bookingRef && !body.paymentIntentId && !body.orderId;
  const pending = () => jsonResponse({ status: 'pending' }, 409, origin);
  let guestName = String(body.guestName || '').trim();
  let guestEmail = String(body.guestEmail || '').trim().toLowerCase();
  let guestPhone = String(body.guestPhone || '').trim();
  let oilgateUserId = String(body.oilgateUserId || '').trim();
  let resolvedDepositCents: number | null = null;
  let replacing = '';
  const latestSession = async () => {
    const res = await fetch(`${supabaseUrl}/rest/v1/guest_id_verifications?booking_ref=eq.${encodeURIComponent(bookingRef)}&didit_session_id=not.is.null&select=didit_session_id,didit_url,status&order=created_at.desc&limit=1`,
      { headers: dbHeaders }).catch(() => null);
    const rows = res?.ok ? await res.json().catch(() => null) : null;
    return Array.isArray(rows) ? rows[0] || null : undefined;
  };
  const returnUrl = bookingRef
    ? 'https://vacationrentals.oilgaterealty.com/direct/checkout.html?didit_return=1&booking_ref=' + encodeURIComponent(bookingRef)
    : sanitizeReturnUrl(body.returnUrl);
  if (bookingRef) {
    if (!supabaseUrl || !serviceRoleKey) return jsonResponse({ status: 'pending_setup' }, 503, origin);
    const query = new URLSearchParams({
      booking_ref: 'eq.' + bookingRef, payment_status: 'eq.paid',
      select: 'guest_name,guest_email,guest_phone,oilgate_user_id,deposit_cents,deposit_amount_cents,stripe_payment_intent_id,paypal_order_id,payment_status,lodgify_sync_status,didit_session_id,id_verification_status',
      limit: '1'
    });
    const res = await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?${query}`, { headers: dbHeaders }).catch(() => null);
    const rows = res?.ok ? await res.json().catch(() => null) : null;
    const b = Array.isArray(rows) ? rows[0] : null;
    if (b?.payment_status !== 'paid' || b.lodgify_sync_status === 'needs_review') return pending();
    // Stripe refs have only six random hex digits. Require a matching contact there.
    // Cached PayPal pages may have the typed email instead of the payer's email.
    const sameEmail = guestEmail && guestEmail !== 'pending@example.invalid' &&
      guestEmail === String(b.guest_email || '').trim().toLowerCase();
    if (legacy) {
      if (!sameEmail && !(guestEmail && b.paypal_order_id &&
          (await derivePaypalRefs(b.paypal_order_id)).bookingRef === bookingRef)) return pending();
    } else if (body.paymentIntentId ? body.paymentIntentId !== b.stripe_payment_intent_id
        : body.orderId !== b.paypal_order_id) return pending();
    guestName = String(b.guest_name || '');
    guestEmail = String(b.guest_email || '').trim().toLowerCase();
    guestPhone = String(b.guest_phone || '');
    oilgateUserId = String(b.oilgate_user_id || '');
    resolvedDepositCents = bookingDeposit(b);
    if (b.id_verification_status === 'approved') {
      return legacy ? pending() : jsonResponse({ status: 'approved', alreadyVerified: true, depositCents: resolvedDepositCents }, 200, origin);
    }
    const existing = await latestSession();
    if (existing === undefined) return pending();
    if (existing && !['expired', 'abandoned'].includes(existing.status)) {
      if (legacy || !['pending', 'in_progress', 'in_review', 'approved'].includes(existing.status)) return pending();
      return jsonResponse({ status: existing.status, sessionId: existing.didit_session_id,
        verificationUrl: existing.didit_url, depositCents: resolvedDepositCents }, 200, origin);
    }
    if (['declined', 'in_review'].includes(b.id_verification_status)) return pending();
    // The cached PayPal email exception is only for initial delivery.
    if (legacy && !sameEmail && (existing || b.didit_session_id)) return pending();
    replacing = existing?.didit_session_id || '';
  } else {
    const ogUser = await verifyOilgateToken(req.headers.get('authorization'));
    if (!ogUser) {
      return jsonResponse({ error: 'Valid Oilgate ID session required.' }, 401, origin);
    }
    oilgateUserId = ogUser.id;
    guestEmail = ogUser.email;
    guestName = ogUser.fullName;
    guestPhone = ogUser.phone;
  }

  if (!guestEmail && !oilgateUserId && !(bookingRef && normalizeUsPhone(guestPhone))) return jsonResponse({ error: 'guestEmail or oilgateUserId is required' }, 400, origin);

  if (supabaseUrl && serviceRoleKey) {
    const pf: string[] = [];
    if (oilgateUserId) pf.push(`ogid_user_id=eq.${encodeURIComponent(oilgateUserId)}&id_verified=eq.true`);
    if (guestEmail) pf.push(`email=ilike.${encodeURIComponent(guestEmail)}&id_verified=eq.true`);
    for (const f of pf) {
      const pRes = await fetch(`${supabaseUrl}/rest/v1/guest_payment_profiles?${f}&limit=1`, { headers: dbHeaders });
      if (pRes.ok) {
        const profiles = await pRes.json().catch(() => []);
        if (Array.isArray(profiles) && profiles.length > 0) {
          if (bookingRef) {
            await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(bookingRef)}`, {
              method: 'PATCH', headers: dbHeaders,
              body: JSON.stringify({ id_verification_status: 'approved', door_code_eligible: true, updated_at: new Date().toISOString() })
            }).catch(() => {});
          }
          return legacy ? pending() : jsonResponse({ alreadyVerified: true, status: 'approved', depositCents: resolvedDepositCents, doorCodeEligible: true, verifiedAt: profiles[0].id_verified_at || null }, 200, origin);
        }
      }
    }
  }

  const diditApiKey = (Deno.env.get('DIDIT_API_KEY') || '').trim();
  const diditWorkflowId = (Deno.env.get('DIDIT_WORKFLOW_ID') || '').trim();
  const phoneE164 = normalizeUsPhone(guestPhone);

  if (!diditApiKey || !diditWorkflowId) {
    if (legacy) return pending();
    if (supabaseUrl && serviceRoleKey && guestEmail) {
      await fetch(`${supabaseUrl}/rest/v1/guest_id_verifications`, {
        method: 'POST', headers: dbHeaders,
        body: JSON.stringify({
          booking_ref: bookingRef || null, guest_email: guestEmail,
          guest_phone: phoneE164 || guestPhone || null, guest_name: guestName || null,
          oilgate_user_id: oilgateUserId || null, status: 'pending_setup',
          sms_status: phoneE164 ? 'queued_pending_didit_setup' : 'not_requested'
        })
      }).catch(() => {});
    }
    console.error('[didit-create-session] DIDIT_API_KEY or DIDIT_WORKFLOW_ID missing', { bookingRef });
    return jsonResponse({ configured: false, status: 'pending_setup', error: 'ID verification provider is not configured.', smsStatus: phoneE164 ? 'queued_pending_didit_setup' : 'not_requested' }, 503, origin);
  }

  const sb = { supabaseUrl, dbHeaders, fetchImpl: fetch };
  const key = 'op:didit:' + bookingRef;
  const lease = 'lease:didit:' + crypto.randomUUID();
  if (bookingRef) {
    // Like deposit locks, use the journal's payment_intent_id as the CAS token.
    const attempt = replacing ? await sha256Hex(replacing) : null;
    const summary = { lease_token: lease, attempt_hash: attempt };
    const claim = await tryClaimOp(sb, { key, state: REQUESTED, paymentIntentId: lease, summary });
    if (!claim.claimed) {
      const row = claim.row;
      if (!row || ![REQUESTED, RETRYABLE].includes(row.event_type)) return pending();
      // A newly expired session can be replaced immediately, but only once.
      const firstReplacement = attempt && row.payload_summary?.attempt_hash !== attempt;
      if (row.event_type === REQUESTED && !firstReplacement && !isStaleOp(row, Date.now(), CLAIM_TTL_MS)) return pending();
      // A delayed tab may have read the old session before another tab saved its successor.
      const current = await latestSession();
      if (current === undefined || (current?.didit_session_id || '') !== replacing ||
          (current && !['expired', 'abandoned'].includes(current.status))) return pending();
      const takeover = await transitionOp(sb, {
        key, fromStates: [row.event_type], toState: REQUESTED, paymentIntentId: lease, summary,
        receivedAt: new Date().toISOString(),
        extraFilters: { payment_intent_id: row.payment_intent_id ? 'eq.' + encodeURIComponent(row.payment_intent_id) : 'is.null' }
      });
      if (!takeover.ok) return pending();
    }
  }

  const cbUrl = returnUrl.includes('didit_return=')
    ? returnUrl
    : `${returnUrl}${returnUrl.includes('?') ? '&' : '?'}didit_return=1${bookingRef ? `&bookingRef=${encodeURIComponent(bookingRef)}` : ''}`;

  const diditPayload: Record<string, unknown> = {
    workflow_id: diditWorkflowId,
    vendor_data: oilgateUserId || bookingRef || guestEmail,
    callback: cbUrl,
    callback_method: 'both',
    language: 'en',
    metadata: { booking_ref: bookingRef || null, guest_email: guestEmail || null, oilgate_user_id: oilgateUserId || null }
  };
  if (guestEmail || phoneE164) {
    diditPayload.contact_details = {
      ...(guestEmail ? { email: guestEmail, send_notification_emails: true } : {}),
      ...(phoneE164 ? { phone: phoneE164 } : {})
    };
  }

  let diditData: Record<string, unknown> = {};
  try {
    const r = await fetch(DIDIT_SESSION_ENDPOINT, {
      method: 'POST',
      signal: AbortSignal.timeout(CLAIM_TTL_MS),
      headers: { 'x-api-key': diditApiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(diditPayload)
    });
    // A lost response leaves the lease in place until the two-minute timeout.
    diditData = r.ok ? await r.json().catch(err => {
      if (err instanceof SyntaxError) return {};
      throw err;
    }) : {};
    if (!diditData?.session_id || !diditData?.url) {
      if (bookingRef) await transitionOp(sb, {
        key, fromStates: [REQUESTED], toState: RETRYABLE,
        extraFilters: { payment_intent_id: 'eq.' + encodeURIComponent(lease) }
      });
      return legacy ? pending() : jsonResponse({ configured: true, error: 'Unable to start verification session right now.', status: 'pending' }, 502, origin);
    }
  } catch {
    console.error('[didit-create-session] Didit session request failed', { bookingRef });
    return legacy ? pending() : jsonResponse({ configured: true, error: 'Verification provider temporarily unreachable.', status: 'pending' }, 502, origin);
  }

  const sessionId = String(diditData.session_id);
  const verificationUrl = String(diditData.url);
  let smsResult = phoneE164 ? await sendVerificationSms(phoneE164, verificationUrl, resolvedDepositCents) : { sent: false, status: 'not_requested' };
  const emailResult = await sendVerificationEmail(guestEmail, guestName, verificationUrl, bookingRef, resolvedDepositCents);
  const nowIso = new Date().toISOString();

  let insertedId: string | null = null;
  if (supabaseUrl && serviceRoleKey) {
    const insRes = await fetch(`${supabaseUrl}/rest/v1/guest_id_verifications`, {
      method: 'POST', headers: dbHeaders,
      body: JSON.stringify({
        booking_ref: bookingRef || null, guest_email: guestEmail || 'unknown@oilgaterealty.com',
        guest_phone: phoneE164 || guestPhone || null, guest_name: guestName || null,
        oilgate_user_id: oilgateUserId || null, didit_session_id: sessionId, didit_url: verificationUrl,
        status: 'pending', notification_sent_at: emailResult.sent ? nowIso : null,
        sms_sent_at: smsResult.sent ? nowIso : null, sms_status: smsResult.status,
        sms_provider: smsResult.sent ? smsResult.status.replace(/^sent_/, '') : (phoneE164 ? 'google_voice_cloud' : null),
        updated_at: nowIso
      })
    }).catch(() => null);
    if (insRes && insRes.ok) {
      const rows = await insRes.json().catch(() => []);
      if (Array.isArray(rows) && rows[0]?.id) insertedId = String(rows[0].id);
    }

    if (bookingRef && insRes?.ok) {
      await fetch(`${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(bookingRef)}`, {
        method: 'PATCH', headers: dbHeaders,
        body: JSON.stringify({ didit_session_id: sessionId, id_verification_status: 'pending', updated_at: nowIso })
      }).catch(() => {});
    }
  }

  if (phoneE164 && !smsResult.sent && smsResult.status === 'queued') {
    const dispatchRes = await dispatchCloudGoogleVoiceWorker(bookingRef, sessionId);
    if (dispatchRes.dispatched) {
      smsResult = { sent: false, status: 'dispatched' };
      if (supabaseUrl && serviceRoleKey && insertedId) {
        await fetch(`${supabaseUrl}/rest/v1/guest_id_verifications?id=eq.${encodeURIComponent(insertedId)}&sms_sent_at=is.null`, {
          method: 'PATCH', headers: dbHeaders,
          body: JSON.stringify({ sms_status: 'dispatched', sms_provider: 'google_voice_cloud', updated_at: new Date().toISOString() })
        }).catch(() => {});
      }
    }
  }

  return legacy ? pending() : jsonResponse({
    configured: true, alreadyVerified: false, sessionId, verificationUrl, status: 'pending', depositCents: resolvedDepositCents,
    emailSent: emailResult.sent, smsSent: smsResult.sent, smsStatus: smsResult.status,
    smsProvider: smsResult.sent ? smsResult.status.replace(/^sent_/, '') : (phoneE164 ? 'google_voice_cloud' : null)
  }, 200, origin);
});
