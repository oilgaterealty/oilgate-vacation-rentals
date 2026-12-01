import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import assert from 'node:assert/strict';

const remote = process.env.PEPPER_SITE;
const server = remote ? null : createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  if (path.includes('..')) { res.writeHead(400).end(); return; }
  try {
    const data = await readFile(new URL('..' + (path === '/' ? '/index.html' : path), import.meta.url));
    res.setHeader('Content-Type', { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }[extname(path)] || 'application/octet-stream');
    res.end(data);
  } catch {
    res.writeHead(404).end();
  }
});
if (server) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = remote || `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({ headless: true });

try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  for (const file of ['index.html', 'unit-1-at-oilgate-at-oakdale.html', 'unit-2-at-oilgate-at-oakdale.html', 'oilgate-at-parkgate.html']) {
    const errors = [];
    page.removeAllListeners('pageerror');
    page.on('pageerror', e => errors.push(e.stack));
    await page.goto(new URL(file, base).href, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);

    // No phone links, no Pepper widget, no Updated date stamp
    assert.equal(await page.locator('a[href^="tel:"]').count(), 0);
    assert.equal(await page.locator('[data-concierge], .pepper-panel').count(), 0);
    assert.equal(await page.locator('[data-prices-checked]').count(), 0);

    // All 4 price comparison tiles must show real $>0 numbers (never blank or dash) and Direct must beat every OTA
    const vals = await page.locator('[data-price-val]').evaluateAll(els =>
      els.map(el => ({ ch: el.getAttribute('data-channel'), text: el.textContent.trim() }))
    );
    assert.equal(vals.length, 4, `${file} must render 4 price comparison tiles`);
    const parsed = {};
    for (const { ch, text } of vals) {
      assert.match(text, /^\$\d+$/, `${file} channel ${ch} must not be blank or dash (got "${text}")`);
      parsed[ch] = Number(text.slice(1));
    }
    for (const ota of ['airbnb', 'vrbo', 'booking']) {
      assert.ok(parsed.direct < parsed[ota], `${file} direct ($${parsed.direct}) must beat ${ota} ($${parsed[ota]})`);
    }

    // Reserve form + mobile layout check
    assert.equal(await page.locator('form[data-book]').count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    const ownErrors = errors.filter(x => !x.includes('app.lodgify.com'));
    assert.deepEqual(ownErrors, []);
    console.log('PASS Pepper-free guest page, real non-blank price comparison, Direct cheapest, and mobile layout:', file, parsed);
  }
  if (process.env.PEPPER_SCREENSHOT) await page.screenshot({ path: process.env.PEPPER_SCREENSHOT, fullPage: false });
} finally {
  await browser.close();
  if (server) await new Promise(resolve => server.close(resolve));
}
