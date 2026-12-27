// Supabase Edge Function: didit-webhook
// Verifies Didit v3 HMAC-SHA256 webhook signature (X-Signature-V2 canonical JSON
// with X-Signature raw fallback + -Previous secret rotation support + 300s timestamp guard),
// enforces monotonic status transitions (never downgrading approved verifications),
// propagates PostgREST write failures as HTTP 500 for Didit retry delivery, and
// updates public.guest_id_verifications, public.guest_payment_profiles, and public.ovr_bookings.

export type DiditWebhookDeps = {
  env?: (key: string) => string | undefined;
  fetchFn?: typeof fetch;
  nowMs?: () => number;
};

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function shortenFloats(data: unknown): unknown {
  if (Array.isArray(data)) return data.map(shortenFloats);
  if (data !== null && typeof data === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) out[k] = shortenFloats(v);
    return out;
  }
  if (typeof data === 'number' && !Number.isInteger(data) && data % 1 === 0) return Math.trunc(data);
  return data;
}

function sortKeys(obj: unknown): unknown {
  if (Array.isArray(obj)) return obj.map(sortKeys);
  if (obj !== null && typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(rec).sort()) sorted[k] = sortKeys(rec[k]);
    return sorted;
  }
  return obj;
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function mapDiditStatus(rawStatus: string): string {
  const norm = String(rawStatus || '').trim().toLowerCase();
  if (norm === 'approved') return 'approved';
  if (norm === 'declined') return 'declined';
  if (norm === 'in review' || norm === 'in_review') return 'in_review';
  if (norm === 'in progress' || norm === 'in_progress') return 'in_progress';
  if (norm === 'expired' || norm === 'kyc expired') return 'expired';
  if (norm === 'abandoned') return 'abandoned';
  return 'pending';
}

function extractVerifiedFullName(payload: Record<string, unknown>): string | null {
  const decision = (payload.decision || {}) as Record<string, unknown>;
  const idArr = Array.isArray(decision.id_verifications) ? decision.id_verifications : [];
  const first = (idArr[0] || decision.id_verification || null) as Record<string, unknown> | null;
  if (!first) return null;
  if (typeof first.full_name === 'string' && first.full_name.trim()) return first.full_name.trim();
  const full = [first.first_name, first.last_name].filter((s) => typeof s === 'string' && s.trim()).join(' ').trim();
  return full || null;
}

async function assertDbOk(res: Response, step: string): Promise<void> {
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`[didit-webhook] ${step} failed with HTTP ${res.status}: ${detail.slice(0, 200)}`);
  }
}

