import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const V5_JS_SRC = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.js'), 'utf8');

const PROPERTY_PAGES = [
  {
    file: 'unit-1-at-oilgate-at-oakdale.html',
    name: 'Oakdale / Unit 1',
    stayId: '603326',
    mismatchQuery: '?stay=728474&checkin=2026-06-10&checkout=2026-06-12&guests=4&ref=FRIEND25',
    expectedArrival: '2026-06-10',
    expectedDeparture: '2026-06-12',
    expectedGuests: '4',
    expectedRef: 'FRIEND25',
  },
  {
    file: 'unit-2-at-oilgate-at-oakdale.html',
    name: 'Oakdale / Unit 2',
    stayId: '603323',
    mismatchQuery: '?unit=unit-1&arrival=2026-07-01&departure=2026-07-04&adults=5',
    expectedArrival: '2026-07-01',
    expectedDeparture: '2026-07-04',
    expectedGuests: '5',
    expectedRef: null,
  },
  {
    file: 'oilgate-at-parkgate.html',
    name: 'Oilgate at Parkgate',
    stayId: '728474',
    mismatchQuery: '?property=603326&checkin=2026-08-15&checkout=2026-08-18&guests=3',
    expectedArrival: '2026-08-15',
    expectedDeparture: '2026-08-18',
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

function createElement({ id = '', attrs = {}, dataset = {}, value = '', textContent = '', options = [] } = {}) {
  const listeners = new Map();
  const attrMap = new Map(Object.entries(attrs));
  const el = {
    id,
    value,
    min: '',
    src: '',
    alt: '',
    hidden: false,
    textContent,
    dataset: { ...dataset },
    options,
    classList: createClassList(),
    getAttribute: k => (attrMap.has(k) ? attrMap.get(k) : null),
    setAttribute: (k, v) => attrMap.set(k, String(v)),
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
    focus() {},
    contains() { return false; },
  };
  return el;
}

function runV5Runtime({ pathname, search, stayId, withStayPicker = false, pickerOptionIds = ['603326', '603323', '728474'] }) {
  const stayInput = createElement({ value: stayId, attrs: { name: 'stay', type: 'hidden' } });
  const arrivalInput = createElement({ attrs: { name: 'arrival', type: 'date' } });
  const departureInput = createElement({ attrs: { name: 'departure', type: 'date' } });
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
    let prevented = false;
    form.dispatchEvent({
      type: 'submit',
      preventDefault() { prevented = true; },
    });
    return { prevented, assignedUrl };
  };

  return {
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
    search: '?unit=parkgate&checkin=2026-06-10&checkout=2026-06-12&guests=4',
    stayId: '603326',
    withStayPicker: true,
  });

  assert.equal(state.stayInput.value, '728474', 'index.html?unit=parkgate must update hidden stay input to 728474');
  assert.equal(state.triggerName.textContent, 'Oilgate at Parkgate', 'index.html?unit=parkgate must update visible picker label');
  const parkgateOpt = state.pickerOptions.find(o => o.dataset.id === '728474');
  assert.equal(parkgateOpt.getAttribute('aria-selected'), 'true', 'Parkgate option must be aria-selected="true"');
  assert.equal(state.arrivalInput.value, '2026-06-10');
  assert.equal(state.departureInput.value, '2026-06-12');
  assert.equal(state.guestsSelect.value, '4');

  const { assignedUrl } = state.submitForm();
  const checkoutUrl = new URL(assignedUrl);
  assert.equal(checkoutUrl.pathname, '/direct/checkout.html');
  assert.equal(checkoutUrl.searchParams.get('stay'), '728474');
});

test('5. Stay picker without a matching option leaves hidden input[name="stay"] unchanged', () => {
  const state = runV5Runtime({
    pathname: '/index.html',
    search: '?stay=728474&checkin=2026-06-10&checkout=2026-06-12',
    stayId: '603326',
    withStayPicker: true,
    pickerOptionIds: ['603326', '603323'],
  });

  assert.equal(state.stayInput.value, '603326', 'Missing matching option in [data-stay-picker] must not overwrite stay input');
  assert.equal(state.arrivalInput.value, '2026-06-10', 'Date pre-fill must still work when target option is absent');
  assert.equal(state.departureInput.value, '2026-06-12', 'Check-out pre-fill must still work when target option is absent');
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

test('7. Modal close and lightbox navigation buttons preserve full widths without flex compression', () => {
  const v5css = fs.readFileSync(path.join(ROOT, 'v5-preview/assets/v5.css'), 'utf8');

  const kineticBtn = v5css.match(/\.kinetic-btn\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(kineticBtn.includes('width: 36px') && kineticBtn.includes('height: 36px'), '.kinetic-btn must keep 36x36px size');
  assert.ok(kineticBtn.includes('flex-shrink: 0'), '.kinetic-btn must include flex-shrink: 0');

  const modalBarH2 = v5css.match(/\.modal-bar h2\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(modalBarH2.includes('min-width: 0'), '.modal-bar h2 must include min-width: 0 so titles wrap beside close button');

  const modalClose = v5css.match(/\.modal-close\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(modalClose.includes('width: 40px') && modalClose.includes('height: 40px'), '.modal-close must keep 40x40px size');
  assert.ok(modalClose.includes('flex-shrink: 0'), '.modal-close must include flex-shrink: 0');

  const media768Idx = v5css.indexOf('@media (max-width: 768px)');
  const media480Idx = v5css.indexOf('@media (max-width: 480px)');
  const block768 = v5css.slice(media768Idx, media480Idx);
  assert.match(block768, /\.lightbox-stage\s*\{[^}]*gap:\s*8px/, '768px block must tighten .lightbox-stage gap');
  assert.match(block768, /\.lightbox-stage img\s*\{[^}]*max-width:\s*calc\(100vw\s*-\s*124px\)/, '768px block must leave room for both 36px lightbox arrows and modal padding');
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
