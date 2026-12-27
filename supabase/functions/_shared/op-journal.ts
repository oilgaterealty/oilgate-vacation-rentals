// Atomic operation journal backed by existing public.ovr_payment_events table.
// Zero database changes required:
//   - stripe_event_id UNIQUE text holds deterministic operation key (e.g. "op:lodgify:<booking_ref>")
//   - event_type text holds the state machine phase (for CAS filtered PATCH transitions)
//   - payment_intent_id / charge_id / refund_id hold safe grouping/lookup IDs
//   - payload_summary jsonb holds allowlisted non-PII state fields only

import { safeLog } from './safe-error.ts';

export interface SupabaseCtx {
  supabaseUrl: string;
  dbHeaders: Record<string, string>;
  fetchImpl: typeof fetch;
}

export interface OpJournalRow {
  id?: string;
  stripe_event_id: string;
  event_type: string;
  payment_intent_id?: string | null;
  charge_id?: string | null;
  refund_id?: string | null;
  payload_summary?: Record<string, unknown> | null;
  received_at?: string | null;
}

const ALLOWED_SUMMARY_KEYS = new Set([
  'state',
  'provider',
  'booking_ref',
  'deposit_ref',
  'deposit_id',
  'booking_id',
  'order_id',
  'capture_id',
  'payment_intent_id',
  'refund_id',
  'lodgify_booking_id',
  'lodgify_sync_status',
  'claim_key',
  'idempotency_key',
  'seq',
  'action',
  'reason_code',
  'error_code',
  'checkout_mode',
  'property_id',
  'arrival',
  'departure',
  'nights',
  'guests',
  'channel_source',
  'lodgify_reservation_id',
  'currency',
  'nightly_rate_cents',
  'lodging_subtotal_cents',
  'cleaning_fee_cents',
  'estimated_tax_cents',
  'deposit_amount_cents',
  'total_cents',
  'requested_cents',
  'settled_cents',
  'pending_cents',
  'reserved_cents',
  'points_redeemed',
  'points_discount_cents',
  'oilgate_user_id',
  'balance_done',
  'ledger_id',
  'attempt_hash',
  'refunds',
  'started_at',
  'updated_at',
  'http_status',
  'stripe_mode',
  'funding_source',
  'referral_code',
  'lease_token',
  'op_key',
  'alert_date',
  'needs_review_code',
  'failed_refund_id'
]);

export function sanitizeSummary(raw: Record<string, unknown> | undefined | null): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!ALLOWED_SUMMARY_KEYS.has(k)) continue;
    if (k === 'refunds' && v && typeof v === 'object' && !Array.isArray(v)) {
      const cleanMap: Record<string, { cents: number; state: string; source?: string }> = {};
      for (const [rid, entry] of Object.entries(v as Record<string, unknown>)) {
        if (!/^[A-Za-z0-9_:\-]{1,120}$/.test(rid)) continue;
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        const cents = Number(e.cents);
        const state = String(e.state || '');
        if (!Number.isInteger(cents) || cents < 0) continue;
        if (!['settled', 'pending', 'failed', 'canceled'].includes(state)) continue;
        cleanMap[rid] = {
          cents,
          state,
          ...(typeof e.source === 'string' && /^[a-z_]{1,24}$/.test(e.source) ? { source: e.source } : {})
        };
      }
      out.refunds = cleanMap;
      continue;
    }
    if (v === null || typeof v === 'boolean' || typeof v === 'number') {
      if (typeof v === 'number' && !Number.isFinite(v)) continue;
      out[k] = v;
    } else if (typeof v === 'string') {
      // Never allow emails or arbitrarily long free-form strings into journal summary.
      if (v.includes('@')) continue;
      out[k] = v.slice(0, 128);
    }
  }
  return out;
}

export function isStaleOp(row: OpJournalRow | null | undefined, nowMs: number, staleAfterMs = 120_000): boolean {
  if (!row) return false;
  const rawTs = (row.payload_summary?.updated_at as string | undefined) || row.received_at;
  if (!rawTs) return true;
  const ms = Date.parse(String(rawTs));
  if (!Number.isFinite(ms)) return true;
  return nowMs - ms >= staleAfterMs;
}

