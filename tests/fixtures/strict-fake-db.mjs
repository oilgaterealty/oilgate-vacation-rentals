// Strict fake Supabase PostgREST server matching the live OVR database layout (2026-12-26).
// Refuses unknown columns (in bodies and query filters), missing required columns,
// CHECK/enum violations, and unique key conflicts so payment tests catch real schema bugs.

import crypto from 'node:crypto';

export const LIVE_DB_SCHEMA = Object.freeze({
  ovr_payment_events: {
    columns: [
      'id',
      'stripe_event_id',
      'event_type',
      'payment_intent_id',
      'payload_summary',
      'received_at',
      'charge_id',
      'refund_id'
    ],
    required: ['stripe_event_id', 'event_type'],
    unique: [['id'], ['stripe_event_id']],
    defaults: () => ({
      id: crypto.randomUUID(),
      payload_summary: {},
      received_at: new Date().toISOString()
    }),
    validate() {
      return null;
    }
  },
  ovr_security_deposits: {
    columns: [
      'id',
      'deposit_ref',
      'booking_id',
      'booking_ref',
      'property_id',
      'channel_source',
      'lodgify_reservation_id',
      'arrival',
      'departure',
      'guest_name',
      'guest_email',
      'guest_phone',
      'deposit_amount_cents',
      'currency',
      'capture_method',
      'stripe_mode',
      'deposit_status',
      'deposit_payment_intent_id',
      'deposit_charge_id',
      'deposit_refund_id',
      'refunded_amount_cents',
      'inspection_notes',
      'inspected_at',
      'refunded_at',
      'created_at',
      'updated_at',
      'checkin_date',
      'checkout_date',
      'auto_refund_at',
      'claim_hold',
      'claim_hold_reason',
      'claim_hold_at',
      'claim_hold_by',
      'auto_refund_attempted_at',
      'auto_refund_error',
      'stripe_refund_id'
    ],
    required: ['deposit_ref', 'property_id', 'guest_name', 'guest_email', 'deposit_amount_cents'],
    unique: [['id'], ['deposit_ref'], ['deposit_payment_intent_id']],
    defaults: () => {
      const now = new Date().toISOString();
      return {
        id: crypto.randomUUID(),
        channel_source: 'direct',
        currency: 'usd',
        capture_method: 'automatic',
        stripe_mode: 'test',
        deposit_status: 'pending',
        refunded_amount_cents: 0,
        claim_hold: false,
        created_at: now,
        updated_at: now
      };
    },
    enums: {
      property_id: ['603326', '603323', '728474'],
      channel_source: ['direct', 'airbnb', 'vrbo', 'booking_com', 'lodgify'],
      capture_method: ['automatic'],
      stripe_mode: ['test', 'live'],
      deposit_status: [
        'pending',
        'collected',
        'inspection_pending',
        'refunded_full',
        'refunded_partial',
        'retained',
        'failed'
      ]
    },
    validate(row) {
      if (!(Number(row.deposit_amount_cents) > 0)) {
        return 'ovr_security_deposits_deposit_amount_cents_check: must be > 0';
      }
      const refCents = Number(row.refunded_amount_cents ?? 0);
      if (refCents < 0 || refCents > Number(row.deposit_amount_cents)) {
        return 'ovr_security_deposits_refunded_amount_cents_check: must be between 0 and deposit_amount_cents';
      }
      if (row.checkin_date && row.checkout_date && String(row.checkout_date) <= String(row.checkin_date)) {
        return 'ovr_security_deposits_stay_dates_valid: checkout_date must be > checkin_date';
      }
      return null;
    }
  },
  ovr_bookings: {
    columns: [
      'id',
      'booking_ref',
      'property_id',
      'arrival',
      'departure',
      'nights',
      'guests',
      'guest_name',
      'guest_email',
      'guest_phone',
      'nightly_rate_cents',
      'lodging_subtotal_cents',
      'cleaning_fee_cents',
      'estimated_tax_cents',
      'total_cents',
      'currency',
      'stripe_payment_intent_id',
      'stripe_mode',
      'payment_status',
      'payment_method_type',
      'agreed_terms_at',
      'created_at',
      'updated_at',
      'channel_source',
      'lodgify_reservation_id',
      'checkout_mode',
      'deposit_amount_cents',
      'deposit_status',
      'deposit_payment_intent_id',
      'deposit_charge_id',
      'deposit_refund_id',
      'refunded_amount_cents',
      'inspection_notes',
      'inspected_at',
      'refunded_at',
      'auto_refund_at',
      'claim_hold',
      'claim_hold_reason',
      'claim_hold_at',
      'claim_hold_by',
      'stripe_refund_id',
      'id_verification_status',
      'door_code_eligible',
      'didit_session_id',
      'lodgify_booking_id',
      'lodgify_sync_status',
      'lodgify_sync_error',
      'lodgify_synced_at',
      'paypal_order_id',
      'oilgate_user_id',
      'check_in',
      'check_out',
      'unit_name',
      'deposit_cents',
      'id_verified',
      'status',
      'property_address',
      'referral_code',
      'points_redeemed',
      'points_discount_cents',
      'deposit_released_at'
    ],
    required: [
      'booking_ref',
      'property_id',
      'arrival',
      'departure',
      'nights',
      'guests',
      'guest_name',
      'guest_email',
      'nightly_rate_cents',
      'lodging_subtotal_cents',
      'total_cents'
    ],
    unique: [['id'], ['booking_ref'], ['stripe_payment_intent_id']],
    partialUnique: [
      {
        name: 'ovr_bookings_paypal_order_id_uniq',
        cols: ['paypal_order_id'],
        where: (row) => row.paypal_order_id !== null && row.paypal_order_id !== undefined && row.paypal_order_id !== ''
      }
    ],
    defaults: () => {
      const now = new Date().toISOString();
      return {
        id: crypto.randomUUID(),
        cleaning_fee_cents: 0,
        estimated_tax_cents: 0,
        currency: 'usd',
        stripe_mode: 'test',
        payment_status: 'pending_payment',
        channel_source: 'direct',
        checkout_mode: 'stay_with_deposit',
        deposit_amount_cents: 0,
        deposit_status: 'pending',
        refunded_amount_cents: 0,
        claim_hold: false,
        id_verification_status: 'pending',
        door_code_eligible: false,
        lodgify_sync_status: 'pending',
        deposit_cents: 10000,
        id_verified: false,
        status: 'confirmed',
        points_redeemed: 0,
        points_discount_cents: 0,
        agreed_terms_at: now,
        created_at: now,
        updated_at: now
      };
    },
    enums: {
      property_id: ['603326', '603323', '728474'],
      stripe_mode: ['test', 'live'],
      payment_status: ['pending_payment', 'processing', 'paid', 'failed', 'canceled', 'refunded'],
      channel_source: ['direct', 'airbnb', 'vrbo', 'booking_com', 'lodgify'],
      checkout_mode: ['stay_only', 'stay_with_deposit', 'security_deposit_only'],
      deposit_status: [
        'not_applicable',
        'none',
        'pending',
        'collected',
        'held',
        'inspection_pending',
        'refunded_full',
        'refunded_partial',
        'released',
        'retained',
        'deducted',
        'failed'
      ]
    },
    validate(row) {
      if (!(Number(row.nightly_rate_cents) > 0)) {
        return 'ovr_bookings_nightly_rate_cents_check: must be > 0';
      }
      if (!(Number(row.lodging_subtotal_cents) > 0)) {
        return 'ovr_bookings_lodging_subtotal_cents_check: must be > 0';
      }
      if (!(Number(row.total_cents) > 0)) {
        return 'ovr_bookings_total_cents_check: must be > 0';
      }
      if (Number(row.cleaning_fee_cents ?? 0) !== 0) {
        return 'ovr_bookings_cleaning_fee_cents_check: must be 0';
      }
      const nights = Number(row.nights);
      if (!Number.isInteger(nights) || nights < 1 || nights > 90) {
        return 'ovr_bookings_nights_check: must be 1..90';
      }
      const guests = Number(row.guests);
      if (!Number.isInteger(guests) || guests < 1 || guests > 6) {
        return 'ovr_bookings_guests_check: must be 1..6';
      }
      if (!row.arrival || !row.departure || String(row.departure) <= String(row.arrival)) {
        return 'ovr_bookings_dates_valid: departure must be > arrival';
      }
      if (Number(row.points_redeemed ?? 0) < 0) {
        return 'ovr_bookings_points_redeemed_check: must be >= 0';
      }
      if (Number(row.points_discount_cents ?? 0) < 0) {
        return 'ovr_bookings_points_discount_cents_check: must be >= 0';
      }
      if (Number(row.deposit_amount_cents ?? 0) < 0) {
        return 'ovr_bookings_deposit_amount_cents_check: must be >= 0';
      }
      if (Number(row.refunded_amount_cents ?? 0) < 0) {
        return 'ovr_bookings_refunded_amount_cents_check: must be >= 0';
      }
      return null;
    }
  },
  ovr_loyalty_ledger: {
    columns: [
      'id',
      'oilgate_user_id',
      'booking_ref',
      'entry_type',
      'points_delta',
      'usd_value_cents',
      'status',
      'note',
      'created_at'
    ],
    required: ['oilgate_user_id', 'entry_type', 'points_delta'],
    unique: [['id']],
    defaults: () => ({
      id: crypto.randomUUID(),
      usd_value_cents: 0,
      status: 'pending_checkout',
      created_at: new Date().toISOString()
    }),
    enums: {
      entry_type: [
        'stay_earn',
        'welcome_bonus',
        'referral_bonus',
        'redemption',
        'forfeit_violation',
        'adjustment'
      ],
      status: ['pending_checkout', 'awarded', 'forfeited', 'redeemed']
    },
    validate() {
      return null;
    }
  },
  ovr_loyalty_accounts: {
    columns: [
      'id',
      'oilgate_user_id',
      'guest_email',
      'points_balance',
      'lifetime_points_earned',
      'pending_welcome_bonus_cents',
      'welcome_bonus_unlocked',
      'referral_code',
      'tier',
      'created_at',
      'updated_at'
    ],
    required: ['oilgate_user_id', 'guest_email', 'referral_code'],
    unique: [['id'], ['oilgate_user_id'], ['referral_code']],
    defaults: () => {
      const now = new Date().toISOString();
      return {
        id: crypto.randomUUID(),
        points_balance: 0,
        lifetime_points_earned: 0,
        pending_welcome_bonus_cents: 2500,
        welcome_bonus_unlocked: false,
        tier: 'Member',
        created_at: now,
        updated_at: now
      };
    },
    validate(row) {
      if (Number(row.points_balance ?? 0) < 0) {
        return 'ovr_loyalty_accounts_points_balance_check: must be >= 0';
      }
      if (Number(row.lifetime_points_earned ?? 0) < 0) {
        return 'ovr_loyalty_accounts_lifetime_points_earned_check: must be >= 0';
      }
      return null;
    }
  },
  ovr_referrals: {
    columns: [
      'id',
      'referrer_user_id',
      'referral_code',
      'referred_email',
      'booking_ref',
      'status',
      'reward_points',
      'created_at',
      'completed_at'
    ],
    required: ['referrer_user_id', 'referral_code'],
    unique: [['id']],
    partialUnique: [
      {
        name: 'idx_ovr_referrals_booking_ref_unique',
        cols: ['booking_ref'],
        where: (row) => row.booking_ref !== null && row.booking_ref !== undefined
      }
    ],
    defaults: () => ({
      id: crypto.randomUUID(),
      status: 'clicked',
      reward_points: 50000,
      created_at: new Date().toISOString()
    }),
    enums: {
      status: ['clicked', 'booked', 'completed', 'awarded', 'forfeited']
    },
    validate(row) {
      if (Number(row.reward_points ?? 0) < 0) {
        return 'ovr_referrals_reward_points_check: must be >= 0';
      }
      return null;
    }
  },
  ovr_deposit_policy_tiers: {
    columns: [
      'tier_code',
      'min_nights',
      'max_nights',
      'deposit_cents',
      'label',
      'description',
      'policy_summary',
      'release_window_days',
      'active',
      'sort_order',
      'created_at',
      'updated_at'
    ],
    required: ['tier_code', 'min_nights', 'deposit_cents', 'label', 'description'],
    unique: [['tier_code']],
    defaults: () => ({
      policy_summary: 'Refundable after checkout inspection as long as house rules are followed.',
      release_window_days: 5,
      active: true,
      sort_order: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }),
    validate() {
      return null;
    }
  },
  guest_payment_profiles: {
    columns: [
      'id',
      'ogid_user_id',
      'email',
      'full_name',
      'phone',
      'stripe_customer_id',
      'avatar_url',
      'avatar_color',
      'id_verified',
      'id_verified_at',
      'didit_last_session_id',
      'created_at',
      'updated_at'
    ],
    required: ['ogid_user_id', 'email'],
    unique: [['id'], ['ogid_user_id']],
    defaults: () => ({
      id: crypto.randomUUID(),
      id_verified: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }),
    validate() {
      return null;
    }
  }
});

