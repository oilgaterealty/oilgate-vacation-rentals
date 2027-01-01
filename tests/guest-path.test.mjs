import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  calculateStayQuote,
  getAkronTodayIso,
  PROPERTIES as CORE_PROPERTIES,
  DEFAULT_TAX_RATE,
  resolveNightlyRateCents,
  parseCheckoutUrlMode,
} from '../payments/payments-core.js';
import {
  SAFE as PEPPER_SAFE,
  answer as pepperAnswer,
  detectIntent as pepperDetectIntent,
  safeReply as pepperSafeReply,
} from '../v5-preview/assets/pepper-core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const V5_JS_SRC = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.js'), 'utf8');

const pad2 = n => String(n).padStart(2, '0');
function localIsoOffset(days = 0) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function akronIsoOffset(days = 0, now = new Date()) {
  const todayIso = getAkronTodayIso(now);
  const [y, m, d] = todayIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}
function createFakeDateClass(fixedNow) {
  const RealDate = Date;
  const fixedMs = fixedNow instanceof RealDate ? fixedNow.getTime() : new RealDate(fixedNow).getTime();
  return class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixedMs);
      else super(...args);
    }
    static now() {
      return fixedMs;
    }
  };
}

const FUTURE_U1_IN = localIsoOffset(10);
const FUTURE_U1_OUT = localIsoOffset(12);
const FUTURE_U2_IN = localIsoOffset(20);
const FUTURE_U2_OUT = localIsoOffset(23);
const FUTURE_PG_IN = localIsoOffset(30);
const FUTURE_PG_OUT = localIsoOffset(33);

const PROPERTY_PAGES = [
  {
    file: 'unit-1-at-oilgate-at-oakdale.html',
    name: 'Oakdale / Unit 1',
    stayId: '603326',
    mismatchQuery: `?stay=728474&checkin=${FUTURE_U1_IN}&checkout=${FUTURE_U1_OUT}&guests=4&ref=FRIEND25`,
    expectedArrival: FUTURE_U1_IN,
    expectedDeparture: FUTURE_U1_OUT,
    expectedGuests: '4',
    expectedRef: 'FRIEND25',
  },
  {
    file: 'unit-2-at-oilgate-at-oakdale.html',
    name: 'Oakdale / Unit 2',
    stayId: '603323',
    mismatchQuery: `?unit=unit-1&arrival=${FUTURE_U2_IN}&departure=${FUTURE_U2_OUT}&adults=5`,
    expectedArrival: FUTURE_U2_IN,
    expectedDeparture: FUTURE_U2_OUT,
    expectedGuests: '5',
    expectedRef: null,
  },
  {
    file: 'oilgate-at-parkgate.html',
    name: 'Oilgate at Parkgate',
    stayId: '728474',
    mismatchQuery: `?property=603326&checkin=${FUTURE_PG_IN}&checkout=${FUTURE_PG_OUT}&guests=3`,
    expectedArrival: FUTURE_PG_IN,
    expectedDeparture: FUTURE_PG_OUT,
    expectedGuests: '3',
    expectedRef: null,
  },
];

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach(c => set.add(c)),
    remove: (...cls) => cls.forEach(c => set.delete(c)),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c);
        return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return Boolean(force);
    },
    contains: c => set.has(c),
  };
}

function createElement({ id = '', attrs = {}, dataset = {}, value = '', textContent = '', options = [], onFocus = null } = {}) {
  const listeners = new Map();
  const attrMap = new Map(Object.entries(attrs));
  if (id && !attrMap.has('id')) attrMap.set('id', id);
  const el = {
    id,
    value,
    min: '',
    src: '',
    alt: '',
    hidden: false,
    noValidate: false,
    textContent,
    dataset: { ...dataset },
    options,
    classList: createClassList(),
    getAttribute: k => (attrMap.has(k) ? attrMap.get(k) : null),
    setAttribute: (k, v) => {
      attrMap.set(k, String(v));
      if (k === 'id') el.id = String(v);
    },
    removeAttribute: k => {
      attrMap.delete(k);
      if (k === 'id') el.id = '';
    },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent: (event) => {
      const fns = listeners.get(event.type) || [];
      for (const fn of fns) fn(event);
    },
    click() {
      this.dispatchEvent({ type: 'click', target: this, preventDefault() {} });
    },
    focus() {
      if (onFocus) onFocus(el);
    },
    contains() { return false; },
  };
  return el;
}

function runV5Runtime({ pathname, search, stayId, withStayPicker = false, pickerOptionIds = ['603326', '603323', '728474'], now = null }) {
  let focusedEl = null;
  const trackFocus = (el) => { focusedEl = el; };
  const stayInput = createElement({ value: stayId, attrs: { name: 'stay', type: 'hidden' } });
  const arrivalInput = createElement({ id: `stay-${stayId}-in`, attrs: { name: 'arrival', type: 'date' }, onFocus: trackFocus });
  const departureInput = createElement({ id: `stay-${stayId}-out`, attrs: { name: 'departure', type: 'date' }, onFocus: trackFocus });
  const guestsSelect = createElement({
    value: '2',
    attrs: { name: 'guests' },
    options: ['1', '2', '3', '4', '5', '6'].map(v => ({ value: v })),
  });
  const msgEl = createElement();

  const optionMeta = {
    '603326': {
      id: 'home-opt-603326',
      name: 'Oakdale / Unit 1',
      facts: '3 Bedrooms · 3 Beds · 1 Bathroom · Up to 6 guests',
      img: 'v4-preview/photos/u1/hero.webp',
      alt: 'Front exterior of Oakdale Unit 1',
      summary: 'Unit 1 summary',
    },
    '603323': {
      id: 'home-opt-603323',
      name: 'Oakdale / Unit 2',
      facts: '3 Bedrooms · 3 Beds · 1 Bathroom · Up to 6 guests',
      img: 'v4-preview/photos/u2/hero.webp',
      alt: 'Exterior view of Oakdale Unit 2',
      summary: 'Unit 2 summary',
    },
    '728474': {
      id: 'home-opt-728474',
      name: 'Oilgate at Parkgate',
      facts: '3 Bedrooms · 3 Beds · 1 Bathroom · Up to 6 guests',
      img: 'v4-preview/photos/pg/hero.webp',
      alt: 'Front exterior of Oilgate at Parkgate',
      summary: 'Parkgate summary',
    },
  };

  let picker = null;
  let pickerOptions = [];
  let triggerName = null;
  let triggerMeta = null;

  if (withStayPicker) {
    const trigger = createElement({ attrs: { 'aria-expanded': 'false' } });
    const popover = createElement();
    popover.hidden = true;
    const listbox = createElement();
    const triggerThumb = createElement();
    triggerName = createElement({ textContent: optionMeta[stayId]?.name || '' });
    triggerMeta = createElement({ textContent: optionMeta[stayId]?.facts || '' });
    const previewImg = createElement();
    const previewTitle = createElement();
    const previewDesc = createElement();

    pickerOptions = pickerOptionIds.map(optId => {
      const m = optionMeta[optId];
      return createElement({
        id: m.id,
        attrs: {
          role: 'option',
          'aria-selected': optId === stayId ? 'true' : 'false',
          'data-id': optId,
        },
        dataset: {
          id: optId,
          name: m.name,
          facts: m.facts,
          img: m.img,
          alt: m.alt,
          summary: m.summary,
        },
      });
    });

    picker = {
      contains: () => false,
      querySelector: (sel) => {
        if (sel === 'input[name="stay"]') return stayInput;
        if (sel === '.stay-trigger') return trigger;
        if (sel === '.stay-popover') return popover;
        if (sel === '[role="listbox"]') return listbox;
        if (sel === '.stay-trigger-thumb') return triggerThumb;
        if (sel === '.stay-trigger-name') return triggerName;
        if (sel === '.stay-trigger-meta') return triggerMeta;
        if (sel === '[data-preview-img]') return previewImg;
        if (sel === '[data-preview-title]') return previewTitle;
        if (sel === '[data-preview-desc]') return previewDesc;
        const optMatch = sel.match(/^\[role="option"\]\[data-id="([^"]+)"\]$/);
        if (optMatch) return pickerOptions.find(o => o.dataset.id === optMatch[1]) || null;
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel === '[role="option"]') return pickerOptions;
        return [];
      },
    };
  }

  const form = createElement();
  form.querySelector = (sel) => {
    if (sel === '[name="arrival"]') return arrivalInput;
    if (sel === '[name="departure"]') return departureInput;
    if (sel === '[name="guests"]') return guestsSelect;
    if (sel === '[data-book-msg]') return msgEl;
    if (sel === 'input[name="stay"]' || sel === '[name="stay"]') return stayInput;
    if (sel === '[data-stay-picker]') return picker;
    const nestedOpt = sel.match(/^\[data-stay-picker\]\s+\[role="option"\]\[data-id="([^"]+)"\]$/);
    if (nestedOpt) return picker ? picker.querySelector(`[role="option"][data-id="${nestedOpt[1]}"]`) : null;
    return null;
  };

  const storageMap = new Map();
  const localStorage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: k => storageMap.delete(k),
  };

  let assignedUrl = null;
  const location = {
    origin: 'https://vacationrentals.oilgaterealty.com',
    pathname,
    search,
    assign: (url) => { assignedUrl = url; },
  };

  const document = {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel === '[data-stay-picker]') return picker ? [picker] : [];
      if (sel === 'form[data-book]') return [form];
      return [];
    },
    addEventListener: () => {},
    body: { style: {} },
  };

  const windowObj = {
    matchMedia: () => ({ matches: true }),
    localStorage,
    location,
    addEventListener: () => {},
  };

  const SandboxDate = now !== null ? createFakeDateClass(now) : Date;
  const sandbox = {
    window: windowObj,
    document,
    location,
    URL,
    URLSearchParams,
    Date: SandboxDate,
    Intl,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    Error,
    encodeURIComponent,
    fetch: async () => ({ ok: true, json: async () => ({ enabled: true }) }),
    console,
    setTimeout,
    clearTimeout,
  };

  vm.runInNewContext(V5_JS_SRC, sandbox, { filename: 'v5-preview/assets/v5.js' });

  const submitForm = () => {
    assignedUrl = null;
    focusedEl = null;
    let prevented = false;
    form.dispatchEvent({
      type: 'submit',
      preventDefault() { prevented = true; },
    });
    return { prevented, assignedUrl, focusedEl };
  };

  return {
    form,
    stayInput,
    arrivalInput,
    departureInput,
    guestsSelect,
    msgEl,
    pickerOptions,
    triggerName,
    triggerMeta,
    localStorage,
    submitForm,
    getFocusedEl: () => focusedEl,
  };
}

test('1. Property page header links point Pricing/FAQ to on-page anchors and keep Rentals/Experience on index.html', () => {
  for (const page of PROPERTY_PAGES) {
    const html = fs.readFileSync(path.join(ROOT, page.file), 'utf8');
    const navMatch = html.match(/<nav aria-label="Main">[\s\S]*?<\/nav>/);
    assert.ok(navMatch, `${page.file} must have <nav aria-label="Main">`);
    const nav = navMatch[0];

    assert.ok(nav.includes('<a href="index.html#rentals">Rentals</a>'), `${page.file} must keep Rentals pointed to index.html#rentals`);
    assert.ok(nav.includes('<a href="index.html#experience">Experience</a>'), `${page.file} must keep Experience pointed to index.html#experience`);
    assert.ok(nav.includes('<a href="#pricing">Pricing</a>'), `${page.file} must point Pricing to #pricing`);
    assert.ok(nav.includes('<a href="#faq">FAQ</a>'), `${page.file} must point FAQ to #faq`);
    assert.equal(nav.includes('index.html#pricing'), false, `${page.file} must not point Pricing to index.html#pricing`);
    assert.equal(nav.includes('index.html#faq'), false, `${page.file} must not point FAQ to index.html#faq`);

    assert.ok(html.includes('id="pricing"'), `${page.file} must contain #pricing section`);
    assert.ok(html.includes('id="faq"'), `${page.file} must contain #faq section`);
  }
});

test('2. Property page footer Reserve direct link points to on-page #availability (never /#availability)', () => {
  for (const page of PROPERTY_PAGES) {
    const html = fs.readFileSync(path.join(ROOT, page.file), 'utf8');
    const footerMatch = html.match(/<footer class="site-footer"[\s\S]*?<\/footer>/);
    assert.ok(footerMatch, `${page.file} must have <footer class="site-footer">`);
    const footer = footerMatch[0];

    assert.ok(footer.includes('<a href="#availability">Reserve direct</a>'), `${page.file} footer must link Reserve direct to #availability`);
    assert.equal(footer.includes('href="/#availability"'), false, `${page.file} footer must not link Reserve direct to /#availability`);
    assert.ok(html.includes('id="availability"'), `${page.file} must contain #availability section`);
    assert.ok(html.includes(`<input type="hidden" name="stay" value="${page.stayId}">`), `${page.file} must hardcode stay=${page.stayId}`);
    assert.equal(html.includes('data-stay-picker'), false, `${page.file} must not render [data-stay-picker]`);
  }
});

test('3. Mismatched ?stay=, ?unit=, and ?property= params never overwrite hardcoded stay ID on single-property pages', () => {
  for (const page of PROPERTY_PAGES) {
    const state = runV5Runtime({
      pathname: `/${page.file}`,
      search: page.mismatchQuery,
      stayId: page.stayId,
      withStayPicker: false,
    });

    assert.equal(
      state.stayInput.value,
      page.stayId,
      `${page.file}${page.mismatchQuery} must keep hidden stay=${page.stayId}`
    );
    assert.equal(state.arrivalInput.value, page.expectedArrival, `${page.file} must preserve check-in pre-fill`);
    assert.equal(state.departureInput.value, page.expectedDeparture, `${page.file} must preserve check-out pre-fill`);
    assert.equal(state.guestsSelect.value, page.expectedGuests, `${page.file} must preserve guest count pre-fill`);
    if (page.expectedRef) {
      assert.equal(state.localStorage.getItem('ovr_referral_code'), page.expectedRef, `${page.file} must preserve ref capture`);
    }

    const { prevented, assignedUrl } = state.submitForm();
    assert.equal(prevented, true, `${page.file} submit handler must intercept form submit`);
    assert.ok(assignedUrl, `${page.file} submit handler must navigate to direct checkout`);

    const checkoutUrl = new URL(assignedUrl);
    assert.equal(checkoutUrl.pathname, '/direct/checkout.html');
    assert.equal(checkoutUrl.searchParams.get('stay'), page.stayId, `${page.file} must submit stay=${page.stayId}`);
    assert.equal(checkoutUrl.searchParams.get('arrival'), page.expectedArrival);
    assert.equal(checkoutUrl.searchParams.get('departure'), page.expectedDeparture);
    assert.equal(checkoutUrl.searchParams.get('guests'), page.expectedGuests);
    if (page.expectedRef) {
      assert.equal(checkoutUrl.searchParams.get('ref'), page.expectedRef);
    }
  }
});

test('4. Homepage index.html?unit=parkgate still selects Parkgate (728474) in [data-stay-picker] and updates hidden stay input', () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(indexHtml.includes('data-stay-picker'), 'index.html must contain [data-stay-picker]');
  assert.ok(indexHtml.includes('data-id="728474"'), 'index.html stay picker must contain Parkgate option');

  const state = runV5Runtime({
    pathname: '/index.html',
    search: `?unit=parkgate&checkin=${FUTURE_U1_IN}&checkout=${FUTURE_U1_OUT}&guests=4`,
    stayId: '603326',
    withStayPicker: true,
  });

  assert.equal(state.stayInput.value, '728474', 'index.html?unit=parkgate must update hidden stay input to 728474');
  assert.equal(state.triggerName.textContent, 'Oilgate at Parkgate', 'index.html?unit=parkgate must update visible picker label');
  const parkgateOpt = state.pickerOptions.find(o => o.dataset.id === '728474');
  assert.equal(parkgateOpt.getAttribute('aria-selected'), 'true', 'Parkgate option must be aria-selected="true"');
  assert.equal(state.arrivalInput.value, FUTURE_U1_IN);
  assert.equal(state.departureInput.value, FUTURE_U1_OUT);
  assert.equal(state.guestsSelect.value, '4');

  const { assignedUrl } = state.submitForm();
  const checkoutUrl = new URL(assignedUrl);
  assert.equal(checkoutUrl.pathname, '/direct/checkout.html');
  assert.equal(checkoutUrl.searchParams.get('stay'), '728474');
});

test('5. Stay picker without a matching option leaves hidden input[name="stay"] unchanged', () => {
  const state = runV5Runtime({
    pathname: '/index.html',
    search: `?stay=728474&checkin=${FUTURE_U1_IN}&checkout=${FUTURE_U1_OUT}`,
    stayId: '603326',
    withStayPicker: true,
    pickerOptionIds: ['603326', '603323'],
  });

  assert.equal(state.stayInput.value, '603326', 'Missing matching option in [data-stay-picker] must not overwrite stay input');
  assert.equal(state.arrivalInput.value, FUTURE_U1_IN, 'Date pre-fill must still work when target option is absent');
  assert.equal(state.departureInput.value, FUTURE_U1_OUT, 'Check-out pre-fill must still work when target option is absent');
});

test('6. Property booking forms declare native checkout fallback without static novalidate, enable form.noValidate at runtime, and initialize outEl.min to tomorrow', () => {
  const todayIso = akronIsoOffset(0);
  const tomorrowIso = akronIsoOffset(1);

  for (const page of PROPERTY_PAGES) {
    const html = fs.readFileSync(path.join(ROOT, page.file), 'utf8');
    const formTag = html.match(/<form\b[^>]*\bdata-book\b[^>]*>/i)?.[0] || '';
    assert.ok(formTag, `${page.file} must render <form data-book>`);
    assert.match(
      formTag,
      /\baction="\/direct\/checkout\.html"/i,
      `${page.file} must set action="/direct/checkout.html" on <form data-book>`
    );
    assert.match(
      formTag,
      /\bmethod="get"/i,
      `${page.file} must set method="get" on <form data-book>`
    );
    assert.doesNotMatch(
      formTag,
      /\bnovalidate\b/i,
      `${page.file} must not set static novalidate on <form data-book> so native validation works without JS`
    );

    const state = runV5Runtime({
      pathname: `/${page.file}`,
      search: '',
      stayId: page.stayId,
    });
    assert.equal(state.form.noValidate, true, `${page.file} must set form.noValidate = true in v5.js`);
    assert.equal(state.arrivalInput.min, todayIso, `${page.file} must initialize arrival min to today`);
    assert.equal(state.departureInput.min, tomorrowIso, `${page.file} must initialize departure min to tomorrow`);
  }
});

test('7. Submitting empty, past, reversed, or 91-night dates blocks navigation and sets accessible inline errors across all property pages', () => {
  const yesterday = akronIsoOffset(-1);
  const today = akronIsoOffset(0);
  const in5 = akronIsoOffset(5);
  const in3 = akronIsoOffset(3);
  const in95 = akronIsoOffset(95);
  const in96 = akronIsoOffset(96);

  for (const page of PROPERTY_PAGES) {
    const state = runV5Runtime({
      pathname: `/${page.file}`,
      search: '',
      stayId: page.stayId,
    });

    // Empty submission
    let res = state.submitForm();
    assert.equal(res.prevented, true, `${page.file} empty submit must call preventDefault`);
    assert.equal(res.assignedUrl, null, `${page.file} empty submit must not navigate`);
    assert.equal(state.arrivalInput.getAttribute('aria-invalid'), 'true', `${page.file} empty submit must mark arrival aria-invalid`);
    assert.equal(state.arrivalInput.getAttribute('aria-describedby'), state.msgEl.id, `${page.file} must link arrival via aria-describedby`);
    assert.equal(res.focusedEl, state.arrivalInput, `${page.file} empty submit must focus arrival`);
    assert.match(state.msgEl.textContent, /check-in and check-out/i, `${page.file} empty submit must show inline error`);

    // Missing check-out only
    state.arrivalInput.value = in5;
    state.departureInput.value = '';
    res = state.submitForm();
    assert.equal(res.assignedUrl, null, `${page.file} missing check-out must not navigate`);
    assert.equal(state.departureInput.getAttribute('aria-invalid'), 'true', `${page.file} missing check-out must mark departure aria-invalid`);
    assert.equal(state.departureInput.getAttribute('aria-describedby'), state.msgEl.id);
    assert.equal(res.focusedEl, state.departureInput, `${page.file} missing check-out must focus departure`);
    assert.match(state.msgEl.textContent, /check-out/i);

    // Past check-in date
    state.arrivalInput.value = yesterday;
    state.departureInput.value = in5;
    res = state.submitForm();
    assert.equal(res.assignedUrl, null, `${page.file} past check-in must not navigate`);
    assert.equal(state.arrivalInput.getAttribute('aria-invalid'), 'true', `${page.file} past check-in must mark arrival aria-invalid`);
    assert.equal(state.arrivalInput.getAttribute('aria-describedby'), state.msgEl.id);
    assert.equal(res.focusedEl, state.arrivalInput, `${page.file} past check-in must focus arrival`);
    assert.match(state.msgEl.textContent, /past/i, `${page.file} past check-in must explain past date error`);

    // Reversed dates (check-out before check-in)
    state.arrivalInput.value = in5;
    state.departureInput.value = in3;
    res = state.submitForm();
    assert.equal(res.assignedUrl, null, `${page.file} reversed dates must not navigate`);
    assert.equal(state.departureInput.getAttribute('aria-invalid'), 'true', `${page.file} reversed dates must mark departure aria-invalid`);
    assert.equal(state.departureInput.getAttribute('aria-describedby'), state.msgEl.id);
    assert.equal(res.focusedEl, state.departureInput, `${page.file} reversed dates must focus departure`);
    assert.match(state.msgEl.textContent, /after check-in/i);

    // Same-day check-out
    state.arrivalInput.value = in5;
    state.departureInput.value = in5;
    res = state.submitForm();
    assert.equal(res.assignedUrl, null, `${page.file} same-day check-out must not navigate`);
    assert.equal(state.departureInput.getAttribute('aria-invalid'), 'true');
    assert.equal(res.focusedEl, state.departureInput);

    // 91-night stay (over 90-night limit)
    state.arrivalInput.value = in5;
    state.departureInput.value = in96;
    res = state.submitForm();
    assert.equal(res.assignedUrl, null, `${page.file} 91-night stay must not navigate`);
    assert.equal(state.departureInput.getAttribute('aria-invalid'), 'true', `${page.file} 91-night stay must mark departure aria-invalid`);
    assert.equal(state.departureInput.getAttribute('aria-describedby'), state.msgEl.id);
    assert.equal(res.focusedEl, state.departureInput, `${page.file} 91-night stay must focus departure`);
    assert.match(state.msgEl.textContent, /90 nights/i);

    // 90-night stay boundary is allowed
    state.arrivalInput.value = in5;
    state.departureInput.value = in95;
    res = state.submitForm();
    assert.ok(res.assignedUrl, `${page.file} 90-night stay should proceed to checkout`);
    assert.equal(state.arrivalInput.getAttribute('aria-invalid'), null);
    assert.equal(state.departureInput.getAttribute('aria-invalid'), null);
    assert.equal(state.msgEl.textContent, '');

    // Same-day check-in (today -> tomorrow) is allowed
    state.arrivalInput.value = today;
    state.departureInput.value = akronIsoOffset(1);
    res = state.submitForm();
    assert.ok(res.assignedUrl, `${page.file} check-in today should proceed to checkout`);
  }
});