export async function readOp(sb: SupabaseCtx, key: string): Promise<{ ok: boolean; row: OpJournalRow | null; status: number }> {
  try {
    const res = await sb.fetchImpl(
      `${sb.supabaseUrl}/rest/v1/ovr_payment_events?stripe_event_id=eq.${encodeURIComponent(key)}&select=id,stripe_event_id,event_type,payment_intent_id,charge_id,refund_id,payload_summary,received_at&limit=1`,
      { headers: sb.dbHeaders }
    );
    if (!res.ok) {
      safeLog('error', { op: 'op_journal_read', status: res.status, code: 'db_unavailable' });
      return { ok: false, row: null, status: res.status };
    }
    const rows = (await res.json().catch(() => null)) as OpJournalRow[] | null;
    if (!Array.isArray(rows)) {
      return { ok: false, row: null, status: 500 };
    }
    return { ok: true, row: rows[0] || null, status: 200 };
  } catch {
    safeLog('error', { op: 'op_journal_read', status: 503, code: 'db_exception' });
    return { ok: false, row: null, status: 503 };
  }
}

export async function listOpsByChargeId(
  sb: SupabaseCtx,
  chargeId: string
): Promise<{ ok: boolean; rows: OpJournalRow[]; status: number }> {
  try {
    const res = await sb.fetchImpl(
      `${sb.supabaseUrl}/rest/v1/ovr_payment_events?charge_id=eq.${encodeURIComponent(chargeId)}&select=id,stripe_event_id,event_type,payment_intent_id,charge_id,refund_id,payload_summary,received_at&order=received_at.asc`,
      { headers: sb.dbHeaders }
    );
    if (!res.ok) {
      safeLog('error', { op: 'op_journal_list_charge', status: res.status, code: 'db_unavailable' });
      return { ok: false, rows: [], status: res.status };
    }
    const rows = (await res.json().catch(() => null)) as OpJournalRow[] | null;
    if (!Array.isArray(rows)) {
      return { ok: false, rows: [], status: 500 };
    }
    return { ok: true, rows, status: 200 };
  } catch {
    safeLog('error', { op: 'op_journal_list_charge', status: 503, code: 'db_exception' });
    return { ok: false, rows: [], status: 503 };
  }
}

export async function listOpsByEventTypes(
  sb: SupabaseCtx,
  eventTypes: string[],
  limit = 100,
  receivedSince?: string
): Promise<{ ok: boolean; rows: OpJournalRow[]; status: number }> {
  if (!Array.isArray(eventTypes) || eventTypes.length === 0) {
    return { ok: true, rows: [], status: 200 };
  }
  const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(limit) || 100)));
  const filter = eventTypes.length === 1
    ? `event_type=eq.${encodeURIComponent(eventTypes[0])}`
    : `event_type=in.(${eventTypes.map((t) => encodeURIComponent(t)).join(',')})`;
  try {
    const res = await sb.fetchImpl(
      `${sb.supabaseUrl}/rest/v1/ovr_payment_events?${filter}${receivedSince ? '&received_at=gte.' + encodeURIComponent(receivedSince) : ''}&select=id,stripe_event_id,event_type,payment_intent_id,charge_id,refund_id,payload_summary,received_at&order=received_at.asc&limit=${safeLimit}`,
      { headers: sb.dbHeaders }
    );
    if (!res.ok) {
      safeLog('error', { op: 'op_journal_list_types', status: res.status, code: 'db_unavailable' });
      return { ok: false, rows: [], status: res.status };
    }
    const rows = (await res.json().catch(() => null)) as OpJournalRow[] | null;
    if (!Array.isArray(rows)) {
      return { ok: false, rows: [], status: 500 };
    }
    return { ok: true, rows, status: 200 };
  } catch {
    safeLog('error', { op: 'op_journal_list_types', status: 503, code: 'db_exception' });
    return { ok: false, rows: [], status: 503 };
  }
}