const DEFAULT_TIERS_SEED = [
  { tier_code: 'short_stay', min_nights: 1, max_nights: 6, deposit_cents: 10000, label: '1-6 nights', description: '$100 refundable security deposit', release_window_days: 5, active: true, sort_order: 1 },
  { tier_code: 'weekly_stay', min_nights: 7, max_nights: 27, deposit_cents: 50000, label: '7-27 nights', description: '$500 refundable security deposit', release_window_days: 5, active: true, sort_order: 2 },
  { tier_code: 'monthly_stay', min_nights: 28, max_nights: null, deposit_cents: 100000, label: '28+ nights', description: '$1,000 refundable security deposit', release_window_days: 5, active: true, sort_order: 3 }
];

const RESERVED_QS_KEYS = new Set(['select', 'order', 'limit', 'offset', 'on_conflict']);

function pgError(status, message, code = 'PGRST204') {
  return new Response(JSON.stringify({ code, message }), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function pgJson(status, body) {
  if (status === 204) return new Response(null, { status: 204 });
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

const COLUMN_TYPES = Object.freeze({
  nights: 'int',
  guests: 'int',
  nightly_rate_cents: 'int',
  lodging_subtotal_cents: 'int',
  cleaning_fee_cents: 'int',
  estimated_tax_cents: 'int',
  total_cents: 'int',
  deposit_amount_cents: 'int',
  deposit_cents: 'int',
  refunded_amount_cents: 'int',
  points_redeemed: 'int',
  points_discount_cents: 'int',
  points_delta: 'int',
  usd_value_cents: 'int',
  points_balance: 'int',
  lifetime_points_earned: 'int',
  pending_welcome_bonus_cents: 'int',
  reward_points: 'int',
  min_nights: 'int',
  max_nights: 'int',
  release_window_days: 'int',
  sort_order: 'int',
  claim_hold: 'bool',
  door_code_eligible: 'bool',
  id_verified: 'bool',
  welcome_bonus_unlocked: 'bool',
  active: 'bool',
  received_at: 'ts',
  created_at: 'ts',
  updated_at: 'ts',
  agreed_terms_at: 'ts',
  inspected_at: 'ts',
  refunded_at: 'ts',
  auto_refund_at: 'ts',
  auto_refund_attempted_at: 'ts',
  claim_hold_at: 'ts',
  lodgify_synced_at: 'ts',
  deposit_released_at: 'ts',
  completed_at: 'ts',
  id_verified_at: 'ts'
});

function parseTypedValue(col, raw) {
  const kind = COLUMN_TYPES[col] || 'text';
  if (kind === 'int') {
    if (!/^-?\d+$/.test(raw)) return { ok: false, error: `invalid input syntax for type integer: "${raw}"` };
    return { ok: true, value: Number(raw), kind };
  }
  if (kind === 'bool') {
    if (raw !== 'true' && raw !== 'false') {
      return { ok: false, error: `invalid input syntax for type boolean: "${raw}"` };
    }
    return { ok: true, value: raw === 'true', kind };
  }
  if (kind === 'ts') {
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) {
      return { ok: false, error: `invalid input syntax for type timestamp with time zone: "${raw}"` };
    }
    return { ok: true, value: ms, kind };
  }
  return { ok: true, value: String(raw), kind };
}

function rowTypedValue(col, val) {
  const kind = COLUMN_TYPES[col] || 'text';
  if (val === null || val === undefined) return null;
  if (kind === 'int') return Number(val);
  if (kind === 'bool') return Boolean(val);
  if (kind === 'ts') {
    const ms = Date.parse(String(val));
    return Number.isFinite(ms) ? ms : null;
  }
  return String(val);
}

function validateFilterExpr(col, expr) {
  if (expr === 'is.null' || expr === 'not.is.null') return null;
  if (expr.startsWith('in.(') && expr.endsWith(')')) {
    const inner = expr.slice(4, -1);
    const parts = inner ? inner.split(',').map((s) => s.trim().replace(/^"(.*)"$/, '$1')) : [];
    for (const p of parts) {
      const parsed = parseTypedValue(col, p);
      if (!parsed.ok) return parsed.error;
    }
    return null;
  }
  for (const prefix of ['eq.', 'neq.', 'lte.', 'lt.', 'gte.', 'gt.']) {
    if (expr.startsWith(prefix)) {
      const parsed = parseTypedValue(col, expr.slice(prefix.length));
      if (!parsed.ok) return parsed.error;
      return null;
    }
  }
  return null;
}

function matchesFilter(row, col, expr) {
  const rawVal = row[col];
  if (expr === 'is.null') return rawVal === null || rawVal === undefined;
  if (expr === 'not.is.null') return rawVal !== null && rawVal !== undefined;
  if (expr.startsWith('in.(') && expr.endsWith(')')) {
    if (rawVal === null || rawVal === undefined) return false;
    const inner = expr.slice(4, -1);
    const parts = inner ? inner.split(',').map((s) => s.trim().replace(/^"(.*)"$/, '$1')) : [];
    const rv = rowTypedValue(col, rawVal);
    return parts.some((p) => {
      const parsed = parseTypedValue(col, p);
      return parsed.ok && parsed.value === rv;
    });
  }
  if (expr.startsWith('eq.')) {
    if (rawVal === null || rawVal === undefined) return false;
    const parsed = parseTypedValue(col, expr.slice(3));
    return parsed.ok && rowTypedValue(col, rawVal) === parsed.value;
  }
  if (expr.startsWith('neq.')) {
    if (rawVal === null || rawVal === undefined) return false;
    const parsed = parseTypedValue(col, expr.slice(4));
    return parsed.ok && rowTypedValue(col, rawVal) !== parsed.value;
  }
  for (const [prefix, op] of [['lte.', '<='], ['lt.', '<'], ['gte.', '>='], ['gt.', '>']]) {
    if (expr.startsWith(prefix)) {
      if (rawVal === null || rawVal === undefined) return false;
      const parsed = parseTypedValue(col, expr.slice(prefix.length));
      if (!parsed.ok) return false;
      const rv = rowTypedValue(col, rawVal);
      if (rv === null) return false;
      if (op === '<=') return rv <= parsed.value;
      if (op === '<') return rv < parsed.value;
      if (op === '>=') return rv >= parsed.value;
      return rv > parsed.value;
    }
  }
  return false;
}

function validateColumns(schema, obj, tableName) {
  const allowed = new Set(schema.columns);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return `Could not find the '${key}' column of '${tableName}' in the schema cache`;
    }
  }
  return null;
}