test('7b. Booking bar min dates, query validation, and submission follow Akron (America/New_York) across West Coast late evening, UTC after midnight, and DST boundaries', () => {
  // 10:30 PM PT on 2027-02-01 = 1:30 AM ET on 2027-02-02 (Akron today is 2027-02-02)
  const westCoastLateEvening = '2027-02-02T06:30:00Z';
  for (const target of [{ pathname: '/index.html', stayId: '603326', withStayPicker: true }, ...PROPERTY_PAGES.map(p => ({ pathname: `/${p.file}`, stayId: p.stayId }))]) {
    const state = runV5Runtime({ ...target, search: '', now: westCoastLateEvening });
    assert.equal(state.arrivalInput.min, '2027-02-02', `${target.pathname} must set arrival min to Akron today (2027-02-02) at 10:30 PM PT`);
    assert.equal(state.departureInput.min, '2027-02-03', `${target.pathname} must set departure min to Akron tomorrow (2027-02-03) at 10:30 PM PT`);

    // Local West Coast date (2027-02-01) is yesterday in Akron and must be blocked before checkout
    state.arrivalInput.value = '2027-02-01';
    state.departureInput.value = '2027-02-03';
    let res = state.submitForm();
    assert.equal(res.assignedUrl, null, `${target.pathname} must block 2027-02-01 when Akron is already 2027-02-02`);
    assert.equal(state.arrivalInput.getAttribute('aria-invalid'), 'true');
    assert.match(state.msgEl.textContent, /past/i);

    // Editing arrival to Akron today (2027-02-02) clears the error and allows submission
    state.arrivalInput.value = '2027-02-02';
    state.arrivalInput.dispatchEvent({ type: 'input', target: state.arrivalInput });
    assert.equal(state.arrivalInput.getAttribute('aria-invalid'), null, `${target.pathname} must clear error when arrival updated to Akron today`);
    res = state.submitForm();
    assert.ok(res.assignedUrl, `${target.pathname} must allow Akron same-day booking (2027-02-02 -> 2027-02-03)`);

    // Query link with 2027-02-01 must be rejected as past in Akron
    const queryState = runV5Runtime({
      ...target,
      search: '?checkin=2027-02-01&checkout=2027-02-03',
      now: westCoastLateEvening,
    });
    assert.equal(queryState.arrivalInput.value, '', `${target.pathname} must reject past Akron query checkin=2027-02-01`);
    assert.equal(queryState.departureInput.value, '', `${target.pathname} must clear departure for past Akron query checkin`);
    assert.equal(queryState.departureInput.min, '2027-02-03', `${target.pathname} must keep departure min at Akron tomorrow`);
    assert.match(queryState.msgEl.textContent, /past/i);
  }

  // 3:30 AM UTC on 2027-02-02 = 10:30 PM ET on 2027-02-01 (Akron today is still 2027-02-01)
  const utcAfterMidnight = '2027-02-02T03:30:00Z';
  for (const target of [{ pathname: '/index.html', stayId: '603326', withStayPicker: true }, ...PROPERTY_PAGES.map(p => ({ pathname: `/${p.file}`, stayId: p.stayId }))]) {
    const state = runV5Runtime({ ...target, search: '', now: utcAfterMidnight });
    assert.equal(state.arrivalInput.min, '2027-02-01', `${target.pathname} must set arrival min to Akron today (2027-02-01) at 3:30 AM UTC`);
    assert.equal(state.departureInput.min, '2027-02-02', `${target.pathname} must set departure min to Akron tomorrow (2027-02-02) at 3:30 AM UTC`);

    // Same-day Akron check-in (2027-02-01 -> 2027-02-02) must succeed
    state.arrivalInput.value = '2027-02-01';
    state.departureInput.value = '2027-02-02';
    const res = state.submitForm();
    assert.ok(res.assignedUrl, `${target.pathname} must allow same-day Akron booking (2027-02-01 -> 2027-02-02) at 3:30 AM UTC`);

    // Clearing arrival must reset departure min to Akron tomorrow (2027-02-02)
    state.arrivalInput.value = '';
    state.arrivalInput.dispatchEvent({ type: 'change', target: state.arrivalInput });
    assert.equal(state.departureInput.min, '2027-02-02', `${target.pathname} clearing arrival must reset departure min to Akron tomorrow`);

    // Query link for same-day Akron stay must pre-fill validly
    const queryState = runV5Runtime({
      ...target,
      search: '?checkin=2027-02-01&checkout=2027-02-02',
      now: utcAfterMidnight,
    });
    assert.equal(queryState.arrivalInput.value, '2027-02-01', `${target.pathname} must pre-fill same-day Akron checkin from query`);
    assert.equal(queryState.departureInput.value, '2027-02-02', `${target.pathname} must pre-fill checkout from query`);
    assert.match(queryState.msgEl.textContent, /pre-filled/i);
  }

  // DST boundaries (spring-forward 2027-03-14 and fall-back 2027-11-07): +1 day must never skip or repeat
  const springState = runV5Runtime({ pathname: '/index.html', stayId: '603326', search: '', now: '2027-03-14T12:00:00Z' });
  assert.equal(springState.arrivalInput.min, '2027-03-14');
  assert.equal(springState.departureInput.min, '2027-03-15');

  const fallState = runV5Runtime({ pathname: '/index.html', stayId: '603326', search: '', now: '2027-11-07T12:00:00Z' });
  assert.equal(fallState.arrivalInput.min, '2027-11-07');
  assert.equal(fallState.departureInput.min, '2027-11-08');
});

test('8. Invalid URL dates (impossible 2026-02-31, past, reversed, >90 nights) do not roll over and show inline notice', () => {
  const yesterday = akronIsoOffset(-1);
  const tomorrow = akronIsoOffset(1);
  const in10 = akronIsoOffset(10);
  const in8 = akronIsoOffset(8);
  const in101 = akronIsoOffset(101);

  for (const page of PROPERTY_PAGES) {
    // Impossible calendar date: 2026-02-31
    let state = runV5Runtime({
      pathname: `/${page.file}`,
      search: '?checkin=2026-02-31',
      stayId: page.stayId,
    });
    assert.equal(state.arrivalInput.value, '', `${page.file} must leave arrival empty for impossible URL date`);
    assert.equal(state.departureInput.value, '', `${page.file} must not roll over departure to March`);
    assert.equal(state.departureInput.min, tomorrow, `${page.file} must keep departure min at tomorrow`);
    assert.equal(
      state.msgEl.textContent.includes('pre-filled'),
      false,
      `${page.file} must not show pre-fill confirmation for 2026-02-31`
    );
    assert.ok(state.msgEl.textContent.length > 0, `${page.file} must show inline notice for impossible URL date`);

    // Past URL check-in date
    state = runV5Runtime({
      pathname: `/${page.file}`,
      search: `?checkin=${yesterday}&checkout=${in10}`,
      stayId: page.stayId,
    });
    assert.equal(state.arrivalInput.value, '', `${page.file} must reject past URL check-in`);
    assert.equal(state.departureInput.value, '', `${page.file} must clear departure when URL check-in is past`);
    assert.equal(state.msgEl.textContent.includes('pre-filled'), false);
    assert.match(state.msgEl.textContent, /past/i);

    // Reversed URL dates
    state = runV5Runtime({
      pathname: `/${page.file}`,
      search: `?checkin=${in10}&checkout=${in8}`,
      stayId: page.stayId,
    });
    assert.equal(state.arrivalInput.value, in10, `${page.file} may keep valid check-in`);
    assert.equal(state.departureInput.value, '', `${page.file} must reject reversed URL check-out`);
    assert.equal(state.msgEl.textContent.includes('pre-filled'), false);
    assert.match(state.msgEl.textContent, /after check-in/i);

    // Over-90-night URL stay
    state = runV5Runtime({
      pathname: `/${page.file}`,
      search: `?checkin=${in10}&checkout=${in101}`,
      stayId: page.stayId,
    });
    assert.equal(state.arrivalInput.value, in10);
    assert.equal(state.departureInput.value, '', `${page.file} must reject >90-night URL check-out`);
    assert.equal(state.msgEl.textContent.includes('pre-filled'), false);
    assert.match(state.msgEl.textContent, /90 nights/i);
  }
});

test('9. Editing a previously invalid date field to a valid date clears aria-invalid, aria-describedby, and stale errors', () => {
  const in5 = localIsoOffset(5);
  const in7 = localIsoOffset(7);

  for (const page of PROPERTY_PAGES) {
    const state = runV5Runtime({
      pathname: `/${page.file}`,
      search: '',
      stayId: page.stayId,
    });

    // Trigger empty error on arrival
    state.submitForm();
    assert.equal(state.arrivalInput.getAttribute('aria-invalid'), 'true');
    assert.ok(state.msgEl.textContent.length > 0);

    // Fix arrival via change event (auto-populates departure to next day)
    state.arrivalInput.value = in5;
    state.arrivalInput.dispatchEvent({ type: 'change', target: state.arrivalInput });
    assert.equal(state.arrivalInput.getAttribute('aria-invalid'), null, `${page.file} must clear arrival aria-invalid on change`);
    assert.equal(state.arrivalInput.getAttribute('aria-describedby'), null, `${page.file} must clear arrival aria-describedby on change`);
    assert.equal(state.msgEl.textContent, '', `${page.file} must clear stale error message on change`);

    // Trigger reversed error on departure, then fix via input event
    state.departureInput.value = in5;
    state.submitForm();
    assert.equal(state.departureInput.getAttribute('aria-invalid'), 'true');
    assert.ok(state.msgEl.textContent.length > 0);

    state.departureInput.value = in7;
    state.departureInput.dispatchEvent({ type: 'input', target: state.departureInput });
    assert.equal(state.departureInput.getAttribute('aria-invalid'), null, `${page.file} must clear departure aria-invalid on input`);
    assert.equal(state.departureInput.getAttribute('aria-describedby'), null, `${page.file} must clear departure aria-describedby on input`);
    assert.equal(state.msgEl.textContent, '', `${page.file} must clear stale error message on input`);
  }
});

test('10. Property booking forms declare action="/direct/checkout.html" method="get" fallback alongside data-book and aria-labelledby without static novalidate', () => {
  for (const page of PROPERTY_PAGES) {
    const html = fs.readFileSync(path.join(ROOT, page.file), 'utf8');
    const formMatch = html.match(/<form\b[^>]*\bdata-book\b[^>]*>/i);
    assert.ok(formMatch, `${page.file} must contain <form data-book>`);
    const tag = formMatch[0];
    assert.match(tag, /\baction="\/direct\/checkout\.html"/i, `${page.file} form must declare action="/direct/checkout.html"`);
    assert.match(tag, /\bmethod="get"/i, `${page.file} form must declare method="get"`);
    assert.doesNotMatch(tag, /\bnovalidate\b/i, `${page.file} form must omit static novalidate so native validation works without JS`);
    assert.match(tag, /\baria-labelledby="stay-\d+-dates-title"/i, `${page.file} form must keep aria-labelledby`);
  }
});

test('11. Out-of-range ?guests= values clamp to 1-6 and show an inline notice without losing date messages', () => {
  const in10 = localIsoOffset(10);
  const in13 = localIsoOffset(13);

  // ?guests=0 without dates -> clamped to 1 with inline notice
  let state = runV5Runtime({
    pathname: '/unit-1-at-oilgate-at-oakdale.html',
    search: '?guests=0',
    stayId: '603326',
  });
  assert.equal(state.guestsSelect.value, '1', '?guests=0 must clamp to 1');
  assert.match(state.msgEl.textContent, /adjusted from 0 to 1/i, '?guests=0 must show inline adjustment notice');
  assert.match(state.msgEl.textContent, /1[–-]6 guests/i, '?guests=0 notice must explain 1-6 guest limit');

  // ?guests=7 without dates -> clamped to 6 with inline notice
  state = runV5Runtime({
    pathname: '/unit-2-at-oilgate-at-oakdale.html',
    search: '?guests=7',
    stayId: '603323',
  });
  assert.equal(state.guestsSelect.value, '6', '?guests=7 must clamp to 6');
  assert.match(state.msgEl.textContent, /adjusted from 7 to 6/i, '?guests=7 must show inline adjustment notice');
  assert.match(state.msgEl.textContent, /1[–-]6 guests/i, '?guests=7 notice must explain 1-6 guest limit');

  // Valid ?guests=4 without dates -> no clamping notice
  state = runV5Runtime({
    pathname: '/oilgate-at-parkgate.html',
    search: '?guests=4',
    stayId: '728474',
  });
  assert.equal(state.guestsSelect.value, '4', 'valid ?guests=4 must be preserved');
  assert.equal(state.msgEl.textContent, '', 'valid ?guests=4 without dates must not show a clamping notice');

  // Clamped ?guests=7 combined with valid dates -> keeps pre-filled notice AND guest-limit notice
  state = runV5Runtime({
    pathname: '/index.html',
    search: `?checkin=${in10}&checkout=${in13}&guests=7`,
    stayId: '603326',
    withStayPicker: true,
  });
  assert.equal(state.guestsSelect.value, '6');
  assert.equal(state.arrivalInput.value, in10);
  assert.equal(state.departureInput.value, in13);
  assert.match(state.msgEl.textContent, /Your stay dates are pre-filled/i, 'must keep pre-filled dates message');
  assert.match(state.msgEl.textContent, /adjusted from 7 to 6/i, 'must append guest-limit clamping notice');

  // Clamped ?guests=0 combined with check-in only -> keeps pre-filled notice AND guest-limit notice
  state = runV5Runtime({
    pathname: '/unit-1-at-oilgate-at-oakdale.html',
    search: `?checkin=${in10}&guests=0`,
    stayId: '603326',
  });
  assert.equal(state.guestsSelect.value, '1');
  assert.equal(state.arrivalInput.value, in10);
  assert.match(state.msgEl.textContent, /Your stay dates are pre-filled/i);
  assert.match(state.msgEl.textContent, /adjusted from 0 to 1/i);

  // Clamped ?guests=9 combined with invalid date -> keeps date error AND guest-limit notice
  state = runV5Runtime({
    pathname: '/unit-1-at-oilgate-at-oakdale.html',
    search: '?checkin=2026-02-31&guests=9',
    stayId: '603326',
  });
  assert.equal(state.guestsSelect.value, '6');
  assert.equal(state.arrivalInput.value, '');
  assert.match(state.msgEl.textContent, /dates in this link are not valid/i, 'must keep invalid date error visible');
  assert.match(state.msgEl.textContent, /adjusted from 9 to 6/i, 'must preserve guest-limit notice alongside date error');
});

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
    stayQuoteEndpoint: `${origin}/fake-stay-quote`,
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

