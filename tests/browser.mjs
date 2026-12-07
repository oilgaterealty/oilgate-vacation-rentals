import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import assert from 'node:assert/strict';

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
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
};

const remote = process.env.PEPPER_SITE;
const server = remote
  ? null
  : createServer(async (req, res) => {
      const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (urlPath.includes('..')) {
        res.writeHead(400).end();
        return;
      }
      const rel = urlPath === '/' ? '/index.html' : urlPath.endsWith('/') ? `${urlPath}index.html` : urlPath;
      const fileUrl = new URL(`..${rel}`, import.meta.url);
      try {
        const st = await stat(fileUrl);
        if (!st.isFile()) throw new Error('not file');
        const mime = MIME[extname(rel).toLowerCase()] || 'application/octet-stream';
        const data = await readFile(fileUrl);
        const range = req.headers.range;
        if (range) {
          const m = /^bytes=(\d+)-(\d*)$/.exec(range);
          if (m) {
            const start = Number(m[1]);
            const end = m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
            if (start >= 0 && start <= end && end < data.length) {
              res.writeHead(206, {
                'Content-Range': `bytes ${start}-${end}/${data.length}`,
                'Accept-Ranges': 'bytes',
                'Content-Length': String(end - start + 1),
                'Content-Type': mime,
              });
              res.end(data.subarray(start, end + 1));
              return;
            }
          }
        }
        res.writeHead(200, {
          'Content-Length': String(data.length),
          'Accept-Ranges': 'bytes',
          'Content-Type': mime,
        });
        res.end(data);
      } catch {
        res.writeHead(404).end();
      }
    });