function validateEnumsAndChecks(schema, row) {
  if (schema.enums) {
    for (const [col, allowedValues] of Object.entries(schema.enums)) {
      if (row[col] !== undefined && row[col] !== null && !allowedValues.includes(row[col])) {
        return `Invalid value "${row[col]}" for column "${col}" (allowed: ${allowedValues.join(', ')})`;
      }
    }
  }
  return schema.validate ? schema.validate(row) : null;
}

function projectRow(row, selectParam) {
  if (!selectParam || selectParam === '*') return structuredClone(row);
  const cols = selectParam.split(',').map((s) => s.trim()).filter(Boolean);
  const out = {};
  for (const c of cols) {
    out[c] = row[c] !== undefined ? structuredClone(row[c]) : null;
  }
  return out;
}

function findUniqueConflicts(schema, rows, candidate, ignoreIdx = -1) {
  const conflicts = [];
  for (const keyCols of schema.unique || []) {
    const allPresent = keyCols.every((c) => candidate[c] !== null && candidate[c] !== undefined && candidate[c] !== '');
    if (!allPresent) continue;
    for (let i = 0; i < rows.length; i += 1) {
      if (i === ignoreIdx) continue;
      const r = rows[i];
      if (keyCols.every((c) => r[c] === candidate[c])) {
        conflicts.push({ index: i, keyCols, partial: false });
        break;
      }
    }
  }
  for (const idx of schema.partialUnique || []) {
    if (idx.where && !idx.where(candidate)) continue;
    const keyCols = idx.cols;
    for (let i = 0; i < rows.length; i += 1) {
      if (i === ignoreIdx) continue;
      const r = rows[i];
      if (idx.where && !idx.where(r)) continue;
      if (keyCols.every((c) => r[c] === candidate[c])) {
        conflicts.push({ index: i, keyCols, partial: true });
        break;
      }
    }
  }
  return conflicts;
}

