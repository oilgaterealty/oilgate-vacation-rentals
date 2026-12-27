// Local preview server (zero packages, zero network, zero card form, zero real guest details).
// Usage: node release-notes/local-preview.mjs
// Optional env: PORT=4173

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleStayQuote } from '../supabase/functions/stay-quote/index.ts';
import {
  ROOM_TYPE_BY_PROPERTY,
  buildAllStaysMap,
  buildLodgifyQuotePayload,
  createJsonResponse,
  stayKey
} from '../tests/fixtures/lodgify-quotes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 4173);
const HOST = '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.glb': 'model/gltf-binary',
  '.woff2': 'font/woff2'
};

const staysMap = buildAllStaysMap();

function buildSyntheticFixtureStay(propertyId, arrival, departure, guests) {
  const startMs = Date.parse(`${arrival}T00:00:00Z`);
  const endMs = Date.parse(`${departure}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  const nights = Math.round((endMs - startMs) / 86400000);
  const baseNightly = propertyId === '603326' ? 12500 : 13000;
  const roomRateCents = baseNightly * nights;
  const discRate = nights >= 28 ? 0.48 : nights >= 7 ? 0.20 : 0;
  const discountCents = discRate > 0 ? -Math.round(roomRateCents * discRate) : 0;
  const discountName = nights >= 28 ? 'Monthly discount (preview)' : nights >= 7 ? 'Weekly discount (preview)' : null;
  const taxCents = Math.round((roomRateCents + discountCents) * 0.1225);
  return {
    propertyId,
    roomTypeId: ROOM_TYPE_BY_PROPERTY[propertyId],
    arrival,
    departure,
    nights,
    guests,
    roomRateCents,
    discountCents,
    discountName,
    taxCents,
    stayTotalCents: roomRateCents + discountCents + taxCents
  };
}

const fakeFetchImpl = async (url) => {
  const u = new URL(String(url));
  if (u.hostname === 'api.lodgify.com' && u.pathname.startsWith('/v2/availability/')) {
    const propertyId = u.pathname.split('/').pop();
    const start = u.searchParams.get('start') || '';
    const end = u.searchParams.get('end') || '';
    return createJsonResponse([{ property_id: Number(propertyId), periods: [{ start, end, available: 1 }] }]);
  }
  if (u.hostname === 'api.lodgify.com' && u.pathname.startsWith('/v2/quote/')) {
    const propertyId = u.pathname.split('/').pop();
    const arrival = u.searchParams.get('arrival') || '';
    const departure = u.searchParams.get('departure') || '';
    const guests = Number(u.searchParams.get('roomTypes[0].People') || 2);
    const stay = staysMap.get(stayKey(propertyId, arrival, departure, guests))
      || staysMap.get(stayKey(propertyId, arrival, departure, 2))
      || buildSyntheticFixtureStay(propertyId, arrival, departure, guests);
    if (!stay) return createJsonResponse([], 200);
    const normalized = { ...stay, guests };
    return createJsonResponse(buildLodgifyQuotePayload(normalized));
  }
  return createJsonResponse({ error: 'External requests disabled in local preview.' }, 503);
};

const previewEnv = (key) => {
  if (key === 'LODGIFY_API_KEY') return 'local-preview-fake-key';
  return undefined;
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function safeResolve(urlPathname) {
  const decoded = decodeURIComponent(urlPathname);
  let target = path.join(ROOT, decoded === '/' ? 'index.html' : decoded);
  if (target.endsWith(path.sep)) target = path.join(target, 'index.html');
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, 'index.html');
  }
  const normalizedRoot = path.resolve(ROOT) + path.sep;
  const normalizedTarget = path.resolve(target);
  if (normalizedTarget !== path.resolve(ROOT) && !normalizedTarget.startsWith(normalizedRoot)) {
    return null;
  }
  return normalizedTarget;
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const p = reqUrl.pathname;

    // Intercept payments-config.json so NO real keys, NO card form, and NO external SDKs load
    if (p === '/payments/payments-config.json') {
      const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'payments/payments-config.json'), 'utf8'));
      const origin = `http://${HOST}:${PORT}`;
      const previewCfg = {
        ...raw,
        mode: 'test',
        stripePublishableKey: '',
        paymentIntentEndpoint: `${origin}/api/create-payment-intent`,
        stayQuoteEndpoint: `${origin}/api/stay-quote`,
        paypalCreateOrderEndpoint: `${origin}/api/paypal-create-order`,
        paypalCaptureEndpoint: `${origin}/api/paypal-capture-order`,
        diditSessionEndpoint: `${origin}/api/didit-create-session`,
        returnUrl: `${origin}/direct/checkout.html`,
        securityDeposit: {
          ...raw.securityDeposit,
          policyTiersEndpoint: ''
        },
        paypalVenmo: {
          enabled: false,
          clientId: '',
          fundingSources: []
        }
      };
      return sendJson(res, 200, previewCfg);
    }

    // Real stay-quote logic backed by saved fake Lodgify responses
    if (p === '/api/stay-quote') {
      const webReq = new Request(`http://${HOST}:${PORT}${reqUrl.pathname}${reqUrl.search}`, {
        method: req.method || 'GET',
        headers: { origin: `http://${HOST}:${PORT}` }
      });
      const webRes = await handleStayQuote(webReq, {
        fetchImpl: fakeFetchImpl,
        env: previewEnv,
        bypassRateLimit: true,
        bypassCache: true
      });
      const txt = await webRes.text();
      res.writeHead(webRes.status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(txt);
      return;
    }

    // Fake payment/verification endpoints (never charge, never create real objects)
    if (p === '/api/create-payment-intent' || p === '/api/paypal-create-order' || p === '/api/paypal-capture-order') {
      return sendJson(res, 200, {
        ok: true,
        preview: true,
        message: 'Fake preview endpoint — no payment or booking created.'
      });
    }
    if (p === '/api/didit-create-session') {
      return sendJson(res, 200, {
        ok: true,
        configured: false,
        status: 'pending_setup',
        preview: true
      });
    }

    const filePath = safeResolve(p);
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(String(err?.message || err));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Oilgate local preview listening on http://${HOST}:${PORT}`);
  console.log(`Checkout preview: http://${HOST}:${PORT}/direct/checkout.html?stay=603326&checkin=2027-02-01&checkout=2027-02-04&guests=2`);
  console.log(`Mode: TEST PREVIEW ONLY (no card form, no external payment SDKs, fake quotes)`);
});
