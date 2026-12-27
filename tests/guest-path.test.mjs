import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const V5_JS_SRC = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.js'), 'utf8');

const pad2 = n => String(n).padStart(2, '0');
function localIsoOffset(days = 0) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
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

function runV5Runtime({ pathname, search, stayId, withStayPicker = false, pickerOptionIds = ['603326', '603323', '728474'] }) {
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

  const sandbox = {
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

test('6. Property booking forms declare novalidate, enable form.noValidate, and initialize outEl.min to tomorrow', () => {
  const todayIso = localIsoOffset(0);
  const tomorrowIso = localIsoOffset(1);

  for (const page of PROPERTY_PAGES) {
    const html = fs.readFileSync(path.join(ROOT, page.file), 'utf8');
    assert.match(
      html,
      /<form\b[^>]*\bdata-book\b[^>]*\bnovalidate\b/i,
      `${page.file} must set novalidate on <form data-book>`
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
  const yesterday = localIsoOffset(-1);
  const today = localIsoOffset(0);
  const in5 = localIsoOffset(5);
  const in3 = localIsoOffset(3);
  const in95 = localIsoOffset(95);
  const in96 = localIsoOffset(96);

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
    state.departureInput.value = localIsoOffset(1);
    res = state.submitForm();
    assert.ok(res.assignedUrl, `${page.file} check-in today should proceed to checkout`);
  }
});

test('8. Invalid URL dates (impossible 2026-02-31, past, reversed, >90 nights) do not roll over and show inline notice', () => {
  const yesterday = localIsoOffset(-1);
  const tomorrow = localIsoOffset(1);
  const in10 = localIsoOffset(10);
  const in8 = localIsoOffset(8);
  const in101 = localIsoOffset(101);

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
