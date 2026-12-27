// Supabase Edge Function: didit-create-session
// Creates or resumes a Didit v3 Photo ID + Selfie verification session post-payment,
// skips repeat verified Oilgate ID guests, triggers SMS + Email notifications cleanly,
// and supports GET status checks for ?didit_return=1 polling.
// Hardened: requires Oilgate ID JWT or signed booking confirmation token on GET & POST,
// and enforces payment_status === 'paid' before creating a session or patching booking status.

import { verifyConfirmationToken } from '../_shared/confirmation-token.ts';

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173', 'http://localhost:4173',
  'http://127.0.0.1:3000', 'http://localhost:3000'
]);
const DIDIT_SESSION_ENDPOINT = 'https://verification.didit.me/v3/session/';
const OGID_SUPABASE_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';
const OGID_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFhcGJjanZjc2xhYmxvbmZwdXlkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxNTAyNDIsImV4cCI6MjExMTcyNjI0Mn0.JStGdcXfiqTfa0hmxblTsRut-oS5k_9g8gCl8SxKAYc';

export type DiditCreateDeps = {
  env?: (key: string) => string | undefined;
  fetchFn?: typeof fetch;
};

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, X-Booking-Token',
    'Vary': 'Origin'
  };
}

function jsonResponse(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
  });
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

async function verifyOilgateUser(
  authHeader: string | null,
  fetchFn: typeof fetch
): Promise<{ id: string; email: string } | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const res = await fetchFn(`${OGID_SUPABASE_URL}/auth/v1/user`, {
      headers: { 'Authorization': `Bearer ${token}`, 'apikey': OGID_ANON_KEY }
    });
    if (!res.ok) return null;
    const u = await res.json().catch(() => null);
    if (!u?.id || !u?.email) return null;
    return {
      id: String(u.id),
      email: String(u.email).trim().toLowerCase()
    };
  } catch {
    return null;
  }
}

