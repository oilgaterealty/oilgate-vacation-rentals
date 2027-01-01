// Supabase Edge Function: guest-profile
// Verifies canonical Oilgate ID (qapbcjvcslablonfpuyd.supabase.co) Bearer token,
// persists guest_payment_profiles in Supabase, lists Stripe saved cards & OVR stays.

import { enforceEdgeRateLimit } from '../_shared/rate-limit.ts';
import { isOwnerProfile, ownerAccountBody, readOilgateProfile } from '../_shared/owner-account.ts';

const ALLOWED_ORIGINS = new Set([
  'https://vacationrentals.oilgaterealty.com',
  'https://oilgaterealty.github.io',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://127.0.0.1:3000',
  'http://localhost:3000'
]);

const OGID_SUPABASE_URL = 'https://qapbcjvcslablonfpuyd.supabase.co';
const OGID_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFhcGJjanZjc2xhYmxvbmZwdXlkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxNTAyNDIsImV4cCI6MjExMTcyNjI0Mn0.JStGdcXfiqTfa0hmxblTsRut-oS5k_9g8gCl8SxKAYc';

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://vacationrentals.oilgaterealty.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey',
    'Vary': 'Origin'
  };
}

function jsonResponse(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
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
    let avatarUrl = typeof meta.avatar_url === 'string' ? meta.avatar_url : null;
    let avatarColor = typeof meta.avatar_color === 'string' ? meta.avatar_color : null;
    const me = await readOilgateProfile(OGID_SUPABASE_URL, token);
    if (me?.person?.name) fullName = String(me.person.name).trim();
    if (me?.person?.avatar_url) avatarUrl = String(me.person.avatar_url);
    if (me?.person?.avatar_color) avatarColor = String(me.person.avatar_color);
    return {
      id: String(u.id),
      email: String(u.email).trim().toLowerCase(),
      fullName,
      phone: String(u.phone || meta.phone || '').trim(),
      avatarUrl,
      avatarColor,
      isOwner: isOwnerProfile(me)
    };
  } catch {
    return null;
  }
}

