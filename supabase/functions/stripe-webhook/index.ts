// Supabase Edge Function: stripe-webhook
// Verifies Stripe-Signature HMAC-SHA256 and updates public.ovr_bookings idempotently.

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function verifyStripeSignature(payload: string, sigHeader: string, secret: string): Promise<boolean> {
  const parts = sigHeader.split(',').map(p => p.trim()).filter(Boolean);
  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    if (k === 't') timestamp = Number(v);
    else if (k === 'v1' && /^[a-f0-9]{64}$/i.test(v)) signatures.push(v.toLowerCase());
  }

  if (!timestamp || !Number.isFinite(timestamp) || signatures.length === 0) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestamp) > 300) return false;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${payload}`));
  const expectedHex = Array.from(new Uint8Array(sigBuf))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');

  return signatures.some(sig => timingSafeEqualHex(sig, expectedHex));
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405 });
  }

  const webhookSecret = Deno.env.get('STRIPE_WEBHOOK_SECRET') || '';
  const sigHeader = req.headers.get('stripe-signature') || '';
  if (!webhookSecret || !sigHeader) {
    return new Response(JSON.stringify({ error: 'Missing webhook signature configuration.' }), { status: 400 });
  }

  const rawBody = await req.text();
  const valid = await verifyStripeSignature(rawBody, sigHeader, webhookSecret);
  if (!valid) {
    return new Response(JSON.stringify({ error: 'Invalid Stripe signature.' }), { status: 400 });
  }

  const event = JSON.parse(rawBody);
  const eventId = String(event.id || '');
  const eventType = String(event.type || '');
  const obj = event.data?.object || {};
  const paymentIntentId = obj.object === 'payment_intent' ? obj.id : (obj.payment_intent || null);

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (supabaseUrl && serviceRoleKey && eventId) {
    const dbHeaders = {
      'apikey': serviceRoleKey,
      'Authorization': `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json'
    };

    await fetch(`${supabaseUrl}/rest/v1/ovr_payment_events`, {
      method: 'POST',
      headers: { ...dbHeaders, 'Prefer': 'resolution=ignore-duplicates' },
      body: JSON.stringify({
        stripe_event_id: eventId,
        event_type: eventType,
        payment_intent_id: paymentIntentId,
        payload_summary: {
          amount: obj.amount || null,
          currency: obj.currency || null,
          status: obj.status || null,
          payment_method_types: obj.payment_method_types || null
        }
      })
    });

    const statusMap: Record<string, string> = {
      'payment_intent.succeeded': 'paid',
      'payment_intent.processing': 'processing',
      'payment_intent.payment_failed': 'failed',
      'payment_intent.canceled': 'canceled',
      'charge.refunded': 'refunded'
    };
    const nextStatus = statusMap[eventType];
    if (nextStatus && paymentIntentId) {
      const methodType =
        obj.payment_method_types?.[0] ||
        obj.payment_method_details?.type ||
        null;
      await fetch(
        `${supabaseUrl}/rest/v1/ovr_bookings?stripe_payment_intent_id=eq.${encodeURIComponent(paymentIntentId)}`,
        {
          method: 'PATCH',
          headers: dbHeaders,
          body: JSON.stringify({
            payment_status: nextStatus,
            payment_method_type: methodType,
            updated_at: new Date().toISOString()
          })
        }
      );
    }
  }

  return new Response(JSON.stringify({ received: true, eventId, eventType }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
});
