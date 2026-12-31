// Local preview server (zero packages, zero network, zero card form, zero real guest details).
// Usage:
//   node release-notes/local-preview.mjs [--site <dir>] [--port <port>]
// Examples:
//   node release-notes/local-preview.mjs --site . --port 4173
//   node release-notes/local-preview.mjs --site tests/fixtures/old-3bf5f15 --port 4174
// Optional env: SITE_DIR, PORT

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleStayQuote } from '../supabase/functions/stay-quote/index.ts';
import { handleGuestLink } from '../supabase/functions/guest-link/index.ts';
import {
  CANONICAL_18_STAYS,
  ROOM_TYPE_BY_PROPERTY,
  buildAllStaysMap,
  buildLodgifyQuotePayload,
  createJsonResponse,
  stayKey
} from '../tests/fixtures/lodgify-quotes.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  let siteArg = process.env.SITE_DIR || '';
  let portArg = process.env.PORT || '';
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--site' && argv[i + 1]) {
      siteArg = argv[++i];
    } else if (a.startsWith('--site=')) {
      siteArg = a.slice('--site='.length);
    } else if (a === '--port' && argv[i + 1]) {
      portArg = argv[++i];
    } else if (a.startsWith('--port=')) {
      portArg = a.slice('--port='.length);
    } else if (!a.startsWith('-') && !siteArg) {
      siteArg = a;
    }
  }
  const siteDir = path.resolve(siteArg || REPO_ROOT);
  const port = Number(portArg || 4173);
  return { siteDir, port };
}

const { siteDir: SITE_ROOT, port: PORT } = parseArgs(process.argv.slice(2));
const HOST = '127.0.0.1';

if (!fs.existsSync(SITE_ROOT) || !fs.statSync(SITE_ROOT).isDirectory()) {
  console.error(`Site folder not found: ${SITE_ROOT}`);
  process.exit(1);
}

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

// Explicitly expose the 12 saved preview quotes (2027-02-01 & 2027-06-11 x 3 homes x 3 & 7 nights)
const SAVED_12_QUOTES = CANONICAL_18_STAYS.filter(
  (s) => (s.arrival === '2027-02-01' || s.arrival === '2027-06-11') && (s.nights === 3 || s.nights === 7)
);
const saved12ByStay = new Map(
  SAVED_12_QUOTES.map((s) => [`${s.propertyId}|${s.arrival}|${s.departure}`, s])
);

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
      || saved12ByStay.get(`${propertyId}|${arrival}|${departure}`)
      || buildSyntheticFixtureStay(propertyId, arrival, departure, guests);
    if (!stay) return createJsonResponse([], 200);
    return createJsonResponse(buildLodgifyQuotePayload({ ...stay, guests }));
  }
  if (u.hostname === 'db.preview.invalid') return createJsonResponse([]);
  if (u.hostname === 'api.lodgify.com' && u.pathname.startsWith('/v2/reservations/bookings/')) {
    const id = Number(u.pathname.split('/').pop());
    // Made-up guest. B10000001 is a paid Booking.com stay, B10000002 an open quote request.
    return createJsonResponse({
      id,
      property_id: 603326,
      arrival: '2027-02-01',
      departure: '2027-02-04',
      status: id === 10000002 ? 'Open' : 'Booked',
      source: id === 10000002 ? 'OH' : 'BookingCom',
      rooms: [{ people: 2 }],
      guest: { name: 'preview guest', email: 'preview@example.com', phone: '+1 330-555-0199' }
    });
  }
  return createJsonResponse({ error: 'External requests disabled in local preview.' }, 503);
};

const previewEnv = (key) => {
  if (key === 'LODGIFY_API_KEY') return 'local-preview-fake-key';
  if (key === 'OVR_LINK_SECRET') return 'local-preview-only';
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
  let target = path.join(SITE_ROOT, decoded === '/' ? 'index.html' : decoded);
  if (target.endsWith(path.sep)) target = path.join(target, 'index.html');
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, 'index.html');
  }
  const normalizedRoot = path.resolve(SITE_ROOT) + path.sep;
  const normalizedTarget = path.resolve(target);
  if (normalizedTarget !== path.resolve(SITE_ROOT) && !normalizedTarget.startsWith(normalizedRoot)) {
    return null;
  }
  return normalizedTarget;
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const p = reqUrl.pathname;

    // Intercept payments-config.json so NO real keys, NO card form, and NO payment SDK scripts load
    if (p === '/payments/payments-config.json') {
      const cfgPath = path.join(SITE_ROOT, 'payments/payments-config.json');
      const raw = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
      const origin = `http://${HOST}:${PORT}`;
      const previewCfg = {
        ...raw,
        mode: 'test',
        stripePublishableKey: '',
        paymentIntentEndpoint: `${origin}/api/create-payment-intent`,
        stayQuoteEndpoint: `${origin}/api/stay-quote`,
        guestLinkEndpoint: `${origin}/api/guest-link`,
        paypalCreateOrderEndpoint: `${origin}/api/paypal-create-order`,
        paypalCaptureEndpoint: `${origin}/api/paypal-capture-order`,
        diditSessionEndpoint: `${origin}/api/didit-create-session`,
        returnUrl: `${origin}/direct/checkout.html`,
        securityDeposit: {
          ...(raw.securityDeposit || {}),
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

    // Read-only list of saved preview quotes (2027-02-01 & 2027-06-11 across all 3 homes for 3 & 7 nights)
    if (p === '/api/saved-quotes') {
      return sendJson(res, 200, {
        ok: true,
        guestPlaceholder: { name: 'Preview Guest', email: 'preview@example.invalid', phone: '330-555-0199' },
        quotes: SAVED_12_QUOTES
      });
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

    // Real guest-link logic backed by one made-up booking
    if (p === '/api/guest-link') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const linkEnv = (key) => previewEnv(key) || (key.startsWith('SUPABASE_') ? 'https://db.preview.invalid' : undefined);
      const webRes = await handleGuestLink(new Request(`http://${HOST}:${PORT}${p}`, {
        method: req.method || 'POST',
        headers: { authorization: req.headers.authorization || '' },
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {})
      }), { fetchImpl: fakeFetchImpl, env: linkEnv });
      return sendJson(res, webRes.status, await webRes.json());
    }

    // Fake payment/verification endpoints (never charge, never create real objects)
    if (p === '/api/create-payment-intent' || p === '/api/paypal-create-order' || p === '/api/paypal-capture-order') {
      return sendJson(res, 200, {
        ok: true,
        preview: true,
        guestPlaceholder: { name: 'Preview Guest', email: 'preview@example.invalid' },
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
  console.log(`Site folder (read-only): ${SITE_ROOT}`);
  console.log(`Mode: TEST PREVIEW ONLY (no card form, no payment scripts, made-up guest only)`);
  console.log(`Saved quotes (12): http://${HOST}:${PORT}/api/saved-quotes`);
  for (const s of SAVED_12_QUOTES) {
    console.log(`  http://${HOST}:${PORT}/direct/checkout.html?stay=${s.propertyId}&checkin=${s.arrival}&checkout=${s.departure}&guests=2`);
  }
});