async function sendVerificationSms(
  phoneE164: string,
  diditUrl: string,
  depositCents: number | null | undefined,
  getEnv: (key: string) => string | undefined,
  fetchFn: typeof fetch
) {
  const depositPhrase = formatDepositAmountText(depositCents);
  const msg = `Oilgate Vacation Rentals \u2014 Action required: Complete your 30-second photo ID check now to activate your smart-lock door code: ${diditUrl} | Check-in is 3:00 PM (door code activates at 2:45 PM on check-in day once verified), check-out 11:00 AM. Free parking & Wi-Fi included; your ${depositPhrase} releases after checkout inspection.`;

  const twSid = getEnv('TWILIO_ACCOUNT_SID') || '';
  const twTok = getEnv('TWILIO_AUTH_TOKEN') || '';
  const twFrom = getEnv('TWILIO_FROM_NUMBER') || '';
  if (twSid && twTok && twFrom) {
    try {
      const form = new URLSearchParams({ To: phoneE164, From: twFrom, Body: msg });
      const r = await fetchFn(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twSid)}/Messages.json`, {
        method: 'POST',
        headers: { 'Authorization': `Basic ${btoa(`${twSid}:${twTok}`)}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString()
      });
      return r.ok ? { sent: true, status: 'sent_twilio' } : { sent: false, status: `failed_twilio_${r.status}` };
    } catch { return { sent: false, status: 'failed_twilio_network' }; }
  }

  const opKey = getEnv('OPENPHONE_API_KEY') || getEnv('QUO_API_KEY') || '';
  const opFrom = getEnv('OPENPHONE_FROM_NUMBER') || getEnv('QUO_FROM_NUMBER') || '';
  if (opKey && opFrom) {
    try {
      const r = await fetchFn('https://api.openphone.com/v1/messages', {
        method: 'POST',
        headers: { 'Authorization': opKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: msg, from: opFrom, to: [phoneE164] })
      });
      return r.ok ? { sent: true, status: 'sent_openphone' } : { sent: false, status: `failed_openphone_${r.status}` };
    } catch { return { sent: false, status: 'failed_openphone_network' }; }
  }

  const tlxKey = getEnv('TELNYX_API_KEY') || '';
  const tlxFrom = getEnv('TELNYX_FROM_NUMBER') || '';
  if (tlxKey && tlxFrom) {
    try {
      const r = await fetchFn('https://api.telnyx.com/v2/messages', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${tlxKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: tlxFrom, to: phoneE164, text: msg })
      });
      return r.ok ? { sent: true, status: 'sent_telnyx' } : { sent: false, status: `failed_telnyx_${r.status}` };
    } catch { return { sent: false, status: 'failed_telnyx_network' }; }
  }

  const tbKey = getEnv('TEXTBELT_API_KEY') || '';
  if (tbKey) {
    try {
      const r = await fetchFn('https://textbelt.com/text', {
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

async function dispatchCloudGoogleVoiceWorker(
  bookingRef: string,
  sessionId: string,
  getEnv: (key: string) => string | undefined,
  fetchFn: typeof fetch
) {
  const pat = (getEnv('GVOICE_DISPATCH_PAT') || '').trim();
  const repo = (getEnv('GVOICE_DISPATCH_REPO') || 'oilgaterealty/oilgate-realty-os').trim();
  if (!pat || !repo) return { dispatched: false, status: 'queued' };
  try {
    const r = await fetchFn(`https://api.github.com/repos/${repo}/dispatches`, {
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

async function sendVerificationEmail(
  guestEmail: string,
  guestName: string,
  diditUrl: string,
  bookingRef: string,
  depositCents: number | null | undefined,
  getEnv: (key: string) => string | undefined,
  fetchFn: typeof fetch
) {
  const resendKey = getEnv('RESEND_API_KEY') || '';
  const fromEmail = getEnv('OVR_FROM_EMAIL') || 'Oilgate Vacation Rentals <vacationrentals@oilgaterealty.com>';
  if (resendKey && guestEmail) {
    try {
      const r = await fetchFn('https://api.resend.com/emails', {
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
      const errBody = await r.text().catch(() => '');
      console.error('[didit-create-session] Resend failed', { status: r.status, guestEmail, bookingRef, err: errBody.slice(0, 200) });
      return { sent: false, provider: 'resend', error: 'resend_http_' + r.status };
    } catch (err) {
      console.error('[didit-create-session] Resend exception', { guestEmail, bookingRef, err: err instanceof Error ? err.message : String(err) });
      return { sent: false, provider: 'resend', error: 'resend_exception' };
    }
  }
  console.warn('[didit-create-session] Resend not configured or missing email', { hasKey: Boolean(resendKey), hasEmail: Boolean(guestEmail), bookingRef });
  return { sent: false, provider: 'unconfigured' };
}

export async function handleDiditCreateSession(req: Request, deps: DiditCreateDeps = {}): Promise<Response> {
  const getEnv = deps.env || ((key: string) => (typeof Deno !== 'undefined' ? Deno.env.get(key) : undefined));
  const fetchFn = deps.fetchFn || fetch;
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });

  const supabaseUrl = getEnv('SUPABASE_URL') || '';
  const serviceRoleKey = getEnv('SUPABASE_SERVICE_ROLE_KEY') || '';
  const confirmationTokenSecret = getEnv('OVR_CONFIRMATION_TOKEN_SECRET') || serviceRoleKey || '';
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
    const rawBookingToken = (
      req.headers.get('x-booking-token')
      || url.searchParams.get('token')
      || url.searchParams.get('confirmationToken')
      || ''
    ).trim();

    const authUser = await verifyOilgateUser(req.headers.get('authorization'), fetchFn);
    const tokenCheck = rawBookingToken
      ? await verifyConfirmationToken(rawBookingToken, null, confirmationTokenSecret)
      : { valid: false };
    const tokenBookingRef = tokenCheck.valid && tokenCheck.bookingRef ? tokenCheck.bookingRef : null;

    if (!authUser && !tokenBookingRef) {
      return jsonResponse({ error: 'Authentication required.' }, 401, origin);
    }
    if (tokenBookingRef && bookingRef && bookingRef !== tokenBookingRef) {
      return jsonResponse({ error: 'Confirmation token does not match bookingRef.' }, 403, origin);
    }
    if (!authUser && email) {
      return jsonResponse({ error: 'Email lookup requires Oilgate ID authentication.' }, 403, origin);
    }
    if (authUser && !tokenBookingRef && email && email !== authUser.email) {
      return jsonResponse({ error: 'Forbidden: email does not match authenticated user.' }, 403, origin);
    }

    if (!supabaseUrl || !serviceRoleKey) return jsonResponse({ status: 'pending_setup', configured: false }, 200, origin);

    const effectiveBookingRef = tokenBookingRef || bookingRef;

    const userOwnsRecord = (ownerId: unknown, ownerEmail: unknown): boolean => {
      if (tokenBookingRef) return true;
      if (!authUser) return false;
      const cleanId = String(ownerId || '').trim();
      const cleanEmail = String(ownerEmail || '').trim().toLowerCase();
      return (Boolean(cleanId) && cleanId === authUser.id) || (Boolean(cleanEmail) && cleanEmail === authUser.email);
    };

    const fetchBookingSummary = async (ref: string) => {
      const cleanRef = String(ref || '').trim();
      if (!cleanRef) return null;
      try {
        const bRes = await fetchFn(
          `${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(cleanRef)}&select=booking_ref,oilgate_user_id,guest_email,property_id,checkout_mode,arrival,departure,nights,guests,guest_name,total_cents,deposit_cents,deposit_amount_cents,deposit_status,payment_status,lodgify_booking_id,lodgify_reservation_id,id_verification_status,door_code_eligible&limit=1`,
          { headers: dbHeaders }
        );
        if (!bRes.ok) return null;
        const rows = await bRes.json().catch(() => []);
        const b = Array.isArray(rows) && rows[0] ? rows[0] : null;
        if (!b) return null;
        if (!userOwnsRecord(b.oilgate_user_id, b.guest_email)) return null;
        const depCents = Number(b.deposit_cents ?? b.deposit_amount_cents ?? 0);
        return {
          bookingRef: b.booking_ref || cleanRef,
          propertyId: b.property_id || null,
          checkoutMode: b.checkout_mode || null,
          arrival: b.arrival || null,
          departure: b.departure || null,
          nights: Number.isFinite(Number(b.nights)) ? Number(b.nights) : null,
          guests: Number.isFinite(Number(b.guests)) ? Number(b.guests) : null,
          guestName: b.guest_name || null,
          totalCents: Number.isFinite(Number(b.total_cents)) ? Number(b.total_cents) : null,
          depositCents: Number.isFinite(depCents) ? depCents : 0,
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
    if (tokenBookingRef) {
      if (sessionId) filters.push(`didit_session_id=eq.${encodeURIComponent(sessionId)}&booking_ref=eq.${encodeURIComponent(tokenBookingRef)}`);
      filters.push(`booking_ref=eq.${encodeURIComponent(tokenBookingRef)}`);
    } else {
      if (sessionId) filters.push(`didit_session_id=eq.${encodeURIComponent(sessionId)}`);
      if (effectiveBookingRef) filters.push(`booking_ref=eq.${encodeURIComponent(effectiveBookingRef)}`);
      if (email) filters.push(`guest_email=ilike.${encodeURIComponent(email)}`);
    }

    for (const filter of filters) {
      const r = await fetchFn(`${supabaseUrl}/rest/v1/guest_id_verifications?${filter}&order=created_at.desc&limit=1`, { headers: dbHeaders });
      if (r.ok) {
        const rows = await r.json().catch(() => []);
        if (Array.isArray(rows) && rows.length > 0) {
          const row = rows[0];
          if (!userOwnsRecord(row.oilgate_user_id, row.guest_email)) {
            return jsonResponse({ error: 'Forbidden' }, 403, origin);
          }
          const booking = await fetchBookingSummary(effectiveBookingRef || row.booking_ref || '');
          const isApproved = row.status === 'approved' || Boolean(row.door_code_eligible || booking?.doorCodeEligible || booking?.idVerificationStatus === 'approved');
          return jsonResponse({
            found: true, status: isApproved ? 'approved' : row.status, sessionId: row.didit_session_id,
            verificationUrl: row.didit_url,
            doorCodeEligible: isApproved,
            verifiedAt: row.verified_at, smsStatus: row.sms_status,
            ...(booking ? { booking } : {})
          }, 200, origin);
        }
      }
    }
    if (effectiveBookingRef) {
      const booking = await fetchBookingSummary(effectiveBookingRef);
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
    if (authUser && email) {
      const pRes = await fetchFn(`${supabaseUrl}/rest/v1/guest_payment_profiles?email=ilike.${encodeURIComponent(email)}&id_verified=eq.true&limit=1`, { headers: dbHeaders });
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

  const rawBookingRef = String(body.bookingRef || body.booking_ref || '').trim();
  const guestName = String(body.guestName || body.guest_name || '').trim();
  const guestEmailInput = String(body.guestEmail || body.guest_email || '').trim().toLowerCase();
  const guestPhone = String(body.guestPhone || body.guest_phone || '').trim();
  const requestedOilgateUserId = String(body.oilgateUserId || body.oilgate_user_id || '').trim();
  const returnUrl = String(body.returnUrl || body.return_url || 'https://vacationrentals.oilgaterealty.com/direct/checkout.html?didit_return=1').trim();
  const rawBookingToken = String(
    req.headers.get('x-booking-token') || body.confirmationToken || body.bookingToken || ''
  ).trim();

  const authUser = await verifyOilgateUser(req.headers.get('authorization'), fetchFn);
  const tokenCheck = rawBookingToken
    ? await verifyConfirmationToken(rawBookingToken, null, confirmationTokenSecret)
    : { valid: false };
  const tokenBookingRef = tokenCheck.valid && tokenCheck.bookingRef ? tokenCheck.bookingRef : null;

  if (!authUser && !tokenBookingRef) {
    return jsonResponse({ error: 'Authentication required.' }, 401, origin);
  }
  if (tokenBookingRef && rawBookingRef && rawBookingRef !== tokenBookingRef) {
    return jsonResponse({ error: 'Confirmation token does not match bookingRef.' }, 403, origin);
  }
  if (authUser && requestedOilgateUserId && requestedOilgateUserId !== authUser.id) {
    return jsonResponse({ error: 'Authenticated user does not match oilgateUserId.' }, 403, origin);
  }

  const bookingRef = tokenBookingRef || rawBookingRef;
  if (!bookingRef) {
    return jsonResponse({ error: 'bookingRef is required.' }, 400, origin);
  }

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ configured: false, status: 'pending_setup', error: 'Database configuration unavailable.' }, 503, origin);
  }

  // Verify booking exists, belongs to caller, and payment_status === 'paid' BEFORE any bypass or Didit session creation.
  const bRes = await fetchFn(
    `${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(bookingRef)}&select=deposit_cents,deposit_amount_cents,booking_ref,payment_status,oilgate_user_id,guest_email&limit=1`,
    { headers: dbHeaders }
  );
  if (!bRes.ok) {
    return jsonResponse({ error: 'Unable to verify booking payment status.' }, 502, origin);
  }
  const bRows = await bRes.json().catch(() => []);
  const bookingRow = Array.isArray(bRows) && bRows[0] ? bRows[0] as Record<string, unknown> : null;
  if (!bookingRow) {
    return jsonResponse({ error: 'Booking not found.' }, 403, origin);
  }
  if (!tokenBookingRef && authUser) {
    const bOwnerId = String(bookingRow.oilgate_user_id || '').trim();
    const bEmail = String(bookingRow.guest_email || '').trim().toLowerCase();
    const ownsBooking = (Boolean(bOwnerId) && bOwnerId === authUser.id) || (Boolean(bEmail) && bEmail === authUser.email);
    if (!ownsBooking) {
      return jsonResponse({ error: 'Forbidden: booking does not belong to authenticated user.' }, 403, origin);
    }
  }
  if (String(bookingRow.payment_status || '').toLowerCase() !== 'paid') {
    return jsonResponse({ error: 'Booking payment must be completed before ID verification.' }, 403, origin);
  }

  const oilgateUserId = authUser?.id || String(bookingRow.oilgate_user_id || '').trim();
  const guestEmail = guestEmailInput || authUser?.email || String(bookingRow.guest_email || '').trim().toLowerCase();

  if (!guestEmail && !oilgateUserId) return jsonResponse({ error: 'guestEmail or oilgateUserId is required' }, 400, origin);

  const pf: string[] = [];
  if (oilgateUserId) pf.push(`ogid_user_id=eq.${encodeURIComponent(oilgateUserId)}&id_verified=eq.true`);
  if (guestEmail) pf.push(`email=ilike.${encodeURIComponent(guestEmail)}&id_verified=eq.true`);
  for (const f of pf) {
    const pRes = await fetchFn(`${supabaseUrl}/rest/v1/guest_payment_profiles?${f}&limit=1`, { headers: dbHeaders });
    if (pRes.ok) {
      const profiles = await pRes.json().catch(() => []);
      if (Array.isArray(profiles) && profiles.length > 0) {
        await fetchFn(`${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(bookingRef)}`, {
          method: 'PATCH', headers: dbHeaders,
          body: JSON.stringify({ id_verification_status: 'approved', door_code_eligible: true, updated_at: new Date().toISOString() })
        }).catch(() => {});
        return jsonResponse({
          alreadyVerified: true,
          already_verified: true,
          status: 'approved',
          doorCodeEligible: true,
          verifiedAt: profiles[0].id_verified_at || null
        }, 200, origin);
      }
    }
  }

  const diditApiKey = (getEnv('DIDIT_API_KEY') || '').trim();
  const diditWorkflowId = (getEnv('DIDIT_WORKFLOW_ID') || '').trim();
  const phoneE164 = normalizeUsPhone(guestPhone);

  if (!diditApiKey || !diditWorkflowId) {
    if (guestEmail) {
      await fetchFn(`${supabaseUrl}/rest/v1/guest_id_verifications`, {
        method: 'POST', headers: dbHeaders,
        body: JSON.stringify({
          booking_ref: bookingRef, guest_email: guestEmail,
          guest_phone: phoneE164 || guestPhone || null, guest_name: guestName || null,
          oilgate_user_id: oilgateUserId || null, status: 'pending_setup',
          sms_status: phoneE164 ? 'queued_pending_didit_setup' : 'not_requested'
        })
      }).catch(() => {});
    }
    console.error('[didit-create-session] DIDIT_API_KEY or DIDIT_WORKFLOW_ID missing', { bookingRef });
    return jsonResponse({ configured: false, status: 'pending_setup', error: 'ID verification provider is not configured.', smsStatus: phoneE164 ? 'queued_pending_didit_setup' : 'not_requested' }, 503, origin);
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
    metadata: { booking_ref: bookingRef, guest_email: guestEmail || null, oilgate_user_id: oilgateUserId || null }
  };
  if (guestEmail || phoneE164) {
    diditPayload.contact_details = {
      ...(guestEmail ? { email: guestEmail, send_notification_emails: true } : {}),
      ...(phoneE164 ? { phone: phoneE164 } : {})
    };
  }

  let diditData: Record<string, unknown> = {};
  try {
    const r = await fetchFn(DIDIT_SESSION_ENDPOINT, {
      method: 'POST',
      headers: { 'x-api-key': diditApiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(diditPayload)
    });
    diditData = await r.json().catch(() => ({}));
    if (!r.ok || !diditData.session_id || !diditData.url) {
      return jsonResponse({ configured: true, error: 'Unable to start verification session right now.', status: 'pending' }, 502, origin);
    }
  } catch (err) {
    console.error('[didit-create-session] Didit session request failed', { bookingRef, err: err instanceof Error ? err.message : String(err) });
    return jsonResponse({ configured: true, error: 'Verification provider temporarily unreachable.', status: 'pending' }, 502, origin);
  }

  const sessionId = String(diditData.session_id);
  const verificationUrl = String(diditData.url);
  let resolvedDepositCents: number | null = Number(body.depositCents ?? body.depositAmountCents ?? 0) || null;
  const bDep = Number(bookingRow.deposit_cents ?? bookingRow.deposit_amount_cents ?? 0);
  if (Number.isFinite(bDep) && bDep > 0) resolvedDepositCents = bDep;

  let smsResult = phoneE164 ? await sendVerificationSms(phoneE164, verificationUrl, resolvedDepositCents, getEnv, fetchFn) : { sent: false, status: 'not_requested' };
  const emailResult = await sendVerificationEmail(guestEmail, guestName, verificationUrl, bookingRef, resolvedDepositCents, getEnv, fetchFn);
  const nowIso = new Date().toISOString();

  let insertedId: string | null = null;
  const insRes = await fetchFn(`${supabaseUrl}/rest/v1/guest_id_verifications`, {
    method: 'POST', headers: dbHeaders,
    body: JSON.stringify({
      booking_ref: bookingRef, guest_email: guestEmail || 'unknown@oilgaterealty.com',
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

  await fetchFn(`${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(bookingRef)}`, {
    method: 'PATCH', headers: dbHeaders,
    body: JSON.stringify({ didit_session_id: sessionId, id_verification_status: 'pending', updated_at: nowIso })
  }).catch(() => {});

  if (phoneE164 && !smsResult.sent && smsResult.status === 'queued') {
    const dispatchRes = await dispatchCloudGoogleVoiceWorker(bookingRef, sessionId, getEnv, fetchFn);
    if (dispatchRes.dispatched) {
      smsResult = { sent: false, status: 'dispatched' };
      if (insertedId) {
        await fetchFn(`${supabaseUrl}/rest/v1/guest_id_verifications?id=eq.${encodeURIComponent(insertedId)}&sms_sent_at=is.null`, {
          method: 'PATCH', headers: dbHeaders,
          body: JSON.stringify({ sms_status: 'dispatched', sms_provider: 'google_voice_cloud', updated_at: new Date().toISOString() })
        }).catch(() => {});
      }
    }
  }

  return jsonResponse({
    configured: true, alreadyVerified: false, sessionId, verificationUrl, didit_url: verificationUrl, status: 'pending',
    emailSent: emailResult.sent, smsSent: smsResult.sent, smsStatus: smsResult.status,
    smsProvider: smsResult.sent ? smsResult.status.replace(/^sent_/, '') : (phoneE164 ? 'google_voice_cloud' : null)
  }, 200, origin);
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handleDiditCreateSession(req));
}