function buildFakeServerQuote({ propertyId, arrival, departure, guests = 2, mode = 'stay_with_deposit' }) {
  const nights = Math.max(
    1,
    Math.round((Date.parse(`${departure}T00:00:00Z`) - Date.parse(`${arrival}T00:00:00Z`)) / 86400000)
  );
  const prop = FAKE_PRICES_DATA.properties[String(propertyId)] || FAKE_PRICES_DATA.properties['603326'];
  const nightlyCents = Math.round((prop?.channels?.direct?.averageNightly || 115) * 100);
  const roomRateCents = nightlyCents * nights;
  const taxCents = Math.round(roomRateCents * 0.1225);
  const feesCents = 0;
  const stayTotalCents = roomRateCents + taxCents + feesCents;
  const depositAmountCents = mode === 'stay_only'
    ? 0
    : nights >= 28 ? 100000 : nights >= 7 ? 50000 : 10000;
  return {
    ok: true,
    available: true,
    source: 'lodgify_live_quote',
    propertyId: String(propertyId),
    arrival,
    departure,
    guests: Number(guests || 2),
    nights,
    nightlyRateCents: nightlyCents,
    lodgingSubtotalCents: roomRateCents,
    roomRateCents,
    estimatedTaxCents: taxCents,
    taxCents,
    feesCents,
    stayTotalCents,
    depositAmountCents,
    totalCents: mode === 'security_deposit_only' ? depositAmountCents : stayTotalCents + depositAmountCents,
    currency: 'usd',
  };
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

        if (pathname === '/fake-stay-quote') {
          const propertyId = reqUrl.searchParams.get('propertyId') || '603326';
          const arrival = reqUrl.searchParams.get('arrival') || isoDateDaysFromToday(14);
          const departure = reqUrl.searchParams.get('departure') || isoDateDaysFromToday(17);
          const guests = Number(reqUrl.searchParams.get('guests') || 2);
          const mode = reqUrl.searchParams.get('mode') || 'stay_with_deposit';
          const q = buildFakeServerQuote({ propertyId, arrival, departure, guests, mode });
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify(q));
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

  const pageLocal404s = [];

  const offResponse = cdp.on('Network.responseReceived', (params, evSessionId) => {
    if (evSessionId !== sessionId) return;
    const url = params.response?.url || '';
    if (!isAllowedRequestUrl(url, localOrigin)) {
      networkAudit.externalResponsesBypassed.push(url);
    } else if (params.response?.status === 404) {
      pageLocal404s.push(url);
      networkAudit.local404Urls.push(url);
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

  return {
    send,
    evaluate,
    waitForCondition,
    waitForLoad,
    navigate,
    close,
    getLocal404s: () => [...pageLocal404s],
  };
}

async function verifyPageImagesLoaded(page, label) {
  const result = await page.evaluate(`(async () => {
    const imgs = [...document.querySelectorAll('img')].filter((img) => {
      const isUnopenedLightboxPlaceholder =
        img.hasAttribute('data-lb-img') && Boolean(img.closest('#lightbox-modal[hidden]'));
      return !isUnopenedLightboxPlaceholder;
    });

    await Promise.all(
      imgs.map((img) => {
        if (img.loading === 'lazy') img.loading = 'eager';
        if (img.complete && img.naturalWidth > 0) return Promise.resolve();
        return new Promise((resolve) => {
          const timer = setTimeout(resolve, 6000);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
        });
      })
    );

    const broken = imgs
      .filter((img) => !img.complete || img.naturalWidth <= 0)
      .map((img) => img.getAttribute('src') || img.outerHTML.slice(0, 120));

    return { total: imgs.length, broken };
  })()`);

  assert.ok(result.total > 0, `${label} should render at least one image`);
  assert.deepEqual(
    result.broken,
    [],
    `${label} has broken images (naturalWidth <= 0): ${result.broken.join(', ')}`
  );
}

async function removeDirWithRetries(dirPath, { maxAttempts = 15, delayMs = 150 } = {}) {
  if (!dirPath) return;
  const retryableCodes = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM']);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (!retryableCodes.has(err?.code) || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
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
    local404Urls: [],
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
    if (userDataDir) {
      await removeDirWithRetries(userDataDir);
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

          // 2. Phone & desktop overflow + phone readability check
          const overflowMetrics = await page.evaluate(`(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          }))()`);
          assert.ok(
            overflowMetrics.scrollWidth <= overflowMetrics.innerWidth,
            `${property.file} at ${viewport.label} has horizontal overflow: scrollWidth=${overflowMetrics.scrollWidth} > innerWidth=${overflowMetrics.innerWidth}`
          );

          await verifyPageImagesLoaded(page, `${property.file} (${viewport.label})`);
          assert.deepEqual(
            page.getLocal404s(),
            [],
            `${property.file} (${viewport.label}) had local 404 responses: ${page.getLocal404s().join(', ')}`
          );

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
            includeDeposit: true,
            serverQuote: buildFakeServerQuote({
              propertyId: property.stayId,
              arrival: arrivalFuture,
              departure: departureValid,
              guests: Number(property.guests),
              mode: 'stay_with_deposit',
            }),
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

  for (const viewport of VIEWPORTS) {
    test(`index.html on ${viewport.label}: stay picker, discovery cards, overflow, images & zero local 404s`, async () => {
      const page = await openIsolatedPage(cdp, localOrigin, viewport, networkAudit);
      try {
        await page.navigate(`${localOrigin}/index.html`);
        await page.waitForCondition(
          `Boolean(document.querySelector('form[data-book] [name="arrival"]')?.min)`,
          { description: 'v5.js booking form initialization on index.html' }
        );

        const layoutMetrics = await page.evaluate(`(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          bodySize: parseFloat(getComputedStyle(document.body).fontSize) || 0,
        }))()`);
        assert.ok(
          layoutMetrics.scrollWidth <= layoutMetrics.innerWidth,
          `index.html at ${viewport.label} has horizontal overflow: scrollWidth=${layoutMetrics.scrollWidth} > innerWidth=${layoutMetrics.innerWidth}`
        );
        if (viewport.mobile) {
          assert.ok(layoutMetrics.bodySize >= 14, `index.html body font size (${layoutMetrics.bodySize}px) should be >= 14px on phone`);
        }

        // Verify [data-stay-picker] interactive selection
        const pickerResult = await page.evaluate(`(() => {
          const picker = document.querySelector('[data-stay-picker]');
          const trigger = picker?.querySelector('.stay-trigger');
          const popover = picker?.querySelector('.stay-popover');
          const hiddenStay = picker?.querySelector('input[name="stay"]');
          const parkgateOpt = picker?.querySelector('[role="option"][data-id="728474"]');
          if (!picker || !trigger || !popover || !hiddenStay || !parkgateOpt) return { ok: false };
          const initiallyHidden = popover.hidden;
          trigger.click();
          const opened = !popover.hidden && trigger.getAttribute('aria-expanded') === 'true';
          parkgateOpt.click();
          const closedAfterSelect = popover.hidden;
          const selectedValue = hiddenStay.value;
          const triggerName = (picker.querySelector('.stay-trigger-name')?.textContent || '').trim();
          const ariaSelected = parkgateOpt.getAttribute('aria-selected');
          return { ok: true, initiallyHidden, opened, closedAfterSelect, selectedValue, triggerName, ariaSelected };
        })()`);
        assert.equal(pickerResult.ok, true, 'index.html must render interactive [data-stay-picker]');
        assert.equal(pickerResult.initiallyHidden, true, '[data-stay-picker] popover should start hidden');
        assert.equal(pickerResult.opened, true, 'clicking stay trigger should open popover');
        assert.equal(pickerResult.closedAfterSelect, true, 'selecting an option should close popover');
        assert.equal(pickerResult.selectedValue, '728474', 'selecting Parkgate must update hidden stay input');
        assert.equal(pickerResult.triggerName, 'Oilgate at Parkgate', 'selecting Parkgate must update trigger label');
        assert.equal(pickerResult.ariaSelected, 'true', 'selected option must set aria-selected="true"');

        // Verify 3 discovery cards link to the 3 property pages
        const cards = await page.evaluate(`(() =>
          [...document.querySelectorAll('.cards a.card')].map((a) => ({
            href: a.getAttribute('href') || '',
            title: (a.querySelector('h3')?.textContent || '').trim(),
            facts: (a.querySelector('.card-facts')?.textContent || '').trim(),
          }))
        )()`);
        assert.deepEqual(
          cards.map((c) => c.href),
          [
            'unit-1-at-oilgate-at-oakdale.html',
            'unit-2-at-oilgate-at-oakdale.html',
            'oilgate-at-parkgate.html',
          ],
          'index.html discovery cards must link to all three property pages'
        );
        for (const card of cards) {
          assert.ok(card.title.length > 0, 'discovery card must have a heading');
          assert.match(card.facts, /3 bedrooms/i, 'discovery card must show bedroom facts');
        }

        await verifyPageImagesLoaded(page, `index.html (${viewport.label})`);
        assert.deepEqual(
          page.getLocal404s(),
          [],
          `index.html (${viewport.label}) had local 404 responses: ${page.getLocal404s().join(', ')}`
        );
      } finally {
        await page.close();
      }
    });
  }

  test('Connected funnel: index.html discovery card -> property page -> /direct/checkout.html', async () => {
    const page = await openIsolatedPage(cdp, localOrigin, VIEWPORTS[1], networkAudit);
    try {
      await page.navigate(`${localOrigin}/index.html`);

      const propLoadPromise = page.waitForLoad(15000);
      await page.evaluate(`document.querySelector('.cards a.card[href="oilgate-at-parkgate.html"]').click()`);
      await propLoadPromise;

      await page.waitForCondition(
        `location.pathname === '/oilgate-at-parkgate.html' && Boolean(document.querySelector('form[data-book] [name="arrival"]')?.min)`,
        { description: 'Parkgate page navigation and v5.js initialization' }
      );

      const arrivalFuture = isoDateDaysFromToday(35);
      const departureFuture = isoDateDaysFromToday(38);
      await page.evaluate(`(() => {
        const form = document.querySelector('form[data-book]');
        const inEl = form.querySelector('[name="arrival"]');
        const outEl = form.querySelector('[name="departure"]');
        const guestsEl = form.querySelector('[name="guests"]');
        inEl.value = ${JSON.stringify(arrivalFuture)};
        inEl.dispatchEvent(new Event('change', { bubbles: true }));
        outEl.value = ${JSON.stringify(departureFuture)};
        outEl.dispatchEvent(new Event('change', { bubbles: true }));
        guestsEl.value = '4';
        guestsEl.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);

      const checkoutLoadPromise = page.waitForLoad(15000);
      await page.evaluate(`document.querySelector('form[data-book] button[type="submit"]').click()`);
      await checkoutLoadPromise;

      await page.waitForCondition(
        `(() => {
          if (!location.pathname.endsWith('/direct/checkout.html')) return false;
          const total = document.querySelector('[data-up-total]')?.textContent?.trim() || '';
          return /^\\$[\\d,]+\\.\\d{2}$/.test(total) && total !== '$0.00';
        })()`,
        { description: 'direct/checkout.html hydration from connected funnel' }
      );

      const checkoutState = await page.evaluate(`(() => ({
        pathname: location.pathname,
        stay: document.querySelector('#up-stay-select')?.value || '',
        arrival: document.querySelector('#up-arrival')?.value || '',
        departure: document.querySelector('#up-departure')?.value || '',
        guests: document.querySelector('#up-guests')?.value || '',
        total: (document.querySelector('[data-up-total]')?.textContent || '').trim(),
      }))()`);

      const expectedQuote = calculateStayQuote({
        propertyId: '728474',
        arrival: arrivalFuture,
        departure: departureFuture,
        guests: 4,
        includeDeposit: true,
        serverQuote: buildFakeServerQuote({
          propertyId: '728474',
          arrival: arrivalFuture,
          departure: departureFuture,
          guests: 4,
          mode: 'stay_with_deposit',
        }),
      });
      assert.equal(expectedQuote.ok, true);
      assert.equal(checkoutState.pathname, '/direct/checkout.html');
      assert.equal(checkoutState.stay, '728474');
      assert.equal(checkoutState.arrival, arrivalFuture);
      assert.equal(checkoutState.departure, departureFuture);
      assert.equal(checkoutState.guests, '4');
      assert.equal(checkoutState.total, expectedQuote.formatted.total);
      assert.deepEqual(page.getLocal404s(), [], `Connected funnel had local 404s: ${page.getLocal404s().join(', ')}`);
    } finally {
      await page.close();
    }
  });

  for (const viewport of VIEWPORTS) {
    test(`direct/checkout.html on ${viewport.label}: interactive validation, deposit tiers ($100/$500/$1,000), Test Mode preview & health`, async () => {
      const page = await openIsolatedPage(cdp, localOrigin, viewport, networkAudit);
      try {
        const arrival = isoDateDaysFromToday(30);
        const depShort = isoDateDaysFromToday(33);   // 3 nights -> $100 deposit
        const depWeekly = isoDateDaysFromToday(40);  // 10 nights -> $500 deposit
        const depMonthly = isoDateDaysFromToday(60); // 30 nights -> $1,000 deposit

        await page.navigate(
          `${localOrigin}/direct/checkout.html?stay=603326&arrival=${arrival}&departure=${depShort}&guests=3`
        );
        await page.waitForCondition(
          `Boolean(document.querySelector('#up-stay-select') && /^\\$[\\d,]+\\.\\d{2}$/.test((document.querySelector('[data-up-total]')?.textContent || '').trim()))`,
          { description: `direct/checkout.html hydration on ${viewport.label}` }
        );

        const overflow = await page.evaluate(`(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }))()`);
        assert.ok(
          overflow.scrollWidth <= overflow.innerWidth,
          `direct/checkout.html at ${viewport.label} has horizontal overflow: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`
        );

        await verifyPageImagesLoaded(page, `direct/checkout.html (${viewport.label})`);

        // 1. Empty guest validation blocks Test Mode preview and surfaces inline field errors
        const validationState = await page.evaluate(`(() => {
          document.querySelector('[data-up-preview-submit]').click();
          return {
            nameErrHidden: document.querySelector('#up-err-name')?.hidden,
            emailErrHidden: document.querySelector('#up-err-email')?.hidden,
            phoneErrHidden: document.querySelector('#up-err-phone')?.hidden,
            termsErrHidden: document.querySelector('#up-err-terms')?.hidden,
            nameInvalid: document.querySelector('#up-guest-name')?.getAttribute('aria-invalid'),
            statusHidden: document.querySelector('[data-up-return-status]')?.hidden,
          };
        })()`);
        assert.equal(validationState.nameErrHidden, false, 'empty guest name must show #up-err-name');
        assert.equal(validationState.emailErrHidden, false, 'empty email must show #up-err-email');
        assert.equal(validationState.phoneErrHidden, false, 'empty phone must show #up-err-phone');
        assert.equal(validationState.termsErrHidden, false, 'unchecked terms must show #up-err-terms');
        assert.equal(validationState.nameInvalid, 'true', 'empty guest name must set aria-invalid="true"');
        assert.equal(validationState.statusHidden, true, 'invalid guest details must not complete test preview');

        // 2. Dynamic deposit tiers: 3 nights ($100), 10 nights ($500), 30 nights ($1,000)
        const tiers = [
          { departure: depShort, expectedDeposit: '$100.00' },
          { departure: depWeekly, expectedDeposit: '$500.00' },
          { departure: depMonthly, expectedDeposit: '$1,000.00' },
        ];
        for (const tier of tiers) {
          const expected = calculateStayQuote({
            propertyId: '603326',
            arrival,
            departure: tier.departure,
            guests: 3,
            includeDeposit: true,
            serverQuote: buildFakeServerQuote({
              propertyId: '603326',
              arrival,
              departure: tier.departure,
              guests: 3,
              mode: 'stay_with_deposit',
            }),
          });
          await page.evaluate(`(() => {
            const dep = document.querySelector('#up-departure');
            dep.value = ${JSON.stringify(tier.departure)};
            dep.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);
          await page.waitForCondition(
            `((document.querySelector('[data-up-total]')?.textContent || '').trim() === ${JSON.stringify(expected.formatted.total)})`,
            { description: `deposit tier total ${expected.formatted.total} for ${tier.departure}` }
          );
          const tierState = await page.evaluate(`(() => ({
            deposit: (document.querySelector('[data-up-deposit]')?.textContent || '').trim(),
            total: (document.querySelector('[data-up-total]')?.textContent || '').trim(),
          }))()`);
          assert.equal(expected.ok, true);
          assert.equal(tierState.deposit, tier.expectedDeposit, `departure ${tier.departure} should select ${tier.expectedDeposit} deposit tier`);
          assert.equal(tierState.total, expected.formatted.total, `departure ${tier.departure} total should match quote`);
        }

        // 3. Valid guest details + Run test checkout in safe Test Mode
        const previewState = await page.evaluate(`(() => {
          document.querySelector('#up-guest-name').value = 'Alex Jordan';
          document.querySelector('#up-guest-email').value = 'alex.test@example.com';
          document.querySelector('#up-guest-phone').value = '3305550142';
          document.querySelector('#up-terms').checked = true;
          document.querySelector('[data-up-preview-submit]').click();
          return {
            statusHidden: document.querySelector('[data-up-return-status]')?.hidden,
            statusText: (document.querySelector('[data-up-return-status]')?.textContent || '').trim(),
            msgText: (document.querySelector('[data-up-msg]')?.textContent || '').trim(),
          };
        })()`);
        assert.equal(previewState.statusHidden, false, 'valid test checkout should show status banner');
        assert.match(previewState.statusText, /Test preview verified/i);
        assert.match(previewState.statusText, /No charge was made/i);
        assert.match(previewState.msgText, /Test checkout flow validated cleanly/i);

        assert.deepEqual(
          page.getLocal404s(),
          [],
          `direct/checkout.html (${viewport.label}) had local 404 responses: ${page.getLocal404s().join(', ')}`
        );
      } finally {
        await page.close();
      }
    });
  }

  for (const viewport of VIEWPORTS) {
    test(`404.html on ${viewport.label}: recovery links, navigation, overflow, images & zero local 404s`, async () => {
      const page = await openIsolatedPage(cdp, localOrigin, viewport, networkAudit);
      try {
        await page.navigate(`${localOrigin}/404.html`);

        const pageInfo = await page.evaluate(`(() => ({
          title: (document.querySelector('#hero-title')?.textContent || '').trim(),
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          recoveryHrefs: [...document.querySelectorAll('#availability a[href]')].map((a) => a.getAttribute('href') || ''),
        }))()`);

        assert.ok(pageInfo.title.length > 0, '404.html must render a hero heading');
        assert.ok(
          pageInfo.scrollWidth <= pageInfo.innerWidth,
          `404.html at ${viewport.label} has horizontal overflow: scrollWidth=${pageInfo.scrollWidth} > innerWidth=${pageInfo.innerWidth}`
        );
        assert.deepEqual(
          pageInfo.recoveryHrefs,
          [
            '/index.html',
            '/unit-1-at-oilgate-at-oakdale.html',
            '/unit-2-at-oilgate-at-oakdale.html',
            '/oilgate-at-parkgate.html',
          ],
          '404.html must provide recovery links to homepage and all three properties'
        );

        await verifyPageImagesLoaded(page, `404.html (${viewport.label})`);

        // Click recovery link to homepage and confirm navigation succeeds
        const homeLoadPromise = page.waitForLoad(15000);
        await page.evaluate(`document.querySelector('#availability a[href="/index.html"]').click()`);
        await homeLoadPromise;
        const landedPath = await page.evaluate(`location.pathname`);
        assert.equal(landedPath, '/index.html', '404.html Back to homepage link must navigate to /index.html');

        assert.deepEqual(
          page.getLocal404s(),
          [],
          `404.html (${viewport.label}) had local 404 responses: ${page.getLocal404s().join(', ')}`
        );
      } finally {
        await page.close();
      }
    });
  }

  test('Pepper concierge handoff pre-fills homepage stay picker, dates, and guest count', async () => {
    const page = await openIsolatedPage(cdp, localOrigin, VIEWPORTS[1], networkAudit);
    try {
      await page.navigate(`${localOrigin}/index.html`);
      await page.waitForCondition(
        `Boolean(document.querySelector('.pepper-fab'))`,
        { description: 'Pepper concierge FAB mount on index.html' }
      );

      const checkin = isoDateDaysFromToday(42);
      const checkout = isoDateDaysFromToday(45);

      // Open Pepper drawer and submit a stay request
      const opened = await page.evaluate(`(() => {
        const fab = document.querySelector('.pepper-fab');
        const drawer = document.querySelector('#pepper-drawer');
        fab.click();
        return !drawer.hidden && fab.getAttribute('aria-expanded') === 'true';
      })()`);
      assert.equal(opened, true, 'clicking .pepper-fab should open #pepper-drawer');

      await page.evaluate(`(() => {
        const input = document.querySelector('#pepper-message');
        const form = document.querySelector('.pepper-form');
        input.value = ${JSON.stringify(`Book Parkgate from ${checkin} to ${checkout} for 4 guests`)};
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      })()`);

      await page.waitForCondition(
        `Boolean(document.querySelector('.pepper-reserve-cta'))`,
        { description: 'Pepper deterministic stay reply with Reserve CTA' }
      );

      const ctaHref = await page.evaluate(`document.querySelector('.pepper-reserve-cta')?.getAttribute('href') || ''`);
      assert.ok(ctaHref.includes(`checkin=${checkin}`), `Pepper CTA href (${ctaHref}) must include checkin=${checkin}`);
      assert.ok(ctaHref.includes(`checkout=${checkout}`), `Pepper CTA href (${ctaHref}) must include checkout=${checkout}`);
      assert.ok(ctaHref.includes('guests=4'), `Pepper CTA href (${ctaHref}) must include guests=4`);

      const handoffLoadPromise = page.waitForLoad(15000);
      await page.evaluate(`document.querySelector('.pepper-reserve-cta').click()`);
      await handoffLoadPromise;

      await page.waitForCondition(
        `document.querySelector('form[data-book] [name="arrival"]')?.value === ${JSON.stringify(checkin)}`,
        { description: 'Homepage booking form pre-fill from Pepper CTA handoff' }
      );

      const prefilled = await page.evaluate(`(() => ({
        stay: document.querySelector('form[data-book] input[name="stay"]')?.value || '',
        arrival: document.querySelector('form[data-book] [name="arrival"]')?.value || '',
        departure: document.querySelector('form[data-book] [name="departure"]')?.value || '',
        guests: document.querySelector('form[data-book] [name="guests"]')?.value || '',
        msg: (document.querySelector('form[data-book] [data-book-msg]')?.textContent || '').trim(),
      }))()`);

      assert.equal(prefilled.stay, '728474', 'Pepper handoff must select Parkgate (728474)');
      assert.equal(prefilled.arrival, checkin, 'Pepper handoff must pre-fill check-in date');
      assert.equal(prefilled.departure, checkout, 'Pepper handoff must pre-fill check-out date');
      assert.equal(prefilled.guests, '4', 'Pepper handoff must pre-fill guest count');
      assert.match(prefilled.msg, /Your stay dates are pre-filled/i, 'Pepper handoff must show pre-filled notice');
      assert.deepEqual(page.getLocal404s(), [], `Pepper handoff had local 404s: ${page.getLocal404s().join(', ')}`);
    } finally {
      await page.close();
    }
  });

  test('Pepper on oilgate-at-parkgate.html: property routing, 6-guest cap, tiered deposit, focus trap/restore, 720px resize clamp & 44px touch targets', async () => {
    const page = await openIsolatedPage(cdp, localOrigin, VIEWPORTS[1], networkAudit);
    const parkgateUrl = `${localOrigin}/oilgate-at-parkgate.html`;

    try {
      // Seed stale Oakdale Unit 1 stay in sessionStorage on same origin before loading Parkgate
      await page.navigate(`${localOrigin}/unit-1-at-oilgate-at-oakdale.html`);
      await page.evaluate(`(() => {
        sessionStorage.setItem('ovr-pepper-stay-v5', JSON.stringify({
          checkin: '2026-12-25',
          checkout: '2026-12-27',
          nights: 2,
          guests: 2,
          unitId: '603326',
          unitSlug: 'unit-1-at-oilgate-at-oakdale',
        }));
      })()`);

      await page.navigate(parkgateUrl);
      await page.waitForCondition(`Boolean(document.querySelector('.pepper-fab'))`, {
        description: 'Pepper launcher initialization on oilgate-at-parkgate.html',
      });

      // 1. Stale unitId from Unit 1 must be cleared on Parkgate load
      const clearedStay = await page.evaluate(`JSON.parse(sessionStorage.getItem('ovr-pepper-stay-v5') || 'null')`);
      assert.equal(clearedStay?.unitId ?? null, null, 'Stale unitId from another property page must be cleared');

      // 2. Open Pepper drawer and verify 44px touch targets (including safety popover close button)
      await page.evaluate(`document.querySelector('.pepper-fab').click()`);
      await page.waitForCondition(`!document.querySelector('#pepper-drawer').hidden`, {
        description: 'Pepper drawer open',
      });

      const touchTargets = await page.evaluate(`(() => {
        const measure = (sel) => {
          const r = document.querySelector(sel).getBoundingClientRect();
          return { width: Math.round(r.width), height: Math.round(r.height) };
        };
        const closeRect = measure('.pepper-close');
        const bookRect = measure('.pepper-book');
        const safetyBtnRect = measure('.pepper-safety-btn');
        document.querySelector('.pepper-safety-btn').click();
        const safetyCloseRect = measure('.pepper-safety-close');
        return { closeRect, bookRect, safetyBtnRect, safetyCloseRect };
      })()`);

      for (const [name, rect] of Object.entries(touchTargets)) {
        assert.ok(rect.width >= 44, `${name} width (${rect.width}px) must be >= 44px`);
        assert.ok(rect.height >= 44, `${name} height (${rect.height}px) must be >= 44px`);
      }

      // 3. Safety popover focus move, Tab containment, and Escape focus restoration to .pepper-safety-btn
      const safetyFocus = await page.evaluate(`(() => {
        const pop = document.querySelector('#pepper-safety-popover');
        const closeEl = document.querySelector('.pepper-safety-close');
        const btnEl = document.querySelector('.pepper-safety-btn');
        const focusedCloseOnOpen = document.activeElement === closeEl;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        const stayedInsideOnTab = pop.contains(document.activeElement);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        const closedOnEscape = pop.hidden;
        const restoredToBtn = document.activeElement === btnEl;
        return { focusedCloseOnOpen, stayedInsideOnTab, closedOnEscape, restoredToBtn };
      })()`);

      assert.equal(safetyFocus.focusedCloseOnOpen, true, 'Opening safety popover must focus .pepper-safety-close');
      assert.equal(safetyFocus.stayedInsideOnTab, true, 'Tab must stay trapped inside #pepper-safety-popover');
      assert.equal(safetyFocus.closedOnEscape, true, 'Escape must close #pepper-safety-popover');
      assert.equal(safetyFocus.restoredToBtn, true, 'Closing safety popover must restore focus to .pepper-safety-btn');

      // 4. Drawer Tab containment (wrap last -> first and first -> last)
      const drawerTabTrap = await page.evaluate(`(() => {
        const clearBtn = document.querySelector('.pepper-clear');
        const safetyBtn = document.querySelector('.pepper-safety-btn');
        safetyBtn.focus();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        const wrappedForward = document.activeElement === clearBtn;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
        const wrappedBackward = document.activeElement === safetyBtn;
        return { wrappedForward, wrappedBackward };
      })()`);
      assert.equal(drawerTabTrap.wrappedForward, true, 'Tab on last drawer control must wrap to first control');
      assert.equal(drawerTabTrap.wrappedBackward, true, 'Shift+Tab on first drawer control must wrap to last control');

      // 5. Ask Pepper to book next weekend for 2 nights -> preserves Parkgate and states 6-guest max
      await page.evaluate(`(() => {
        const input = document.querySelector('#pepper-message');
        input.value = 'Book next weekend for 2 nights';
        document.querySelector('.pepper-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      })()`);
      await page.waitForCondition(`document.querySelectorAll('.pepper-reserve-cta').length >= 1`, {
        description: 'Pepper stay reply CTA for Parkgate',
      });
      const parkgateReply = await page.evaluate(`(() => {
        const msgs = [...document.querySelectorAll('.pepper-msg--assistant')];
        const last = msgs[msgs.length - 1];
        const cta = last?.querySelector('.pepper-reserve-cta');
        return { text: last?.querySelector('.pepper-msg-text')?.textContent || '', href: cta?.getAttribute('href') || '' };
      })()`);
      assert.ok(parkgateReply.href.includes('unit=oilgate-at-parkgate'), `Parkgate CTA must include unit=oilgate-at-parkgate, got: ${parkgateReply.href}`);
      assert.ok(parkgateReply.text.includes('Parkgate (up to 6 guests)'), `Parkgate reply must state 6-guest max, got: ${parkgateReply.text}`);
      assert.equal(/\(up to [57] guests\)/i.test(parkgateReply.text), false, 'Reply must not contain 5-guest or 7-guest limits');

      // 6. Ask Pepper for 7 guests at Oakdale Unit 2 -> explains 6-guest limit with no silently clamped CTA; then 6 guests routes to Unit 2
      const countBeforeSeven = await page.evaluate(`document.querySelectorAll('.pepper-msg--assistant').length`);
      await page.evaluate(`(() => {
        const input = document.querySelector('#pepper-message');
        input.value = 'Book next weekend for 7 guests at Oakdale Unit 2';
        document.querySelector('.pepper-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      })()`);
      await page.waitForCondition(`document.querySelectorAll('.pepper-msg--assistant').length > ${countBeforeSeven}`, {
        description: 'Pepper 6-guest limit notice for 7 guests at Oakdale Unit 2',
      });
      const sevenReply = await page.evaluate(`(() => {
        const msgs = [...document.querySelectorAll('.pepper-msg--assistant')];
        const last = msgs[msgs.length - 1];
        const cta = last?.querySelector('.pepper-reserve-cta');
        return { text: last?.querySelector('.pepper-msg-text')?.textContent || '', href: cta?.getAttribute('href') || '' };
      })()`);
      assert.equal(sevenReply.href, '', `7-guest request must not emit a silently clamped Reserve CTA, got: ${sevenReply.href}`);
      assert.match(sevenReply.text, /up to 6 guests/i, `7-guest reply must explain 6-guest limit, got: ${sevenReply.text}`);

      await page.evaluate(`(() => {
        const input = document.querySelector('#pepper-message');
        input.value = 'Book next weekend for 6 guests at Oakdale Unit 2';
        document.querySelector('.pepper-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      })()`);
      await page.waitForCondition(`document.querySelectorAll('.pepper-reserve-cta').length >= 2`, {
        description: 'Pepper stay reply CTA for Unit 2 with 6 guests',
      });
      const u2Reply = await page.evaluate(`(() => {
        const msgs = [...document.querySelectorAll('.pepper-msg--assistant')];
        const last = msgs[msgs.length - 1];
        const cta = last?.querySelector('.pepper-reserve-cta');
        return { text: last?.querySelector('.pepper-msg-text')?.textContent || '', href: cta?.getAttribute('href') || '' };
      })()`);
      assert.ok(u2Reply.href.includes('unit=unit-2-at-oilgate-at-oakdale'), `Unit 2 CTA must target unit-2, got: ${u2Reply.href}`);
      assert.ok(u2Reply.href.includes('guests=6'), `Unit 2 CTA must include guests=6, got: ${u2Reply.href}`);
      assert.ok(u2Reply.text.includes('Oakdale Unit 2 (up to 6 guests)'), `Unit 2 reply must state 6-guest max, got: ${u2Reply.text}`);

      // 7. Ask Pepper about security deposits -> returns tiered refundable schedule without SAFE fallback
      const countBeforeDeposit = await page.evaluate(`document.querySelectorAll('.pepper-msg--assistant').length`);
      await page.evaluate(`(() => {
        const input = document.querySelector('#pepper-message');
        input.value = 'How does the security deposit work?';
        document.querySelector('.pepper-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      })()`);
      await page.waitForCondition(`document.querySelectorAll('.pepper-msg--assistant').length > ${countBeforeDeposit}`, {
        description: 'Pepper deposit policy reply',
      });
      const depositReply = await page.evaluate(`(() => {
        const msgs = [...document.querySelectorAll('.pepper-msg--assistant')];
        return msgs[msgs.length - 1]?.querySelector('.pepper-msg-text')?.textContent || '';
      })()`);
      assert.ok(depositReply.includes('$100') && depositReply.includes('$500') && depositReply.includes('$1,000'), `Deposit reply must include all 3 tiers, got: ${depositReply}`);
      assert.equal(depositReply.includes('We never share personal phone numbers'), false, 'Deposit reply must not trigger SAFE fallback');

      // 8. Resize to 720px clears inline drawer dimensions
      await page.evaluate(`(() => {
        const d = document.querySelector('#pepper-drawer');
        d.style.width = '500px';
        d.style.height = '500px';
      })()`);
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: 720,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await page.waitForCondition(`(() => {
        const d = document.querySelector('#pepper-drawer');
        return d.style.width === '' && d.style.height === '';
      })()`, {
        description: 'clampDrawerOnResize clearing inline dimensions at 720px',
      });
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: VIEWPORTS[1].width,
        height: VIEWPORTS[1].height,
        deviceScaleFactor: VIEWPORTS[1].deviceScaleFactor,
        mobile: VIEWPORTS[1].mobile,
      });

      // 9. Escape closes drawer and restores focus to .pepper-fab
      const drawerEscape = await page.evaluate(`(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        return {
          hidden: document.querySelector('#pepper-drawer').hidden,
          focusedFab: document.activeElement === document.querySelector('.pepper-fab'),
        };
      })()`);
      assert.equal(drawerEscape.hidden, true, 'Escape must close #pepper-drawer');
      assert.equal(drawerEscape.focusedFab, true, 'Closing #pepper-drawer via Escape must restore focus to .pepper-fab');

      // 10. Clicking .pepper-book closes drawer, stays on Parkgate, and focuses on-page #availability check-in
      await page.evaluate(`document.querySelector('.pepper-fab').click()`);
      await page.waitForCondition(`!document.querySelector('#pepper-drawer').hidden`, {
        description: 'Pepper drawer re-opened',
      });
      await page.evaluate(`document.querySelector('.pepper-book').click()`);
      await page.waitForCondition(`document.activeElement === document.querySelector('#availability input[name="arrival"]')`, {
        description: '.pepper-book focuses on-page #availability arrival input',
      });
      const afterBookClick = await page.evaluate(`({
        pathname: location.pathname,
        drawerHidden: document.querySelector('#pepper-drawer').hidden,
      })`);
      assert.equal(afterBookClick.pathname, '/oilgate-at-parkgate.html', 'Clicking .pepper-book on a property page must not navigate away to /');
      assert.equal(afterBookClick.drawerHidden, true, 'Clicking .pepper-book must close #pepper-drawer');
    } finally {
      await page.close();
    }
  });

  test('Pepper and gallery controls meet >= 44px touch targets with zero horizontal overflow at 375x812 and 390x844', async () => {
    const mobileViewports = [
      { label: 'phone-375x812', width: 375, height: 812, deviceScaleFactor: 2, mobile: true },
      { label: 'phone-390x844', width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
    ];

    for (const viewport of mobileViewports) {
      for (const property of PROPERTIES) {
        const page = await openIsolatedPage(cdp, localOrigin, viewport, networkAudit);
        const pageUrl = `${localOrigin}/${property.file}`;

        try {
          await page.navigate(pageUrl);
          await page.waitForCondition(`Boolean(document.querySelector('.pepper-fab')) && Boolean(document.querySelector('.tour-pill'))`, {
            description: `Pepper and gallery controls initialized on ${property.file} (${viewport.label})`,
          });

          // 1. Measure gallery room pills and kinetic scroll arrows + base horizontal overflow
          const galleryAudit = await page.evaluate(`(() => {
            const rectOf = (el) => {
              const r = el.getBoundingClientRect();
              return { width: Math.round(r.width), height: Math.round(r.height) };
            };
            const pills = [...document.querySelectorAll('.tour-pill')].map((el) => ({
              text: el.textContent.trim(),
              ...rectOf(el),
            }));
            const kineticBtns = [...document.querySelectorAll('.kinetic-nav .kinetic-btn')].map((el) => ({
              label: el.getAttribute('aria-label') || el.textContent.trim(),
              ...rectOf(el),
            }));
            return {
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
              pills,
              kineticBtns,
            };
          })()`);

          assert.ok(
            galleryAudit.scrollWidth <= galleryAudit.innerWidth,
            `${property.file} (${viewport.label}) base page horizontal overflow: ${galleryAudit.scrollWidth} > ${galleryAudit.innerWidth}`
          );
          assert.ok(galleryAudit.pills.length > 0, `${property.file} must render .tour-pill controls`);
          for (const pill of galleryAudit.pills) {
            assert.ok(pill.width >= 44 && pill.height >= 44, `${property.file} (${viewport.label}) .tour-pill "${pill.text}" measured ${pill.width}x${pill.height}px (< 44px)`);
          }
          assert.ok(galleryAudit.kineticBtns.length > 0, `${property.file} must render .kinetic-btn controls`);
          for (const btn of galleryAudit.kineticBtns) {
            assert.ok(btn.width >= 44 && btn.height >= 44, `${property.file} (${viewport.label}) .kinetic-btn "${btn.label}" measured ${btn.width}x${btn.height}px (< 44px)`);
          }

          // 2. Open all-photos modal and measure .modal-close + overflow
          await page.evaluate(`document.querySelector('[data-open-all-photos]')?.click()`);
          await page.waitForCondition(`!document.querySelector('#all-photos-modal').hidden`, {
            description: `All-photos modal opened on ${property.file} (${viewport.label})`,
          });
          const allPhotosAudit = await page.evaluate(`(() => {
            const r = document.querySelector('#all-photos-modal .modal-close').getBoundingClientRect();
            return {
              width: Math.round(r.width),
              height: Math.round(r.height),
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
            };
          })()`);
          assert.ok(
            allPhotosAudit.width >= 44 && allPhotosAudit.height >= 44,
            `${property.file} (${viewport.label}) #all-photos-modal .modal-close measured ${allPhotosAudit.width}x${allPhotosAudit.height}px (< 44px)`
          );
          assert.ok(
            allPhotosAudit.scrollWidth <= allPhotosAudit.innerWidth,
            `${property.file} (${viewport.label}) all-photos modal overflow: ${allPhotosAudit.scrollWidth} > ${allPhotosAudit.innerWidth}`
          );
          await page.evaluate(`document.querySelector('#all-photos-modal .modal-close').click()`);

          // 3. Open lightbox modal and measure .modal-close, prev/next .kinetic-btn, and zero overflow
          await page.evaluate(`document.querySelector('.kinetic-card button')?.click()`);
          await page.waitForCondition(`!document.querySelector('#lightbox-modal').hidden`, {
            description: `Lightbox modal opened on ${property.file} (${viewport.label})`,
          });
          const lightboxAudit = await page.evaluate(`(() => {
            const rectOf = (sel) => {
              const r = document.querySelector(sel).getBoundingClientRect();
              return { width: Math.round(r.width), height: Math.round(r.height) };
            };
            const stage = document.querySelector('#lightbox-modal .lightbox-stage');
            const lbModal = document.querySelector('#lightbox-modal');
            return {
              close: rectOf('#lightbox-modal .modal-close'),
              prev: rectOf('#lightbox-modal [data-lb-prev]'),
              next: rectOf('#lightbox-modal [data-lb-next]'),
              docOverflow: document.documentElement.scrollWidth > window.innerWidth,
              stageOverflow: stage ? stage.scrollWidth > stage.clientWidth + 1 : false,
              modalOverflow: lbModal ? lbModal.scrollWidth > lbModal.clientWidth + 1 : false,
            };
          })()`);
          for (const [name, rect] of Object.entries({
            'lightbox .modal-close': lightboxAudit.close,
            'lightbox [data-lb-prev]': lightboxAudit.prev,
            'lightbox [data-lb-next]': lightboxAudit.next,
          })) {
            assert.ok(rect.width >= 44 && rect.height >= 44, `${property.file} (${viewport.label}) ${name} measured ${rect.width}x${rect.height}px (< 44px)`);
          }
          assert.equal(lightboxAudit.docOverflow, false, `${property.file} (${viewport.label}) lightbox caused document horizontal overflow`);
          assert.equal(lightboxAudit.stageOverflow, false, `${property.file} (${viewport.label}) lightbox stage overflowed horizontally`);
          assert.equal(lightboxAudit.modalOverflow, false, `${property.file} (${viewport.label}) lightbox modal overflowed horizontally`);
          await page.evaluate(`document.querySelector('#lightbox-modal .modal-close').click()`);

          // 4. Open Pepper drawer and measure .pepper-clear, .pepper-mic, .pepper-send-btn, .pepper-host-close + zero overflow
          await page.evaluate(`document.querySelector('.pepper-fab').click()`);
          await page.waitForCondition(`!document.querySelector('#pepper-drawer').hidden`, {
            description: `Pepper drawer opened on ${property.file} (${viewport.label})`,
          });
          const pepperAudit = await page.evaluate(`(() => {
            const rectOf = (sel) => {
              const r = document.querySelector(sel).getBoundingClientRect();
              return { width: Math.round(r.width), height: Math.round(r.height) };
            };
            const drawer = document.querySelector('#pepper-drawer');
            const clear = rectOf('.pepper-clear');
            const mic = rectOf('.pepper-mic');
            const sendBtn = rectOf('.pepper-send-btn');
            const hostPanel = document.querySelector('#pepper-host-panel');
            const wasHidden = hostPanel.hidden;
            hostPanel.hidden = false;
            const hostClose = rectOf('.pepper-host-close');
            hostPanel.hidden = wasHidden;
            return {
              clear,
              mic,
              sendBtn,
              hostClose,
              docOverflow: document.documentElement.scrollWidth > window.innerWidth,
              drawerOverflow: drawer.scrollWidth > drawer.clientWidth + 1,
            };
          })()`);
          for (const [name, rect] of Object.entries({
            '.pepper-clear': pepperAudit.clear,
            '.pepper-mic': pepperAudit.mic,
            '.pepper-send-btn': pepperAudit.sendBtn,
            '.pepper-host-close': pepperAudit.hostClose,
          })) {
            assert.ok(rect.width >= 44 && rect.height >= 44, `${property.file} (${viewport.label}) ${name} measured ${rect.width}x${rect.height}px (< 44px)`);
          }
          assert.equal(pepperAudit.docOverflow, false, `${property.file} (${viewport.label}) Pepper drawer caused document horizontal overflow`);
          assert.equal(pepperAudit.drawerOverflow, false, `${property.file} (${viewport.label}) Pepper drawer overflowed horizontally`);
        } finally {
          await page.close();
        }
      }
    }
  });

  test('CDP Fetch blocker prevented all external network requests and zero local 404 responses occurred', () => {
    assert.deepEqual(
      networkAudit.externalResponsesBypassed,
      [],
      `External network requests bypassed CDP Fetch blocker: ${networkAudit.externalResponsesBypassed.join(', ')}`
    );
    assert.ok(
      networkAudit.blockedExternalUrls.length > 0,
      'Expected CDP Fetch blocker to intercept external requests (e.g. Google Fonts / external scripts)'
    );
    assert.deepEqual(
      networkAudit.local404Urls,
      [],
      `Local 404 responses detected during browser suite: ${networkAudit.local404Urls.join(', ')}`
    );
  });
});
test('6. Mobile header scales below 768px and 480px to clear og-account margin without overlap on 360px/375px/390px phones', () => {
  const v5css = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.css'), 'utf8');
  const ogCss = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/og-account.css'), 'utf8');

  // Protected og-account.css reserves 38px right margin on .top-location for the 27px account button
  assert.match(ogCss, /@media\s*\(max-width:\s*768px\)[\s\S]*?\.top-location\s*\{[^}]*margin-right:\s*38px/);

  // Extract @media (max-width: 768px) and @media (max-width: 480px) blocks
  const media768Idx = v5css.indexOf('@media (max-width: 768px)');
  const media480Idx = v5css.indexOf('@media (max-width: 480px)');
  const reducedMotionIdx = v5css.indexOf('@media (prefers-reduced-motion: reduce)');
  assert.ok(media768Idx > -1, 'v5.css must contain @media (max-width: 768px)');
  assert.ok(media480Idx > media768Idx, 'v5.css must contain @media (max-width: 480px) after 768px block');

  const block768 = v5css.slice(media768Idx, media480Idx);
  const block480 = v5css.slice(media480Idx, reducedMotionIdx > media480Idx ? reducedMotionIdx : undefined);

  assert.match(block768, /\.plate\s*\{[^}]*padding:\s*5px\s+8px/, '768px block must tighten .plate padding');
  assert.match(block768, /\.plate img\s*\{[^}]*height:\s*clamp\(/, '768px block must scale .plate img height with clamp()');
  assert.match(block768, /\.top-location\s*\{[^}]*font-size:\s*clamp\(/, '768px block must scale .top-location font-size');
  assert.match(block768, /\.top-location\s*\{[^}]*letter-spacing:\s*0\.1em/, '768px block must tighten .top-location letter-spacing');

  assert.match(block480, /\.plate\s*\{[^}]*padding:\s*4px\s+7px/, '480px block must tighten .plate padding for phones');
  assert.match(block480, /\.plate img\s*\{[^}]*height:\s*clamp\(/, '480px block must scale .plate img height for phones');
  assert.match(block480, /\.top-location\s*\{[^}]*font-size:\s*clamp\(/, '480px block must scale .top-location font-size for phones');
  assert.match(block480, /\.top-location\s*\{[^}]*letter-spacing:\s*0\.08em/, '480px block must tighten .top-location letter-spacing for phones');
});

test('7. Modal close, tour pills, and lightbox navigation buttons enforce 44px touch targets without flex compression', () => {
  const v5css = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.css'), 'utf8');

  const tourPill = v5css.match(/\.tour-pill\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(tourPill.includes('min-width: 44px') && tourPill.includes('min-height: 44px'), '.tour-pill must enforce 44x44px minimum touch target');

  const kineticBtn = v5css.match(/\.kinetic-btn\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(kineticBtn.includes('width: 44px') && kineticBtn.includes('height: 44px'), '.kinetic-btn must keep 44x44px size');
  assert.ok(kineticBtn.includes('min-width: 44px') && kineticBtn.includes('min-height: 44px'), '.kinetic-btn must enforce 44x44px minimums');
  assert.ok(kineticBtn.includes('flex-shrink: 0'), '.kinetic-btn must include flex-shrink: 0');

  const modalBarH2 = v5css.match(/\.modal-bar h2\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(modalBarH2.includes('min-width: 0'), '.modal-bar h2 must include min-width: 0 so titles wrap beside close button');

  const modalClose = v5css.match(/\.modal-close\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(modalClose.includes('width: 44px') && modalClose.includes('height: 44px'), '.modal-close must keep 44x44px size');
  assert.ok(modalClose.includes('min-width: 44px') && modalClose.includes('min-height: 44px'), '.modal-close must enforce 44x44px minimums');
  assert.ok(modalClose.includes('flex-shrink: 0'), '.modal-close must include flex-shrink: 0');

  const media768Idx = v5css.indexOf('@media (max-width: 768px)');
  const media480Idx = v5css.indexOf('@media (max-width: 480px)');
  const block768 = v5css.slice(media768Idx, media480Idx);
  assert.match(block768, /\.lightbox-stage\s*\{[^}]*gap:\s*8px/, '768px block must tighten .lightbox-stage gap');
  assert.match(block768, /\.lightbox-stage img\s*\{[^}]*max-width:\s*calc\(100vw\s*-\s*140px\)/, '768px block must leave room for both 44px lightbox arrows, gaps, and modal padding');
});

test('8. Booking inputs prevent iOS auto-zoom (16px), labels are 12px, and .price-domain wraps cleanly at dots', () => {
  const v5css = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.css'), 'utf8');

  const bfieldLabel = v5css.match(/\.bfield label,\s*\.bfield \.bfield-label\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(bfieldLabel.includes('font-size: 12px'), '.bfield label must use 12px font size');

  const bfieldInput = v5css.match(/\.bfield input,\s*\.bfield select\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(bfieldInput.includes('16px'), '.bfield input and select must use 16px font size to prevent iOS Safari zoom');

  const priceDomain = v5css.match(/\.price-domain\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(priceDomain.includes('font-size: 12px'), '.price-domain must use 12px font size');
  assert.ok(priceDomain.includes('overflow-wrap: break-word'), '.price-domain must use overflow-wrap: break-word');
  assert.equal(priceDomain.includes('overflow-wrap: anywhere'), false, '.price-domain must not use overflow-wrap: anywhere');

  for (const page of PROPERTY_PAGES) {
    const html = fs.readFileSync(path.join(ROOT, page.file), 'utf8');
    assert.ok(
      html.includes('<span class="price-domain">vacationrentals.<wbr>oilgaterealty.<wbr>com</span>'),
      `${page.file} must include <wbr> break opportunities after dots in .price-domain`
    );
  }
});


test('9. Property page tour photos use descriptive alt text and captions without generic "view N" labels', () => {
  const genericViewRe = /\bview\s+\d+\s*$/i;

  for (const page of PROPERTY_PAGES) {
    const html = fs.readFileSync(path.join(ROOT, page.file), 'utf8');

    // Every non-placeholder <img> must have non-empty alt text and must not end with "view N".
    const imgTags = [...html.matchAll(/<img\b[^>]*>/gi)].map(m => m[0]);
    assert.ok(imgTags.length > 0, `${page.file} must contain <img> elements`);

    let placeholderCount = 0;
    for (const tag of imgTags) {
      const altMatch = tag.match(/\balt="([^"]*)"/i);
      assert.ok(altMatch, `${page.file} <img> must have an alt attribute: ${tag}`);
      const alt = altMatch[1].trim();

      if (/\bdata-lb-img\b/i.test(tag)) {
        placeholderCount += 1;
        assert.equal(alt, '', `${page.file} lightbox placeholder img[data-lb-img] must keep empty alt=""`);
        continue;
      }

      assert.ok(alt.length > 0, `${page.file} non-placeholder <img> must have non-empty alt text: ${tag}`);
      assert.equal(
        genericViewRe.test(alt),
        false,
        `${page.file} <img> alt must not use generic "view N" label: "${alt}"`
      );
    }
    assert.equal(placeholderCount, 1, `${page.file} must have exactly one img[data-lb-img] placeholder`);

    // Every .kinetic-card tour item must keep data-lightbox-alt, img[alt], figcaption, and aria-label aligned.
    const kineticRe = /<figure class="kinetic-card"><button\b([^>]*)><img\b([^>]*)><figcaption>([\s\S]*?)<\/figcaption><\/button><\/figure>/gi;
    const kineticLabelsBySrc = new Map();
    for (const m of html.matchAll(kineticRe)) {
      const btnAttrs = m[1];
      const imgAttrs = m[2];
      const figcaption = m[3].trim();
      const src = btnAttrs.match(/\bdata-lightbox-src="([^"]*)"/i)?.[1];
      const lbAlt = btnAttrs.match(/\bdata-lightbox-alt="([^"]*)"/i)?.[1]?.trim() ?? '';
      const ariaLabel = btnAttrs.match(/\baria-label="([^"]*)"/i)?.[1]?.trim() ?? '';
      const imgAlt = imgAttrs.match(/\balt="([^"]*)"/i)?.[1]?.trim() ?? '';

      assert.ok(src, `${page.file} kinetic card must have data-lightbox-src`);
      assert.ok(lbAlt.length > 0, `${page.file} ${src} must have non-empty data-lightbox-alt`);
      assert.equal(genericViewRe.test(lbAlt), false, `${page.file} ${src} must not use generic "view N" label: "${lbAlt}"`);
      assert.equal(lbAlt, imgAlt, `${page.file} ${src} data-lightbox-alt must match img[alt]`);
      assert.equal(lbAlt, figcaption, `${page.file} ${src} data-lightbox-alt must match figcaption`);
      assert.equal(ariaLabel, `View ${lbAlt}`, `${page.file} ${src} aria-label must match "View <data-lightbox-alt>"`);

      kineticLabelsBySrc.set(src, lbAlt);
    }
    assert.ok(kineticLabelsBySrc.size > 0, `${page.file} must have .kinetic-card tour photos`);

    // Every #all-photos-modal figure must keep data-lightbox-alt, img[alt], and figcaption aligned with the gallery.
    const modalMatch = html.match(/<div id="all-photos-modal"[\s\S]*?<div class="all-photos-grid">([\s\S]*?)<\/div>\s*<\/div>/i);
    assert.ok(modalMatch, `${page.file} must contain #all-photos-modal`);
        const modalRe = /<figure\b[^>]*><button\b([^>]*)><img\b([^>]*)><figcaption><strong>([^<]*)<\/strong>\s*[·-]\s*([\s\S]*?)<\/figcaption><\/button><\/figure>/gi;
    let modalCount = 0;
    for (const m of modalMatch[1].matchAll(modalRe)) {
      modalCount += 1;
      const figAttrs = m[1];
      const imgAttrs = m[2];
      const strongCat = m[3].trim();
      const figcaption = m[4].trim();
      const src = figAttrs.match(/\bdata-lightbox-src="([^"]*)"/i)?.[1];
      const lbAlt = figAttrs.match(/\bdata-lightbox-alt="([^"]*)"/i)?.[1]?.trim() ?? '';
      const lbCat = figAttrs.match(/\bdata-lightbox-cat="([^"]*)"/i)?.[1]?.trim() ?? '';
      const imgAlt = imgAttrs.match(/\balt="([^"]*)"/i)?.[1]?.trim() ?? '';

      assert.ok(src, `${page.file} modal figure must have data-lightbox-src`);
      assert.ok(lbAlt.length > 0, `${page.file} modal ${src} must have non-empty data-lightbox-alt`);
      assert.equal(genericViewRe.test(lbAlt), false, `${page.file} modal ${src} must not use generic "view N" label: "${lbAlt}"`);
      assert.equal(lbAlt, imgAlt, `${page.file} modal ${src} data-lightbox-alt must match img[alt]`);
      assert.equal(lbAlt, figcaption, `${page.file} modal ${src} data-lightbox-alt must match figcaption`);
      assert.equal(lbCat, strongCat, `${page.file} modal ${src} data-lightbox-cat must match <strong> category`);
      assert.equal(
        lbAlt,
        kineticLabelsBySrc.get(src),
        `${page.file} modal ${src} label must mirror the kinetic gallery label`
      );
    }
    assert.equal(
      modalCount,
      kineticLabelsBySrc.size,
      `${page.file} #all-photos-modal photo count must match .kinetic-card photo count`
    );
  }
});
function createModalRuntime() {
  let activeElement = null;
  const makeEl = ({ id = '', attrs = {}, hidden = false } = {}) => {
    const el = createElement({ id, attrs });
    el.hidden = hidden;
    el.isConnected = true;
    el.focusCount = 0;
    el.focus = () => {
      if (!el.isConnected) throw new Error(`focus() called on detached element ${id}`);
      el.focusCount += 1;
      activeElement = el;
    };
    el.closest = (sel) => {
      if (sel === '[data-lightbox-src]' && el.getAttribute('data-lightbox-src')) return el;
      return null;
    };
    return el;
  };

  const openBtn = makeEl({ id: 'open-all-photos', attrs: { 'data-open-all-photos': '' } });
  const closeAllBtn = makeEl({ id: 'close-all-photos', attrs: { 'data-close-modal': '' } });
  const tileBtn1 = makeEl({
    id: 'tile-1',
    attrs: {
      type: 'button',
      'data-lightbox-src': 'v4-preview/photos/u1/01-exterior-01.webp',
      'data-lightbox-alt': 'Front exterior',
      'data-lightbox-cat': 'Exterior',
      'aria-label': 'View Front exterior',
    },
  });
  const tileBtn2 = makeEl({
    id: 'tile-2',
    attrs: {
      type: 'button',
      'data-lightbox-src': 'v4-preview/photos/u1/01-exterior-02.webp',
      'data-lightbox-alt': 'Side exterior',
      'data-lightbox-cat': 'Exterior',
      'aria-label': 'View Side exterior',
    },
  });
  const modalGrid = makeEl({ id: 'all-photos-grid' });

  const allPhotosModal = makeEl({ id: 'all-photos-modal', hidden: true });
  allPhotosModal.querySelector = (sel) => {
    if (sel === '[data-close-modal]') return closeAllBtn;
    return null;
  };
  const allPhotosControls = [closeAllBtn, tileBtn1, tileBtn2];
  allPhotosModal.querySelectorAll = () => allPhotosControls;
  allPhotosModal.contains = (el) => el === allPhotosModal || allPhotosControls.includes(el) || el === modalGrid;

  const lbImg = makeEl({ id: 'lb-img' });
  const lbCap = makeEl({ id: 'lb-cap' });
  const lbCount = makeEl({ id: 'lb-count' });
  const lbPrev = makeEl({ id: 'lb-prev' });
  const lbNext = makeEl({ id: 'lb-next' });
  const lbClose = makeEl({ id: 'lb-close' });

  const lightboxModal = makeEl({ id: 'lightbox-modal', hidden: true });
  lightboxModal.querySelector = (sel) => {
    if (sel === '[data-lb-img]') return lbImg;
    if (sel === '[data-lb-cap]') return lbCap;
    if (sel === '[data-lb-count]') return lbCount;
    if (sel === '[data-lb-prev]') return lbPrev;
    if (sel === '[data-lb-next]') return lbNext;
    if (sel === '[data-lb-close]') return lbClose;
    return null;
  };
  const lightboxControls = [lbClose, lbPrev, lbNext];
  lightboxModal.querySelectorAll = () => lightboxControls;
  lightboxModal.contains = (el) => el === lightboxModal || lightboxControls.includes(el) || [lbImg, lbCap, lbCount].includes(el);

  const docListeners = new Map();
  const document = {
    get activeElement() { return activeElement; },
    getElementById: (id) => {
      if (id === 'all-photos-modal') return allPhotosModal;
      if (id === 'lightbox-modal') return lightboxModal;
      return null;
    },
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel === '[data-open-all-photos]') return [openBtn];
      if (sel === '[data-lightbox-src]') return [tileBtn1, tileBtn2];
      return [];
    },
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent: (event) => {
      for (const fn of docListeners.get(event.type) || []) fn(event);
    },
    body: { style: { overflow: '' } },
  };

  const location = {
    origin: 'https://vacationrentals.oilgaterealty.com',
    pathname: '/unit-1-at-oilgate-at-oakdale.html',
    search: '',
    assign: () => {},
  };

  const windowObj = {
    matchMedia: () => ({ matches: true }),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location,
    addEventListener: () => {},
  };

  vm.runInNewContext(V5_JS_SRC, {
    window: windowObj,
    document,
    location,
    URL,
    URLSearchParams,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    Error,
    encodeURIComponent,
    fetch: async () => ({ ok: true, json: async () => ({ enabled: true }) }),
    console,
    setTimeout,
    clearTimeout,
  }, { filename: 'v5-preview/assets/v5.js' });

  return {
    document,
    allPhotosModal,
    lightboxModal,
    openBtn,
    closeAllBtn,
    modalGrid,
    tileBtn1,
    tileBtn2,
    lbPrev,
    lbNext,
    lbClose,
    lbCount,
    pressKey: (key, { shiftKey = false } = {}) => {
      const event = {
        type: 'keydown',
        key,
        shiftKey,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
      };
      document.dispatchEvent(event);
      return event;
    },
    clickTile: (tile) => document.dispatchEvent({ type: 'click', target: tile, preventDefault() {} }),
  };
}

