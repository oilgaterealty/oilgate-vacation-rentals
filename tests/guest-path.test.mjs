import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { calculateStayQuote } from '../payments/payments-core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PROPERTIES = [
  {
    name: 'Oakdale / Unit 1',
    file: 'unit-1-at-oilgate-at-oakdale.html',
    stayId: '603326',
    guests: '4',
  },
  {
    name: 'Oakdale / Unit 2',
    file: 'unit-2-at-oilgate-at-oakdale.html',
    stayId: '603323',
    guests: '5',
  },
  {
    name: 'Oilgate at Parkgate',
    file: 'oilgate-at-parkgate.html',
    stayId: '728474',
    guests: '3',
  },
];

const VIEWPORTS = [
  {
    name: 'phone',
    label: 'phone (375x812)',
    width: 375,
    height: 812,
    deviceScaleFactor: 2,
    mobile: true,
  },
  {
    name: 'desktop',
    label: 'desktop (1440x900)',
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  },
];

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.glb': 'model/gltf-binary',
  '.txt': 'text/plain; charset=utf-8',
});

function buildFakePaymentsConfig(origin) {
  return {
    enabled: true,
    mode: 'test',
    brandName: 'Oilgate Vacation Rentals',
    currency: 'usd',
    stripePublishableKey: '',
    paymentIntentEndpoint: '',
    returnUrl: `${origin}/direct/checkout.html`,
    applePayDomainVerified: false,
    securityDeposit: {
      enabled: true,
      defaultAmountCents: 10000,
      captureMethod: 'automatic',
      autoRefundDelayHours: 48,
      releaseWindowDays: 5,
      policyTiersEndpoint: '',
      refundWindowNote:
        'Refundable security deposit ($100 for 1\u20136 nights, $500 for 7\u201327 nights, $1,000 for 28+ nights) is released after checkout inspection.',
      tiers: [
        {
          tier_code: 'short_stay',
          min_nights: 1,
          max_nights: 6,
          deposit_cents: 10000,
          label: '1\u20136 nights',
          description: '$100 refundable security deposit',
        },
        {
          tier_code: 'weekly_stay',
          min_nights: 7,
          max_nights: 27,
          deposit_cents: 50000,
          label: '7\u201327 nights',
          description: '$500 refundable security deposit',
        },
        {
          tier_code: 'monthly_stay',
          min_nights: 28,
          max_nights: null,
          deposit_cents: 100000,
          label: '28+ nights',
          description: '$1,000 refundable security deposit',
        },
      ],
    },
    lodgifyChannelSync: {
      enabled: false,
      channels: [],
    },
    wallets: {
      cards: true,
      applePay: false,
      googlePay: true,
      cashAppPay: true,
      cashapp: true,
      paypal: false,
      venmo: false,
      amazonPay: true,
      usBankAccount: true,
      bankTransfer: true,
    },
    paypalVenmo: {
      enabled: false,
      clientId: '',
      fundingSources: [],
    },
    lodgifyFallback: true,
    diditSessionEndpoint: '',
  };
}

const FAKE_PRICES_DATA = Object.freeze({
  schemaVersion: 2,
  checkedAt: '2026-12-12T15:57:20.910Z',
  checkedDate: '2026-12-12',
  freshnessHours: 48,
  averages: {
    direct: { averageNightly: 115.41, unitsCounted: 3 },
    airbnb: { averageNightly: 120.85, unitsCounted: 3 },
    vrbo: { averageNightly: 125.29, unitsCounted: 3 },
    booking: { averageNightly: 130.66, unitsCounted: 3 },
  },
  properties: {
    '603326': {
      id: '603326',
      name: 'Oakdale / Unit 1',
      slug: 'unit-1-at-oilgate-at-oakdale',
      channels: {
        direct: { averageNightly: 112.76, status: 'ok' },
        airbnb: { averageNightly: 118.71, status: 'ok' },
        vrbo: { averageNightly: 125.29, status: 'ok' },
        booking: { averageNightly: 123.71, status: 'ok' },
      },
    },
    '603323': {
      id: '603323',
      name: 'Oakdale / Unit 2',
      slug: 'unit-2-at-oilgate-at-oakdale',
      channels: {
        direct: { averageNightly: 116.74, status: 'ok' },
        airbnb: { averageNightly: 123.0, status: 'ok' },
        vrbo: { averageNightly: 125.29, status: 'ok' },
        booking: { averageNightly: 128.14, status: 'ok' },
      },
    },
    '728474': {
      id: '728474',
      name: 'Oilgate at Parkgate',
      slug: 'oilgate-at-parkgate',
      channels: {
        direct: { averageNightly: 116.74, status: 'ok' },
        airbnb: { averageNightly: 124.0, status: 'ok' },
        vrbo: { averageNightly: 129.0, status: 'ok' },
        booking: { averageNightly: 140.14, status: 'ok' },
      },
    },
  },
});

function discoverChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore inaccessible candidate
    }
  }
  return null;
}

function isoDateDaysFromToday(offsetDays) {
  const now = new Date();
  const dt = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays));
  return dt.toISOString().slice(0, 10);
}

function isAllowedRequestUrl(url, localOrigin) {
  if (!url || typeof url !== 'string') return false;
  return (
    url === 'about:blank' ||
    url === localOrigin ||
    url.startsWith(`${localOrigin}/`) ||
    url.startsWith('data:') ||
    url.startsWith('blob:')
  );
}

function startLocalServer() {
  return new Promise((resolve, reject) => {
    let origin = '';
    const server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const pathname = decodeURIComponent(reqUrl.pathname);

        if (pathname === '/payments/payments-config.json') {
          const body = JSON.stringify(buildFakePaymentsConfig(origin));
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(body);
          return;
        }

        if (pathname === '/data/prices.json') {
          const body = JSON.stringify(FAKE_PRICES_DATA);
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(body);
          return;
        }

        let relPath = pathname.replace(/^\/+/, '');
        if (!relPath || relPath.endsWith('/')) {
          relPath = path.join(relPath, 'index.html');
        }

        const fullPath = path.resolve(ROOT, relPath);
        if (!fullPath.startsWith(ROOT + path.sep) && fullPath !== ROOT) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }

        if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found');
          return;
        }

        const ext = path.extname(fullPath).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, {
          'Content-Type': mime,
          'Cache-Control': 'no-store',
        });
        fs.createReadStream(fullPath).pipe(res);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(String(err?.message || err));
      }
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      origin = `http://127.0.0.1:${addr.port}`;
      resolve({ server, origin, port: addr.port });
    });
  });
}

