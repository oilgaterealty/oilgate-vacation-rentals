/* Oilgate Vacation Rentals — Multi-Method Deposit Page logic (XSS-safe, URL-parameter driven) */
(function () {
  'use strict';

  var CASHAPP_TAG = '$oilgaterealty';
  var VENMO_HANDLE = 'oilgaterealty';
  var PAYPAL_EMAIL = 'oilgaterealty@gmail.com';
  var ALLOWED_STRIPE_PREFIXES = ['https://buy.stripe.com/', 'https://checkout.stripe.com/'];

  function cleanText(val, maxLen) {
    if (typeof val !== 'string') return '';
    return val.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen || 120);
  }

  function parseAmount(raw) {
    var cleaned = cleanText(raw || '', 20).replace(/[^0-9.\-]/g, '');
    if (!cleaned) return 100;
    var n = Number(cleaned);
    if (!Number.isFinite(n) || n <= 0 || n > 5000) return 100;
    return Math.round(n * 100) / 100;
  }

  function formatUsd(n) {
    return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatLinkAmount(n) {
    return Number.isInteger(n) ? String(n) : n.toFixed(2);
  }

  function validateStripeUrl(raw) {
    var s = cleanText(raw || '', 300);
    if (!s) return '';
    try {
      var u = new URL(s);
      if (u.protocol !== 'https:') return '';
      var href = u.toString();
      var ok = ALLOWED_STRIPE_PREFIXES.some(function (p) { return href.indexOf(p) === 0 && href.length > p.length; });
      return ok ? href : '';
    } catch (_) {
      return '';
    }
  }

  function buildDepositModel(search) {
    var params = new URLSearchParams(search || '');
    var guest = cleanText(params.get('guest') || '', 80);
    var unit = cleanText(params.get('unit') || '', 100);
    var dates = cleanText(params.get('dates') || '', 80);
    var booking = cleanText(params.get('booking') || '', 40).replace(/^#+\s*/, '');
    var amount = parseAmount(params.get('amount'));
    var amountFormatted = formatUsd(amount);
    var amountParam = formatLinkAmount(amount);
    var stripeUrl = validateStripeUrl(params.get('stripe') || '');
    var memoParts = ['Security Deposit'];
    if (booking) memoParts.push('#' + booking);
    if (unit) memoParts.push(unit);
    if (dates) memoParts.push(dates);
    if (guest) memoParts.push(guest);
    var memo = memoParts.join(' · ');
    return {
      guest: guest, unit: unit, dates: dates, booking: booking,
      amount: amount, amountFormatted: amountFormatted, amountParam: amountParam,
      stripeUrl: stripeUrl, paypalEmail: PAYPAL_EMAIL,
      cashAppTag: CASHAPP_TAG,
      cashAppUrl: 'https://cash.app/' + CASHAPP_TAG + '/' + encodeURIComponent(amountParam),
      venmoHandle: '@' + VENMO_HANDLE,
      venmoUrl: 'https://venmo.com/' + VENMO_HANDLE + '?txn=pay&amount=' + encodeURIComponent(amountParam) + '&note=' + encodeURIComponent(memo),
      memo: memo,
      hasReservationContext: Boolean(guest || unit || dates || booking)
    };
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).catch(function () { return fallbackCopy(text); });
    }
    return fallbackCopy(text);
  }

  function fallbackCopy(text) {
    return new Promise(function (resolve, reject) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text; ta.setAttribute('readonly', '');
        ta.style.position = 'fixed'; ta.style.left = '-9999px';
        document.body.appendChild(ta); ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        ok ? resolve() : reject(new Error('copy failed'));
      } catch (err) { reject(err); }
    });
  }

  function showToast(msg) {
    var toast = document.getElementById('dep-toast');
    if (!toast) return;
    toast.textContent = msg; toast.hidden = false;
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(function () { toast.hidden = true; }, 2400);
  }

  function render() {
    var m = buildDepositModel(window.location.search);
    var amountEl = document.getElementById('dep-amount');
    if (amountEl) amountEl.textContent = m.amountFormatted;
    document.querySelectorAll('.dep-inline-amount').forEach(function (el) { el.textContent = m.amountFormatted; });
    var greetingEl = document.getElementById('dep-greeting');
    if (greetingEl && m.guest) { greetingEl.textContent = 'For ' + m.guest; greetingEl.hidden = false; }
    var metaGrid = document.getElementById('dep-meta-grid');
    var showMeta = false;
    [['unit', m.unit], ['dates', m.dates], ['booking', m.booking ? '#' + m.booking : '']].forEach(function (pair) {
      if (!pair[1]) return;
      var wrap = document.getElementById('dep-meta-' + pair[0]);
      var val = document.getElementById('dep-' + pair[0] + '-val');
      if (wrap && val) { val.textContent = pair[1]; wrap.hidden = false; showMeta = true; }
    });
    if (metaGrid && showMeta) metaGrid.hidden = false;
    if (m.hasReservationContext) {
      var memoBar = document.getElementById('dep-memo-bar');
      var memoVal = document.getElementById('dep-memo-val');
      if (memoBar && memoVal) { memoVal.textContent = m.memo; memoBar.hidden = false; }
    }
    var stripeBtn = document.getElementById('stripe-pay-btn');
    var stripeFallback = document.getElementById('stripe-fallback');
    if (stripeBtn && stripeFallback) {
      if (m.stripeUrl) {
        stripeBtn.href = m.stripeUrl;
        stripeBtn.textContent = 'Pay ' + m.amountFormatted + ' with Card / Apple Pay / Google Pay';
        stripeBtn.hidden = false; stripeFallback.hidden = true;
      } else {
        stripeBtn.hidden = true; stripeFallback.hidden = false;
      }
    }
    var caBtn = document.getElementById('cashapp-pay-btn');
    if (caBtn) { caBtn.href = m.cashAppUrl; caBtn.textContent = 'Pay ' + m.amountFormatted + ' on Cash App'; }
    var vmBtn = document.getElementById('venmo-pay-btn');
    if (vmBtn) { vmBtn.href = m.venmoUrl; vmBtn.textContent = 'Pay ' + m.amountFormatted + ' on Venmo'; }
    document.querySelectorAll('[data-copy-value], [data-copy-target]').forEach(function (btn) {
      var defaultLabel = btn.textContent;
      btn.addEventListener('click', function () {
        var val = btn.getAttribute('data-copy-value') || '';
        var targetId = btn.getAttribute('data-copy-target');
        if (!val && targetId) { var t = document.getElementById(targetId); val = t ? t.textContent.trim() : ''; }
        if (!val) return;
        copyText(val).then(function () {
          btn.classList.add('is-copied'); btn.textContent = 'Copied!';
          showToast('Copied: ' + val);
          setTimeout(function () { btn.classList.remove('is-copied'); btn.textContent = defaultLabel; }, 1800);
        }).catch(function () { showToast('Copy manually: ' + val); });
      });
    });
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { buildDepositModel: buildDepositModel, validateStripeUrl: validateStripeUrl, parseAmount: parseAmount };
  }
  if (typeof document !== 'undefined') {
    document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', render) : render();
  }
})();