test('9. All 107 #all-photos-modal tiles across property pages use native buttons with aria-label', () => {
  const expectedCounts = {
    'unit-1-at-oilgate-at-oakdale.html': 36,
    'unit-2-at-oilgate-at-oakdale.html': 40,
    'oilgate-at-parkgate.html': 31,
  };

  let totalTiles = 0;
  for (const [file, expectedCount] of Object.entries(expectedCounts)) {
    const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const modalMatch = html.match(/<div id="all-photos-modal"[\s\S]*?<div class="all-photos-grid">([\s\S]*?)<\/div>\s*<\/div>/);
    assert.ok(modalMatch, `${file} must contain #all-photos-modal with .all-photos-grid`);
    const gridHtml = modalMatch[1];

    assert.equal(
      /<figure\b[^>]*\bdata-lightbox-src=/.test(gridHtml),
      false,
      `${file} #all-photos-modal must not have bare <figure data-lightbox-src> tiles`
    );

    const figures = [...gridHtml.matchAll(/<figure>([\s\S]*?)<\/figure>/g)];
    assert.equal(figures.length, expectedCount, `${file} must have ${expectedCount} photo tiles in #all-photos-modal`);

    for (const [idx, match] of figures.entries()) {
      const inner = match[1];
      const btnMatch = inner.match(/^<button\s+([^>]+)>[\s\S]*<\/button>$/);
      assert.ok(btnMatch, `${file} tile #${idx + 1} must wrap content in <button>`);
      const attrs = btnMatch[1];
      assert.ok(/\btype="button"/.test(attrs), `${file} tile #${idx + 1} button must have type="button"`);
      assert.ok(/\bdata-lightbox-src="[^"]+"/.test(attrs), `${file} tile #${idx + 1} button must have data-lightbox-src`);
      assert.ok(/\bdata-lightbox-alt="[^"]+"/.test(attrs), `${file} tile #${idx + 1} button must have data-lightbox-alt`);
      assert.ok(/\bdata-lightbox-cat="[^"]+"/.test(attrs), `${file} tile #${idx + 1} button must have data-lightbox-cat`);
      assert.ok(/\baria-label="View [^"]+"/.test(attrs), `${file} tile #${idx + 1} button must have accessible aria-label`);
    }

    totalTiles += figures.length;
  }

  assert.equal(totalTiles, 107, 'All three property pages must total 107 button-wrapped modal tiles');
});

