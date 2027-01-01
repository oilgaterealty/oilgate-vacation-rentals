// OG-ID Install App for a static site: the behaviour and look of the shared install button in
// plain JavaScript. Ported from oilgate-ai/src/components/og-id/og-id-install.tsx (change it there
// first). One tap where the browser allows it, numbered steps everywhere else, and no Install App
// at all inside the installed app or on a computer (owner, 2026-12-31). Import it early so the browser's own prompt is never missed.

const DISPLAY_MODES = ['(display-mode: standalone)', '(display-mode: minimal-ui)', '(display-mode: window-controls-overlay)'];
const SENSITIVE_PARAMS = new Set(['code', 'state', 'error', 'error_description', 'authorization_id', 'payment_intent', 'payment_intent_client_secret', 'g']);
const SANS = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

export const OG_ID_INSTALL_CSS = `
.ogi-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:0 16px;border-radius:var(--ogi-radius,10px);border:1px solid var(--ogl-border,rgba(148,163,184,0.32));background:transparent;color:var(--ogl-muted,inherit);font:600 14px/1.2 ${SANS};cursor:pointer;text-decoration:none;transition:background-color .12s ease,border-color .12s ease,color .12s ease}
.ogi-btn:hover{background:rgba(148,163,184,0.12);color:var(--ogl-ink,inherit);border-color:rgba(148,163,184,0.52)}
.ogi-btn:focus-visible{outline:3px solid var(--ogl-focus,#0A9BFF);outline-offset:2px}
.ogi-btn svg{flex:none}
.ogi-backdrop{position:fixed;inset:0;z-index:1100;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(2,8,20,0.68)}
.ogi-dialog{box-sizing:border-box;width:min(380px,100%);max-height:calc(100dvh - 32px);overflow-y:auto;padding:22px 20px 18px;border-radius:16px;border:1px solid var(--ogi-dialog-border,#243241);background:var(--ogi-dialog-bg,#0B1015);color:var(--ogi-dialog-ink,#F3F6F9);font-family:${SANS};box-shadow:0 24px 60px rgba(0,0,0,0.45);text-align:left}
.ogi-dialog *,.ogi-dialog *::before,.ogi-dialog *::after{box-sizing:border-box}
.ogi-dialog-title{margin:0;font:700 18px/1.3 ${SANS};color:inherit;letter-spacing:normal;text-transform:none}
.ogi-steps{margin:14px 0 18px;padding-left:22px;list-style:decimal outside;display:grid;gap:10px;font-size:15px;line-height:1.45;color:inherit}
.ogi-steps li{display:list-item}
.ogi-dialog-actions{display:flex;justify-content:flex-end}
.ogi-close{appearance:none;display:inline-flex;align-items:center;justify-content:center;min-height:44px;min-width:88px;padding:0 18px;border-radius:10px;border:1px solid var(--ogi-dialog-border,#34424F);background:var(--ogi-close-bg,#15202B);color:var(--ogi-dialog-ink,#F3F6F9);font:600 15px/1.2 ${SANS};cursor:pointer}
.ogi-close:hover{filter:brightness(1.12)}
.ogi-close:focus-visible{outline:3px solid var(--ogi-focus,#0A9BFF);outline-offset:2px}
@media (prefers-reduced-motion:reduce){.ogi-btn{transition:none!important}}
`;

let promptEvent = null;
let listening = false;
let overlay = null;

/** True only when this window is running as the installed app. */
export function isInstalledApp(win = typeof window === 'undefined' ? null : window) {
  if (!win) return false;
  if (win.navigator?.standalone === true) return true;
  return DISPLAY_MODES.some((query) => {
    try { return Boolean(win.matchMedia?.(query)?.matches); } catch { return false; }
  });
}

/**
 * True on a phone or a tablet, false on a computer. Goes by the device, never by the window's width. iPadOS and
 * large Android tablets call themselves a Mac or Linux: touch tells an iPad from a Mac, and a
 * screen that can be turned tells an Android tablet from a Linux touch laptop.
 */
export function isPhoneOrTablet(win = typeof window === 'undefined' ? null : window) {
  const nav = win?.navigator;
  if (!nav) return false;
  const ua = nav.userAgent ?? '';
  const touch = nav.maxTouchPoints ?? 0;
  if (/Windows NT|CrOS/i.test(ua)) return false;
  if (/iPhone|iPad|iPod|Android|Silk|Kindle|Mobile|Tablet/i.test(ua)) return true;
  if (/Macintosh/i.test(ua)) return touch > 1;
  if (nav.userAgentData?.mobile === true) return true;
  return /Linux/i.test(ua) && touch > 1 && 'orientation' in win;
}

/** Whether this window gets an Install App button at all. */
export const offersInstall = () => isPhoneOrTablet() && !isInstalledApp();

export function installIconSvg() {
  return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 19h14"/></svg>';
}

/** Keeps the browser's install prompt for the button. Runs on import; safe to call again. */
export function captureOgIdInstallPrompt() {
  if (listening || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  listening = true;
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    promptEvent = event;
  });
  window.addEventListener('appinstalled', () => {
    promptEvent = null;
    closeInstallSteps();
  });
}