function sameKeyCols(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

function parseOnConflict(raw) {
  if (!raw) return null;
  const cols = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return cols.length > 0 ? cols : null;
}

export function createStrictFakeSupabase({ seed = {}, failOnce = [] } = {}) {
  const tables = {};
  for (const [name, schema] of Object.entries(LIVE_DB_SCHEMA)) {
    const initial = name === 'ovr_deposit_policy_tiers' && !seed[name] ? DEFAULT_TIERS_SEED : (seed[name] || []);
    const built = [];
    for (let idx = 0; idx < initial.length; idx += 1) {
      const rawItem = initial[idx];
      const colErr = validateColumns(schema, rawItem, name);
      if (colErr) {
        throw new Error(`Invalid seed row ${name}[${idx}]: ${colErr}`);
      }
      const merged = { ...schema.defaults(), ...structuredClone(rawItem) };
      for (const reqCol of schema.required) {
        if (merged[reqCol] === undefined || merged[reqCol] === null || merged[reqCol] === '') {
          throw new Error(`Invalid seed row ${name}[${idx}]: null value in required column "${reqCol}"`);
        }
      }
      const checkErr = validateEnumsAndChecks(schema, merged);
      if (checkErr) {
        throw new Error(`Invalid seed row ${name}[${idx}]: ${checkErr}`);
      }
      const conflicts = findUniqueConflicts(schema, built, merged);
      if (conflicts.length > 0) {
        throw new Error(
          `Invalid seed row ${name}[${idx}]: duplicate unique constraint (${conflicts[0].keyCols.join(',')})`
        );
      }
      built.push(merged);
    }
    tables[name] = built;
  }

  const pendingFailures = Array.isArray(failOnce) ? failOnce.map((f) => ({ ...f })) : [];
  const writes = [];
  const reads = [];

  function maybeFailOnce(method, tableName) {
    const idx = pendingFailures.findIndex(
      (f) => (!f.method || f.method === method) && (!f.table || f.table === tableName)
    );
    if (idx >= 0) {
      const rule = pendingFailures.splice(idx, 1)[0];
      return pgError(rule.status || 500, rule.message || `Simulated transient DB failure on ${method} ${tableName}`, 'SIMULATED');
    }
    return null;
  }

  function handleRequest(url, init = {}) {
    const u = new URL(String(url));
    const prefix = '/rest/v1/';
    if (!u.pathname.startsWith(prefix)) {
      return pgError(404, `Unhandled path ${u.pathname}`, 'PGRST404');
    }
    const tableName = u.pathname.slice(prefix.length).replace(/\/$/, '');
    const schema = LIVE_DB_SCHEMA[tableName];
    if (!schema) {
      return pgError(404, `Relation "public.${tableName}" does not exist`, '42P01');
    }

    const method = String(init.method || 'GET').toUpperCase();
    const headers = new Headers(init.headers || {});
    const prefer = headers.get('Prefer') || '';
    const allowedCols = new Set(schema.columns);

    const filters = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (RESERVED_QS_KEYS.has(k)) continue;
      if (!allowedCols.has(k)) {
        return pgError(400, `column ${tableName}.${k} does not exist`, '42703');
      }
      const typeErr = validateFilterExpr(k, v);
      if (typeErr) {
        return pgError(400, typeErr, '22P02');
      }
      filters.push([k, v]);
    }

    const selectParam = u.searchParams.get('select');
    if (selectParam && selectParam !== '*') {
      for (const c of selectParam.split(',').map((s) => s.trim()).filter(Boolean)) {
        if (!allowedCols.has(c)) {
          return pgError(400, `column ${tableName}.${c} does not exist`, '42703');
        }
      }
    }

    const rows = tables[tableName];

    if (method === 'GET') {
      reads.push({ table: tableName, filters: [...filters] });
      let matched = rows.filter((r) => filters.every(([c, e]) => matchesFilter(r, c, e)));
      const orderParam = u.searchParams.get('order');
      if (orderParam) {
        const [orderCol, dir] = orderParam.split('.');
        if (!allowedCols.has(orderCol)) {
          return pgError(400, `column ${tableName}.${orderCol} does not exist`, '42703');
        }
        const mult = dir === 'desc' ? -1 : 1;
        matched = matched.slice().sort((a, b) => {
          const av = a[orderCol] ?? '';
          const bv = b[orderCol] ?? '';
          return av < bv ? -mult : av > bv ? mult : 0;
        });
      }
      const limitParam = u.searchParams.get('limit');
      if (limitParam != null) {
        const lim = Number(limitParam);
        if (Number.isFinite(lim) && lim >= 0) matched = matched.slice(0, lim);
      }
      return pgJson(200, matched.map((r) => projectRow(r, selectParam)));
    }

    if (method === 'POST') {
      const injected = maybeFailOnce('POST', tableName);
      if (injected) return injected;

      let payload;
      try {
        payload = init.body ? JSON.parse(String(init.body)) : {};
      } catch {
        return pgError(400, 'Invalid JSON body', '22P02');
      }
      const items = Array.isArray(payload) ? payload : [payload];
      const ignoreDuplicates = prefer.includes('resolution=ignore-duplicates');
      const mergeDuplicates = prefer.includes('resolution=merge-duplicates');
      const returnRep = prefer.includes('return=representation');
      const onConflictCols = parseOnConflict(u.searchParams.get('on_conflict'));
      if (onConflictCols) {
        for (const c of onConflictCols) {
          if (!allowedCols.has(c)) {
            return pgError(400, `column ${tableName}.${c} does not exist`, '42703');
          }
        }
        const isUniqueTarget = (schema.unique || []).some((uCols) => sameKeyCols(uCols, onConflictCols));
        if (!isUniqueTarget) {
          return pgError(400, `there is no unique or exclusion constraint matching the ON CONFLICT specification`, '42P10');
        }
      }
      const inserted = [];

      for (const item of items) {
        const unknownErr = validateColumns(schema, item, tableName);
        if (unknownErr) return pgError(400, unknownErr, 'PGRST204');

        const merged = { ...schema.defaults(), ...structuredClone(item) };
        for (const reqCol of schema.required) {
          if (merged[reqCol] === undefined || merged[reqCol] === null || merged[reqCol] === '') {
            return pgError(400, `null value in column "${reqCol}" of relation "${tableName}" violates not-null constraint`, '23502');
          }
        }
        const checkErr = validateEnumsAndChecks(schema, merged);
        if (checkErr) return pgError(400, checkErr, '23514');

        const conflicts = findUniqueConflicts(schema, rows, merged);
        if (conflicts.length > 0) {
          const matchedTarget = onConflictCols
            ? conflicts.find((c) => !c.partial && sameKeyCols(c.keyCols, onConflictCols))
            : null;
          const otherConflict = onConflictCols
            ? conflicts.find((c) => c.partial || !sameKeyCols(c.keyCols, onConflictCols))
            : conflicts[0];

          if (otherConflict) {
            return pgError(
              409,
              `duplicate key value violates unique constraint (${otherConflict.keyCols.join(',')}) on "${tableName}"`,
              '23505'
            );
          }

          if (matchedTarget && ignoreDuplicates) {
            writes.push({ method: 'POST', table: tableName, body: structuredClone(item), status: 'ignored_duplicate' });
            continue;
          }
          if (matchedTarget && mergeDuplicates) {
            const conflictIdx = matchedTarget.index;
            const updated = { ...rows[conflictIdx], ...structuredClone(item) };
            const mergeErr = validateEnumsAndChecks(schema, updated);
            if (mergeErr) return pgError(400, mergeErr, '23514');
            const mergeOthers = findUniqueConflicts(schema, rows, updated, conflictIdx);
            if (mergeOthers.length > 0) {
              return pgError(
                409,
                `duplicate key value violates unique constraint (${mergeOthers[0].keyCols.join(',')}) on "${tableName}"`,
                '23505'
              );
            }
            rows[conflictIdx] = updated;
            inserted.push(updated);
            writes.push({ method: 'POST', table: tableName, body: structuredClone(item), status: 'merged_duplicate' });
            continue;
          }
          return pgError(409, `duplicate key value violates unique constraint (${conflicts[0].keyCols.join(',')}) on "${tableName}"`, '23505');
        }

        rows.push(merged);
        inserted.push(merged);
        writes.push({ method: 'POST', table: tableName, body: structuredClone(item), status: 'inserted' });
      }

      if (returnRep) return pgJson(201, inserted.map((r) => projectRow(r, selectParam)));
      return pgJson(201, []);
    }

    if (method === 'PATCH') {
      const injected = maybeFailOnce('PATCH', tableName);
      if (injected) return injected;

      let patch;
      try {
        patch = init.body ? JSON.parse(String(init.body)) : {};
      } catch {
        return pgError(400, 'Invalid JSON body', '22P02');
      }
      const unknownErr = validateColumns(schema, patch, tableName);
      if (unknownErr) return pgError(400, unknownErr, 'PGRST204');

      const updated = [];
      for (let i = 0; i < rows.length; i += 1) {
        if (!filters.every(([c, e]) => matchesFilter(rows[i], c, e))) continue;
        const candidate = { ...rows[i], ...structuredClone(patch) };
        for (const reqCol of schema.required) {
          if (candidate[reqCol] === undefined || candidate[reqCol] === null || candidate[reqCol] === '') {
            return pgError(400, `null value in column "${reqCol}" of relation "${tableName}" violates not-null constraint`, '23502');
          }
        }
        const checkErr = validateEnumsAndChecks(schema, candidate);
        if (checkErr) return pgError(400, checkErr, '23514');
        const conflicts = findUniqueConflicts(schema, rows, candidate, i);
        if (conflicts.length > 0) {
          return pgError(409, `duplicate key value violates unique constraint (${conflicts[0].keyCols.join(',')}) on "${tableName}"`, '23505');
        }
        rows[i] = candidate;
        updated.push(candidate);
      }
      writes.push({ method: 'PATCH', table: tableName, filters: [...filters], body: structuredClone(patch), matched: updated.length });
      if (prefer.includes('return=representation')) {
        return pgJson(200, updated.map((r) => projectRow(r, selectParam)));
      }
      return pgJson(204, null);
    }

    return pgError(405, `Unsupported method ${method}`, 'PGRST405');
  }

  return { tables, writes, reads, handleRequest };
}