test('10. #all-photos-modal and #lightbox-modal manage focus, backdrop close, Escape order, and detached triggers', () => {
  const rt = createModalRuntime();

  // Open #all-photos-modal -> focus moves to [data-close-modal]
  rt.openBtn.click();
  assert.equal(rt.allPhotosModal.hidden, false);
  assert.equal(rt.document.body.style.overflow, 'hidden');
  assert.equal(rt.document.activeElement, rt.closeAllBtn, 'Opening #all-photos-modal must focus [data-close-modal]');

  // Clicking non-backdrop child does not close modal
  rt.allPhotosModal.dispatchEvent({ type: 'click', target: rt.modalGrid });
  assert.equal(rt.allPhotosModal.hidden, false, 'Clicking inside modal grid must not close #all-photos-modal');

  // Clicking backdrop closes modal and restores focus to trigger
  rt.allPhotosModal.dispatchEvent({ type: 'click', target: rt.allPhotosModal });
  assert.equal(rt.allPhotosModal.hidden, true, 'Backdrop click must close #all-photos-modal');
  assert.equal(rt.document.body.style.overflow, '', 'Backdrop close must clear body overflow');
  assert.equal(rt.document.activeElement, rt.openBtn, 'Backdrop close must restore focus to triggering button');

  // Re-open #all-photos-modal and open #lightbox-modal from a tile button
  rt.openBtn.click();
  rt.clickTile(rt.tileBtn1);
  assert.equal(rt.lightboxModal.hidden, false, 'Clicking tile button must open #lightbox-modal');
  assert.equal(rt.document.activeElement, rt.lbClose, 'Opening #lightbox-modal must focus [data-lb-close]');
  assert.equal(rt.lbCount.textContent, '1 / 2');

  // Pressing Escape closes ONLY #lightbox-modal, keeps overflow hidden, and restores focus to tile button
  rt.pressKey('Escape');
  assert.equal(rt.lightboxModal.hidden, true, 'First Escape must close #lightbox-modal');
  assert.equal(rt.allPhotosModal.hidden, false, 'First Escape must keep #all-photos-modal open');
  assert.equal(rt.document.body.style.overflow, 'hidden', 'Body overflow must stay hidden while #all-photos-modal is open');
  assert.equal(rt.document.activeElement, rt.tileBtn1, 'Closing #lightbox-modal must restore focus to triggering tile button');

  // Second Escape closes #all-photos-modal, clears overflow, and restores focus to open trigger
  rt.pressKey('Escape');
  assert.equal(rt.allPhotosModal.hidden, true, 'Second Escape must close #all-photos-modal');
  assert.equal(rt.document.body.style.overflow, '', 'Closing #all-photos-modal must clear body overflow');
  assert.equal(rt.document.activeElement, rt.openBtn, 'Escape close must restore focus to [data-open-all-photos] trigger');

  // Detached triggers (isConnected = false) must not throw on close
  rt.openBtn.click();
  rt.clickTile(rt.tileBtn2);
  rt.tileBtn2.isConnected = false;
  rt.openBtn.isConnected = false;
  assert.doesNotThrow(() => rt.pressKey('Escape'), 'Closing #lightbox-modal with detached trigger must not throw');
  assert.equal(rt.lightboxModal.hidden, true);
  assert.doesNotThrow(() => rt.pressKey('Escape'), 'Closing #all-photos-modal with detached trigger must not throw');
  assert.equal(rt.allPhotosModal.hidden, true);
});
test('10b. #all-photos-modal and #lightbox-modal trap Tab/Shift+Tab focus, recover outside focus, and respect stacked precedence', () => {
  const rt = createModalRuntime();

  // Open #all-photos-modal -> focus starts on [data-close-modal] (first focusable)
  rt.openBtn.click();
  assert.equal(rt.document.activeElement, rt.closeAllBtn);

  // Shift+Tab from first control wraps to last control
  let ev = rt.pressKey('Tab', { shiftKey: true });
  assert.equal(ev.defaultPrevented, true, 'Shift+Tab on first #all-photos-modal control must preventDefault');
  assert.equal(rt.document.activeElement, rt.tileBtn2, 'Shift+Tab on first control must wrap to last tile button');

  // Tab from last control wraps to first control
  ev = rt.pressKey('Tab');
  assert.equal(ev.defaultPrevented, true, 'Tab on last #all-photos-modal control must preventDefault');
  assert.equal(rt.document.activeElement, rt.closeAllBtn, 'Tab on last control must wrap to close button');

  // Interior Tab / Shift+Tab leaves browser focus movement untouched
  rt.tileBtn1.focus();
  ev = rt.pressKey('Tab');
  assert.equal(ev.defaultPrevented, false, 'Tab on interior #all-photos-modal control must not preventDefault');
  ev = rt.pressKey('Tab', { shiftKey: true });
  assert.equal(ev.defaultPrevented, false, 'Shift+Tab on interior #all-photos-modal control must not preventDefault');

  // Out-of-modal focus recovery pulls focus back inside #all-photos-modal
  rt.openBtn.focus();
  ev = rt.pressKey('Tab');
  assert.equal(ev.defaultPrevented, true, 'Tab with focus outside #all-photos-modal must preventDefault');
  assert.equal(rt.document.activeElement, rt.closeAllBtn, 'Tab from outside modal must move focus to first control');

  rt.openBtn.focus();
  ev = rt.pressKey('Tab', { shiftKey: true });
  assert.equal(ev.defaultPrevented, true, 'Shift+Tab with focus outside #all-photos-modal must preventDefault');
  assert.equal(rt.document.activeElement, rt.tileBtn2, 'Shift+Tab from outside modal must move focus to last control');

  // Stacked #lightbox-modal over #all-photos-modal: lightbox takes precedence
  rt.clickTile(rt.tileBtn1);
  assert.equal(rt.lightboxModal.hidden, false);
  assert.equal(rt.allPhotosModal.hidden, false);
  assert.equal(rt.document.activeElement, rt.lbClose);

  ev = rt.pressKey('Tab', { shiftKey: true });
  assert.equal(ev.defaultPrevented, true, 'Shift+Tab on first #lightbox-modal control must preventDefault');
  assert.equal(rt.document.activeElement, rt.lbNext, 'Shift+Tab on lbClose must wrap to lbNext');

  ev = rt.pressKey('Tab');
  assert.equal(ev.defaultPrevented, true, 'Tab on last #lightbox-modal control must preventDefault');
  assert.equal(rt.document.activeElement, rt.lbClose, 'Tab on lbNext must wrap to lbClose');

  rt.lbPrev.focus();
  ev = rt.pressKey('Tab');
  assert.equal(ev.defaultPrevented, false, 'Tab on interior #lightbox-modal control must not preventDefault');

  // Focus stranded in underlying gallery modal is pulled back into #lightbox-modal
  rt.tileBtn2.focus();
  ev = rt.pressKey('Tab');
  assert.equal(ev.defaultPrevented, true, 'Tab from underlying gallery must be pulled into #lightbox-modal');
  assert.equal(rt.document.activeElement, rt.lbClose, 'Tab from outside lightbox must focus lbClose');

  // Closing #lightbox-modal restores trapping to #all-photos-modal
  rt.pressKey('Escape');
  assert.equal(rt.lightboxModal.hidden, true);
  assert.equal(rt.allPhotosModal.hidden, false);
  assert.equal(rt.document.activeElement, rt.tileBtn1);

  rt.tileBtn2.focus();
  ev = rt.pressKey('Tab');
  assert.equal(ev.defaultPrevented, true, 'After closing lightbox, Tab on last gallery control must wrap');
  assert.equal(rt.document.activeElement, rt.closeAllBtn, 'After closing lightbox, Tab must wrap to gallery close button');

  // Zero visible focusable controls must not throw or call preventDefault
  rt.closeAllBtn.hidden = true;
  rt.tileBtn1.hidden = true;
  rt.tileBtn2.hidden = true;
  assert.doesNotThrow(() => {
    ev = rt.pressKey('Tab');
    assert.equal(ev.defaultPrevented, false, 'Tab with zero visible focusables must not preventDefault');
    ev = rt.pressKey('Tab', { shiftKey: true });
    assert.equal(ev.defaultPrevented, false, 'Shift+Tab with zero visible focusables must not preventDefault');
  });
});
test('9. v5.css defines #7a4900 light-surface labels, desktop text shadows, and mobile contrast scrims inside @media (max-width: 768px)', () => {
  const v5css = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.css'), 'utf8');

  // Requirement 1: Darkened #7a4900 labels on light surfaces
  const labelBlock = v5css.match(/\.wave-band\s+\.label,\s*\.squared-frame\s+\.label\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(labelBlock.includes('color: #7a4900'), '.wave-band .label and .squared-frame .label must use #7a4900');
  assert.equal(labelBlock.includes('#b87400'), false, '.wave-band .label and .squared-frame .label must not use #b87400');

  // Requirement 4: Desktop text shadows for legibility without altering base rgba() alpha
  assert.match(v5css, /\.promise-main\s*\{[^}]*text-shadow:/, '.promise-main must define a subtle dark text-shadow');
  assert.match(v5css, /\.promise-exception\s*\{[^}]*text-shadow:/, '.promise-exception must define a subtle dark text-shadow');
  assert.match(v5css, /\.glass-book\s+label,\s*\.glass-book\s+\.bfield-label\s*\{[^}]*text-shadow:/, '.glass-book labels must define a subtle dark text-shadow');

  // Requirements 2 & 3: Mobile contrast scrims and solid white 12px .promise-exception inside @media (max-width: 768px)
  const mobileStart = v5css.indexOf('@media (max-width: 768px)');
  assert.ok(mobileStart !== -1, 'v5.css must define @media (max-width: 768px)');
  const media480Start = v5css.indexOf('@media (max-width: 480px)', mobileStart);
  const reducedMotionStart = v5css.indexOf('@media (prefers-reduced-motion: reduce)', mobileStart);
  const mobileEnd = media480Start !== -1 ? media480Start : reducedMotionStart;
  const mobileBlock = mobileEnd !== -1 ? v5css.slice(mobileStart, mobileEnd) : v5css.slice(mobileStart);

  assert.match(
    mobileBlock,
    /\.glass-book\s*\{[^}]*background:\s*rgba\(1,\s*28,\s*54,\s*0\.78\)/,
    'Mobile media query must raise .glass-book background to rgba(1, 28, 54, 0.78)'
  );
  assert.match(
    mobileBlock,
    /\.squared-frame\s*\{[^}]*background:\s*rgba\(252,\s*250,\s*246,\s*0\.88\)/,
    'Mobile media query must raise .squared-frame background to rgba(252, 250, 246, 0.88)'
  );
  assert.match(
    mobileBlock,
    /\.promise-square\s*\{[^}]*background:\s*rgba\(1,\s*35,\s*66,\s*0\.88\)/,
    'Mobile media query must raise .promise-square background to rgba(1, 35, 66, 0.88)'
  );
  assert.match(
    mobileBlock,
    /\.promise-exception\s*\{[^}]*font-size:\s*12px[^}]*color:\s*#ffffff/,
    'Mobile media query must set .promise-exception to 12px solid #ffffff'
  );

});