export async function handleDiditWebhook(req: Request, deps: DiditWebhookDeps = {}): Promise<Response> {
  const getEnv = deps.env || ((key: string) => (typeof Deno !== 'undefined' ? Deno.env.get(key) : undefined));
  const fetchFn = deps.fetchFn || fetch;
  const nowMs = deps.nowMs || (() => Date.now());

  if (req.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: { 'Content-Type': 'application/json' } });
  }

  const webhookSecret = (getEnv('DIDIT_WEBHOOK_SECRET') || '').trim();
  if (!webhookSecret) {
    return new Response(JSON.stringify({ error: 'DIDIT_WEBHOOK_SECRET not configured' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
  }

  const rawBody = await req.text();
  const tsHeader = (req.headers.get('x-timestamp') || '').trim();
  const tsNum = Number(tsHeader);
  if (!tsHeader || !Number.isFinite(tsNum) || Math.abs(Math.floor(nowMs() / 1000) - tsNum) > 300) {
    return new Response(JSON.stringify({ error: 'Missing or stale X-Timestamp' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
  }

  let payload: Record<string, unknown>;
  try { payload = JSON.parse(rawBody); } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON payload' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }

  const v2Sigs = [req.headers.get('x-signature-v2'), req.headers.get('x-signature-v2-previous')]
    .filter((v): v is string => Boolean(v && v.trim())).map((v) => v.trim().toLowerCase());
  const rawSigs = [req.headers.get('x-signature'), req.headers.get('x-signature-previous')]
    .filter((v): v is string => Boolean(v && v.trim())).map((v) => v.trim().toLowerCase());

  let verified = false;
  if (v2Sigs.length > 0) {
    const canonical = JSON.stringify(sortKeys(shortenFloats(payload)));
    const expectedV2 = await hmacSha256Hex(webhookSecret, canonical);
    if (v2Sigs.some((sig) => timingSafeEqualHex(sig, expectedV2))) verified = true;
  }
  if (!verified && rawSigs.length > 0) {
    const expectedRaw = await hmacSha256Hex(webhookSecret, rawBody);
    if (rawSigs.some((sig) => timingSafeEqualHex(sig, expectedRaw))) verified = true;
  }

  if (!verified) {
    return new Response(JSON.stringify({ error: 'Invalid webhook signature' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
  }

  const webhookType = String(payload.webhook_type || '').trim();
  const sessionId = String(payload.session_id || '').trim();
  const eventId = String(payload.event_id || '').trim();
  const mappedStatus = mapDiditStatus(String(payload.status || ''));
  const isApproved = mappedStatus === 'approved';
  const verifiedFullName = isApproved ? extractVerifiedFullName(payload) : null;
  const nowIso = new Date(nowMs()).toISOString();

  if (!sessionId || (webhookType !== 'status.updated' && webhookType !== 'data.updated')) {
    return new Response(JSON.stringify({ ok: true, ignored: true, webhookType }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  const supabaseUrl = getEnv('SUPABASE_URL') || '';
  const serviceRoleKey = getEnv('SUPABASE_SERVICE_ROLE_KEY') || '';
  if (!supabaseUrl || !serviceRoleKey) {
    return new Response(JSON.stringify({ error: 'Supabase service credentials missing' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }

  const dbHeaders: Record<string, string> = {
    'apikey': serviceRoleKey,
    'Authorization': `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    'Prefer': 'return=representation'
  };

  try {
    // Monotonic guard: check current status on guest_id_verifications before patching.
    const existingVerifRes = await fetchFn(
      `${supabaseUrl}/rest/v1/guest_id_verifications?didit_session_id=eq.${encodeURIComponent(sessionId)}&select=id,status,booking_ref,oilgate_user_id,guest_email,door_code_eligible&limit=1`,
      { headers: dbHeaders }
    );
    await assertDbOk(existingVerifRes, 'select_guest_id_verifications');
    const existingVerifRows = await existingVerifRes.json().catch(() => []);
    const existingVerif = Array.isArray(existingVerifRows) && existingVerifRows.length > 0 ? existingVerifRows[0] as Record<string, unknown> : null;

    if (existingVerif && String(existingVerif.status || '').toLowerCase() === 'approved' && !isApproved) {
      return new Response(JSON.stringify({ ok: true, sessionId, status: 'approved', doorCodeEligible: true, skippedDowngrade: true }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }

    const updateBody: Record<string, unknown> = {
      status: mappedStatus,
      door_code_eligible: isApproved,
      last_webhook_event_id: eventId || null,
      updated_at: nowIso
    };
    if (isApproved) {
      updateBody.verified_at = nowIso;
      if (verifiedFullName) updateBody.verified_full_name = verifiedFullName;
    }

    const vRes = await fetchFn(`${supabaseUrl}/rest/v1/guest_id_verifications?didit_session_id=eq.${encodeURIComponent(sessionId)}`, {
      method: 'PATCH', headers: dbHeaders, body: JSON.stringify(updateBody)
    });
    await assertDbOk(vRes, 'patch_guest_id_verifications');
    const updatedRows = await vRes.json().catch(() => []);
    const row = (Array.isArray(updatedRows) && updatedRows.length > 0 ? updatedRows[0] : existingVerif) as Record<string, unknown> | null;

    const meta = (payload.metadata || {}) as Record<string, unknown>;
    const bookingRef = String(row?.booking_ref || meta.booking_ref || '').trim();
    const oilgateUserId = String(row?.oilgate_user_id || meta.oilgate_user_id || '').trim();
    const guestEmail = String(row?.guest_email || meta.guest_email || '').trim().toLowerCase();

    if (isApproved) {
      const profilePatch = JSON.stringify({ id_verified: true, id_verified_at: nowIso, didit_last_session_id: sessionId, updated_at: nowIso });
      if (oilgateUserId) {
        const pUserRes = await fetchFn(`${supabaseUrl}/rest/v1/guest_payment_profiles?ogid_user_id=eq.${encodeURIComponent(oilgateUserId)}`, {
          method: 'PATCH', headers: dbHeaders, body: profilePatch
        });
        await assertDbOk(pUserRes, 'patch_guest_payment_profiles_by_user');
      }
      if (guestEmail) {
        const pEmailRes = await fetchFn(`${supabaseUrl}/rest/v1/guest_payment_profiles?email=ilike.${encodeURIComponent(guestEmail)}`, {
          method: 'PATCH', headers: dbHeaders, body: profilePatch
        });
        await assertDbOk(pEmailRes, 'patch_guest_payment_profiles_by_email');
      }
    }

    if (bookingRef) {
      // Monotonic guard: check current status on ovr_bookings before patching.
      const existingBookingRes = await fetchFn(
        `${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(bookingRef)}&select=id_verification_status,id_verified,door_code_eligible&limit=1`,
        { headers: dbHeaders }
      );
      await assertDbOk(existingBookingRes, 'select_ovr_bookings');
      const existingBookingRows = await existingBookingRes.json().catch(() => []);
      const existingBooking = Array.isArray(existingBookingRows) && existingBookingRows.length > 0 ? existingBookingRows[0] as Record<string, unknown> : null;
      const bookingAlreadyApproved = Boolean(
        existingBooking && (
          String(existingBooking.id_verification_status || '').toLowerCase() === 'approved'
          || existingBooking.id_verified === true
        )
      );

      if (bookingAlreadyApproved && !isApproved) {
        return new Response(JSON.stringify({ ok: true, sessionId, status: 'approved', doorCodeEligible: true, skippedDowngrade: true }), {
          status: 200, headers: { 'Content-Type': 'application/json' }
        });
      }

      const bPatchRes = await fetchFn(`${supabaseUrl}/rest/v1/ovr_bookings?booking_ref=eq.${encodeURIComponent(bookingRef)}`, {
        method: 'PATCH', headers: dbHeaders,
        body: JSON.stringify({ id_verification_status: mappedStatus, ...(isApproved ? { id_verified: true } : {}), door_code_eligible: isApproved, didit_session_id: sessionId, updated_at: nowIso })
      });
      await assertDbOk(bPatchRes, 'patch_ovr_bookings');
    }

    return new Response(JSON.stringify({ ok: true, sessionId, status: mappedStatus, doorCodeEligible: isApproved }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    });
  } catch (err) {
    console.error('[didit-webhook] Database update failed', { sessionId, err: err instanceof Error ? err.message : String(err) });
    return new Response(JSON.stringify({ error: 'Database update failed' }), {
      status: 500, headers: { 'Content-Type': 'application/json' }
    });
  }
}

if (typeof Deno !== 'undefined' && typeof Deno.serve === 'function') {
  Deno.serve((req: Request) => handleDiditWebhook(req));
}