/** This page's address without one-time codes, tokens or payment fields. */
export function sanitizeTopLevelUrl(href) {
  const url = new URL(href);
  for (const key of [...url.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (SENSITIVE_PARAMS.has(lower) || lower.startsWith('ogid_') || lower.includes('token')) url.searchParams.delete(key);
  }
  url.hash = '';
  return url.toString();
}

export function detectInstallBrowser(ua = globalThis.navigator?.userAgent ?? '', touch = globalThis.navigator?.maxTouchPoints ?? 0) {
  if (/iPhone|iPod|iPad/i.test(ua) || (/Macintosh/i.test(ua) && touch > 1)) {
    if (/CriOS/i.test(ua)) return 'ios-chrome';
    return /FxiOS|EdgiOS|OPiOS/i.test(ua) ? 'fallback' : 'ios-safari';
  }
  // Samsung Internet also says "Chrome", so check it first.
  if (/SamsungBrowser/i.test(ua)) return 'samsung-internet';
  if (/Firefox/i.test(ua)) return 'fallback';
  if (/Android/i.test(ua)) return /Chrome|EdgA|Brave|OPR/i.test(ua) ? 'android-chrome' : 'fallback';
  if (/Chrome|Chromium|Edg\/|Brave|OPR\//i.test(ua)) return 'desktop-chromium';
  if (/Macintosh|Mac OS X/i.test(ua) && /Safari/i.test(ua)) return 'desktop-safari';
  return 'fallback';
}

const STEPS = {
  'ios-safari': ['Tap the Share icon at the bottom of Safari.', 'Scroll down and tap Add to Home Screen.', 'Tap Add in the top corner.'],
  'ios-chrome': ['Tap the Share icon in the address bar.', 'Tap Add to Home Screen.', 'Tap Add in the top corner.'],
  'samsung-internet': ['Tap the menu icon at the bottom right of Samsung Internet.', 'Tap Add page to.', 'Tap Home screen, then tap Add.'],
  'android-chrome': ['Tap the three-dot menu at the top right of Chrome.', 'Tap Install app or Add to Home screen.', 'Tap Install to confirm.'],
  'desktop-chromium': ['Click the install icon on the right side of the address bar, or open the browser menu and choose Install app.', 'Click Install to confirm.'],
  'desktop-safari': ['Open the File menu in Safari.', 'Choose Add to Dock.', 'Click Add to confirm.'],
  fallback: ['Open your browser menu.', 'Choose Install app or Add to Home screen.', 'Confirm to place it on your device.']
};

export function getInstallSteps(browser) {
  return STEPS[browser] ?? STEPS.fallback;
}

export function closeInstallSteps() {
  if (!overlay) return;
  const { el, onKey, back } = overlay;
  overlay = null;
  document.removeEventListener('keydown', onKey, true);
  el.remove();
  if (back?.isConnected) back.focus?.();
}

function openInstallSteps({ appName, returnFocus }) {
  closeInstallSteps();
  if (!document.getElementById('ogi-install')) {
    const style = document.createElement('style');
    style.id = 'ogi-install';
    style.textContent = OG_ID_INSTALL_CSS;
    document.head.appendChild(style);
  }
  const browser = detectInstallBrowser();
  const el = document.createElement('div');
  el.className = 'ogi-backdrop';
  el.dataset.testid = 'og-id-install-overlay';
  el.dataset.browser = browser;
  el.innerHTML = '<div class="ogi-dialog" role="dialog" aria-modal="true" aria-labelledby="ogi-title"><h2 class="ogi-dialog-title" id="ogi-title"></h2><ol class="ogi-steps"></ol><div class="ogi-dialog-actions"><button type="button" class="ogi-close" data-testid="og-id-install-close">Close</button></div></div>';
  el.querySelector('h2').textContent = `Install ${appName || 'this app'}`;
  el.querySelector('ol').append(...getInstallSteps(browser).map((step) => {
    const li = document.createElement('li');
    li.textContent = step;
    return li;
  }));
  const close = el.querySelector('.ogi-close');
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeInstallSteps(); }
    else if (e.key === 'Tab') { e.preventDefault(); close.focus(); }
  };
  close.addEventListener('click', closeInstallSteps);
  el.addEventListener('mousedown', (e) => { if (e.target === el) closeInstallSteps(); });
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(el);
  overlay = { el, onKey, back: returnFocus };
  close.focus();
}

/** The Install App button. Straight from the click: the browser's prompt needs the tap itself. */
export async function triggerOgIdInstall({ appName, returnFocus } = {}) {
  if (isInstalledApp()) return 'already-installed';
  let framed = true;
  try { framed = window.self !== window.top; } catch { /* another site's frame */ }
  if (framed) {
    window.open(sanitizeTopLevelUrl(window.location.href), '_blank', 'noopener,noreferrer');
    return 'opened-top-level';
  }
  const event = promptEvent;
  promptEvent = null; // the browser allows one use
  if (event) {
    try {
      await event.prompt();
      const choice = await event.userChoice;
      return choice?.outcome === 'accepted' ? 'accepted' : 'dismissed';
    } catch (err) {
      if (err?.name === 'AbortError') return 'dismissed';
    }
  }
  openInstallSteps({ appName, returnFocus });
  return 'steps';
}

captureOgIdInstallPrompt();