test('9b. v5.css .tour-cat-count uses #7a4900 and meets WCAG 2.1 AA 4.5:1 contrast on light card and page surfaces', () => {
  const v5css = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.css'), 'utf8');

  const countBlock = v5css.match(/\.tour-cat-count\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(countBlock.includes('color: #7a4900'), '.tour-cat-count must use color: #7a4900');
  assert.equal(countBlock.includes('#b87400'), false, '.tour-cat-count must not use #b87400');

  const fgHex = countBlock.match(/color:\s*(#[0-9a-fA-F]{6})\b/)?.[1];
  assert.equal(fgHex?.toLowerCase(), '#7a4900', '.tour-cat-count must declare explicit #7a4900 hex color');

  const hexToRgb = (hex) => {
    const clean = hex.replace('#', '');
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  };
  const blendOver = (fgRgb, alpha, bgRgb) =>
    fgRgb.map((c, i) => alpha * c + (1 - alpha) * bgRgb[i]);
  const relativeLuminance = (rgb) => {
    const [r, g, b] = rgb.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrastRatio = (rgbA, rgbB) => {
    const l1 = relativeLuminance(rgbA);
    const l2 = relativeLuminance(rgbB);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  const fgRgb = hexToRgb(fgHex);
  const glassTintRgb = hexToRgb('#fcfaf6');
  const glassAlpha = 0.28;
  const lightSurfaces = [
    { name: 'glass card tint #fcfaf6', rgb: glassTintRgb },
    { name: 'blended --stone-light #f7f4ee', rgb: blendOver(glassTintRgb, glassAlpha, hexToRgb('#f7f4ee')) },
    { name: 'blended .wave-band stop #f9f6f0', rgb: blendOver(glassTintRgb, glassAlpha, hexToRgb('#f9f6f0')) },
    { name: 'blended .wave-band stop #f3efe6', rgb: blendOver(glassTintRgb, glassAlpha, hexToRgb('#f3efe6')) },
    { name: 'blended .wave-band stop #edf2f7', rgb: blendOver(glassTintRgb, glassAlpha, hexToRgb('#edf2f7')) },
  ];

  for (const surface of lightSurfaces) {
    const ratio = contrastRatio(fgRgb, surface.rgb);
    assert.ok(
      ratio >= 4.5,
      `.tour-cat-count (${fgHex}) contrast against ${surface.name} was ${ratio.toFixed(2)}:1, expected >= 4.5:1`
    );
  }

  const propertyPages = [
    'unit-1-at-oilgate-at-oakdale.html',
    'unit-2-at-oilgate-at-oakdale.html',
    'oilgate-at-parkgate.html',
  ];
  let totalTourCounts = 0;
  for (const file of propertyPages) {
    const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const matches = html.match(/class="tour-cat-count"/g) || [];
    assert.equal(matches.length, 9, `${file} must render 9 .tour-cat-count room headings`);
    totalTourCounts += matches.length;
  }
  assert.equal(totalTourCounts, 27, 'All 3 property pages combined must render 27 .tour-cat-count labels');
});

test('10. Editable HTML pages use production og:image, canonical/noindex metadata, and valid VacationRental JSON-LD', () => {
  const PRODUCTION_ORIGIN = 'https://vacationrentals.oilgaterealty.com';
  const editablePages = [
    {
      file: 'unit-1-at-oilgate-at-oakdale.html',
      name: 'Oakdale / Unit 1',
      imagePath: 'v4-preview/photos/u1/hero.webp',
      isProperty: true,
    },
    {
      file: 'unit-2-at-oilgate-at-oakdale.html',
      name: 'Oakdale / Unit 2',
      imagePath: 'v4-preview/photos/u2/hero.webp',
      isProperty: true,
    },
    {
      file: 'oilgate-at-parkgate.html',
      name: 'Oilgate at Parkgate',
      imagePath: 'v4-preview/photos/pg/hero.webp',
      isProperty: true,
    },
    {
      file: '404.html',
      name: null,
      imagePath: 'v5-preview/img/experience-oakdale-exterior.webp',
      isProperty: false,
    },
  ];

  for (const page of editablePages) {
    const html = fs.readFileSync(path.join(ROOT, page.file), 'utf8');
    const headMatch = html.match(/<head>([\s\S]*?)<\/head>/i);
    assert.ok(headMatch, `${page.file} must have a <head> block`);
    const head = headMatch[1];

    // Reject legacy GitHub Pages domain anywhere in the editable page
    assert.equal(
      html.includes('oilgaterealty.github.io'),
      false,
      `${page.file} must not reference oilgaterealty.github.io`
    );

    // Verify og:image uses custom production domain and points to an existing local asset
    const ogImageMatch = head.match(/<meta\s+property="og:image"\s+content="([^"]+)"/i);
    assert.ok(ogImageMatch, `${page.file} must declare og:image`);
    const expectedImageUrl = `${PRODUCTION_ORIGIN}/${page.imagePath}`;
    assert.equal(
      ogImageMatch[1],
      expectedImageUrl,
      `${page.file} og:image must point to ${expectedImageUrl}`
    );
    assert.equal(
      fs.existsSync(path.join(ROOT, page.imagePath)),
      true,
      `${page.file} og:image asset ${page.imagePath} must exist in repository`
    );

    if (page.isProperty) {
      const expectedCanonical = `${PRODUCTION_ORIGIN}/${page.file}`;
      const canonicalMatch = head.match(/<link\s+rel="canonical"\s+href="([^"]+)"/i);
      assert.ok(canonicalMatch, `${page.file} must declare a canonical link`);
      assert.equal(
        canonicalMatch[1],
        expectedCanonical,
        `${page.file} canonical link must self-reference ${expectedCanonical}`
      );

      // Parse and validate VacationRental JSON-LD structured data
      const ldMatches = [...head.matchAll(/<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/gi)];
      assert.equal(ldMatches.length, 1, `${page.file} must contain exactly one JSON-LD script block`);
      const ld = JSON.parse(ldMatches[0][1]);
      assert.equal(ld['@context'], 'https://schema.org');
      assert.equal(ld['@type'], 'VacationRental');
      assert.equal(ld.name, page.name);
      assert.ok(typeof ld.description === 'string' && ld.description.includes(page.name));
      assert.equal(ld.url, expectedCanonical);
      assert.equal(ld.image, expectedImageUrl);
      assert.deepEqual(ld.address, {
        '@type': 'PostalAddress',
        addressLocality: 'Akron',
        addressRegion: 'OH',
        addressCountry: 'US',
      });
      assert.equal(ld.email, 'oilgaterealty@gmail.com');
      assert.equal(ld.checkinTime, '15:00');
      assert.equal(ld.checkoutTime, '11:00');
      assert.equal(ld.petsAllowed, false);
      assert.equal(ld.numberOfRooms, 3);
      assert.equal(ld.numberOfBathroomsTotal, 1);
      assert.deepEqual(ld.occupancy, {
        '@type': 'QuantitativeValue',
        maxValue: 6,
      });
    } else {
      assert.match(
        head,
        /<meta\s+name="robots"\s+content="noindex"\s*\/?>/i,
        '404.html must declare <meta name="robots" content="noindex">'
      );
      assert.equal(
        /<link\s+rel="canonical"/i.test(head),
        false,
        '404.html must not declare a canonical link'
      );
    }
  }
});

test('10. Shared mobile tap targets in v5.css meet 44px touch height and 404.html loads Oilgate ID assets', () => {
  const v5css = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.css'), 'utf8');
  const html404 = fs.readFileSync(path.join(ROOT, '404.html'), 'utf8');

  // .plate keeps at least 44px height in base, <=768px, and <=480px rules
  assert.match(
    v5css,
    /\.plate\s*\{[^}]*min-height:\s*44px/,
    'Base .plate rule must declare min-height: 44px'
  );

  // .top ul a meets 44px touch height in base rule
  assert.match(
    v5css,
    /\.top\s+ul\s+a\s*\{[^}]*display:\s*inline-flex[^}]*align-items:\s*center[^}]*min-height:\s*44px/s,
    'Base .top ul a rule must use inline-flex with min-height: 44px'
  );

  // Mobile media queries preserve 44px tap height for .plate and .top ul a
  const mobile768Start = v5css.indexOf('@media (max-width: 768px)');
  const mobile480Start = v5css.indexOf('@media (max-width: 480px)', mobile768Start);
  const reducedMotionStart = v5css.indexOf('@media (prefers-reduced-motion: reduce)', mobile480Start);
  assert.ok(mobile768Start !== -1 && mobile480Start !== -1 && reducedMotionStart !== -1);

  const mobile768Block = v5css.slice(mobile768Start, mobile480Start);
  const mobile480Block = v5css.slice(mobile480Start, reducedMotionStart);

  assert.match(
    mobile768Block,
    /\.plate\s*\{[^}]*min-height:\s*44px/,
    '@media (max-width: 768px) .plate must keep min-height: 44px'
  );
  assert.match(
    mobile768Block,
    /\.top\s+ul\s+a\s*\{[^}]*min-height:\s*44px/,
    '@media (max-width: 768px) .top ul a must keep min-height: 44px'
  );
  assert.match(
    mobile480Block,
    /\.plate\s*\{[^}]*min-height:\s*44px/,
    '@media (max-width: 480px) .plate must keep min-height: 44px'
  );

  // .faq moves vertical row padding from .faq details onto .faq summary
  assert.match(
    v5css,
    /\.faq\s+details\s*\{[^}]*padding:\s*0\s+2px/,
    '.faq details must remove vertical padding so .faq summary owns the tap area'
  );
  assert.match(
    v5css,
    /\.faq\s+summary\s*\{[^}]*min-height:\s*44px[^}]*padding:\s*14px\s+0/s,
    '.faq summary must own the 14px vertical padding and min-height: 44px'
  );

  // .social a is enlarged to 44x44px while keeping 16x16px SVG icon centered
  assert.match(
    v5css,
    /\.social\s+a\s*\{[^}]*width:\s*44px[^}]*height:\s*44px[^}]*display:\s*grid[^}]*place-items:\s*center/s,
    '.social a must be 44x44px with grid centering'
  );
  assert.match(
    v5css,
    /\.social\s+svg\s*\{[^}]*width:\s*16px[^}]*height:\s*16px/,
    '.social svg must remain 16x16px'
  );

  // Stacked footer links reach 44px height while .footer-credits a remains readable inline
  assert.match(
    v5css,
    /footer\.site-footer\s+\.wrap\s+p\s*>\s*a\s*\{[^}]*display:\s*inline-flex[^}]*align-items:\s*center[^}]*min-height:\s*44px/s,
    'Stacked footer links (footer.site-footer .wrap p > a) must enforce min-height: 44px'
  );
  const creditsLinkRule = v5css.match(/\.footer-credits\s+a\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(creditsLinkRule.length > 0, '.footer-credits a rule must remain defined');
  assert.equal(creditsLinkRule.includes('display: block'), false, '.footer-credits a must remain inline and readable');

  // 404.html loads root-relative Oilgate ID CSS and JS assets matching index.html version
  assert.ok(
    html404.includes('<link rel="stylesheet" href="/v5-preview/assets/og-account.css?v=20261231phones1">'),
    '404.html must load root-relative /v5-preview/assets/og-account.css?v=20261231phones1'
  );
  assert.ok(
    html404.includes('<script type="module" src="/v5-preview/assets/og-account.js?v=20261231phones1"></script>'),
    '404.html must load root-relative /v5-preview/assets/og-account.js?v=20261231phones1'
  );
});

test('10. v5.css defines desktop contrast scrims and accessible .promise-exception inside @media (min-width: 769px)', () => {
  const v5css = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.css'), 'utf8');

  const desktopStart = v5css.indexOf('@media (min-width: 769px)');
  assert.ok(desktopStart !== -1, 'v5.css must define @media (min-width: 769px)');
  const reducedMotionStart = v5css.indexOf('@media (prefers-reduced-motion: reduce)', desktopStart);
  const desktopBlock = reducedMotionStart !== -1 ? v5css.slice(desktopStart, reducedMotionStart) : v5css.slice(desktopStart);

  assert.match(
    desktopBlock,
    /:root\s*\{[^}]*--glass-light-bg:\s*rgba\(252,\s*250,\s*246,\s*0\.88\)/,
    'Desktop media query must raise --glass-light-bg to rgba(252, 250, 246, 0.88)'
  );
  assert.match(
    desktopBlock,
    /\.glass-book\s*\{[^}]*background:\s*rgba\(1,\s*28,\s*54,\s*0\.84\)/,
    'Desktop media query must raise .glass-book background to rgba(1, 28, 54, 0.84)'
  );
  assert.match(
    desktopBlock,
    /\.slogan-chip\s*\{[^}]*background:\s*rgba\(1,\s*29,\s*58,\s*0\.84\)/,
    'Desktop media query must raise .slogan-chip background to rgba(1, 29, 58, 0.84)'
  );
  assert.match(
    desktopBlock,
    /\.promise-square\s*\{[^}]*background:\s*rgba\(1,\s*35,\s*66,\s*0\.88\)/,
    'Desktop media query must raise .promise-square background to rgba(1, 35, 66, 0.88)'
  );
  assert.match(
    desktopBlock,
    /\.squared-frame\s*\{[^}]*background:\s*rgba\(252,\s*250,\s*246,\s*0\.88\)/,
    'Desktop media query must raise .squared-frame background to rgba(252, 250, 246, 0.88)'
  );
  assert.match(
    desktopBlock,
    /\.compare-panel\s*\{[^}]*background:\s*rgba\(252,\s*250,\s*246,\s*0\.88\)/,
    'Desktop media query must raise .compare-panel background to rgba(252, 250, 246, 0.88)'
  );
  assert.match(
    desktopBlock,
    /\.promise-exception\s*\{[^}]*font-size:\s*12px[^}]*color:\s*#ffffff/,
    'Desktop media query must set .promise-exception to 12px solid #ffffff'
  );
});

test('11. Pepper policies, 6-guest availability fallback, 720px resize clamp, and 44px touch targets hold in unit checks', async () => {
  const core = await import('../v5-preview/assets/pepper-core.js');
  const knowledge = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper-knowledge.json'), 'utf8')
  );
  const pjs = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');
  const pcss = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.css'), 'utf8');

  // Deposit policy: tiered refundable schedule, no bare "refund", no "48 hours", passes safeReply & answer()
  const depositCopy = knowledge.common.deposit;
  assert.ok(depositCopy.includes('$100') && depositCopy.includes('$500') && depositCopy.includes('$1,000'), 'pepper-knowledge.json deposit must include $100, $500, and $1,000 tiers');
  assert.equal(/\brefund\b/i.test(depositCopy), false, 'deposit copy must avoid bare word "refund"');
  assert.equal(/48\s*hours/i.test(depositCopy), false, 'deposit copy must avoid "48 hours"');
  assert.equal(core.safeReply(depositCopy), depositCopy, 'safeReply must allow verified deposit tier schedule');

  for (const propId of ['603326', '603323', '728474', 'all']) {
    const depReply = core.answer(knowledge, propId, 'deposit', null, 'How does the security deposit work?');
    assert.notEqual(depReply, core.SAFE, `deposit answer for ${propId} must not fall back to SAFE`);
    assert.ok(depReply.includes('$100') && depReply.includes('$500') && depReply.includes('$1,000'));
  }
  // safeReply still blocks unverified dollar amounts in non-deposit messages
  assert.equal(core.safeReply('Special rate $100 tonight', []), core.SAFE);

  // Availability fallback states 6-guest maximum for all three homes
  const availReply = core.answer(knowledge, '728474', 'availability', null, 'Are you open next weekend?');
  assert.ok(availReply.includes('Oakdale Unit 1 (up to 6 guests)'), 'availability fallback must state 6 guests for Oakdale Unit 1');
  assert.ok(availReply.includes('Oakdale Unit 2 (up to 6 guests)'), 'availability fallback must state 6 guests for Oakdale Unit 2');
  assert.ok(availReply.includes('Parkgate (up to 6 guests)'), 'availability fallback must state 6 guests for Parkgate');
  assert.equal(/\(up to [57] guests\)/i.test(availReply), false, 'availability fallback must not state 5 or 7 guests');

  // pepper.js resize clamp aligns to 720px and preserves guarded strings
  assert.ok(pjs.includes('window.innerWidth <= 720'), 'clampDrawerOnResize must align to <= 720px');
  assert.ok(pjs.includes("getBookingBasePath = () => '/'"), 'pepper.js must preserve getBookingBasePath = () => "/"');
  assert.ok(pjs.includes('class="pepper-book" href="/#availability"'), 'pepper.js must preserve .pepper-book href="/#availability"');

  // pepper.css enforces >= 44px touch targets
  for (const sel of ['.pepper-clear', '.pepper-close', '.pepper-send-btn', '.pepper-mic', '.pepper-host-close', '.pepper-book', '.pepper-safety-btn', '.pepper-safety-close']) {
    const re = new RegExp(`\\${sel}\\s*\\{[^}]*min-width:\\s*44px[^}]*min-height:\\s*44px`, 's');
    assert.match(pcss, re, `${sel} must declare min-width: 44px and min-height: 44px in pepper.css`);
  }
});

