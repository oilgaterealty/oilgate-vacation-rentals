// A stand-in browser page for mountUniversalCheckout tests.

export function createFakeEl(tag = 'div') {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  return {
    tagName: tag.toUpperCase(),
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    min: '',
    href: '',
    src: '',
    alt: '',
    textContent: '',
    dataset: {},
    style: {},
    _innerHTML: '',
    children: [],
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      contains: (x) => classes.has(x),
      toggle: (x, force) => (force === undefined ? (classes.has(x) ? classes.delete(x) : classes.add(x)) : (force ? classes.add(x) : classes.delete(x)))
    },
    get className() { return [...classes].join(' '); },
    set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((x) => classes.add(x)); },
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (ev, fn) => { const arr = listeners.get(ev) || []; arr.push(fn); listeners.set(ev, arr); },
    dispatchEvent: async (ev) => {
      const e = typeof ev === 'string' ? { type: ev, preventDefault: () => {} } : { preventDefault: () => {}, ...ev };
      const arr = listeners.get(e.type) || [];
      for (const fn of arr) await fn(e);
    },
    focus: () => {},
    scrollIntoView: () => {},
    closest: () => null,
    querySelector: () => createFakeEl('div'),
    querySelectorAll: () => [],
    get innerHTML() { return this._innerHTML; },
    set innerHTML(v) { this._innerHTML = String(v || ''); }
  };
}

export function createFakeCheckoutEnv({ search = '', stripe = null, paypal = null, oilgateAccount = null, fetchImpl = null } = {}) {
  const bySelector = new Map();
  const ensure = (sel, tag = 'div') => {
    if (!bySelector.has(sel)) bySelector.set(sel, createFakeEl(tag));
    return bySelector.get(sel);
  };
  const fallbackLink = createFakeEl('a');
  fallbackLink.href = 'https://checkout.lodgify.com/en/ogr/603326/reservation';
  const docSelectors = new Map();
  const ensureDoc = (sel, tag = 'div') => {
    if (!docSelectors.has(sel)) docSelectors.set(sel, createFakeEl(tag));
    return docSelectors.get(sel);
  };
  const winListeners = new Map();

  for (const [sel, tag] of [
    ['[data-up-pay-btn]', 'button'],
    ['[data-up-express-wrap]', 'div'],
    ['#up-paypal-venmo-slot', 'div'],
    ['#up-paypal-btn-slot', 'div'],
    ['#up-venmo-btn-slot', 'div'],
    ['#up-payment-element', 'div'],
    ['#up-arrival', 'input'],
    ['#up-departure', 'input'],
    ['#up-stay-select', 'select'],
    ['#up-guests', 'select'],
    ['#up-reservation-id', 'input'],
    ['#up-channel-source', 'select'],
    ['#up-guest-name', 'input'],
    ['#up-guest-email', 'input'],
    ['#up-guest-phone', 'input'],
    ['#up-referral-code', 'input'],
    ['#up-redeem-rewards', 'input'],
    ['#up-save-card', 'input'],
    ['#up-terms', 'input'],
    ['[data-up-form]', 'form'],
    ['[data-up-msg]', 'p'],
    ['[data-up-preview-submit]', 'button'],
    ['[data-up-preview-box]', 'div'],
    ['[data-up-stripe-area]', 'div'],
    ['[data-up-stripe-submit-row]', 'div'],
    ['[data-up-method-grid]', 'div'],
    ['[data-up-method-hint]', 'p'],
    ['[data-up-return-status]', 'div'],
    ['[data-up-didit-card]', 'div'],
    ['[data-up-save-card-wrap]', 'div'],
    ['[data-up-rewards-box]', 'div'],
    ['[data-up-rewards-sub]', 'span'],
    ['[data-up-ogid-status]', 'span'],
    ['[data-up-ogid-signin]', 'button'],
    ['[data-up-prop-img]', 'img'],
    ['[data-up-prop-name]', 'strong'],
    ['[data-up-prop-meta]', 'span'],
    ['[data-up-rate-label]', 'dt'],
    ['[data-up-subtotal]', 'dd'],
    ['[data-up-discount-row]', 'div'],
    ['[data-up-discount-label]', 'dt'],
    ['[data-up-discount]', 'dd'],
    ['[data-up-fees-row]', 'div'],
    ['[data-up-fees-label]', 'dt'],
    ['[data-up-fees]', 'dd'],
    ['[data-up-tax]', 'dd'],
    ['[data-up-points-row]', 'div'],
    ['[data-up-points-label]', 'dt'],
    ['[data-up-points-discount]', 'dd'],
    ['[data-up-deposit-row]', 'div'],
    ['[data-up-deposit-label]', 'dt'],
    ['[data-up-deposit]', 'dd'],
    ['[data-up-deposit-card]', 'li'],
    ['[data-up-total]', 'dd'],
    ['[data-up-btn-total]', 'span'],
    ['.up-shell', 'div'],
    ['[data-up-stay-review]', 'aside'],
    ['.up-panel-head', 'div'],
    ['.up-lead', 'p']
  ]) {
    ensure(sel, tag);
  }
  const root = createFakeEl('div');
  root.querySelector = (sel) => ensure(sel);
  root.querySelectorAll = (sel) => (sel === '[data-up-fallback-link]' ? [fallbackLink] : []);

  const storage = new Map();
  const session = new Map();
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origFetch = globalThis.fetch;

  const mockWindow = {
    location: { search, pathname: '/direct/checkout.html', href: `https://vacationrentals.oilgaterealty.com/direct/checkout.html${search}` },
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    sessionStorage: { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) },
    addEventListener: (ev, fn) => { const arr = winListeners.get(ev) || []; arr.push(fn); winListeners.set(ev, arr); },
    dispatchEvent: async (ev) => { for (const fn of (winListeners.get(ev.type) || [])) await fn(ev); },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    matchMedia: () => ({ matches: false }),
    ...(stripe ? { Stripe: stripe } : {}),
    ...(paypal ? { paypal } : {}),
    ...(oilgateAccount ? { OilgateAccount: oilgateAccount } : {})
  };
  globalThis.window = mockWindow;
  globalThis.document = {
    querySelector: (sel) => {
      if (sel === '[data-universal-checkout]') return null;
      if (sel.startsWith('script[src=')) return createFakeEl('script');
      return ensureDoc(sel);
    },
    querySelectorAll: () => [],
    head: { appendChild: (s) => { if (typeof s?.onload === 'function') queueMicrotask(s.onload); } },
    createElement: (tag) => createFakeEl(tag)
  };
  if (fetchImpl) globalThis.fetch = fetchImpl;

  return {
    root,
    bySelector,
    storage,
    session,
    window: mockWindow,
    restore: () => {
      globalThis.window = origWindow;
      globalThis.document = origDocument;
      globalThis.fetch = origFetch;
    }
  };
}