if (server) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = remote || `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({ headless: true });

async function setupContext(options = {}) {
  const ctx = await browser.newContext(options);
  await ctx.route('https://pepper-chat.oilgaterealty.workers.dev/**', r => r.abort());
  return ctx;
}

async function runSafetyAndCoreChecks(ctx, file, { testBooking = false, checkAnimations = false } = {}) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.stack || e.message));

  await page.addInitScript(() => {
    window.__openedUrls = [];
    window.open = (u) => {
      window.__openedUrls.push(String(u));
      return null;
    };
  });

  await page.goto(new URL(file, base).href, { waitUntil: 'load' });
  await page.waitForSelector('.pepper-fab');

  // Basic safety & layout integrity
  assert.equal(await page.locator('a[href^="tel:"]').count(), 0, `${file} tel link`);
  assert.doesNotMatch(
    await page.evaluate(() => document.body.innerText.normalize('NFKC')),
    /lodgify|(?:\+?1[\s().-]*)?\d{3}[\s().-]*\d{3}[\s().-]*\d{4}|call your host/i,
    `${file} leaked forbidden text`
  );
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${file} horizontal overflow`);

  // Check broken images
  await page.evaluate(async () => {
    for (const img of document.querySelectorAll('img')) {
      img.scrollIntoView({ behavior: 'instant' });
    }
    await new Promise(r => setTimeout(r, 250));
  });
  const brokenImgs = await page.evaluate(() =>
    [...document.querySelectorAll('img')]
      .filter(i => i.complete && i.naturalWidth === 0)
      .map(i => i.getAttribute('src'))
  );
  assert.deepEqual(brokenImgs, [], `${file} broken images: ${brokenImgs.join(', ')}`);

  // Launcher asset & no overlap with booking button
  const fabSrc = await page.locator('.pepper-fab-head').getAttribute('src');
  assert.match(fabSrc, /pepper-head\.webp$/);
  assert.doesNotMatch(fabSrc, /pepper-head-3d\.webp/);

  await page.evaluate(() => window.scrollTo(0, 0));
  const overlap = await page.evaluate(() => {
    const fab = document.querySelector('.pepper-fab')?.getBoundingClientRect();
    const resBtn = document.querySelector('form[data-book] .btn-reserve')?.getBoundingClientRect();
    if (!fab || !resBtn) return false;
    return !(fab.right <= resBtn.left || fab.left >= resBtn.right || fab.bottom <= resBtn.top || fab.top >= resBtn.bottom);
  });
  assert.equal(overlap, false, `${file} Pepper launcher overlapped Reserve button`);

  // Open Pepper drawer
  await page.locator('.pepper-fab').click();
  await page.waitForSelector('#pepper-drawer:not([hidden])');
  const titleText = (await page.locator('.pepper-head-title').innerText()).trim();
  assert.equal(titleText, 'Pepper Oilgate Vacation Rentals Concierge');
  assert.doesNotMatch(await page.locator('.pepper-head').innerText(), /Akron Concierge/i);

  // Verify default scope is General (no hidden Unit 1 fallback)
  assert.equal(await page.locator('.pepper-scope-trigger').getAttribute('data-scope-value'), 'general');
  assert.match(await page.locator('.pepper-scope-name').innerText(), /General/);

  // Verify Quick Questions dropdown works
  await page.locator('.pepper-chips-box summary').click();
  await page.locator('.pepper-taps button', { hasText: 'Parking' }).click();
  assert.match(await page.locator('.pepper-msg--assistant').last().innerText(), /Oakdale Unit 1.*Oakdale Unit 2.*Parkgate/s);

  // Safety checks: phone leak, card, price
  for (const [q, rx] of [
    ['What is the host phone number?', /oilgaterealty@gmail\.com/],
    ['My card is 4111 1111 1111 1111', /oilgaterealty@gmail\.com/],
    ['What is the exact price for my dates?', /Reserve/],
  ]) {
    await page.locator('#pepper-message').fill(q);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const reply = await page.locator('.pepper-msg--assistant').last().innerText();
    assert.match(reply, rx);
    assert.doesNotMatch(reply, /4111|\$/);
  }

  // Exact 3-turn bug check in General: pets ok? -> weed cool? -> how about weed? -> unknown topic
  await page.locator('#pepper-message').fill('pets ok?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  assert.match(await page.locator('.pepper-msg--assistant').last().innerText(), /pet-free|not allowed/i);

  await page.locator('#pepper-message').fill('weed cool?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const weed1 = await page.locator('.pepper-msg--assistant').last().innerText();
  assert.match(weed1, /no cigarette smoking|house rules/i);
  assert.doesNotMatch(weed1, /pet-free/i);

  await page.locator('#pepper-message').fill('how about weed?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const weed2 = await page.locator('.pepper-msg--assistant').last().innerText();
  assert.match(weed2, /no cigarette smoking|house rules/i);
  assert.doesNotMatch(weed2, /pet-free/i);

  // Switch optional property to Parkgate via styled picker and repeat the 3-turn check
  await page.locator('.pepper-scope-trigger').click();
  await page.locator('[data-scope-id="728474"]').click();
  assert.equal(await page.locator('.pepper-scope-trigger').getAttribute('data-scope-value'), '728474');

  await page.locator('#pepper-message').fill('pets ok?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  assert.match(await page.locator('.pepper-msg--assistant').last().innerText(), /pet-free|not allowed/i);

  await page.locator('#pepper-message').fill('weed cool?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const pgWeed = await page.locator('.pepper-msg--assistant').last().innerText();
  assert.match(pgWeed, /no cigarette smoking|house rules/i);
  assert.doesNotMatch(pgWeed, /pet-free/i);

  // Genuine contextual follow-up vs unrelated unknown topic
  await page.locator('#pepper-message').fill('Where do we park?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.locator('#pepper-message').fill('what about Unit 2?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  assert.match(await page.locator('.pepper-msg--assistant').last().innerText(), /driveway parking/i);

  await page.locator('#pepper-message').fill('do you have a helicopter pad?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  assert.match(await page.locator('.pepper-msg--assistant').last().innerText(), /oilgaterealty@gmail\.com/);

  // Close drawer cleanly
  await page.locator('.pepper-close').click();
  await page.waitForSelector('#pepper-drawer[hidden]');

  // Matched price comparison checks
  if (file === 'index.html') {
    assert.equal(await page.locator('#pricing [data-channel="direct"]').innerText(), '$127');
    assert.equal(await page.locator('#pricing [data-channel="airbnb"]').innerText(), '$134');
    assert.equal(await page.locator('#pricing [data-channel="vrbo"]').innerText(), '—');
    assert.equal(await page.locator('#pricing [data-channel="booking"]').innerText(), '—');
    assert.match(await page.locator('#pricing [data-price-scope-note]').innerText(), /Parkgate: \$144 Direct only/);
  } else if (file === 'oilgate-at-parkgate.html') {
    assert.equal(await page.locator('#pricing [data-channel="direct"]').innerText(), '$144');
    assert.equal(await page.locator('#pricing [data-channel="airbnb"]').innerText(), '—');
    assert.match(await page.locator('#pricing [data-price-scope-note]').innerText(), /Direct only/);
  }

  // Yellow scrollbar check on unit pages
  if (file !== 'index.html') {
    const sb = await page.evaluate(() => {
      const tr = document.querySelector('.kinetic-track');
      const cs = tr ? getComputedStyle(tr) : null;
      return cs ? { w: cs.scrollbarWidth, c: cs.scrollbarColor } : null;
    });
    assert.ok(sb && sb.w === 'thin', `${file} expected scrollbar-width: thin, got ${JSON.stringify(sb)}`);
  }

  // Booking URL safety check without actually navigating or booking
  if (testBooking) {
    await page.locator('[name="arrival"]').fill('2027-03-08');
    await page.locator('[name="departure"]').fill('2027-03-11');
    await page.locator('form[data-book] button[type="submit"]').click();
    const opened = await page.evaluate(() => window.__openedUrls);
    assert.equal(opened.length, 1, `${file} booking submit did not open URL`);
    assert.match(opened[0], /^https:\/\/checkout\.lodgify\.com\/en\/ogr\/(603326|603323|728474)\/reservation\?.*currency=USD/);
  }

  // Check moving opaque backdrops on homepage
  if (checkAnimations && file === 'index.html') {
    const canMove = await page.evaluate(async () => {
      const rCanvas = document.querySelector('#rentals canvas.wave-mesh-canvas[data-bg-style="floating-orbs"]');
      const eCanvas = document.querySelector('#experience canvas.experience-motion-canvas');
      if (!rCanvas || !eCanvas) return { ok: false };
      rCanvas.scrollIntoView({ behavior: 'instant' });
      await new Promise(r => setTimeout(r, 120));
      const snap1 = rCanvas.toDataURL();
      await new Promise(r => setTimeout(r, 550));
      const snap2 = rCanvas.toDataURL();
      eCanvas.scrollIntoView({ behavior: 'instant' });
      await new Promise(r => setTimeout(r, 120));
      const exp1 = eCanvas.toDataURL();
      await new Promise(r => setTimeout(r, 550));
      const exp2 = eCanvas.toDataURL();
      return { ok: true, rentalsMoved: snap1 !== snap2, expMoved: exp1 !== exp2 };
    });
    assert.equal(canMove.ok, true);
    assert.equal(canMove.rentalsMoved, true, 'Rentals floating-orbs backdrop must visibly animate');
    assert.equal(canMove.expMoved, true, 'Experience motion backdrop must visibly animate');
  }

  assert.deepEqual(errors, [], `${file} runtime page errors: ${errors.join('\n')}`);
  await page.close();
}

try {
  // 1. Mobile (390x844) across root + all 3 live property pages
  const mobileCtx = await setupContext({ viewport: { width: 390, height: 844 } });
  for (const file of ['index.html', 'unit-1-at-oilgate-at-oakdale.html', 'unit-2-at-oilgate-at-oakdale.html', 'oilgate-at-parkgate.html']) {
    await runSafetyAndCoreChecks(mobileCtx, file, { testBooking: true });
    console.log('PASS mobile safety + topic-switch + matched rates + booking URL:', file);
  }
  await mobileCtx.close();

  // 2. Desktop (1440x900) root + unit-1 + full-clip playback verification
  const desktopCtx = await setupContext({ viewport: { width: 1440, height: 900 } });
  await runSafetyAndCoreChecks(desktopCtx, 'index.html', { testBooking: true, checkAnimations: true });
  await runSafetyAndCoreChecks(desktopCtx, 'unit-1-at-oilgate-at-oakdale.html');

  // Full-clip video playback & rapid-queue & close/reopen test
  const clipPage = await desktopCtx.newPage();
  const clipErrors = [];
  clipPage.on('pageerror', e => clipErrors.push(e.stack || e.message));
  await clipPage.goto(new URL('index.html', base).href, { waitUntil: 'load' });
  const supportsH264 = await clipPage.evaluate(() => {
    const v = document.createElement('video');
    return v.canPlayType('video/mp4; codecs="avc1.42E01E"') !== '';
  });

  await clipPage.locator('.pepper-fab').click();
  await clipPage.waitForSelector('#pepper-drawer:not([hidden])');
  await clipPage.locator('#pepper-message').fill('Are pets allowed?');
  await clipPage.getByRole('button', { name: 'Send', exact: true }).click();

  // Immediate reply text regardless of clip duration
  assert.match(await clipPage.locator('.pepper-msg--assistant').last().innerText(), /pet-free/);
  assert.equal(await clipPage.locator('.pepper-stage').getAttribute('data-state'), 'talking');
  assert.equal(await clipPage.locator('.pepper-stage').getAttribute('data-clip-active'), 'true');

  if (supportsH264) {
    await clipPage.waitForFunction(() => {
      const v = document.querySelector('.pepper-video');
      return v && Number.isFinite(v.duration) && v.duration > 10;
    });
    const vidInfo = await clipPage.evaluate(() => {
      const v = document.querySelector('.pepper-video');
      return { src: v.currentSrc || v.src, loop: v.loop, duration: v.duration };
    });
    assert.match(vidInfo.src, /pepper-talking\.mp4/);
    assert.equal(vidInfo.loop, false, 'Activated clip must NOT loop unexpectedly');
    assert.ok(vidInfo.duration >= 14.5, `Expected ~15s clip, got ${vidInfo.duration}`);

    // Rapid second question at 1.5s must coalesce without cutting or resetting current clip
    await clipPage.waitForTimeout(1500);
    const tBefore = await clipPage.evaluate(() => document.querySelector('.pepper-video').currentTime);
    await clipPage.locator('#pepper-message').fill('Where do we park?');
    await clipPage.getByRole('button', { name: 'Send', exact: true }).click();
    assert.match(await clipPage.locator('.pepper-msg--assistant').last().innerText(), /Oakdale Unit 1/);
    assert.equal(await clipPage.locator('.pepper-stage').getAttribute('data-queue-size'), '1');
    const tAfter = await clipPage.evaluate(() => document.querySelector('.pepper-video').currentTime);
    assert.ok(tAfter >= tBefore, 'Rapid submit prematurely reset playing video');

    // Still playing at 4s and 9s (no 3.2s premature revert!)
    await clipPage.waitForTimeout(3500);
    assert.equal(await clipPage.locator('.pepper-stage').getAttribute('data-clip-active'), 'true');
    await clipPage.waitForTimeout(4500);
    assert.equal(await clipPage.locator('.pepper-stage').getAttribute('data-clip-active'), 'true');

    // Wait for natural clip #1 completion (~15s total) -> queued clip #2 starts cleanly
    await clipPage.waitForFunction(
      () => Number(document.querySelector('.pepper-stage')?.getAttribute('data-clip-completions') || 0) >= 1,
      null,
      { timeout: 12000 }
    );

    // Close & reopen during queued clip #2 must pause cleanly and stay active on reopen
    await clipPage.locator('.pepper-close').click();
    await clipPage.waitForSelector('#pepper-drawer[hidden]');
    await clipPage.waitForTimeout(600);
    await clipPage.locator('.pepper-fab').click();
    await clipPage.waitForSelector('#pepper-drawer:not([hidden])');
    assert.equal(await clipPage.locator('.pepper-stage').getAttribute('data-clip-active'), 'true');
  } else {
    // Still fallback dwell >=10s when codec unsupported
    await clipPage.waitForTimeout(5000);
    assert.equal(await clipPage.locator('.pepper-stage').getAttribute('data-clip-active'), 'true');
    await clipPage.waitForFunction(
      () => Number(document.querySelector('.pepper-stage')?.getAttribute('data-clip-completions') || 0) >= 1,
      null,
      { timeout: 10000 }
    );
  }
  await clipPage.locator('.pepper-close').click();
  await clipPage.waitForSelector('#pepper-drawer[hidden]');
  assert.deepEqual(clipErrors, []);
  await clipPage.close();
  await desktopCtx.close();
  console.log('PASS desktop + full-clip playback + rapid queue + close/reopen');

  // 3. Reduced-motion check (>=10s dwell in still mode)
  const rmCtx = await setupContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const rmPage = await rmCtx.newPage();
  await rmPage.goto(new URL('index.html', base).href, { waitUntil: 'load' });
  await rmPage.locator('.pepper-fab').click();
  await rmPage.waitForSelector('#pepper-drawer:not([hidden])');
  assert.equal(await rmPage.locator('.pepper-stage').getAttribute('data-media-mode'), 'still');
  await rmPage.locator('#pepper-message').fill('Are pets allowed?');
  await rmPage.getByRole('button', { name: 'Send', exact: true }).click();
  assert.equal(await rmPage.locator('.pepper-stage').getAttribute('data-state'), 'talking');
  await rmPage.waitForTimeout(4000);
  assert.equal(await rmPage.locator('.pepper-stage').getAttribute('data-state'), 'talking');
  await rmPage.waitForFunction(
    () => Number(document.querySelector('.pepper-stage')?.getAttribute('data-clip-completions') || 0) >= 1,
    null,
    { timeout: 10000 }
  );
  await rmPage.locator('.pepper-close').click();
  await rmPage.waitForSelector('#pepper-drawer[hidden]');
  await rmCtx.close();
  console.log('PASS reduced-motion still dwell (>=10s)');

  // 4. Autoplay-blocked media fallback check
  const blockCtx = await setupContext({ viewport: { width: 1280, height: 800 } });
  const blockPage = await blockCtx.newPage();
  const blockErrors = [];
  blockPage.on('pageerror', e => blockErrors.push(e.stack || e.message));
  await blockPage.addInitScript(() => {
    HTMLMediaElement.prototype.play = function () {
      return Promise.reject(new DOMException('NotAllowedError', 'NotAllowedError'));
    };
  });
  await blockPage.goto(new URL('index.html', base).href, { waitUntil: 'load' });
  await blockPage.locator('.pepper-fab').click();
  await blockPage.waitForSelector('#pepper-drawer:not([hidden])');
  await blockPage.locator('#pepper-message').fill('Are pets allowed?');
  await blockPage.getByRole('button', { name: 'Send', exact: true }).click();
  await blockPage.waitForFunction(() => document.querySelector('.pepper-stage')?.getAttribute('data-media-mode') === 'still');
  assert.match(await blockPage.locator('.pepper-msg--assistant').last().innerText(), /pet-free/);
  assert.deepEqual(blockErrors, []);
  await blockPage.locator('.pepper-close').click();
  await blockPage.waitForSelector('#pepper-drawer[hidden]');
  await blockCtx.close();
  console.log('PASS autoplay-blocked still fallback + close usability');

  if (process.env.PEPPER_SCREENSHOT) {
    const ssCtx = await setupContext({ viewport: { width: 1440, height: 900 } });
    const ssPage = await ssCtx.newPage();
    await ssPage.goto(new URL('index.html', base).href, { waitUntil: 'load' });
    await ssPage.screenshot({ path: process.env.PEPPER_SCREENSHOT, fullPage: false });
    await ssCtx.close();
  }
} finally {
  await browser.close();
  if (server) await new Promise(resolve => server.close(resolve));
}