test('10. v5.js preserves baked placeholders when a property OTA quote is null/invalid and hydrates data-prop="all" from data.averages', async () => {
  const mockedPricesPayload = {
    averages: {
      direct: { averageNightly: 115.41 },
      airbnb: { averageNightly: 120.85 },
      vrbo: { averageNightly: 125.29 },
      booking: { averageNightly: 130.66 },
    },
    properties: {
      '603326': {
        channels: {
          direct: { averageNightly: 112.76 },
          airbnb: { averageNightly: 118.71 },
          vrbo: { averageNightly: 125.29 },
          booking: { averageNightly: 123.71 },
        },
      },
      '603323': {
        channels: {
          direct: { averageNightly: 116.74 },
          airbnb: { averageNightly: 122.99 },
          vrbo: { averageNightly: null },
          booking: { averageNightly: 128.4 },
        },
      },
      '728474': {
        channels: {
          direct: { averageNightly: 116.74 },
          airbnb: { averageNightly: null },
          vrbo: { averageNightly: null },
          booking: { averageNightly: 139.88 },
        },
      },
      '999999': {
        channels: {
          direct: { averageNightly: 0 },
          airbnb: { averageNightly: -42 },
          vrbo: { averageNightly: Number.NaN },
        },
      },
    },
  };

  const priceEls = [
    // Oakdale Unit 2 (Vrbo is null -> must keep baked '—', not $125 average)
    createElement({ attrs: { 'data-prop': '603323', 'data-channel': 'direct' }, textContent: '$100' }),
    createElement({ attrs: { 'data-prop': '603323', 'data-channel': 'vrbo' }, textContent: '—' }),
    // Parkgate (Airbnb and Vrbo are null -> must keep baked '—', not $121/$125 averages)
    createElement({ attrs: { 'data-prop': '728474', 'data-channel': 'airbnb' }, textContent: '—' }),
    createElement({ attrs: { 'data-prop': '728474', 'data-channel': 'vrbo' }, textContent: '—' }),
    createElement({ attrs: { 'data-prop': '728474', 'data-channel': 'booking' }, textContent: '$100' }),
    // Invalid / non-positive unit quotes must preserve baked placeholders
    createElement({ attrs: { 'data-prop': '999999', 'data-channel': 'direct' }, textContent: '—' }),
    createElement({ attrs: { 'data-prop': '999999', 'data-channel': 'airbnb' }, textContent: '—' }),
    createElement({ attrs: { 'data-prop': '999999', 'data-channel': 'vrbo' }, textContent: '—' }),
    // Homepage aggregate (data-prop="all") must still hydrate from data.averages
    createElement({ attrs: { 'data-prop': 'all', 'data-channel': 'direct' }, textContent: '—' }),
    createElement({ attrs: { 'data-prop': 'all', 'data-channel': 'airbnb' }, textContent: '—' }),
    createElement({ attrs: { 'data-prop': 'all', 'data-channel': 'vrbo' }, textContent: '—' }),
    createElement({ attrs: { 'data-prop': 'all', 'data-channel': 'booking' }, textContent: '—' }),
  ];

  const priceRoot = createElement({ attrs: { 'data-prices-url': 'data/prices.json' } });
  priceRoot.querySelectorAll = (sel) => (sel === '[data-price-val]' ? priceEls : []);

  const fetchedUrls = [];
  const location = {
    origin: 'https://vacationrentals.oilgaterealty.com',
    pathname: '/unit-2-at-oilgate-at-oakdale.html',
    search: '',
    assign: () => {},
  };

  const sandbox = {
    window: {
      matchMedia: () => ({ matches: true }),
      location,
      addEventListener: () => {},
    },
    document: {
      getElementById: () => null,
      querySelector: (sel) => (sel === '[data-prices-url]' ? priceRoot : null),
      querySelectorAll: () => [],
      addEventListener: () => {},
      body: { style: {} },
    },
    location,
    URL,
    URLSearchParams,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    Error,
    Promise,
    encodeURIComponent,
    fetch: async (url) => {
      fetchedUrls.push(url);
      return { ok: true, json: async () => mockedPricesPayload };
    },
    console,
    setTimeout,
    clearTimeout,
  };

  vm.runInNewContext(V5_JS_SRC, sandbox, { filename: 'v5-preview/assets/v5.js' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.ok(fetchedUrls.includes('data/prices.json'), 'v5.js must fetch data/prices.json');

  assert.equal(priceEls[0].textContent, '$117', 'Unit 2 direct should hydrate from property quote');
  assert.equal(priceEls[1].textContent, '—', 'Unit 2 Vrbo null quote must preserve baked "—" placeholder');
  assert.equal(priceEls[2].textContent, '—', 'Parkgate Airbnb null quote must preserve baked "—" placeholder');
  assert.equal(priceEls[3].textContent, '—', 'Parkgate Vrbo null quote must preserve baked "—" placeholder');
  assert.equal(priceEls[4].textContent, '$140', 'Parkgate Booking.com should hydrate from property quote');

  assert.equal(priceEls[5].textContent, '—', 'Zero property quote must preserve baked placeholder');
  assert.equal(priceEls[6].textContent, '—', 'Negative property quote must preserve baked placeholder');
  assert.equal(priceEls[7].textContent, '—', 'NaN property quote must preserve baked placeholder');

  assert.equal(priceEls[8].textContent, '$115', 'data-prop="all" direct must hydrate from data.averages');
  assert.equal(priceEls[9].textContent, '$121', 'data-prop="all" airbnb must hydrate from data.averages');
  assert.equal(priceEls[10].textContent, '$125', 'data-prop="all" vrbo must hydrate from data.averages');
  assert.equal(priceEls[11].textContent, '$131', 'data-prop="all" booking must hydrate from data.averages');
});

describe('Offline checkout fix verification contract (formerly defect diagnostics)', () => {
  const UNIVERSAL_PAYMENTS_SRC = fs.readFileSync(
    path.join(ROOT, 'payments/universal-payments.js'),
    'utf8'
  );
  const UNIVERSAL_PAYMENTS_LINES = UNIVERSAL_PAYMENTS_SRC.split(/\r?\n/);
  const PRICES_JSON_RAW = fs.readFileSync(path.join(ROOT, 'data/prices.json'), 'utf8');
  const PRICES_JSON = JSON.parse(PRICES_JSON_RAW);
  const DIRECT_INDEX_HTML = fs.readFileSync(path.join(ROOT, 'direct/index.html'), 'utf8');
  const DIRECT_INDEX_LINES = DIRECT_INDEX_HTML.split(/\r?\n/);

  test('1. renderStaySummaryBlock reads stay.guestName cleanly and formatStaySummaryData includes guestName', () => {
    const summaryStart = UNIVERSAL_PAYMENTS_SRC.indexOf('function renderStaySummaryBlock(');
    const checkinStart = UNIVERSAL_PAYMENTS_SRC.indexOf('function renderCheckinGrid(');
    assert.ok(summaryStart > -1 && checkinStart > summaryStart, 'renderStaySummaryBlock block must exist');
    const renderStaySummaryBlockSrc = UNIVERSAL_PAYMENTS_SRC.slice(summaryStart, checkinStart).trim();

    assert.equal(
      /\bmodel\.guestName\b/.test(renderStaySummaryBlockSrc),
      false,
      'renderStaySummaryBlock must NOT reference undeclared model.guestName'
    );
    assert.match(
      renderStaySummaryBlockSrc,
      /\bstay\.guestName\b/,
      'renderStaySummaryBlock must read stay.guestName'
    );

    const formatStart = UNIVERSAL_PAYMENTS_SRC.indexOf('function formatStaySummaryData(');
    const renderStart = UNIVERSAL_PAYMENTS_SRC.indexOf('function renderStaySummaryBlock(');
    const formatStaySummarySrc = UNIVERSAL_PAYMENTS_SRC.slice(formatStart, renderStart);
    assert.match(
      formatStaySummarySrc,
      /\bguestName\b/,
      'formatStaySummaryData must include guestName in the stay summary object'
    );

    const diditStart = UNIVERSAL_PAYMENTS_SRC.indexOf('function renderDiditCard(');
    const diditEnd = UNIVERSAL_PAYMENTS_SRC.indexOf('\n  }', diditStart);
    assert.ok(diditStart >= 0 && diditEnd > diditStart);
    const diditSrc = UNIVERSAL_PAYMENTS_SRC.slice(diditStart, diditEnd);
    const callMatches = diditSrc.match(/renderStaySummaryBlock\(stay,/g) || [];
    assert.ok(callMatches.length >= 3, 'renderDiditCard must call renderStaySummaryBlock(stay, ...) across verified, in_review, and pending states');

    const escapeHtml = (value) =>
      String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    const normalizeGuestName = (raw) =>
      String(raw || '')
        .trim()
        .replace(/\s+/g, ' ')
        .split(' ')
        .map((t) => (t ? t[0].toUpperCase() + t.slice(1).toLowerCase() : ''))
        .join(' ');
    const formatUsd = (cents) => `$${(Number(cents || 0) / 100).toFixed(2)}`;

    const sampleStay = {
      propertyName: 'Oakdale / Unit 1',
      streetAddress: '205 Oakdale Ave, Unit 1, Akron, OH 44302',
      arrival: '2027-02-01',
      departure: '2027-02-04',
      nights: 3,
      guests: 2,
      totalDisplay: '$479.72',
      depositCents: 10000,
      hasDates: true,
      guestName: 'alex jordan',
    };

    const fn = vm.runInNewContext(
      `(${renderStaySummaryBlockSrc})`,
      { escapeHtml, normalizeGuestName, formatUsd }
    );
    const pendingHtml = fn(sampleStay, { showTotal: true, showStreetAddress: false });
    assert.match(pendingHtml, /<dt>Guest<\/dt><dd>Alex Jordan<\/dd>/, 'Confirmation must render normalized guest name');
    assert.match(pendingHtml, /Oakdale \/ Unit 1/, 'Confirmation must render property name');
    assert.match(pendingHtml, /\$479\.72/, 'Confirmation must render total paid');
    assert.equal(
      pendingHtml.includes('data-up-verified-address'),
      false,
      'Pending confirmation must not reveal street address before ID verification'
    );

    const verifiedHtml = fn(sampleStay, { showTotal: true, showStreetAddress: true });
    assert.match(
      verifiedHtml,
      /data-up-verified-address><strong>205 Oakdale Ave, Unit 1, Akron, OH 44302<\/strong>/,
      'Verified confirmation must include property street address'
    );
  });

  test('2. Pricing math refuses tax-inclusive averageNightly from data/prices.json and never double-taxes server quotes', () => {
    const u1NightlyCents = resolveNightlyRateCents('603326', PRICES_JSON);
    assert.equal(u1NightlyCents, null, 'resolveNightlyRateCents must return null and never read tax-inclusive averageNightly');
    assert.equal(DEFAULT_TAX_RATE, 0.1225, 'DEFAULT_TAX_RATE remains 12.25%');

    const unquoted = calculateStayQuote({
      propertyId: '603326',
      arrival: '2027-02-01',
      departure: '2027-02-08',
      guests: 2,
      pricesData: PRICES_JSON,
      includeDeposit: false,
    });
    assert.equal(unquoted.ok, false, 'calculateStayQuote without live serverQuote must fail closed (never price from averageNightly)');

    const liveBacked = calculateStayQuote({
      propertyId: '603326',
      arrival: '2027-02-01',
      departure: '2027-02-08',
      guests: 2,
      includeDeposit: true,
      serverQuote: {
        source: 'lodgify_live_quote',
        propertyId: '603326',
        arrival: '2027-02-01',
        departure: '2027-02-08',
        guests: 2,
        currency: 'USD',
        nights: 7,
        roomRateCents: 70319,
        taxCents: 8615,
        feesCents: 0,
        stayTotalCents: 78934,
        depositAmountCents: 50000,
        totalCents: 128934,
      },
    });
    assert.equal(liveBacked.ok, true);
    assert.equal(liveBacked.lodgingSubtotalCents, 70319);
    assert.equal(liveBacked.estimatedTaxCents, 8615);
    assert.equal(liveBacked.stayTotalCents, 78934, 'Server-backed quote must never double-tax stayTotalCents');
    assert.equal(liveBacked.depositAmountCents, 50000);
    assert.equal(liveBacked.totalCents, 128934);
  });

  test('3. Past check-in dates are rejected by calculateStayQuote and validateGuestInputs, and todayIso uses Akron local time', () => {
    const pastQuote = calculateStayQuote({
      propertyId: '603326',
      arrival: '2020-01-01',
      departure: '2020-01-03',
      guests: 2,
      includeDeposit: true,
    });
    assert.equal(pastQuote.ok, false, 'calculateStayQuote must reject past check-in dates');
    assert.equal(pastQuote.code, 'past_checkin_date');

    const validateStart = UNIVERSAL_PAYMENTS_SRC.indexOf('const validateGuestInputs =');
    const validateFnBlock = UNIVERSAL_PAYMENTS_SRC.slice(validateStart, validateStart + 1800);
    assert.match(validateFnBlock, /\barrivalInput\b/, 'validateGuestInputs must validate arrivalInput');
    assert.match(validateFnBlock, /getAkronTodayIso\(\)/, 'validateGuestInputs must reject dates before Akron today');
    assert.match(validateFnBlock, /if \(departureInput\)/, 'validateGuestInputs must validate departureInput');

    assert.equal(
      /const todayIso = new Date\(\)\.toISOString\(\)\.slice\(0, 10\);/.test(UNIVERSAL_PAYMENTS_SRC),
      false,
      'universal-payments.js must NOT compute todayIso in UTC via toISOString()'
    );
    assert.match(
      UNIVERSAL_PAYMENTS_SRC,
      /const todayIso = getAkronTodayIso\(\);/,
      'universal-payments.js must compute todayIso in Akron local time'
    );
    assert.match(
      UNIVERSAL_PAYMENTS_SRC,
      /if \(arrivalInput\) arrivalInput\.min = todayIso;/,
      'arrivalInput.min must use Akron local todayIso'
    );

    const akronEvening = new Date('2026-12-26T20:30:00-05:00');
    const utcTodayIso = akronEvening.toISOString().slice(0, 10);
    const akronLocalIso = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(akronEvening);
    assert.equal(utcTodayIso, '2026-12-27');
    assert.equal(akronLocalIso, '2026-12-26');
  });

  test('4. Invalid URL parameters return explicit paramErrors, #up-arrival is required for stays, and clearing it invalidates quote', () => {
    const impossibleDate = parseCheckoutUrlMode('?checkin=2026-02-31&checkout=2026-03-05&guests=0', { now: new Date('2026-12-27T12:00:00Z') });
    assert.equal(impossibleDate.arrival, '');
    assert.equal(impossibleDate.invalidArrival, true, 'Impossible date 2026-02-31 must set invalidArrival');
    assert.equal(impossibleDate.invalidGuests, true, 'guests=0 must set invalidGuests');
    assert.equal(impossibleDate.hasInvalidParams, true);
    assert.ok(Array.isArray(impossibleDate.paramErrors) && impossibleDate.paramErrors.length >= 2);

    for (const badGuests of ['-1', '7', 'abc']) {
      const parsed = parseCheckoutUrlMode(`?guests=${badGuests}`, { now: new Date('2026-12-27T12:00:00Z') });
      assert.equal(parsed.guests, null);
      assert.equal(parsed.invalidGuests, true, `guests=${badGuests} must flag invalidGuests`);
      assert.equal(parsed.hasInvalidParams, true);
    }

    const reversedDates = parseCheckoutUrlMode('?checkin=2027-05-10&checkout=2027-05-05', { now: new Date('2026-12-27T12:00:00Z') });
    assert.equal(reversedDates.invalidDeparture, true, 'Reversed dates must flag invalidDeparture');
    assert.equal(reversedDates.hasInvalidParams, true);

    assert.match(
      UNIVERSAL_PAYMENTS_SRC,
      /<input id="up-arrival" name="arrival" type="date" value="\$\{escapeHtml\(state\.arrival\)\}"\$\{isDepositOnly \? '' : ' required'\}>/,
      '#up-arrival must be required for stays'
    );
    assert.match(
      UNIVERSAL_PAYMENTS_SRC,
      /state\.arrival = String\(arrivalInput\.value \|\| ''\)\.trim\(\);/,
      'arrival change handler must unconditionally clear state.arrival when emptied'
    );

    const clearedQuote = calculateStayQuote({
      propertyId: '603326',
      arrival: '',
      departure: '2027-02-04',
      guests: 2,
      includeDeposit: true,
    });
    assert.equal(clearedQuote.ok, false, 'Cleared #up-arrival must invalidate the stay quote');
    assert.match(clearedQuote.error, /valid check-in and check-out dates/i);
  });

  test('5. direct/index.html renders clean &hellip; ellipsis without Redirecting? mojibake', () => {
    const titleLine = DIRECT_INDEX_LINES[5];
    const bodyLine = DIRECT_INDEX_LINES[21];

    assert.equal(titleLine, '<title>Oilgate Vacation Rentals | Redirecting&hellip;</title>');
    assert.equal(bodyLine, '<p>Redirecting to <a href="/#availability">Oilgate Vacation Rentals</a>&hellip;</p>');
    assert.equal(DIRECT_INDEX_HTML.includes('Redirecting?'), false, 'direct/index.html must contain zero mojibake Redirecting?');
  });
});

describe('Pepper December 2026 facts and safeReply deposit refund guard', () => {
  const PEPPER_KNOWLEDGE = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper-knowledge.json'), 'utf8')
  );

  test('1. Pepper answers Unit 2 beds, piano, parking, cameras, lockbox check-in, and shared laundry accurately', () => {
    const beds = pepperAnswer(PEPPER_KNOWLEDGE, '603323', pepperDetectIntent('What beds are in Unit 2?'), { text: 'What beds are in Unit 2?' });
    assert.notEqual(beds, PEPPER_SAFE);
    assert.match(beds, /2\s+queen/i);
    assert.match(beds, /Penthouse Suite/i);
    assert.match(beds, /Angel Room/i);
    assert.match(beds, /1\s+double/i);

    const piano = pepperAnswer(PEPPER_KNOWLEDGE, '603323', pepperDetectIntent('Does Unit 2 have a piano?'), { text: 'Does Unit 2 have a piano?' });
    assert.notEqual(piano, PEPPER_SAFE);
    assert.match(piano, /does not have a piano|no piano|only Unit 1/i);

    const parking = pepperAnswer(PEPPER_KNOWLEDGE, '603323', pepperDetectIntent('Where do I park at Unit 2?'), { text: 'Where do I park at Unit 2?' });
    assert.notEqual(parking, PEPPER_SAFE);
    assert.match(parking, /Oakdale Unit 2 guests have free driveway parking/i);
    assert.doesNotMatch(parking, /Unit 2[^.]*street parking/i);

    const cameras = pepperAnswer(PEPPER_KNOWLEDGE, '603323', pepperDetectIntent('Are there security cameras?'), { text: 'Are there security cameras?' });
    assert.notEqual(cameras, PEPPER_SAFE);
    assert.match(cameras, /outdoor security camera/i);
    assert.doesNotMatch(cameras, /doesn['’]t mention/i);

    const checkin = pepperAnswer(PEPPER_KNOWLEDGE, '603323', pepperDetectIntent('How do I check in?'), { text: 'How do I check in?' });
    assert.notEqual(checkin, PEPPER_SAFE);
    assert.match(checkin, /lockbox/i);
    assert.doesNotMatch(checkin, /Entry is keyless at every home/i);

    const laundry = pepperAnswer(PEPPER_KNOWLEDGE, '603323', pepperDetectIntent('Is there a washer and dryer?'), { text: 'Is there a washer and dryer?' });
    assert.notEqual(laundry, PEPPER_SAFE);
    assert.match(laundry, /basement laundry room[\s\S]*shared with Unit 1/i);
  });

  test('2. Pepper answers Unit 1 cameras/piano and Parkgate ramp/wheelchair limitation accurately', () => {
    const u1Cameras = pepperAnswer(PEPPER_KNOWLEDGE, '603326', pepperDetectIntent('Does Unit 1 have outdoor cameras?'), { text: 'Does Unit 1 have outdoor cameras?' });
    assert.notEqual(u1Cameras, PEPPER_SAFE);
    assert.match(u1Cameras, /outdoor security camera/i);

    const u1Piano = pepperAnswer(PEPPER_KNOWLEDGE, '603326', pepperDetectIntent('Does Unit 1 have a piano?'), { text: 'Does Unit 1 have a piano?' });
    assert.notEqual(u1Piano, PEPPER_SAFE);
    assert.match(u1Piano, /piano/i);

    const pgAccess = pepperAnswer(PEPPER_KNOWLEDGE, '728474', pepperDetectIntent('Is Parkgate wheelchair accessible?'), { text: 'Is Parkgate wheelchair accessible?' });
    assert.notEqual(pgAccess, PEPPER_SAFE);
    assert.match(pgAccess, /ramp/i);
    assert.match(pgAccess, /one bedroom[\s\S]{0,40}wheelchair/i);
    assert.doesNotMatch(pgAccess, /\bwheelchair accessible\b/i);
  });

  test('3. Pepper deposit answer passes safeReply with 7-10 days refunded-charge copy while safeReply still blocks general booking refund promises', () => {
    const depositReply = pepperAnswer(
      PEPPER_KNOWLEDGE,
      'all',
      pepperDetectIntent('How does the security deposit work?'),
      { text: 'How does the security deposit work?' }
    );
    assert.notEqual(depositReply, PEPPER_SAFE, 'Verified security deposit reply must NOT fall back to SAFE');
    assert.match(depositReply, /\$100[\s\S]*\$500[\s\S]*\$1,000/);
    assert.match(depositReply, /7\s+to\s+10\s+days/i);
    assert.match(depositReply, /card\s+or\s+bank/i);
    assert.match(depositReply, /charge\s+that\s+gets\s+refunded,\s*not\s+a\s+hold/i);

    // Verified deposit wording passes safeReply directly
    assert.equal(pepperSafeReply(PEPPER_KNOWLEDGE.common.deposit), PEPPER_KNOWLEDGE.common.deposit);

    // General booking cancellation refund promise MUST still be blocked
    assert.equal(
      pepperSafeReply('We will give you a full refund if you cancel your booking.'),
      PEPPER_SAFE
    );

    // Mixing "security deposit" with a general cancellation refund promise MUST still be blocked
    assert.equal(
      pepperSafeReply('Your security deposit is a charge that gets refunded, not a hold, and we will also refund your entire booking if you cancel.'),
      PEPPER_SAFE
    );

    // Other existing safety guards remain intact
    assert.equal(pepperSafeReply('Call us at 330-555-0199 for help.'), PEPPER_SAFE);
    assert.equal(pepperSafeReply('We can offer you a 20% discount today.'), PEPPER_SAFE);
    assert.equal(pepperSafeReply('We guarantee early check-in.'), PEPPER_SAFE);
    assert.equal(pepperSafeReply('Total is $999 for the stay.'), PEPPER_SAFE);
  });
});

describe('Pepper stay guardrails and module import alignment', () => {
  const PEPPER_CORE_SRC = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper-core.js'), 'utf8');
  const PEPPER_JS_SRC = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/pepper.js'), 'utf8');

  test('1. pepper-core.js uses one aligned pepper-booking.js query string on both import and re-export', () => {
    const matches = [...PEPPER_CORE_SRC.matchAll(/['"](\.\/pepper-booking\.js[^'"]*)['"]/g)].map((m) => m[1]);
    assert.equal(matches.length, 2, `Expected 2 pepper-booking.js specifiers in pepper-core.js, found ${matches.length}`);
    assert.equal(matches[0], './pepper-booking.js?v=20261226price1', 'Top import in pepper-core.js must use ?v=20261226price1');
    assert.equal(matches[1], './pepper-booking.js?v=20261226price1', 'Bottom re-export in pepper-core.js must use ?v=20261226price1');
    assert.equal(new Set(matches).size, 1, 'All pepper-booking.js specifiers in pepper-core.js must be identical');
  });

  test('2. Pepper stay guardrails reject past dates (Akron local time), impossible dates, reversed ranges, and 7+ guests', async () => {
    const pepperMod = await import('../v5-preview/assets/pepper.js');
    const core = await import('../v5-preview/assets/pepper-core.js');

    assert.equal(typeof pepperMod.getAkronTodayIso, 'function', 'pepper.js must export getAkronTodayIso');
    assert.equal(typeof pepperMod.validateStayGuardrails, 'function', 'pepper.js must export validateStayGuardrails');
    assert.equal(typeof pepperMod.normalizeStayState, 'function', 'pepper.js must export normalizeStayState');

    // Akron local time check: 2026-12-26 20:30 EST is 2026-12-27 01:30 UTC
    const akronEvening = new Date('2026-12-26T20:30:00-05:00');
    assert.equal(pepperMod.getAkronTodayIso(akronEvening), '2026-12-26');

    const refNow = new Date('2026-12-28T15:00:00Z'); // 2026-12-28 10:00 EST in Akron

    // Past date: Book 2020-01-01 to 2020-01-04 at Unit 1
    const pastMsg = 'Book 2020-01-01 to 2020-01-04 at Unit 1';
    const pastParsed = core.parseStayIntent(pastMsg, null, refNow);
    const pastCheck = pepperMod.validateStayGuardrails(pastMsg, pastParsed.stay, refNow);
    assert.equal(pastCheck.ok, false, 'Past date stay must be rejected');
    assert.equal(pastCheck.reason, 'past_date');
    assert.equal(pastCheck.cta, null, 'Past date rejection must not emit a Reserve CTA');
    assert.match(pastCheck.text, /past|future/i);
    assert.equal(core.safeReply(pastCheck.text, []), pastCheck.text, 'Past date reply must pass safeReply');

    // Impossible calendar date: Book 2027-02-31 to 2027-03-02 at Unit 1
    const impossibleMsg = 'Book 2027-02-31 to 2027-03-02 at Unit 1';
    const impossibleParsed = core.parseStayIntent(impossibleMsg, null, refNow);
    const impossibleCheck = pepperMod.validateStayGuardrails(impossibleMsg, impossibleParsed.stay, refNow);
    assert.equal(impossibleCheck.ok, false, 'Impossible date 2027-02-31 must be rejected');
    assert.equal(impossibleCheck.reason, 'invalid_date');
    assert.equal(impossibleCheck.cta, null, 'Impossible date rejection must not emit a Reserve CTA');
    assert.match(impossibleCheck.text, /valid|calendar/i);
    assert.equal(core.safeReply(impossibleCheck.text, []), impossibleCheck.text, 'Impossible date reply must pass safeReply');

    // Impossible slash date: Book 2/31/2027 to 3/2/2027 at Unit 1
    const slashBadMsg = 'Book 2/31/2027 to 3/2/2027 at Unit 1';
    const slashBadParsed = core.parseStayIntent(slashBadMsg, null, refNow);
    const slashBadCheck = pepperMod.validateStayGuardrails(slashBadMsg, slashBadParsed.stay, refNow);
    assert.equal(slashBadCheck.ok, false, 'Impossible slash date 2/31/2027 must be rejected');
    assert.equal(slashBadCheck.reason, 'invalid_date');
    assert.equal(slashBadCheck.cta, null);

    // Reversed explicit date range: Book 2027-05-10 to 2027-05-08 at Unit 1
    const reversedMsg = 'Book 2027-05-10 to 2027-05-08 at Unit 1';
    const reversedParsed = core.parseStayIntent(reversedMsg, null, refNow);
    const reversedCheck = pepperMod.validateStayGuardrails(reversedMsg, reversedParsed.stay, refNow);
    assert.equal(reversedCheck.ok, false, 'Reversed date range must be rejected');
    assert.equal(reversedCheck.reason, 'reversed_dates');
    assert.equal(reversedCheck.cta, null, 'Reversed date rejection must not emit a Reserve CTA');
    assert.match(reversedCheck.text, /check-out.*after.*check-in|after check-in/i);
    assert.equal(core.safeReply(reversedCheck.text, []), reversedCheck.text, 'Reversed date reply must pass safeReply');

    // 7+ guests: Book May 10 to May 13 for 7 guests at Unit 1
    const sevenMsg = 'Book May 10 to May 13 for 7 guests at Unit 1';
    const sevenParsed = core.parseStayIntent(sevenMsg, null, refNow);
    const sevenCheck = pepperMod.validateStayGuardrails(sevenMsg, sevenParsed.stay, refNow);
    assert.equal(sevenCheck.ok, false, '7 guests request must be rejected with explicit notice');
    assert.equal(sevenCheck.reason, 'guest_limit');
    assert.equal(sevenCheck.cta, null, '7 guests rejection must not emit a silently altered Reserve CTA');
    assert.match(sevenCheck.text, /up to 6 guests/i);
    assert.equal(core.safeReply(sevenCheck.text, []), sevenCheck.text, 'Guest limit reply must pass safeReply');

    // Higher guest counts and word numbers (e.g. 15 guests, eight people)
    for (const overMsg of [
      'Book May 10 to May 13 for 15 guests at Unit 1',
      'Book May 10 to May 13 for eight guests at Unit 1',
      'Book May 10 to May 13 for party of 9 at Parkgate',
    ]) {
      const parsed = core.parseStayIntent(overMsg, null, refNow);
      const check = pepperMod.validateStayGuardrails(overMsg, parsed.stay, refNow);
      assert.equal(check.ok, false, `Expected guest limit rejection for: ${overMsg}`);
      assert.equal(check.reason, 'guest_limit');
      assert.equal(check.cta, null);
    }

    // normalizeStayState must NOT silently clamp guests > 6 to 6
    const normalizedOver = pepperMod.normalizeStayState({ checkin: '2027-05-10', checkout: '2027-05-13', guests: 7, unitId: '603326' });
    assert.notEqual(normalizedOver.guests, 6, 'normalizeStayState must not silently clamp 7 guests down to 6');
    assert.equal(normalizedOver.guestLimitExceeded, true, 'normalizeStayState must flag guestLimitExceeded for > 6 guests');

    // Valid future stay for 1-6 guests still passes and builds expected Reserve CTA
    const validMsg = 'Book May 10 to May 13 for 4 guests at Unit 1';
    const validParsed = core.parseStayIntent(validMsg, null, refNow);
    assert.equal(validParsed.matched, true);
    const validCheck = pepperMod.validateStayGuardrails(validMsg, validParsed.stay, refNow);
    assert.equal(validCheck.ok, true, 'Valid future stay for 4 guests must pass guardrails');
    const validReply = core.buildStayReply(pepperMod.normalizeStayState(validParsed.stay), null, { basePath: '/' });
    assert.ok(validReply.cta?.href?.includes('guests=4'), 'Valid stay must still emit Reserve CTA with guests=4');
    assert.match(validReply.text, /exact price shows at Reserve/i);
    assert.match(validReply.text, /no cleaning fees, ever/i);

    // Ensure pepper.js invokes validateStayGuardrails before saving pendingStay or calling buildStayReply
    assert.match(PEPPER_JS_SRC, /validateStayGuardrails\(/, 'pepper.js must call validateStayGuardrails in stay handler');
  });

  test('3. Changed files for Pepper stay guardrails remain strictly within editable path-guard boundaries', async () => {
    const { evaluateChangedFiles } = await import('../.github/scripts/stitch-loop-path-guard.mjs');
    const changed = [
      'v5-preview/assets/pepper.js',
      'v5-preview/assets/pepper-core.js',
      'tests/guest-path.test.mjs',
    ].map((filename) => ({ filename }));
    const res = evaluateChangedFiles(changed);
    assert.equal(res.blocked, false, `Expected editable files only, got blocked: ${JSON.stringify(res.matches)}`);
    assert.equal(res.matches.length, 0);
  });

  test('4. Akron calendar anchor resolves "book tonight" identically across America/Los_Angeles, UTC, and America/New_York', async () => {
    const runInTz = (tz, isoTimestamp) => new Promise((resolve, reject) => {
      const script = `
        import { parseStayIntent } from './v5-preview/assets/pepper-core.js';
        import { getAkronAnchorDate, getAkronTodayIso, validateStayGuardrails } from './v5-preview/assets/pepper.js';
        const now = new Date(${JSON.stringify(isoTimestamp)});
        const anchor = getAkronAnchorDate(now);
        const parsed = parseStayIntent('book tonight', null, anchor);
        const guard = validateStayGuardrails('book tonight', parsed.stay, now);
        console.log(JSON.stringify({
          todayIso: getAkronTodayIso(now),
          matched: parsed.matched,
          checkin: parsed.stay?.checkin || null,
          checkout: parsed.stay?.checkout || null,
          nights: parsed.stay?.nights || null,
          guardOk: guard.ok,
          guardReason: guard.reason,
        }));
      `;
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        cwd: ROOT,
        env: { ...process.env, TZ: tz },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`TZ=${tz} exited ${code}: ${err}`));
        else resolve(JSON.parse(out.trim()));
      });
    });

    // 2026-12-29T05:30:00Z -> 2026-12-29 00:30 EST in Akron, 2026-12-28 21:30 PST in Los Angeles
    const [laAfterAkronMidnight, nyAfterAkronMidnight] = await Promise.all([
      runInTz('America/Los_Angeles', '2026-12-29T05:30:00Z'),
      runInTz('America/New_York', '2026-12-29T05:30:00Z'),
    ]);
    assert.equal(laAfterAkronMidnight.todayIso, '2026-12-29');
    assert.equal(laAfterAkronMidnight.matched, true);
    assert.equal(laAfterAkronMidnight.checkin, '2026-12-29');
    assert.equal(laAfterAkronMidnight.checkout, '2026-12-30');
    assert.equal(laAfterAkronMidnight.nights, 1);
    assert.equal(laAfterAkronMidnight.guardOk, true);
    assert.deepEqual(laAfterAkronMidnight, nyAfterAkronMidnight);

    // 2026-12-29T02:00:00Z -> 2026-12-28 21:00 EST in Akron, 2026-12-29 02:00 in UTC
    const [utcAfterUtcMidnight, nyEvening] = await Promise.all([
      runInTz('UTC', '2026-12-29T02:00:00Z'),
      runInTz('America/New_York', '2026-12-29T02:00:00Z'),
    ]);
    assert.equal(utcAfterUtcMidnight.todayIso, '2026-12-28');
    assert.equal(utcAfterUtcMidnight.matched, true);
    assert.equal(utcAfterUtcMidnight.checkin, '2026-12-28');
    assert.equal(utcAfterUtcMidnight.checkout, '2026-12-29');
    assert.equal(utcAfterUtcMidnight.nights, 1);
    assert.equal(utcAfterUtcMidnight.guardOk, true);
    assert.deepEqual(utcAfterUtcMidnight, nyEvening);
  });

  test('5. Monthly 31-to-90-night stays, year-boundary stays, and all 9 guardrail bypass edge cases', async () => {
    const pepperMod = await import('../v5-preview/assets/pepper.js');
    const core = await import('../v5-preview/assets/pepper-core.js');

    assert.equal(typeof pepperMod.getAkronAnchorDate, 'function', 'pepper.js must export getAkronAnchorDate');
    assert.equal(typeof pepperMod.reconcileStayState, 'function', 'pepper.js must export reconcileStayState');
    assert.equal(pepperMod.MAX_STAY_NIGHTS, 90, 'MAX_STAY_NIGHTS must match payments-core MAX_NIGHTS = 90');

    const refNow = new Date('2026-12-28T15:00:00Z'); // 2026-12-28 10:00 EST in Akron
    const anchorNow = pepperMod.getAkronAnchorDate(refNow);

    // Valid 45-night monthly stays (range & explicit duration) must NOT downgrade to 1 night
    for (const monthlyMsg of [
      'Book May 1 to June 15',
      'Book 2027-05-01 for 45 nights',
    ]) {
      const parsed = core.parseStayIntent(monthlyMsg, null, anchorNow);
      assert.equal(parsed.matched, true, `Expected stay match for: ${monthlyMsg}`);
      const reconciled = pepperMod.reconcileStayState(monthlyMsg, parsed.stay, refNow);
      assert.equal(reconciled.checkin, '2027-05-01', `Check-in mismatch for: ${monthlyMsg}`);
      assert.equal(reconciled.checkout, '2027-06-15', `Check-out mismatch for: ${monthlyMsg}`);
      assert.equal(reconciled.nights, 45, `Nights mismatch for: ${monthlyMsg}`);

      const check = pepperMod.validateStayGuardrails(monthlyMsg, reconciled, refNow);
      assert.equal(check.ok, true, `Monthly stay must pass guardrails: ${monthlyMsg}`);

      const reply = core.buildStayReply(reconciled, null, { basePath: '/' });
      assert.ok(reply.cta?.href, `Monthly stay must emit Reserve CTA: ${monthlyMsg}`);
      const url = new URL(reply.cta.href, 'https://example.test');
      assert.equal(url.searchParams.get('checkin'), '2027-05-01');
      assert.equal(url.searchParams.get('checkout'), '2027-06-15');
      assert.match(reply.text, /45 nights/);
      assert.equal(core.safeReply(reply.text, []), reply.text);
    }

    // Valid year-boundary stay up to 90 nights remains valid
    const yearBoundaryMsg = 'Book Dec 28 to Jan 2';
    const ybParsed = core.parseStayIntent(yearBoundaryMsg, null, anchorNow);
    assert.equal(ybParsed.matched, true);
    const ybReconciled = pepperMod.reconcileStayState(yearBoundaryMsg, ybParsed.stay, refNow);
    assert.equal(ybReconciled.checkin, '2026-12-28');
    assert.equal(ybReconciled.checkout, '2027-01-02');
    assert.equal(ybReconciled.nights, 5);
    const ybCheck = pepperMod.validateStayGuardrails(yearBoundaryMsg, ybReconciled, refNow);
    assert.equal(ybCheck.ok, true, 'Year-boundary stay Dec 28 to Jan 2 must remain valid');

    // Over-90-night stays (date range & duration) must be rejected with cta: null
    for (const over90Msg of [
      'Book 2027-05-01 to 2027-08-15',
      'Book 2027-05-01 for 95 nights',
    ]) {
      const parsed = core.parseStayIntent(over90Msg, null, anchorNow);
      const reconciled = pepperMod.reconcileStayState(over90Msg, parsed.stay, refNow);
      const check = pepperMod.validateStayGuardrails(over90Msg, reconciled, refNow);
      assert.equal(check.ok, false, `Expected >90-night rejection for: ${over90Msg}`);
      assert.equal(check.reason, 'max_nights');
      assert.equal(check.cta, null);
      assert.match(check.text, /90 nights/i);
      assert.equal(core.safeReply(check.text, []), check.text, `safeReply must accept rejection for: ${over90Msg}`);
    }

    // Cross-month reversed range & month-plus-year reversed range must be rejected with reason: 'reversed_dates'
    for (const reversedMsg of [
      'Book June 5 to May 25',
      'Book May 10, 2027 to May 5, 2027',
    ]) {
      const parsed = core.parseStayIntent(reversedMsg, null, anchorNow);
      const check = pepperMod.validateStayGuardrails(reversedMsg, parsed.stay, refNow);
      assert.equal(check.ok, false, `Expected reversed-date rejection for: ${reversedMsg}`);
      assert.equal(check.reason, 'reversed_dates');
      assert.equal(check.cta, null);
      assert.equal(core.safeReply(check.text, []), check.text, `safeReply must accept rejection for: ${reversedMsg}`);
    }

    // Explicit past-year date range must be rejected with reason: 'past_date' before future-year rollover
    const pastYearMsg = 'Book May 10, 2025 to May 13, 2025';
    const pastYearParsed = core.parseStayIntent(pastYearMsg, null, anchorNow);
    const pastYearCheck = pepperMod.validateStayGuardrails(pastYearMsg, pastYearParsed.stay, refNow);
    assert.equal(pastYearCheck.ok, false, 'Explicit past-year stay must be rejected');
    assert.equal(pastYearCheck.reason, 'past_date');
    assert.equal(pastYearCheck.cta, null);
    assert.equal(core.safeReply(pastYearCheck.text, []), pastYearCheck.text);

    // Zero and negative guest counts must be rejected with cta: null
    for (const badGuestMsg of [
      'Book May 10 to May 13 for 0 guests',
      'Book May 10 to May 13 for -2 guests',
    ]) {
      const parsed = core.parseStayIntent(badGuestMsg, null, anchorNow);
      const check = pepperMod.validateStayGuardrails(badGuestMsg, parsed.stay, refNow);
      assert.equal(check.ok, false, `Expected invalid-guest rejection for: ${badGuestMsg}`);
      assert.equal(check.reason, 'invalid_guests');
      assert.equal(check.cta, null);
      assert.match(check.text, /at least 1 guest/i);
      assert.equal(core.safeReply(check.text, []), check.text, `safeReply must accept rejection for: ${badGuestMsg}`);
    }

    // Raw unmatched guardrail checks work with stay=null for all rejection reasons
    assert.equal(pepperMod.validateStayGuardrails('95 nights', null, refNow).reason, 'max_nights');
    assert.equal(pepperMod.validateStayGuardrails('May 10, 2025 to May 13, 2025', null, refNow).reason, 'past_date');
    assert.equal(pepperMod.validateStayGuardrails('0 guests', null, refNow).reason, 'invalid_guests');
    assert.equal(pepperMod.validateStayGuardrails('-2 guests', null, refNow).reason, 'invalid_guests');

    // Verify handleUserText wires getAkronAnchorDate, reconcileStayState, and unrestricted rawGuard rejections
    assert.match(PEPPER_JS_SRC, /const akronNow = getAkronAnchorDate\(now\);/);
    assert.match(PEPPER_JS_SRC, /parseStayIntent\(text,\s*staySeed,\s*akronNow\)/);
    assert.match(PEPPER_JS_SRC, /reconcileStayState\(/);
    assert.match(PEPPER_JS_SRC, /if \(stayResult\.matched \|\| \(rawGuard && !rawGuard\.ok\)\)/);
  });
});