async function listSavedCards(stripeSecret: string, customerId: string) {
  if (!stripeSecret || !customerId) return [];
  try {
    const res = await fetch(
      `https://api.stripe.com/v1/payment_methods?customer=${encodeURIComponent(customerId)}&type=card&limit=10`,
      { headers: { 'Authorization': `Bearer ${stripeSecret}` } }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return (Array.isArray(data?.data) ? data.data : []).map((pm: Record<string, unknown>) => {
      const card = (pm.card || {}) as Record<string, unknown>;
      return {
        id: String(pm.id || ''),
        brand: String(card.brand || 'card'),
        last4: String(card.last4 || ''),
        expMonth: Number(card.exp_month || 0),
        expYear: Number(card.exp_year || 0)
      };
    });
  } catch {
    return [];
  }
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });

  const ogUser = await verifyOilgateToken(req.headers.get('authorization'));
  if (!ogUser) return jsonResponse({ error: 'Valid Oilgate ID session required.' }, 401, origin);
  // The owner's own emails get no guest account, so nothing below runs for them.
  if (ogUser.isOwner) return jsonResponse(ownerAccountBody(ogUser, Deno.env.get('OVR_OWNER_HOME_URL')), 403, origin);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const limited = await enforceEdgeRateLimit(
    req,
    { scope: 'ovr:guest-profile', tier: 'moderate', windowSeconds: 60, maxRequests: 30 },
    corsHeaders(origin),
    { supabaseUrl, serviceRoleKey },
  );
  if (limited) return limited;
  const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY') || '';
  if (!supabaseUrl || !serviceRoleKey) return jsonResponse({ error: 'Database configuration unavailable.' }, 503, origin);

  const dbHeaders = {
    'apikey': serviceRoleKey,
    'Authorization': `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json'
  };

  const getExisting = async () => {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/guest_payment_profiles?ogid_user_id=eq.${encodeURIComponent(ogUser.id)}&select=*`,
      { headers: dbHeaders }
    );
    if (!res.ok) return null;
    const rows = await res.json().catch(() => []);
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  };

  if (req.method === 'GET') {
    let profile = await getExisting();
    if (!profile) {
      const upsertRes = await fetch(`${supabaseUrl}/rest/v1/guest_payment_profiles?on_conflict=ogid_user_id`, {
        method: 'POST',
        headers: { ...dbHeaders, 'Prefer': 'return=representation,resolution=merge-duplicates' },
        body: JSON.stringify({
          ogid_user_id: ogUser.id,
          email: ogUser.email,
          full_name: ogUser.fullName || null,
          phone: ogUser.phone || null,
          avatar_url: ogUser.avatarUrl || null,
          avatar_color: ogUser.avatarColor || null,
          updated_at: new Date().toISOString()
        })
      });
      if (upsertRes.ok) {
        const rows = await upsertRes.json().catch(() => []);
        profile = Array.isArray(rows) && rows[0] ? rows[0] : null;
      }
    }
    const staysRes = await fetch(
      `${supabaseUrl}/rest/v1/ovr_bookings?guest_email=ilike.${encodeURIComponent(ogUser.email)}&order=created_at.desc&limit=20&select=booking_ref,property_id,arrival,departure,nights,guests,total_cents,payment_status,deposit_status,created_at`,
      { headers: dbHeaders }
    );
    const stays = staysRes.ok ? await staysRes.json().catch(() => []) : [];
    const savedCards = profile?.stripe_customer_id
      ? await listSavedCards(stripeSecret, String(profile.stripe_customer_id))
      : [];
    return jsonResponse({
      profile: {
        ogidUserId: ogUser.id,
        email: profile?.email || ogUser.email,
        fullName: profile?.full_name || ogUser.fullName || '',
        phone: profile?.phone || ogUser.phone || '',
        stripeCustomerId: profile?.stripe_customer_id || null,
        avatarUrl: profile?.avatar_url || ogUser.avatarUrl || null,
        avatarColor: profile?.avatar_color || ogUser.avatarColor || null
      },
      savedCards,
      stays: Array.isArray(stays) ? stays : []
    }, 200, origin);
  }

  if (req.method === 'PATCH') {
    let body: Record<string, unknown>;
    try { body = await req.json(); } catch { return jsonResponse({ error: 'Invalid JSON body.' }, 400, origin); }
    const fullName = String(body.fullName ?? body.full_name ?? '').trim().slice(0, 120);
    const phone = String(body.phone ?? '').trim().slice(0, 40);
    const existing = await getExisting();
    const upsertRes = await fetch(`${supabaseUrl}/rest/v1/guest_payment_profiles?on_conflict=ogid_user_id`, {
      method: 'POST',
      headers: { ...dbHeaders, 'Prefer': 'return=representation,resolution=merge-duplicates' },
      body: JSON.stringify({
        ogid_user_id: ogUser.id,
        email: ogUser.email,
        full_name: fullName || existing?.full_name || ogUser.fullName || null,
        phone: phone || null,
        stripe_customer_id: existing?.stripe_customer_id || null,
        avatar_url: existing?.avatar_url || ogUser.avatarUrl || null,
        avatar_color: existing?.avatar_color || ogUser.avatarColor || null,
        updated_at: new Date().toISOString()
      })
    });
    if (!upsertRes.ok) return jsonResponse({ error: 'Failed to save guest profile.' }, 502, origin);
    const rows = await upsertRes.json().catch(() => []);
    const saved = Array.isArray(rows) && rows[0] ? rows[0] : null;
    if (stripeSecret && saved?.stripe_customer_id) {
      const form = new URLSearchParams();
      if (saved.full_name) form.set('name', String(saved.full_name));
      if (saved.phone) form.set('phone', String(saved.phone));
      await fetch(`https://api.stripe.com/v1/customers/${encodeURIComponent(String(saved.stripe_customer_id))}`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${stripeSecret}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString()
      }).catch(() => undefined);
    }
    return jsonResponse({
      profile: {
        ogidUserId: ogUser.id,
        email: saved?.email || ogUser.email,
        fullName: saved?.full_name || '',
        phone: saved?.phone || '',
        stripeCustomerId: saved?.stripe_customer_id || null,
        avatarUrl: saved?.avatar_url || ogUser.avatarUrl || null,
        avatarColor: saved?.avatar_color || ogUser.avatarColor || null
      }
    }, 200, origin);
  }

  if (req.method === 'DELETE') {
    const pmId = String(new URL(req.url).searchParams.get('paymentMethodId') || '').trim();
    if (!pmId.startsWith('pm_')) return jsonResponse({ error: 'Valid paymentMethodId is required.' }, 400, origin);
    const existing = await getExisting();
    if (!existing?.stripe_customer_id || !stripeSecret) return jsonResponse({ error: 'No saved cards found.' }, 404, origin);
    const pmRes = await fetch(`https://api.stripe.com/v1/payment_methods/${encodeURIComponent(pmId)}`, {
      headers: { 'Authorization': `Bearer ${stripeSecret}` }
    });
    const pmJson = await pmRes.json().catch(() => null);
    if (!pmRes.ok || pmJson?.customer !== existing.stripe_customer_id) {
      return jsonResponse({ error: 'Payment method does not belong to this account.' }, 403, origin);
    }
    const detachRes = await fetch(`https://api.stripe.com/v1/payment_methods/${encodeURIComponent(pmId)}/detach`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${stripeSecret}` }
    });
    if (!detachRes.ok) return jsonResponse({ error: 'Unable to remove saved card.' }, 502, origin);
    const savedCards = await listSavedCards(stripeSecret, String(existing.stripe_customer_id));
    return jsonResponse({ ok: true, savedCards }, 200, origin);
  }

  return jsonResponse({ error: 'Method not allowed' }, 405, origin);
});
