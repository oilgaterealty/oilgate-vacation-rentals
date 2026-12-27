import {
  INSULT_REPLY,
  UNIT_CATALOG,
  answer,
  buildStayReply,
  detectIntentWithHistory,
  detectPropertyMention,
  isHostEscalationReply,
  isInsult,
  parseStayIntent,
  resolveInitialPropertyId,
  safeReply,
  sanitizeHistory,
  seedPendingStayWithProperty,
} from './pepper-core.js?v=20261215fix7';

const HISTORY_KEY = 'ovr-pepper-history-v5';
const SESSION_KEY = 'ovr-pepper-session-v5';
const REPLY_TOKENS_KEY = 'ovr-pepper-reply-tokens-v5';
const STAY_KEY = 'ovr-pepper-stay-v5';
const ACTIVE_VIDEO_MS = 15000;

const root = document.querySelector('[data-concierge]');
if (root) {
  try {
    const knowledgeResp = await fetch(new URL('./pepper-knowledge.json', import.meta.url));
    if (!knowledgeResp.ok) throw new Error('knowledge unavailable');
    const knowledge = await knowledgeResp.json();
    const gatewayBase = (knowledge.gatewayBase || 'https://pepper-chat.oilgaterealty.workers.dev').replace(/\/$/, '');
    const FALLBACK_PRICING = {
      directAvg: '115.41',
      baseAvg: '129.33',
      byProperty: { '603326': 113.02, '603323': 116.74, '728474': 117.38 },
      baseByProperty: { '603326': 125, '603323': 130, '728474': 133 },
      allowedAmounts: ['$113.02', '$116.74', '$117.38', '$115.41', '$125.00', '$130.00', '$133.00', '$129.33'],
    };
    let livePricing = FALLBACK_PRICING;
    (async () => {
      try {
        const pr = await fetch(new URL('../../data/prices.json', import.meta.url));
        if (pr.ok) {
          const pd = await pr.json();
          const avg = pd?.averages?.direct?.averageNightly;
          const byProperty = { ...FALLBACK_PRICING.byProperty };
          const baseByProperty = { ...FALLBACK_PRICING.baseByProperty };
          const allowed = [];
          if (pd?.properties && typeof pd.properties === 'object') {
            for (const [id, prop] of Object.entries(pd.properties)) {
              const pAvg = prop?.channels?.direct?.averageNightly;
              if (typeof pAvg === 'number' && Number.isFinite(pAvg)) {
                byProperty[id] = pAvg;
                allowed.push(`$${pAvg.toFixed(2)}`);
              }
              const pBase = prop?.channels?.direct?.nightlyPrices?.[0]?.baseRate;
              if (typeof pBase === 'number' && Number.isFinite(pBase) && pBase > 0) {
                baseByProperty[id] = pBase;
                allowed.push(`$${pBase.toFixed(2)}`);
              }
            }
          }
          const baseVals = Object.values(baseByProperty).filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
          const baseAvg = baseVals.length
            ? (baseVals.reduce((sum, v) => sum + v, 0) / baseVals.length).toFixed(2)
            : FALLBACK_PRICING.baseAvg;
          allowed.push(`$${baseAvg}`);
          if (typeof avg === 'number' && Number.isFinite(avg)) {
            const formatted = avg.toFixed(2);
            allowed.push(`$${formatted}`);
            livePricing = { directAvg: formatted, baseAvg, byProperty, baseByProperty, allowedAmounts: [...new Set(allowed)] };
          }
        }
      } catch {}
    })();


    const mediaBase = new URL('../media/', import.meta.url).href;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const getStoredSession = () => {
      try {
        const existing = localStorage.getItem(SESSION_KEY) || sessionStorage.getItem(SESSION_KEY);
        const sid = existing || crypto.randomUUID();
        localStorage.setItem(SESSION_KEY, sid);
        sessionStorage.setItem(SESSION_KEY, sid);
        return sid;
      } catch {
        return crypto.randomUUID();
      }
    };
    const session = getStoredSession();

    const loadReplyTokens = () => {
      try {
        const parsed = JSON.parse(localStorage.getItem(REPLY_TOKENS_KEY) || '[]');
        return Array.isArray(parsed) ? parsed.filter(t => typeof t === 'string').slice(-20) : [];
      } catch {
        return [];
      }
    };
    const saveReplyToken = (token) => {
      if (!token) return;
      try {
        const cur = loadReplyTokens();
        if (!cur.includes(token)) {
          cur.push(token);
          localStorage.setItem(REPLY_TOKENS_KEY, JSON.stringify(cur.slice(-20)));
        }
      } catch {
        /* ignore storage quota */
      }
    };

    const loadHistory = () => {
      try {
        const raw = JSON.parse(sessionStorage.getItem(HISTORY_KEY) || '[]');
        return Array.isArray(raw) ? raw.slice(-40) : [];
      } catch {
        return [];
      }
    };
    const saveHistory = (items) => {
      try {
        sessionStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(-40)));
      } catch {
        /* ignore storage quota */
      }
    };

    const loadPendingStay = () => {
      try {
        const raw = JSON.parse(sessionStorage.getItem(STAY_KEY) || 'null');
        return raw && typeof raw === 'object' ? raw : null;
      } catch {
        return null;
      }
    };
    const savePendingStay = (stay) => {
      try {
        if (stay) sessionStorage.setItem(STAY_KEY, JSON.stringify(stay));
        else sessionStorage.removeItem(STAY_KEY);
      } catch {
        /* ignore storage quota */
      }
    };
    let pendingStay = loadPendingStay();
    const getBookingBasePath = () => '/';

    let history = loadHistory();
    if (!history.length) {
      history = [{
        role: 'assistant',
        text: "Welcome! I'm Pepper, your Akron stay concierge. Say hi or ask about our three private 3-bedroom homes, amenities, check-in, parking, or nearby spots.",
        intent: 'welcome',
      }];
      saveHistory(history);
    }

    root.className = 'pepper-root';
    root.innerHTML = `
      <button type="button" class="pepper-fab" aria-expanded="false" aria-controls="pepper-drawer" aria-label="Chat with Pepper concierge">
        <span class="pepper-fab-sphere">
          <img class="pepper-fab-head" src="${mediaBase}chibi_helmet_float.png" width="128" height="128" alt="Pepper 3D Chibi Armored Helmet concierge">
          <canvas class="pepper-fab-canvas" data-pepper-helmet-3d aria-hidden="true"></canvas>
        </span>
      </button>
      <section id="pepper-drawer" class="pepper-drawer" role="dialog" aria-label="Pepper Concierge" hidden>
        <div class="pepper-resize-handle" data-pepper-resize title="Drag to resize" aria-hidden="true">⤢</div>
        <header class="pepper-head">
          <div>
            <h2 class="pepper-head-title">Pepper · Akron Concierge</h2>
            <span class="pepper-head-sub">Oilgate Vacation Rentals</span>
          </div>
          <div class="pepper-head-actions">
            <button type="button" class="pepper-clear" aria-label="Clear chat history">Clear</button>
            <button type="button" class="pepper-close" aria-label="Close Pepper chat">&times;</button>
          </div>
        </header>
        <div class="pepper-body">
          <div class="pepper-stage" data-state="idle">
            <div class="pepper-avatar-frame">
              <img class="pepper-still" src="${mediaBase}pepper-idle.webp" alt="Pepper concierge in navy, silver, and gold">
              <video class="pepper-video" autoplay loop muted playsinline preload="metadata" poster="${mediaBase}pepper-idle.webp" aria-hidden="true">
                <source src="${mediaBase}pepper-idle.mp4" type="video/mp4">
              </video>
            </div>
            <div class="pepper-state-pill">
              <span class="pepper-state-dot" aria-hidden="true"></span>
              <span class="pepper-state-label">Ready</span>
            </div>
          </div>
          <div class="pepper-chat-col">
            <form id="pepper-host-panel" class="pepper-host-form" hidden>
              <div class="pepper-host-head">
                <strong>Message the host</strong>
                <button type="button" class="pepper-host-close" aria-label="Close message host form">&times;</button>
              </div>
              <div class="pepper-host-grid">
                <label class="pepper-host-field">
                  <span>Your name</span>
                  <input id="pepper-host-name" name="guest_name" type="text" required maxlength="120" autocomplete="name">
                </label>
                <label class="pepper-host-field">
                  <span>Email or phone</span>
                  <input id="pepper-host-contact" name="guest_contact" type="text" required maxlength="160" autocomplete="email">
                </label>
              </div>
              <label class="pepper-host-field">
                <span>Stay dates (optional)</span>
                <input id="pepper-host-dates" name="dates" type="text" maxlength="120" placeholder="e.g. Mar 8 - Mar 11">
              </label>
              <label class="pepper-host-field">
                <span>Message for the host</span>
                <textarea id="pepper-host-text" name="message" rows="3" required maxlength="1500"></textarea>
              </label>
              <p class="pepper-host-status" role="status" aria-live="polite" hidden></p>
              <div class="pepper-host-actions">
                <button type="submit" class="pepper-host-submit">Send to host</button>
                <button type="button" class="pepper-host-cancel">Cancel</button>
              </div>
            </form>
            <div class="pepper-thread" role="log" aria-live="polite" aria-label="Conversation history"></div>
            <form class="pepper-form">
              <label class="sr" for="pepper-message">Ask Pepper a question</label>
              <div class="pepper-send">
                <input id="pepper-message" maxlength="1000" autocomplete="off" placeholder="Say hi or ask about units, beds, parking, nearby spots...">
                <button type="button" class="pepper-mic" aria-label="Speak your question" aria-pressed="false" title="Dictate your question"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.93V21h2v-3.07A7 7 0 0 0 19 11h-2Z"/></svg></button>
                <button type="submit" class="pepper-send-btn" aria-label="Send message" title="Send"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M2.01 21 23 12 2.01 3 2 10l15 2-15 2z"/></svg></button>
              </div>
            </form>
            <div class="pepper-foot">
              <div class="pepper-links">
                <a class="pepper-book" href="/#availability">Reserve dates</a>
              </div>
              <div class="pepper-safety-wrap">
                <button type="button" class="pepper-safety-btn" aria-label="Safety & privacy info" aria-expanded="false" aria-controls="pepper-safety-popover" title="Safety & privacy"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg></button>
                <div id="pepper-safety-popover" class="pepper-safety-popover" role="dialog" aria-label="Safety and privacy" hidden>
                  <div class="pepper-safety-pop-head">
                    <strong>Safety &amp; Privacy</strong>
                    <button type="button" class="pepper-safety-close" aria-label="Close safety info">&times;</button>
                  </div>
                  <p>Don't share card details or sensitive personal information in chat. Complete reservations and payments only through Reserve checkout.</p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    `;

    const fab = root.querySelector('.pepper-fab');
    const drawer = root.querySelector('#pepper-drawer');
    const resizeHandle = root.querySelector('[data-pepper-resize]');
    const closeBtn = root.querySelector('.pepper-close');
    const clearBtn = root.querySelector('.pepper-clear');
    const thread = root.querySelector('.pepper-thread');
    const input = root.querySelector('#pepper-message');
    const stage = root.querySelector('.pepper-stage');
    const stateLabel = root.querySelector('.pepper-state-label');
    const stillImg = root.querySelector('.pepper-still');
    const videoEl = root.querySelector('.pepper-video');
    const form = root.querySelector('.pepper-form');

    const hostPanel = root.querySelector('#pepper-host-panel');
    const hostClose = root.querySelector('.pepper-host-close');
    const hostCancel = root.querySelector('.pepper-host-cancel');
    const hostNameInput = root.querySelector('#pepper-host-name');
    const hostContactInput = root.querySelector('#pepper-host-contact');
    const hostDatesInput = root.querySelector('#pepper-host-dates');
    const hostTextInput = root.querySelector('#pepper-host-text');
    const hostStatus = root.querySelector('.pepper-host-status');
    const hostSubmit = root.querySelector('.pepper-host-submit');
    const replyLookupForm = root.querySelector('.pepper-reply-lookup-form');
    const replyLookupEmail = root.querySelector('#pepper-lookup-email');

    // Mount real-time Three.js 3D Chibi Armored Helmet v2 (.glb) inside the floating medallion
    const helmetCanvas = root.querySelector('[data-pepper-helmet-3d]');
    if (helmetCanvas && fab) {
      let targetYaw = 0;
      let targetPitch = 0;
      if (!reducedMotion) {
        window.addEventListener('pointermove', (e) => {
          const rect = fab.getBoundingClientRect();
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const dx = Math.max(-1, Math.min(1, (e.clientX - cx) / Math.max(260, window.innerWidth * 0.45)));
          const dy = Math.max(-1, Math.min(1, (e.clientY - cy) / Math.max(260, window.innerHeight * 0.45)));
          targetYaw = dx * 0.55;
          targetPitch = dy * 0.32;
        }, { passive: true });
      }
      (async () => {
        try {
          const [THREE, { GLTFLoader }] = await Promise.all([
            import('https://esm.sh/three@0.170.0'),
            import('https://esm.sh/three@0.170.0/examples/jsm/loaders/GLTFLoader.js'),
          ]);
          const renderer = new THREE.WebGLRenderer({
            canvas: helmetCanvas,
            alpha: true,
            antialias: true,
            powerPreference: 'high-performance',
          });
          renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
          renderer.setSize(112, 112, false);
          renderer.outputColorSpace = THREE.SRGBColorSpace;
          renderer.toneMapping = THREE.ACESFilmicToneMapping;
          renderer.toneMappingExposure = 1.55;

          const scene = new THREE.Scene();
          const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 100);
          camera.position.set(0, 0.04, 4.1);

          // Bright, even studio lighting so the helmet reads clearly on light or dark backgrounds
          scene.add(new THREE.AmbientLight(0xffffff, 0.9));
          scene.add(new THREE.HemisphereLight(0xffffff, 0x9fb3c8, 1.6));
          const keyLight = new THREE.DirectionalLight(0xffffff, 3.0);
          keyLight.position.set(1.6, 2.4, 4.0);
          scene.add(keyLight);
          const frontFill = new THREE.DirectionalLight(0xffffff, 1.4);
          frontFill.position.set(-1.8, 0.4, 3.5);
          scene.add(frontFill);
          const rimLight = new THREE.DirectionalLight(0xfff1d6, 1.2);
          rimLight.position.set(-2.4, 2.0, -2.2);
          scene.add(rimLight);

          const pivot = new THREE.Group();
          scene.add(pivot);

          const loader = new GLTFLoader();
          const gltf = await loader.loadAsync(`${mediaBase}chibi_armored_helmet_v2.glb`);
          const model = gltf.scene;
          const box = new THREE.Box3().setFromObject(model);
          const size = box.getSize(new THREE.Vector3());
          const center = box.getCenter(new THREE.Vector3());
          const maxDim = Math.max(size.x, size.y, size.z) || 1;
          const scale = 1.52 / maxDim;
          model.scale.setScalar(scale);
          model.position.set(-center.x * scale, -center.y * scale - 0.02, -center.z * scale);
          pivot.add(model);

          let curYaw = -0.18;
          let curPitch = 0.04;
          pivot.rotation.set(curPitch, curYaw, 0);
          renderer.render(scene, camera);
          fab.classList.add('has-3d');
          fab.setAttribute('data-helmet-3d', 'loaded');

          if (!reducedMotion) {
            const start = performance.now();
            const tick = (now) => {
              const t = (now - start) * 0.001;
              const idleYaw = Math.sin(t * 0.9) * 0.22;
              const idleY = Math.sin(t * 1.6) * 0.035;
              curYaw += (targetYaw + idleYaw - curYaw) * 0.08;
              curPitch += (targetPitch - curPitch) * 0.08;
              pivot.rotation.y = curYaw;
              pivot.rotation.x = curPitch;
              pivot.position.y = idleY;
              renderer.render(scene, camera);
              requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          }
        } catch {
          // Graceful fallback: chibi_armored_helmet_v2_render.png poster stays visible
        }
      })();
    }

    // Auto-detect active property internally from data-property or URL slug (no visible selector clutter)
    const detectInitialPropertyId = () =>
      resolveInitialPropertyId(root.getAttribute('data-property'), window.location.pathname, knowledge.properties);
    let currentPropertyId = detectInitialPropertyId();
    const pagePropertyId = currentPropertyId !== 'all' ? currentPropertyId : null;
    if (pagePropertyId && pendingStay?.unitId && pendingStay.unitId !== pagePropertyId) {
      pendingStay = { ...pendingStay, unitId: null, unitSlug: null };
      savePendingStay(pendingStay);
    }
    const normalizeStayCopy = (text) => String(text || '').replace(/\(up to [57] guests\)/gi, '(up to 6 guests)');
    const normalizeStayState = (stay, fallbackUnitId = null) => {
      if (!stay || typeof stay !== 'object') return stay;
      const next = { ...stay };
      if (typeof next.guests === 'number' && Number.isFinite(next.guests) && next.guests > 6) {
        next.guests = 6;
      }
      if (!next.unitId && fallbackUnitId && UNIT_CATALOG?.[fallbackUnitId]) {
        next.unitId = fallbackUnitId;
        next.unitSlug = UNIT_CATALOG[fallbackUnitId].slug;
      } else if (next.unitId && !next.unitSlug && UNIT_CATALOG?.[next.unitId]) {
        next.unitSlug = UNIT_CATALOG[next.unitId].slug;
      }
      return next;
    };

    // Video state switcher (idle / thinking / talking / stuck)
    let revertTimer = null;
    const setAvatarState = (state, customLabel = null) => {
      if (!stage) return;
      const assetState = state === 'stuck' ? 'thinking' : state;
      stage.setAttribute('data-state', state);
      stage.dataset.activeVideoMs = String(ACTIVE_VIDEO_MS);
      if (videoEl) videoEl.loop = true;
      const labels = {
        idle: 'Ready',
        thinking: 'Thinking...',
        talking: 'Answering',
        stuck: 'Laughing it off',
      };
      if (stateLabel) stateLabel.textContent = customLabel || labels[state] || 'Ready';
      if (stillImg) stillImg.src = `${mediaBase}pepper-${assetState}.webp`;
      if (videoEl && !reducedMotion) {
        const nextSrc = `${mediaBase}pepper-${assetState}.mp4`;
        if (!videoEl.getAttribute('data-src') || videoEl.getAttribute('data-src') !== nextSrc) {
          videoEl.setAttribute('data-src', nextSrc);
          videoEl.poster = `${mediaBase}pepper-${assetState}.webp`;
          videoEl.src = nextSrc;
          videoEl.load();
          videoEl.play().catch(() => {});
        }
      }
    };

    const setHostOpen = (open, prefillMessage = '') => {
      hostPanel.hidden = !open;
      if (hostStatus) {
        hostStatus.hidden = true;
        hostStatus.textContent = '';
      }
      if (open) {
        if (prefillMessage && !hostTextInput.value) hostTextInput.value = prefillMessage;
        setTimeout(() => hostNameInput?.focus(), 30);
      }
    };

    hostClose.addEventListener('click', () => setHostOpen(false));
    hostCancel.addEventListener('click', () => setHostOpen(false));

    const renderThread = () => {
      thread.innerHTML = '';
      history.forEach(item => {
        const div = document.createElement('div');
        if (item.role === 'host') {
          div.className = 'pepper-msg pepper-msg--host';
          const badge = document.createElement('span');
          badge.className = 'pepper-host-badge';
          badge.textContent = `Reply from host${item.property ? ` · ${item.property}` : ''}`;
          const body = document.createElement('span');
          body.textContent = item.text;
          div.append(badge, body);
        } else {
          div.className = `pepper-msg pepper-msg--${item.role === 'user' ? 'user' : 'assistant'}`;
          const body = document.createElement('span');
          body.className = 'pepper-msg-text';
          body.textContent = item.text;
          div.appendChild(body);
          if (item.role !== 'user' && item.cta && item.cta.href && item.cta.label) {
            const cta = document.createElement('a');
            cta.className = 'pepper-reserve-cta';
            cta.href = String(item.cta.href || '').replace(/^(?:\.\/)?(?:direct\/)?index\.html(?=\?|#|$)/, '/');
            cta.textContent = item.cta.label;
            cta.addEventListener('click', (ev) => {
              if (item.cta.action === 'host') {
                ev.preventDefault();
                setHostOpen(true, item.cta.prefill || '');
                return;
              }
              setOpen(false, { restoreFocus: false });
            });
            div.appendChild(cta);
          }
        }
        thread.appendChild(div);
      });
      thread.scrollTop = thread.scrollHeight;
    };
    renderThread();

    const checkGuestReplies = async (email = '') => {
      const replyTokens = loadReplyTokens();
      if (!session && !replyTokens.length && !email) return 0;
      try {
        const r = await fetch(`${gatewayBase}/guest-replies`, {
          method: 'POST',
          signal: AbortSignal.timeout(12000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            session,
            reply_tokens: replyTokens,
            ...(email ? { email } : {}),
          }),
        });
        if (!r.ok) return 0;
        const data = await r.json();
        const replies = Array.isArray(data?.replies) ? data.replies : [];
        let added = 0;
        const seenIds = new Set(history.map(h => h.hostReplyId).filter(Boolean));
        for (const rep of replies) {
          if (!rep?.id || seenIds.has(rep.id) || typeof rep.reply_text !== 'string') continue;
          seenIds.add(rep.id);
          history.push({
            role: 'host',
            hostReplyId: rep.id,
            property: rep.property || '',
            text: rep.reply_text,
            approvedAt: rep.approved_at || '',
          });
          added++;
        }
        if (added > 0) {
          saveHistory(history);
          renderThread();
          setAvatarState('talking', 'Host replied');
          clearTimeout(revertTimer);
          revertTimer = setTimeout(() => setAvatarState('idle'), ACTIVE_VIDEO_MS);
        }
        return added;
      } catch {
        return 0;
      }
    };

    const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), details > summary, [tabindex]:not([tabindex="-1"])';
    const getFocusableElements = (container) => {
      if (!container) return [];
      return [...container.querySelectorAll(FOCUSABLE_SELECTOR)].filter((el) => {
        if (el.hidden) return false;
        let node = el;
        while (node && node !== container) {
          if (node.hidden) return false;
          node = node.parentElement;
        }
        if (typeof window.getComputedStyle === 'function') {
          const style = window.getComputedStyle(el);
          if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
        }
        return true;
      });
    };

    let openFocusTimer = null;
    const setOpen = (open, { restoreFocus = true } = {}) => {
      const wasOpen = !drawer.hidden;
      clearTimeout(openFocusTimer);
      drawer.hidden = !open;
      fab.setAttribute('aria-expanded', open ? 'true' : 'false');
      root.classList.toggle('is-open', open);
      fab.classList.toggle('is-away', open);
      if (open) {
        setAvatarState('idle');
        renderThread();
        void checkGuestReplies();
        openFocusTimer = setTimeout(() => {
          if (!drawer.hidden && (!safetyPopover || safetyPopover.hidden)) {
            input?.focus();
          }
        }, 40);
      } else {
        if (safetyPopover && !safetyPopover.hidden) {
          setSafetyOpen(false, { restoreFocus: false });
        }
        if (wasOpen && restoreFocus && fab.isConnected !== false) {
          fab.focus();
        }
      }
    };

    fab.addEventListener('click', () => setOpen(drawer.hidden));
    closeBtn.addEventListener('click', () => setOpen(false));
    const pepperBookLink = root.querySelector('.pepper-book');
    if (pepperBookLink) {
      pepperBookLink.addEventListener('click', (ev) => {
        const target = document.querySelector('#availability');
        if (target) {
          ev.preventDefault();
          setOpen(false, { restoreFocus: false });
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          const firstInput = target.querySelector('#direct-in, input[name="arrival"]');
          if (firstInput) setTimeout(() => firstInput.focus({ preventScroll: true }), 250);
        } else {
          setOpen(false, { restoreFocus: false });
        }
      });
    }
    clearBtn.addEventListener('click', () => {
      pendingStay = null;
      savePendingStay(null);
      currentPropertyId = detectInitialPropertyId();
      history = [{
        role: 'assistant',
        text: "Chat cleared! I'm Pepper — ask me anything about our three private 3-bedroom Akron homes or tell me your dates to reserve.",
        intent: 'welcome',
      }];
      saveHistory(history);
      renderThread();
      setAvatarState('idle');
    });

    // Custom top-left drag resize
    let resizing = false;
    let rStartX = 0, rStartY = 0, rStartW = 0, rStartH = 0;
    resizeHandle?.addEventListener('pointerdown', (e) => {
      resizing = true;
      rStartX = e.clientX;
      rStartY = e.clientY;
      const rect = drawer.getBoundingClientRect();
      rStartW = rect.width;
      rStartH = rect.height;
      resizeHandle.setPointerCapture(e.pointerId);
    });
    window.addEventListener('pointermove', (e) => {
      if (!resizing) return;
      const dw = rStartX - e.clientX;
      const dh = rStartY - e.clientY;
      drawer.style.width = `${Math.max(340, Math.min(window.innerWidth - 24, rStartW + dw))}px`;
      drawer.style.height = `${Math.max(400, Math.min(window.innerHeight - 110, rStartH + dh))}px`;
    });
    window.addEventListener('pointerup', () => { resizing = false; });
    const clampDrawerOnResize = () => {
      if (window.innerWidth <= 720) {
        drawer.style.width = '';
        drawer.style.height = '';
      }
    };
    window.addEventListener('resize', clampDrawerOnResize, { passive: true });

    const handleUserText = async (rawText) => {
      const text = String(rawText || '').trim();
      if (!text) return;
      const mentioned = detectPropertyMention(text);
      if (mentioned && knowledge.properties?.[mentioned]) {
        currentPropertyId = mentioned;
      }
      const propId = currentPropertyId || 'all';
      history.push({ role: 'user', text });
      saveHistory(history);
      renderThread();

      clearTimeout(revertTimer);
      setAvatarState('thinking');

      if (isInsult(text)) {
        await new Promise(r => setTimeout(r, reducedMotion ? 20 : 180));
        history.push({ role: 'assistant', text: INSULT_REPLY, intent: 'insult' });
        saveHistory(history);
        renderThread();
        setAvatarState('stuck', 'Laughing it off');
        revertTimer = setTimeout(() => setAvatarState('idle'), ACTIVE_VIDEO_MS);
        return;
      }

      // Smart multi-turn stay/date/duration booking engine (deterministic, instant, with one-click Reserve CTA)
      const staySeed = seedPendingStayWithProperty(pendingStay, currentPropertyId);
      const stayResult = parseStayIntent(text, staySeed, new Date());
      if (stayResult.matched) {
        pendingStay = normalizeStayState(seedPendingStayWithProperty(stayResult.stay, stayResult.stay?.unitId || currentPropertyId));
        savePendingStay(pendingStay);
        if (pendingStay?.unitId && knowledge.properties?.[pendingStay.unitId]) {
          currentPropertyId = pendingStay.unitId;
        }
        await new Promise(r => setTimeout(r, reducedMotion ? 20 : 180));
        const built = buildStayReply(pendingStay, livePricing, { basePath: getBookingBasePath() });
        const safe = safeReply(normalizeStayCopy(built.text), built.allowedAmounts || []);
        history.push({
          role: 'assistant',
          text: safe,
          intent: 'availability',
          cta: built.cta,
        });
        saveHistory(history);
        renderThread();
        setAvatarState('talking');
        revertTimer = setTimeout(() => setAvatarState('idle'), ACTIVE_VIDEO_MS);
        return;
      }

      const cleaned = sanitizeHistory(history.slice(0, -1)).slice(-6);
      const localIntent = detectIntentWithHistory(text, cleaned);

      if (knowledge.liveChatEnabled !== false) {
        try {
          const r = await fetch(`${gatewayBase}/chat`, {
            method: 'POST',
            signal: AbortSignal.timeout(30000),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              propertyId: propId,
              session,
              message: text,
              surface: 'v5',
              history: cleaned,
            }),
          });
          if (r.ok) {
            const data = await r.json();
            if (data.reply_token) saveReplyToken(data.reply_token);
            if (typeof data.reply === 'string' && data.reply.trim() && !isHostEscalationReply(data)) {
              const allowed = data.reply.match(/\$\d[\d,]*(?:\.\d+)?/g) || [];
              const safe = safeReply(data.reply, allowed);
              history.push({
                role: 'assistant',
                text: safe,
                intent: data.intent || localIntent || 'free_text',
              });
              saveHistory(history);
              renderThread();
              setAvatarState('talking', 'Answering');
              clearTimeout(revertTimer);
              revertTimer = setTimeout(() => setAvatarState('idle'), ACTIVE_VIDEO_MS);
              return;
            }
          }
        } catch {
          /* Fall back seamlessly to local deterministic knowledge */
        }
      }

      await new Promise(r => setTimeout(r, reducedMotion ? 20 : 200));
      const reply = answer(knowledge, propId, localIntent, livePricing, text);
      history.push({ role: 'assistant', text: reply, intent: localIntent || 'contact' });
      saveHistory(history);
      renderThread();
      setAvatarState('talking');
      revertTimer = setTimeout(() => setAvatarState('idle'), ACTIVE_VIDEO_MS);
    };

    hostPanel.addEventListener('submit', async (e) => {
      e.preventDefault();
      const guestName = hostNameInput.value.trim();
      const guestContact = hostContactInput.value.trim();
      const dates = hostDatesInput.value.trim();
      const message = hostTextInput.value.trim();
      if (!guestName || guestContact.length < 3 || message.length < 2) {
        hostStatus.textContent = 'Please fill in your name, email or phone, and message.';
        hostStatus.hidden = false;
        return;
      }
      hostSubmit.disabled = true;
      hostStatus.textContent = 'Sending to host...';
      hostStatus.hidden = false;
      clearTimeout(revertTimer);
      setAvatarState('thinking', 'Sending to host...');

      try {
        const r = await fetch(`${gatewayBase}/host-message`, {
          method: 'POST',
          signal: AbortSignal.timeout(15000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            // the host inbox takes a single home's ID; without one, keep sending the first home so no message is refused
            propertyId: currentPropertyId && currentPropertyId !== 'all' ? currentPropertyId : '603326',
            session,
            guest_name: guestName,
            guest_contact: guestContact,
            dates,
            message,
          }),
        });
        const data = await r.json().catch(() => null);
        if (!r.ok || !data?.ok) {
          throw new Error(data?.error || 'Could not send right now.');
        }
        if (data.reply_token) saveReplyToken(data.reply_token);
        history.push({ role: 'user', text: `[Message to host] ${message}` });
        history.push({
          role: 'assistant',
          text: data.confirmation || 'Got it! Your message has been sent to the host.',
          intent: 'host_message',
        });
        saveHistory(history);
        renderThread();
        hostTextInput.value = '';
        setHostOpen(false);
        setAvatarState('talking', 'Sent to host');
        revertTimer = setTimeout(() => setAvatarState('idle'), ACTIVE_VIDEO_MS);
      } catch (err) {
        hostStatus.textContent = err instanceof Error ? err.message : 'Could not send message. Please email oilgaterealty@gmail.com.';
        hostStatus.hidden = false;
        setAvatarState('stuck', 'Try again');
      } finally {
        hostSubmit.disabled = false;
      }
    });

    replyLookupForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = replyLookupEmail?.value.trim() || '';
      if (!email) return;
      const found = await checkGuestReplies(email);
      if (found === 0) {
        history.push({
          role: 'assistant',
          text: 'No new host replies matched that email yet — check back soon, or email oilgaterealty@gmail.com for an update.',
          intent: 'host_reply_check',
        });
        saveHistory(history);
        renderThread();
      }
    });

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const val = input.value;
      input.value = '';
      handleUserText(val);
    });


    // Dictation: instant native SpeechRecognition / webkitSpeechRecognition first,
    // with open-source in-browser Whisper fallback when native speech isn't available.
    const mic = root.querySelector('.pepper-mic');
    const PLACEHOLDER = input.placeholder;
    const WHISPER_LIB = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
    const WHISPER_MODEL = 'onnx-community/whisper-base.en';
    const NativeRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    const canRecord = !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder && (window.AudioContext || window.webkitAudioContext));
    let whisperPromise = null;
    const loadWhisper = () => {
      if (!whisperPromise) {
        whisperPromise = (async () => {
          const { pipeline } = await import(WHISPER_LIB);
          let webgpu = false;
          try { webgpu = !!(navigator.gpu && await navigator.gpu.requestAdapter()); } catch { webgpu = false; }
          return pipeline('automatic-speech-recognition', WHISPER_MODEL, webgpu
            ? { device: 'webgpu', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' } }
            : { device: 'wasm', dtype: 'q8' });
        })();
        whisperPromise.catch(() => { whisperPromise = null; });
      }
      return whisperPromise;
    };
    const setMic = (state) => {
      if (!mic) return;
      mic.classList.toggle('is-listening', state === 'listening');
      mic.classList.toggle('is-busy', state === 'busy');
      mic.setAttribute('aria-pressed', state === 'listening' ? 'true' : 'false');
      mic.setAttribute('aria-label', state === 'listening' ? 'Stop and send' : 'Speak your question');
      input.placeholder = state === 'listening' ? 'Listening... tap the mic again when done'
        : state === 'busy' ? 'Transcribing...' : PLACEHOLDER;
    };
    const addDictationNote = (text) => {
      history.push({ role: 'assistant', text, intent: 'contact' });
      saveHistory(history);
      renderThread();
    };
    const sendSpoken = (text) => {
      const t = String(text || '').replace(/\s+/g, ' ').trim();
      if (t && !/^\[.*\]$|^\(.*\)$/.test(t)) handleUserText(t);
    };
    let nativeRec = null;
    let dictating = false;
    let committedText = '';
    const stopAllDictation = () => {
      dictating = false;
      if (nativeRec) {
        try { nativeRec.stop(); } catch {}
        nativeRec = null;
      }
      if (recording && recording.recorder.state !== 'inactive') {
        recording.keepOpen = false;
        recording.recorder.stop();
      }
      setMic('idle');
    };
    const nativeDictate = () => {
      if (!NativeRecognition) return false;
      if (dictating) {
        stopAllDictation();
        return true;
      }
      dictating = true;
      committedText = input.value ? input.value.trim() + ' ' : '';
      const startSession = () => {
        if (!dictating) return;
        const rec = new NativeRecognition();
        nativeRec = rec;
        rec.lang = 'en-US';
        rec.continuous = true;
        rec.interimResults = true;
        let sessionFinal = '';
        rec.onresult = (e) => {
          let interim = '';
          for (let i = e.resultIndex; i < e.results.length; i++) {
            const t = e.results[i][0].transcript;
            if (e.results[i].isFinal) sessionFinal += t; else interim += t;
          }
          input.value = (committedText + sessionFinal + interim).replace(/\s+/g, ' ').trimStart();
        };
        rec.onerror = (e) => {
          if (e?.error === 'not-allowed' || e?.error === 'service-not-allowed' || e?.error === 'audio-capture') {
            dictating = false;
            nativeRec = null;
            setMic('idle');
          }
        };
        rec.onend = () => {
          if (sessionFinal) committedText = (committedText + sessionFinal + ' ').replace(/\s+/g, ' ');
          nativeRec = null;
          if (dictating) {
            try { startSession(); return; } catch {}
          }
          setMic('idle');
        };
        try {
          rec.start();
          setMic('listening');
        } catch {
          dictating = false;
          nativeRec = null;
          setMic('idle');
        }
      };
      setMic('listening');
      startSession();
      return true;
    };
    let recording = null;
    const stopRecording = () => { if (recording && recording.recorder.state !== 'inactive') recording.recorder.stop(); };
    const whisperDictate = async () => {
      if (recording) { dictating = false; stopRecording(); return; }
      if (!canRecord) { addDictationNote('Voice dictation is not supported in this browser. Please type your question.'); return; }
      let stream;
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } }); }
      catch { addDictationNote('Microphone access was blocked. Allow the mic in your browser to use dictation.'); return; }
      loadWhisper();
      dictating = true;
      const recorder = new MediaRecorder(stream);
      const chunks = [];
      const Ctx = window.AudioContext || window.webkitAudioContext;
      recording = { recorder, keepOpen: true };
      recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      recorder.onstop = async () => {
        stream.getTracks().forEach(t => t.stop());
        const sendAfter = recording?.sendAfter;
        recording = null;
        dictating = false;
        if (!chunks.length) { setMic('idle'); return; }
        setMic('busy');
        try {
          const decodeCtx = new Ctx({ sampleRate: 16000 });
          const audioBuf = await decodeCtx.decodeAudioData(await new Blob(chunks, { type: recorder.mimeType }).arrayBuffer());
          decodeCtx.close().catch(() => {});
          const audio = audioBuf.getChannelData(0);
          const asr = await loadWhisper();
          input.placeholder = 'Transcribing...';
          const out = await asr(audio);
          setMic('idle');
          const text = String(out?.text || '').replace(/\s+/g, ' ').trim();
          if (text) {
            input.value = (input.value ? input.value.trim() + ' ' + text : text).trim();
            if (sendAfter) {
              const finalMsg = input.value.trim();
              input.value = '';
              sendSpoken(finalMsg);
            }
          }
        } catch {
          setMic('idle');
          addDictationNote('Dictation hit a snag. Tap the mic to try again or type your question.');
        }
      };
      recorder.start();
      setMic('listening');
    };
    form.addEventListener('submit', () => {
      if (dictating) {
        if (recording && recording.recorder.state !== 'inactive') {
          recording.sendAfter = true;
          stopRecording();
        } else {
          stopAllDictation();
        }
      }
    }, true);
    if (mic) {
      mic.addEventListener('click', () => {
        if (NativeRecognition) {
          if (!nativeDictate() && canRecord) whisperDictate();
        } else {
          whisperDictate();
        }
      });
    }

    const safetyWrap = root.querySelector('.pepper-safety-wrap');
    const safetyBtn = root.querySelector('.pepper-safety-btn');
    const safetyPopover = root.querySelector('#pepper-safety-popover');
    const safetyClose = root.querySelector('.pepper-safety-close');
    const setSafetyOpen = (open, { restoreFocus = true } = {}) => {
      if (!safetyPopover || !safetyBtn) return;
      const wasOpen = !safetyPopover.hidden;
      safetyPopover.hidden = !open;
      safetyBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) {
        clearTimeout(openFocusTimer);
        const firstFocusable = safetyClose || getFocusableElements(safetyPopover)[0];
        firstFocusable?.focus();
      } else if (wasOpen && restoreFocus && safetyBtn.isConnected !== false) {
        safetyBtn.focus();
      }
    };
    safetyBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      setSafetyOpen(safetyPopover.hidden);
    });
    safetyClose?.addEventListener('click', () => setSafetyOpen(false));
    document.addEventListener('click', (e) => {
      if (safetyPopover && !safetyPopover.hidden && safetyWrap && !safetyWrap.contains(e.target)) {
        setSafetyOpen(false, { restoreFocus: false });
      }
    });

    document.addEventListener('keydown', (e) => {
      if (drawer.hidden) return;
      if (e.key === 'Tab') {
        const activeDialog = safetyPopover && !safetyPopover.hidden ? safetyPopover : drawer;
        const focusables = getFocusableElements(activeDialog);
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !activeDialog.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !activeDialog.contains(active)) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      if (e.key === 'Escape') {
        if (safetyPopover && !safetyPopover.hidden) setSafetyOpen(false);
        else if (!hostPanel.hidden) setHostOpen(false);
        else setOpen(false);
      }
    });
  } catch (err) {
    console.warn('Pepper concierge could not initialize:', err);
  }
}