function launchChrome(chromePath, userDataDir) {
  return new Promise((resolve, reject) => {
    const args = [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-crash-reporter',
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ];

    const proc = spawn(chromePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderrBuf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill('SIGKILL');
        reject(new Error(`Timed out waiting for Chrome DevTools endpoint. stderr:\n${stderrBuf}`));
      }
    }, 15000);

    const onData = (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ proc, wsUrl: match[1] });
      }
    };

    proc.stderr.on('data', onData);
    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    proc.on('exit', (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (code=${code}, signal=${signal}). stderr:\n${stderrBuf}`));
      }
    });
  });
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();

    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message} (${msg.error.code})`));
          } else {
            entry.resolve(msg.result || {});
          }
        }
        return;
      }
      if (msg.method) {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const handler of [...handlers]) {
            handler(msg.params || {}, msg.sessionId || null);
          }
        }
      }
    });

    ws.addEventListener('close', () => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error(`CDP WebSocket closed while awaiting ${entry.method}`));
      }
      this.pending.clear();
    });
  }

  static connect(wsUrl) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`Timed out connecting to CDP WebSocket: ${wsUrl}`));
      }, 10000);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new CdpClient(ws));
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${err?.message || 'connection failed'}`));
      });
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) {
      this.listeners.set(method, new Set());
    }
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }

  async close() {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        this.ws.addEventListener(
          'close',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
        this.ws.close();
      });
    }
  }
}

async function openIsolatedPage(cdp, localOrigin, viewport, networkAudit) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

  const send = (method, params = {}) => cdp.send(method, params, sessionId);

  const offFetch = cdp.on('Fetch.requestPaused', (params, evSessionId) => {
    if (evSessionId !== sessionId) return;
    const url = params.request?.url || '';
    if (isAllowedRequestUrl(url, localOrigin)) {
      send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
    } else {
      networkAudit.blockedExternalUrls.push(url);
      send('Fetch.failRequest', {
        requestId: params.requestId,
        errorReason: 'BlockedByClient',
      }).catch(() => {});
    }
  });

  const offResponse = cdp.on('Network.responseReceived', (params, evSessionId) => {
    if (evSessionId !== sessionId) return;
    const url = params.response?.url || '';
    if (!isAllowedRequestUrl(url, localOrigin)) {
      networkAudit.externalResponsesBypassed.push(url);
    }
  });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: viewport.deviceScaleFactor,
    mobile: viewport.mobile,
  });

  async function evaluate(expression) {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Runtime.evaluate exception';
      throw new Error(desc);
    }
    return res.result?.value;
  }

  async function waitForCondition(expression, { timeoutMs = 10000, intervalMs = 50, description = 'condition' } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await evaluate(expression);
      if (value) return value;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Timed out waiting for ${description}`);
  }

  async function waitForLoad(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        offLoad();
        reject(new Error('Timed out waiting for Page.loadEventFired'));
      }, timeoutMs);
      const offLoad = cdp.on('Page.loadEventFired', (_params, evSessionId) => {
        if (evSessionId !== sessionId) return;
        clearTimeout(timer);
        offLoad();
        resolve();
      });
    });
  }

  async function navigate(url) {
    const loadPromise = waitForLoad(15000);
    await send('Page.navigate', { url });
    await loadPromise;
    await waitForCondition(`document.readyState === 'complete'`, {
      timeoutMs: 5000,
      description: `document.readyState === 'complete' on ${url}`,
    });
  }

  async function close() {
    offFetch();
    offResponse();
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }

  return { send, evaluate, waitForCondition, waitForLoad, navigate, close };
}

async function terminateProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise((resolve) => {
    const killTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // already exited
      }
    }, 3000);
    proc.once('exit', () => {
      clearTimeout(killTimer);
      resolve();
    });
    try {
      proc.kill('SIGTERM');
    } catch {
      clearTimeout(killTimer);
      resolve();
    }
  });
}

const chromeBinary = discoverChromeBinary();