export async function tryClaimOp(
  sb: SupabaseCtx,
  opts: {
    key: string;
    state: string;
    paymentIntentId?: string | null;
    chargeId?: string | null;
    refundId?: string | null;
    summary?: Record<string, unknown>;
    nowIso?: string;
  }
): Promise<{ claimed: boolean; row: OpJournalRow | null; error: boolean; status: number }> {
  const nowIso = opts.nowIso || new Date().toISOString();
  const cleanSummary = sanitizeSummary({
    ...(opts.summary || {}),
    state: opts.state,
    started_at: (opts.summary?.started_at as string) || nowIso,
    updated_at: nowIso
  });

  try {
    const res = await sb.fetchImpl(`${sb.supabaseUrl}/rest/v1/ovr_payment_events`, {
      method: 'POST',
      headers: {
        ...sb.dbHeaders,
        Prefer: 'return=representation'
      },
      body: JSON.stringify({
        stripe_event_id: opts.key,
        event_type: opts.state,
        payment_intent_id: opts.paymentIntentId ?? null,
        charge_id: opts.chargeId ?? null,
        refund_id: opts.refundId ?? null,
        payload_summary: cleanSummary,
        received_at: nowIso
      })
    });

    if (res.ok) {
      const rows = (await res.json().catch(() => [])) as OpJournalRow[];
      const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
      if (!row) {
        return { claimed: false, row: null, error: true, status: 500 };
      }
      return { claimed: true, row, error: false, status: res.status };
    }

    if (res.status === 409) {
      const existing = await readOp(sb, opts.key);
      if (!existing.ok) {
        return { claimed: false, row: null, error: true, status: existing.status || 503 };
      }
      return { claimed: false, row: existing.row, error: false, status: 409 };
    }

    safeLog('error', { op: 'op_journal_claim', status: res.status, code: 'db_unavailable' });
    return { claimed: false, row: null, error: true, status: res.status || 503 };
  } catch {
    safeLog('error', { op: 'op_journal_claim', status: 503, code: 'db_exception' });
    return { claimed: false, row: null, error: true, status: 503 };
  }
}

export async function transitionOp(
  sb: SupabaseCtx,
  opts: {
    key: string;
    fromStates: string[];
    toState: string;
    paymentIntentId?: string | null;
    chargeId?: string | null;
    refundId?: string | null;
    receivedAt?: string;
    extraFilters?: Record<string, string>;
    summary?: Record<string, unknown>;
    nowIso?: string;
  }
): Promise<{ ok: boolean; row: OpJournalRow | null; matched: number; status: number }> {
  const nowIso = opts.nowIso || new Date().toISOString();
  const stateFilter = opts.fromStates.length === 1
    ? `event_type=eq.${encodeURIComponent(opts.fromStates[0])}`
    : `event_type=in.(${opts.fromStates.map((s) => encodeURIComponent(s)).join(',')})`;
  const extraParts: string[] = [];
  if (opts.extraFilters) {
    for (const [k, v] of Object.entries(opts.extraFilters)) {
      if (v) extraParts.push(`${encodeURIComponent(k)}=${v}`);
    }
  }
  const extraQs = extraParts.length > 0 ? `&${extraParts.join('&')}` : '';

  const patchBody: Record<string, unknown> = {
    event_type: opts.toState,
    payload_summary: sanitizeSummary({
      ...(opts.summary || {}),
      state: opts.toState,
      updated_at: nowIso
    })
  };
  if (opts.paymentIntentId !== undefined) patchBody.payment_intent_id = opts.paymentIntentId;
  if (opts.chargeId !== undefined) patchBody.charge_id = opts.chargeId;
  if (opts.refundId !== undefined) patchBody.refund_id = opts.refundId;
  if (opts.receivedAt !== undefined) patchBody.received_at = opts.receivedAt;

  try {
    const res = await sb.fetchImpl(
      `${sb.supabaseUrl}/rest/v1/ovr_payment_events?stripe_event_id=eq.${encodeURIComponent(opts.key)}&${stateFilter}${extraQs}`,
      {
        method: 'PATCH',
        headers: {
          ...sb.dbHeaders,
          Prefer: 'return=representation'
        },
        body: JSON.stringify(patchBody)
      }
    );
    if (!res.ok) {
      safeLog('error', { op: 'op_journal_transition', status: res.status, code: 'db_unavailable' });
      return { ok: false, row: null, matched: 0, status: res.status };
    }
    const rows = (await res.json().catch(() => null)) as OpJournalRow[] | null;
    if (!Array.isArray(rows)) {
      return { ok: false, row: null, matched: 0, status: 500 };
    }
    return {
      ok: rows.length === 1,
      row: rows[0] || null,
      matched: rows.length,
      status: res.status
    };
  } catch {
    safeLog('error', { op: 'op_journal_transition', status: 503, code: 'db_exception' });
    return { ok: false, row: null, matched: 0, status: 503 };
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function deterministicUuid(namespaceAndName: string): Promise<string> {
  const hex = await sha256Hex(namespaceAndName);
  // RFC 4122 v5-like deterministic UUID (version nibble 5, variant nibble 8..b)
  const p1 = hex.slice(0, 8);
  const p2 = hex.slice(8, 12);
  const p3 = `5${hex.slice(13, 16)}`;
  const variantNibble = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const p4 = `${variantNibble}${hex.slice(17, 20)}`;
  const p5 = hex.slice(20, 32);
  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}