describe('Zero-dependency Chrome CDP guest-path suite', () => {
  if (!chromeBinary) {
    test('Chrome/Chromium binary discovery', (t) => {
      t.skip(
        'No local Chrome or Chromium binary found. Install Google Chrome/Chromium or set CHROME_PATH=/path/to/chrome to run guest-path browser tests.'
      );
    });
    return;
  }

  let server;
  let localOrigin;
  let chromeProc;
  let cdp;
  let userDataDir;

  const networkAudit = {
    blockedExternalUrls: [],
    externalResponsesBypassed: [],
  };

  before(async () => {
    const started = await startLocalServer();
    server = started.server;
    localOrigin = started.origin;

    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oilgate-guest-path-cdp-'));
    const launched = await launchChrome(chromeBinary, userDataDir);
    chromeProc = launched.proc;
    cdp = await CdpClient.connect(launched.wsUrl);
  });

  after(async () => {
    if (cdp) {
      await cdp.send('Browser.close').catch(() => {});
      await cdp.close().catch(() => {});
    }
    if (chromeProc) {
      await terminateProcess(chromeProc);
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (userDataDir && fs.existsSync(userDataDir)) {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  for (const property of PROPERTIES) {
    for (const viewport of VIEWPORTS) {
      test(`${property.name} (${property.stayId}) on ${viewport.label}: guest booking path, controls, readability & checkout handoff`, async () => {
        const page = await openIsolatedPage(cdp, localOrigin, viewport, networkAudit);
        const pageUrl = `${localOrigin}/${property.file}`;

        try {
          await page.navigate(pageUrl);

          // Wait for v5.js deferred script to initialize the booking form min date attribute
          await page.waitForCondition(
            `Boolean(document.querySelector('form[data-book] [name="arrival"]')?.min)`,
            { description: `v5.js booking form initialization on ${property.file}` }
          );

          // 1. Verify image alt descriptions (excluding unopened lightbox placeholder)
          const imageAudit = await page.evaluate(`(() => {
            const missingAlt = [];
            for (const img of document.querySelectorAll('img')) {
              const isUnopenedLightboxPlaceholder =
                img.hasAttribute('data-lb-img') && Boolean(img.closest('#lightbox-modal[hidden]'));
              if (isUnopenedLightboxPlaceholder) continue;
              const alt = (img.getAttribute('alt') || '').trim();
              if (!alt) {
                missingAlt.push(img.getAttribute('src') || img.outerHTML.slice(0, 120));
              }
            }
            return { total: document.querySelectorAll('img').length, missingAlt };
          })()`);
          assert.ok(imageAudit.total > 0, `${property.file} should render property images`);
          assert.deepEqual(
            imageAudit.missingAlt,
            [],
            `${property.file} has <img> elements missing non-empty alt text: ${imageAudit.missingAlt.join(', ')}`
          );

          // 2. Phone readability check (375x812): zero horizontal overflow & readable body font sizes
          if (viewport.mobile) {
            const layoutMetrics = await page.evaluate(`(() => {
              const docEl = document.documentElement;
              const bodySize = parseFloat(getComputedStyle(document.body).fontSize) || 0;
              const bodyCopySizes = [...document.querySelectorAll('.about-box > p:not(.label), .arrival-card p, .info-text, .policy-card p')]
                .filter((p) => {
                  const style = getComputedStyle(p);
                  const rect = p.getBoundingClientRect();
                  return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0 && (p.textContent || '').trim().length > 20;
                })
                .map((p) => parseFloat(getComputedStyle(p).fontSize) || 0);
              const minBodyCopySize = bodyCopySizes.length ? Math.min(...bodyCopySizes) : bodySize;
              return {
                scrollWidth: docEl.scrollWidth,
                innerWidth: window.innerWidth,
                bodySize,
                minBodyCopySize,
                bodyCopyCount: bodyCopySizes.length,
              };
            })()`);

            assert.ok(
              layoutMetrics.scrollWidth <= layoutMetrics.innerWidth,
              `${property.file} at ${viewport.label} has horizontal overflow: scrollWidth=${layoutMetrics.scrollWidth} > innerWidth=${layoutMetrics.innerWidth}`
            );
            assert.ok(
              layoutMetrics.bodySize >= 14,
              `${property.file} body font size (${layoutMetrics.bodySize}px) should be >= 14px on phone`
            );
            assert.ok(layoutMetrics.bodyCopyCount > 0, `${property.file} should have visible body copy paragraphs`);
            assert.ok(
              layoutMetrics.minBodyCopySize >= 14,
              `${property.file} body copy paragraph font size (${layoutMetrics.minBodyCopySize}px) should be >= 14px on phone`
            );
          }

          // 3. Verify interactive controls: header/footer links, in-page anchors, photo modals, FAQ toggles
          const linkAudit = await page.evaluate(`(() => {
            const inspectLinks = (selector) =>
              [...document.querySelectorAll(selector)].map((a) => ({
                href: (a.getAttribute('href') || '').trim(),
                label: ((a.textContent || '').trim() || (a.getAttribute('aria-label') || '').trim()),
              }));
            const headerLinks = inspectLinks('header.top a[href]');
            const footerLinks = inspectLinks('footer.site-footer a[href]');
            const inPageAnchors = [...document.querySelectorAll('a[href^="#"]')].map((a) => {
              const href = (a.getAttribute('href') || '').trim();
              const targetId = href.slice(1);
              return {
                href,
                targetId,
                exists: Boolean(targetId && document.getElementById(targetId)),
              };
            });
            return { headerLinks, footerLinks, inPageAnchors };
          })()`);

          assert.ok(linkAudit.headerLinks.length >= 4, `${property.file} should have header navigation links`);
          for (const link of linkAudit.headerLinks) {
            assert.ok(link.label.length > 0, `${property.file} header link ${link.href} must have an accessible label`);
            assert.ok(link.href.length > 0 && link.href !== '#', `${property.file} header link must have valid href`);
          }

          assert.ok(linkAudit.footerLinks.length >= 4, `${property.file} should have footer links`);
          for (const link of linkAudit.footerLinks) {
            assert.ok(link.label.length > 0, `${property.file} footer link ${link.href} must have an accessible label`);
            assert.ok(link.href.length > 0 && link.href !== '#', `${property.file} footer link must have valid href`);
          }

          assert.ok(linkAudit.inPageAnchors.length > 0, `${property.file} should have in-page anchor links`);
          const brokenAnchors = linkAudit.inPageAnchors.filter((a) => !a.exists);
          assert.deepEqual(
            brokenAnchors,
            [],
            `${property.file} has broken in-page anchors: ${brokenAnchors.map((a) => a.href).join(', ')}`
          );

          // Click an in-page anchor (#photos) and verify hash updates
          const anchorHash = await page.evaluate(`(() => {
            const link = document.querySelector('a[href="#photos"]');
            if (!link) return null;
            link.click();
            return location.hash;
          })()`);
          assert.equal(anchorHash, '#photos', `${property.file} clicking #photos anchor should update location.hash`);

          // Photo tour modal: [data-open-all-photos] open & close
          const allPhotosFlow = await page.evaluate(`(() => {
            const modal = document.getElementById('all-photos-modal');
            const openBtn = document.querySelector('[data-open-all-photos]');
            const closeBtn = modal?.querySelector('[data-close-modal]');
            if (!modal || !openBtn || !closeBtn) return { ok: false };
            const initiallyHidden = modal.hidden;
            openBtn.click();
            const openAfterClick = !modal.hidden;
            closeBtn.click();
            const hiddenAfterClose = modal.hidden;
            return { ok: true, initiallyHidden, openAfterClick, hiddenAfterClose };
          })()`);
          assert.equal(allPhotosFlow.ok, true, `${property.file} must have #all-photos-modal open/close controls`);
          assert.equal(allPhotosFlow.initiallyHidden, true, '#all-photos-modal should start hidden');
          assert.equal(allPhotosFlow.openAfterClick, true, 'clicking [data-open-all-photos] should open modal');
          assert.equal(allPhotosFlow.hiddenAfterClose, true, 'clicking [data-close-modal] should close modal');

          // Lightbox viewer: [data-lightbox-src] open, next photo, and close
          const lightboxFlow = await page.evaluate(`(() => {
            const modal = document.getElementById('lightbox-modal');
            const trigger = document.querySelector('button[data-lightbox-src]');
            const img = modal?.querySelector('[data-lb-img]');
            const count = modal?.querySelector('[data-lb-count]');
            const nextBtn = modal?.querySelector('[data-lb-next]');
            const closeBtn = modal?.querySelector('[data-lb-close]');
            if (!modal || !trigger || !img || !count || !nextBtn || !closeBtn) return { ok: false };
            trigger.click();
            const opened = !modal.hidden;
            const firstSrc = img.getAttribute('src') || '';
            const firstAlt = (img.getAttribute('alt') || '').trim();
            const firstCount = (count.textContent || '').trim();
            nextBtn.click();
            const secondCount = (count.textContent || '').trim();
            closeBtn.click();
            const closed = modal.hidden;
            return { ok: true, opened, firstSrc, firstAlt, firstCount, secondCount, closed };
          })()`);
          assert.equal(lightboxFlow.ok, true, `${property.file} must have lightbox controls`);
          assert.equal(lightboxFlow.opened, true, 'clicking [data-lightbox-src] should open #lightbox-modal');
          assert.ok(lightboxFlow.firstSrc.length > 0, 'opened lightbox image should have src');
          assert.ok(lightboxFlow.firstAlt.length > 0, 'opened lightbox image should have non-empty alt');
          assert.match(lightboxFlow.firstCount, /^1 \/ \d+$/, 'lightbox counter should show 1 / N');
          assert.match(lightboxFlow.secondCount, /^2 \/ \d+$/, 'clicking next should advance lightbox counter to 2 / N');
          assert.equal(lightboxFlow.closed, true, 'clicking [data-lb-close] should close #lightbox-modal');

          // FAQ <details> toggles
          const faqFlow = await page.evaluate(`(() => {
            const items = [...document.querySelectorAll('.faq details')];
            if (!items.length) return { count: 0 };
            const first = items[0];
            const summary = first.querySelector('summary');
            const answer = first.querySelector('p');
            const initiallyOpen = first.open;
            summary.click();
            const openAfterClick = first.open;
            const answerText = (answer?.textContent || '').trim();
            summary.click();
            const openAfterSecondClick = first.open;
            return {
              count: items.length,
              initiallyOpen,
              openAfterClick,
              answerText,
              openAfterSecondClick,
            };
          })()`);
          assert.ok(faqFlow.count >= 3, `${property.file} should have FAQ <details> items`);
          assert.equal(faqFlow.initiallyOpen, false, 'FAQ <details> should start collapsed');
          assert.equal(faqFlow.openAfterClick, true, 'clicking FAQ <summary> should expand <details>');
          assert.ok(faqFlow.answerText.length > 10, 'expanded FAQ should display answer text');
          assert.equal(faqFlow.openAfterSecondClick, false, 'clicking FAQ <summary> again should collapse <details>');

          // 4. Bad-date validation: missing dates and inverted dates (departure <= arrival)
          const arrivalFuture = isoDateDaysFromToday(30);
          const departureEarlier = isoDateDaysFromToday(28);
          const departureValid = isoDateDaysFromToday(33);

          const missingDatesResult = await page.evaluate(`(() => {
            const form = document.querySelector('form[data-book]');
            const inEl = form.querySelector('[name="arrival"]');
            const outEl = form.querySelector('[name="departure"]');
            const msg = form.querySelector('[data-book-msg]');
            inEl.value = '';
            outEl.value = '';
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            return {
              message: (msg?.textContent || '').trim(),
              pathname: location.pathname,
            };
          })()`);
          assert.match(
            missingDatesResult.message,
            /select both check-in and check-out dates/i,
            `${property.file} should show clear missing-date error in [data-book-msg]`
          );
          assert.equal(
            missingDatesResult.pathname,
            `/${property.file}`,
            'missing dates must keep the guest on the property page'
          );

          const invertedDatesResult = await page.evaluate(`(() => {
            const form = document.querySelector('form[data-book]');
            const inEl = form.querySelector('[name="arrival"]');
            const outEl = form.querySelector('[name="departure"]');
            const msg = form.querySelector('[data-book-msg]');
            inEl.value = ${JSON.stringify(arrivalFuture)};
            outEl.value = ${JSON.stringify(departureEarlier)};
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            return {
              message: (msg?.textContent || '').trim(),
              pathname: location.pathname,
            };
          })()`);
          assert.match(
            invertedDatesResult.message,
            /check-out must be after check-in/i,
            `${property.file} should show clear inverted-date error in [data-book-msg]`
          );
          assert.equal(
            invertedDatesResult.pathname,
            `/${property.file}`,
            'inverted dates must keep the guest on the property page'
          );

          // 5. Valid future dates + non-default guest count -> Reserve -> direct/checkout.html handoff
          const formReady = await page.evaluate(`(() => {
            const form = document.querySelector('form[data-book]');
            const inEl = form.querySelector('[name="arrival"]');
            const outEl = form.querySelector('[name="departure"]');
            const guestsEl = form.querySelector('[name="guests"]');
            inEl.value = ${JSON.stringify(arrivalFuture)};
            inEl.dispatchEvent(new Event('change', { bubbles: true }));
            outEl.value = ${JSON.stringify(departureValid)};
            outEl.dispatchEvent(new Event('change', { bubbles: true }));
            guestsEl.value = ${JSON.stringify(property.guests)};
            guestsEl.dispatchEvent(new Event('change', { bubbles: true }));
            return form.checkValidity();
          })()`);
          assert.equal(formReady, true, `${property.file} booking form should be valid with future dates`);

          const checkoutLoadPromise = page.waitForLoad(15000);

          await page.evaluate(`document.querySelector('form[data-book] button[type="submit"]').click()`);
          await checkoutLoadPromise;

          // Wait deterministically for checkout module to render stay controls and non-zero total
          await page.waitForCondition(
            `(() => {
              if (!location.pathname.endsWith('/direct/checkout.html')) return false;
              const sel = document.querySelector('#up-stay-select');
              const total = document.querySelector('[data-up-total]')?.textContent?.trim() || '';
              return Boolean(sel && /^\\$[\\d,]+\\.\\d{2}$/.test(total) && total !== '$0.00');
            })()`,
            { description: `direct/checkout.html hydration for ${property.name}` }
          );

          const checkoutState = await page.evaluate(`(() => {
            const params = new URLSearchParams(location.search);
            return {
              pathname: location.pathname,
              queryStay: params.get('stay'),
              queryArrival: params.get('arrival'),
              queryDeparture: params.get('departure'),
              queryGuests: params.get('guests'),
              staySelect: document.querySelector('#up-stay-select')?.value || '',
              arrival: document.querySelector('#up-arrival')?.value || '',
              departure: document.querySelector('#up-departure')?.value || '',
              guests: document.querySelector('#up-guests')?.value || '',
              total: (document.querySelector('[data-up-total]')?.textContent || '').trim(),
              testModePill: (document.querySelector('.up-mode-pill.is-test')?.textContent || '').trim(),
            };
          })()`);

          const expectedQuote = calculateStayQuote({
            propertyId: property.stayId,
            arrival: arrivalFuture,
            departure: departureValid,
            guests: Number(property.guests),
            pricesData: FAKE_PRICES_DATA,
            includeDeposit: true,
          });
          assert.equal(expectedQuote.ok, true, 'expected quote calculation should succeed');

          assert.equal(checkoutState.pathname, '/direct/checkout.html');
          assert.equal(checkoutState.queryStay, property.stayId);
          assert.equal(checkoutState.queryArrival, arrivalFuture);
          assert.equal(checkoutState.queryDeparture, departureValid);
          assert.equal(checkoutState.queryGuests, property.guests);

          assert.equal(checkoutState.staySelect, property.stayId, '#up-stay-select should match chosen property');
          assert.equal(checkoutState.arrival, arrivalFuture, '#up-arrival should match chosen check-in date');
          assert.equal(checkoutState.departure, departureValid, '#up-departure should match chosen check-out date');
          assert.equal(checkoutState.guests, property.guests, '#up-guests should match chosen guest count');
          assert.equal(
            checkoutState.total,
            expectedQuote.formatted.total,
            `[data-up-total] should match expected total (${expectedQuote.formatted.total})`
          );
          assert.equal(checkoutState.testModePill, 'Test Mode', 'checkout must run in safe Test Mode');
        } finally {
          await page.close();
        }
      });
    }
  }

  test('CDP Fetch blocker prevented all external network requests from bypassing local origin', () => {
    assert.deepEqual(
      networkAudit.externalResponsesBypassed,
      [],
      `External network requests bypassed CDP Fetch blocker: ${networkAudit.externalResponsesBypassed.join(', ')}`
    );
    assert.ok(
      networkAudit.blockedExternalUrls.length > 0,
      'Expected CDP Fetch blocker to intercept external requests (e.g. Google Fonts / external scripts)'
    );
  });
});
