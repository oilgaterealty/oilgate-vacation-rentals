import {
  answer,
  detectIntentWithHistory,
  detectPropertyMention,
  safeReply,
  sanitizeHistory,
} from './pepper-core.js';

const HISTORY_KEY = 'ovr-pepper-history-v5';
const SESSION_KEY = 'ovr-pepper-session-v5';
const MIN_DWELL_MS = 10000;

const root = document.querySelector('[data-concierge]');
if (root) {
  try {
    const knowledgeResp = await fetch(new URL('./pepper-knowledge.json', import.meta.url));
    if (!knowledgeResp.ok) throw new Error('knowledge unavailable');
    const knowledge = await knowledgeResp.json();

    const mediaBase = new URL('../media/', import.meta.url).href;
    const imgBase = new URL('../img/', import.meta.url).href;
    const photosBase = new URL('../../v4-preview/photos/', import.meta.url).href;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let session;
    try {
      session = sessionStorage.getItem(SESSION_KEY) || crypto.randomUUID();
      sessionStorage.setItem(SESSION_KEY, session);
    } catch {
      session = crypto.randomUUID();
    }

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

    let history = loadHistory();
    if (!history.length) {
      history = [{
        role: 'assistant',
        text: "Welcome! I'm Pepper, your Oilgate Vacation Rentals concierge. Ask anything about our three private 3-bedroom Akron homes, check-in, parking, house rules, or nearby spots — or pick a specific stay below (optional).",
        intent: 'welcome',
      }];
      saveHistory(history);
    }

    const propThumbs = {
      '603326': `${photosBase}u1/hero.webp`,
      '603323': `${photosBase}u2/hero.webp`,
      '728474': `${photosBase}pg/hero.webp`,
    };
    const propMeta = {
      '603326': '3 Bedrooms · 3 Beds · 1 Bathroom',
      '603323': '3 Bedrooms · Penthouse Suite',
      '728474': '3 Bedrooms · Completely renovated',
    };
    const scopeOptions = [
      {
        id: 'general',
        name: 'General (All 3 homes)',
        meta: 'All Akron stays · Optional',
        img: `${imgBase}experience-oakdale-exterior.webp`,
        alt: 'All three Oilgate Vacation Rentals homes',
      },
      ...Object.entries(knowledge.properties || {}).map(([id, info]) => ({
        id,
        name: info.name,
        meta: propMeta[id] || `${info.bedrooms || 3} Bedrooms · ${info.bedsCount || 3} Beds`,
        img: propThumbs[id] || `${imgBase}experience-oakdale-exterior.webp`,
        alt: info.name,
      })),
    ];

    const scopeListHtml = scopeOptions.map((opt, idx) => `
      <li id="pepper-scope-opt-${opt.id}" class="pepper-scope-option${idx === 0 ? ' is-active' : ''}" role="option" aria-selected="${idx === 0 ? 'true' : 'false'}" data-scope-id="${opt.id}">
        <img class="pepper-scope-option-thumb" src="${opt.img}" width="48" height="36" alt="" aria-hidden="true">
        <span class="pepper-scope-option-body">
          <strong>${opt.name}</strong>
          <span>${opt.meta}</span>
        </span>
      </li>`).join('');

    const firstScope = scopeOptions[0];

    root.className = 'pepper-root';
    root.innerHTML = `
      <button type="button" class="pepper-fab" aria-expanded="false" aria-controls="pepper-drawer" aria-label="Chat with Pepper Oilgate Vacation Rentals Concierge">
        <span class="pepper-fab-sphere">
          <img class="pepper-fab-head" src="${mediaBase}pepper-head.webp" width="128" height="128" alt="Pepper concierge">
        </span>
        <span class="pepper-fab-badge" aria-hidden="true"></span>
      </button>
      <section id="pepper-drawer" class="pepper-drawer" role="dialog" aria-label="Pepper Oilgate Vacation Rentals Concierge" hidden>
        <div class="pepper-resize-handle" data-pepper-resize title="Drag to resize" aria-hidden="true">⤢</div>
        <header class="pepper-head">
          <h2 class="pepper-head-title">Pepper Oilgate Vacation Rentals Concierge</h2>
          <div class="pepper-head-actions">
            <button type="button" class="pepper-clear" aria-label="Clear chat history">Clear</button>
            <button type="button" class="pepper-close" aria-label="Close Pepper chat">&times;</button>
          </div>
        </header>
        <div class="pepper-body">
          <div class="pepper-stage" data-state="idle" data-media-mode="${reducedMotion ? 'still' : 'video'}" data-clip-active="false" data-queue-size="0" data-clip-completions="0">
            <div class="pepper-avatar-frame">
              <img class="pepper-still" src="${mediaBase}pepper-idle.webp" alt="Pepper concierge in navy, silver, and gold">
              <video class="pepper-video" muted playsinline preload="metadata" poster="${mediaBase}pepper-idle.webp" aria-hidden="true"></video>
            </div>
            <div class="pepper-state-pill">
              <span class="pepper-state-dot" aria-hidden="true"></span>
              <span class="pepper-state-label">Ready</span>
            </div>
          </div>
          <div class="pepper-chat-col">
            <div class="pepper-top-bar">
              <div class="pepper-scope-picker" data-pepper-scope-picker>
                <span class="pepper-scope-label" id="pepper-scope-lbl">Choose your stay (optional)</span>
                <button type="button" class="pepper-scope-trigger" role="combobox" aria-labelledby="pepper-scope-lbl" aria-haspopup="listbox" aria-expanded="false" aria-controls="pepper-scope-listbox" data-scope-value="general">
                  <img class="pepper-scope-thumb" src="${firstScope.img}" width="44" height="34" alt="${firstScope.alt}">
                  <span class="pepper-scope-text">
                    <span class="pepper-scope-name">${firstScope.name}</span>
                    <span class="pepper-scope-meta">${firstScope.meta}</span>
                  </span>
                </button>
                <div class="pepper-scope-popover" hidden>
                  <ul id="pepper-scope-listbox" class="pepper-scope-options" role="listbox" tabindex="-1" aria-labelledby="pepper-scope-lbl" aria-activedescendant="pepper-scope-opt-general">
                    ${scopeListHtml}
                  </ul>
                </div>
              </div>
            </div>
            <details class="pepper-chips-box">
              <summary>Quick questions</summary>
              <div class="pepper-taps" aria-label="Quick questions"></div>
            </details>
            <div class="pepper-thread" role="log" aria-live="polite" aria-label="Conversation history"></div>
            <form class="pepper-form">
              <label class="sr" for="pepper-message">Ask Pepper a question</label>
              <div class="pepper-send">
                <input id="pepper-message" maxlength="1000" autocomplete="off" placeholder="Ask about our Akron homes, parking, pets, house rules...">
                <button type="submit">Send</button>
              </div>
            </form>
            <div class="pepper-foot">
              <div class="pepper-links">
                <a class="pepper-book" href="#availability">Reserve dates</a>
                <a class="pepper-contact" href="mailto:oilgaterealty@gmail.com">Contact</a>
              </div>
              <details class="pepper-safety">
                <summary>Safety</summary>
                <p>Don’t share card details or sensitive personal information in chat. Complete reservations and payments only through Reserve checkout. Chat stays only in this browser tab.</p>
              </details>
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
    const taps = root.querySelector('.pepper-taps');
    const form = root.querySelector('.pepper-form');

    // Interactive 3D tilt parallax on hover (subtle, clean)
    if (fab && !reducedMotion) {
      fab.addEventListener('pointermove', (e) => {
        const rect = fab.getBoundingClientRect();
        const nx = Math.max(-1, Math.min(1, ((e.clientX - rect.left) / rect.width) * 2 - 1));
        const ny = Math.max(-1, Math.min(1, ((e.clientY - rect.top) / rect.height) * 2 - 1));
        fab.classList.add('is-tilting');
        fab.style.setProperty('--rx', `${(-ny * 14).toFixed(2)}deg`);
        fab.style.setProperty('--ry', `${(nx * 14).toFixed(2)}deg`);
        fab.style.setProperty('--tx', `${(nx * 3.5).toFixed(2)}px`);
        fab.style.setProperty('--ty', `${(ny * 3.5).toFixed(2)}px`);
      });
      fab.addEventListener('pointerleave', () => {
        fab.classList.remove('is-tilting');
        fab.style.setProperty('--rx', '0deg');
        fab.style.setProperty('--ry', '0deg');
        fab.style.setProperty('--tx', '0px');
        fab.style.setProperty('--ty', '0px');
      });
    }

    // Optional Property Scope Picker — ALWAYS starts in General (no hidden Unit 1 fallback)
    let selectedScope = 'general';
    const scopePicker = root.querySelector('[data-pepper-scope-picker]');
    const scopeTrigger = scopePicker?.querySelector('.pepper-scope-trigger');
    const scopePopover = scopePicker?.querySelector('.pepper-scope-popover');
    const scopeListbox = scopePicker?.querySelector('[role="listbox"]');
    const scopeOptionEls = [...(scopePicker?.querySelectorAll('[role="option"]') || [])];
    const scopeThumbEl = scopePicker?.querySelector('.pepper-scope-thumb');
    const scopeNameEl = scopePicker?.querySelector('.pepper-scope-name');
    const scopeMetaEl = scopePicker?.querySelector('.pepper-scope-meta');
    let scopeActiveIdx = 0;

    const setScopeActive = (idx) => {
      if (!scopeOptionEls.length) return;
      scopeActiveIdx = (idx + scopeOptionEls.length) % scopeOptionEls.length;
      scopeOptionEls.forEach((el, i) => el.classList.toggle('is-active', i === scopeActiveIdx));
      scopeListbox?.setAttribute('aria-activedescendant', scopeOptionEls[scopeActiveIdx].id);
    };

    const setScopeById = (id, closeAfter = false) => {
      const idx = Math.max(0, scopeOptions.findIndex(o => o.id === id));
      const opt = scopeOptions[idx];
      if (!opt) return;
      selectedScope = opt.id;
      setScopeActive(idx);
      scopeOptionEls.forEach((el, i) => el.setAttribute('aria-selected', i === idx ? 'true' : 'false'));
      if (scopeTrigger) scopeTrigger.setAttribute('data-scope-value', opt.id);
      if (scopeThumbEl) {
        scopeThumbEl.src = opt.img;
        scopeThumbEl.alt = opt.alt;
      }
      if (scopeNameEl) scopeNameEl.textContent = opt.name;
      if (scopeMetaEl) scopeMetaEl.textContent = opt.meta;
      if (closeAfter) closeScopePopover(true);
    };

    const openScopePopover = () => {
      if (!scopePopover || !scopeTrigger || !scopeListbox) return;
      scopePopover.hidden = false;
      scopeTrigger.setAttribute('aria-expanded', 'true');
      const curIdx = Math.max(0, scopeOptions.findIndex(o => o.id === selectedScope));
      setScopeActive(curIdx);
      scopeListbox.focus();
    };
    const closeScopePopover = (refocus = false) => {
      if (!scopePopover || !scopeTrigger) return;
      scopePopover.hidden = true;
      scopeTrigger.setAttribute('aria-expanded', 'false');
      if (refocus) scopeTrigger.focus();
    };

    scopeTrigger?.addEventListener('click', () => (scopePopover?.hidden ? openScopePopover() : closeScopePopover(false)));
    scopeTrigger?.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openScopePopover();
      }
    });
    scopeListbox?.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); setScopeActive(scopeActiveIdx + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setScopeActive(scopeActiveIdx - 1); }
      else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setScopeById(scopeOptions[scopeActiveIdx]?.id || 'general', true);
      } else if (e.key === 'Escape') { e.preventDefault(); closeScopePopover(true); }
      else if (e.key === 'Tab') { closeScopePopover(false); }
    });
    scopeOptionEls.forEach((el, i) => {
      el.addEventListener('mouseenter', () => setScopeActive(i));
      el.addEventListener('click', () => setScopeById(el.dataset.scopeId || 'general', true));
    });
    document.addEventListener('click', (e) => {
      if (scopePopover && !scopePopover.hidden && !scopePicker?.contains(e.target)) {
        closeScopePopover(false);
      }
    });

    // Populate quick questions dropdown
    const quickQuestions = [
      ['Units', 'Tell me about your three Akron homes'],
      ['Check-in', 'When do I get my door code and check in?'],
      ['Cleaning fees', 'Are there any cleaning fees?'],
      ['Parking', 'Where do we park?'],
      ['Pets', 'Are pets allowed?'],
      ['House rules', 'What are the house rules?'],
      ['Nearby spots', 'What is nearby in Akron?'],
      ['Contact', 'How do I contact the host?'],
    ];
    quickQuestions.forEach(([label, prompt]) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.addEventListener('click', () => handleUserText(prompt));
      taps.appendChild(btn);
    });

    // Full-Clip Video Playback Controller (>=10s dwell, plays activated clip once in full, bounded queue, reduced-motion & autoplay fallback)
    let currentState = 'idle';
    let mediaMode = reducedMotion ? 'still' : 'video';
    let clipActive = false;
    let clipEndedNaturally = false;
    let clipStartedAt = 0;
    let stateChangedAt = performance.now();
    let pendingNext = false;
    let clipCompletions = 0;
    let activeToken = 0;
    let dwellTimer = null;
    let watchdogTimer = null;

    const clearTimers = () => {
      clearTimeout(dwellTimer);
      dwellTimer = null;
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    };

    const syncStageAttrs = () => {
      if (!stage) return;
      stage.setAttribute('data-state', currentState);
      stage.setAttribute('data-media-mode', mediaMode);
      stage.setAttribute('data-clip-active', clipActive ? 'true' : 'false');
      stage.setAttribute('data-queue-size', pendingNext ? '1' : '0');
      stage.setAttribute('data-clip-completions', String(clipCompletions));
      stage.setAttribute('data-state-since', String(Math.round(clipActive ? clipStartedAt : stateChangedAt)));
    };

    const CLIP_URLS = {
      idle: { mp4: `${mediaBase}pepper-idle.mp4`, webp: `${mediaBase}pepper-idle.webp` },
      talking: { mp4: `${mediaBase}pepper-talking.mp4`, webp: `${mediaBase}pepper-talking.webp` },
    };

    const loadClipSource = (clipName, loop) => {
      if (!videoEl) return;
      const asset = CLIP_URLS[clipName] || CLIP_URLS.idle;
      videoEl.loop = loop;
      if (videoEl.getAttribute('data-src') !== asset.mp4) {
        videoEl.setAttribute('data-src', asset.mp4);
        videoEl.poster = asset.webp;
        videoEl.src = asset.mp4;
        videoEl.load();
      }
    };

    const playCurrentVideo = (onFail) => {
      if (!videoEl || mediaMode !== 'video' || drawer.hidden) return;
      try {
        const p = videoEl.play();
        if (p && typeof p.catch === 'function') {
          p.catch(() => {
            if (!drawer.hidden) onFail();
          });
        }
      } catch {
        if (!drawer.hidden) onFail();
      }
    };

    const enterIdle = () => {
      clearTimers();
      activeToken += 1;
      currentState = 'idle';
      clipActive = false;
      clipEndedNaturally = false;
      stateChangedAt = performance.now();
      if (stateLabel) stateLabel.textContent = 'Ready';
      if (stillImg) stillImg.src = `${mediaBase}pepper-idle.webp`;
      syncStageAttrs();
      if (mediaMode === 'video' && !drawer.hidden) {
        loadClipSource('idle', true);
        playCurrentVideo(() => {
          mediaMode = 'still';
          syncStageAttrs();
        });
      }
    };

    const finishActiveClip = (tok) => {
      if (tok !== activeToken) return;
      clearTimers();
      clipCompletions += 1;
      clipActive = false;
      clipEndedNaturally = false;
      if (pendingNext) {
        pendingNext = false;
        startActiveTalking();
        return;
      }
      enterIdle();
    };

    const armWatchdog = (tok, delayMs) => {
      clearTimeout(watchdogTimer);
      watchdogTimer = setTimeout(() => {
        if (tok !== activeToken || !clipActive || drawer.hidden) return;
        const elapsed = performance.now() - clipStartedAt;
        const remaining = Math.max(0, MIN_DWELL_MS - elapsed);
        if (remaining > 0) {
          dwellTimer = setTimeout(() => finishActiveClip(tok), remaining);
        } else {
          finishActiveClip(tok);
        }
      }, delayMs);
    };

    const fallbackToStillForClip = (tok) => {
      if (tok !== activeToken || drawer.hidden) return;
      mediaMode = 'still';
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
      try { videoEl?.pause(); } catch {}
      syncStageAttrs();
      if (clipActive && !dwellTimer) {
        const remaining = Math.max(0, MIN_DWELL_MS - (performance.now() - clipStartedAt));
        dwellTimer = setTimeout(() => finishActiveClip(tok), remaining);
      }
    };

    const startActiveTalking = () => {
      clearTimers();
      activeToken += 1;
      const tok = activeToken;
      currentState = 'talking';
      clipActive = true;
      clipEndedNaturally = false;
      clipStartedAt = performance.now();
      stateChangedAt = clipStartedAt;
      if (stateLabel) stateLabel.textContent = 'Answering';
      if (stillImg) stillImg.src = `${mediaBase}pepper-talking.webp`;
      syncStageAttrs();

      if (reducedMotion || mediaMode === 'still') {
        try { videoEl?.pause(); } catch {}
        dwellTimer = setTimeout(() => finishActiveClip(tok), MIN_DWELL_MS);
        return;
      }

      loadClipSource('talking', false);
      try { videoEl.currentTime = 0; } catch {}
      armWatchdog(tok, 24000);
      playCurrentVideo(() => fallbackToStillForClip(tok));
    };

    const requestTalkingClip = () => {
      if (clipActive) {
        pendingNext = true;
        syncStageAttrs();
        return;
      }
      startActiveTalking();
    };

    videoEl?.addEventListener('loadedmetadata', () => {
      if (!clipActive || currentState !== 'talking' || drawer.hidden) return;
      if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
        const expectedMs = Math.max(MIN_DWELL_MS + 4000, Math.ceil(videoEl.duration * 1000) + 4000);
        armWatchdog(activeToken, expectedMs);
      }
    });

    videoEl?.addEventListener('ended', () => {
      if (!clipActive || currentState !== 'talking') return;
      const tok = activeToken;
      clipEndedNaturally = true;
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
      try { videoEl.pause(); } catch {}
      const elapsed = performance.now() - clipStartedAt;
      const remaining = Math.max(0, MIN_DWELL_MS - elapsed);
      if (remaining > 0) {
        dwellTimer = setTimeout(() => finishActiveClip(tok), remaining);
      } else {
        finishActiveClip(tok);
      }
    });

    videoEl?.addEventListener('error', () => {
      if (clipActive && !drawer.hidden) {
        fallbackToStillForClip(activeToken);
      } else if (!drawer.hidden) {
        mediaMode = 'still';
        syncStageAttrs();
      }
    });

    const renderThread = () => {
      thread.innerHTML = '';
      history.forEach(item => {
        const div = document.createElement('div');
        div.className = `pepper-msg pepper-msg--${item.role === 'user' ? 'user' : 'assistant'}`;
        div.textContent = item.text;
        thread.appendChild(div);
      });
      thread.scrollTop = thread.scrollHeight;
    };
    renderThread();

    const setOpen = (open) => {
      drawer.hidden = !open;
      fab.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) {
        renderThread();
        if (clipActive) {
          if (mediaMode === 'video') {
            if (!clipEndedNaturally) {
              armWatchdog(activeToken, 24000);
              playCurrentVideo(() => fallbackToStillForClip(activeToken));
            } else if (!dwellTimer) {
              const remaining = Math.max(0, MIN_DWELL_MS - (performance.now() - clipStartedAt));
              if (remaining > 0) {
                const tok = activeToken;
                dwellTimer = setTimeout(() => finishActiveClip(tok), remaining);
              } else {
                finishActiveClip(activeToken);
              }
            }
          }
        } else {
          enterIdle();
        }
        setTimeout(() => input?.focus(), 40);
      } else {
        closeScopePopover(false);
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
        try { videoEl?.pause(); } catch {}
      }
    };

    fab.addEventListener('click', () => setOpen(drawer.hidden));
    closeBtn.addEventListener('click', () => setOpen(false));
    clearBtn.addEventListener('click', () => {
      pendingNext = false;
      history = [{
        role: 'assistant',
        text: "Chat cleared! I'm Pepper — ask anything about our three private 3-bedroom Akron homes.",
        intent: 'welcome',
      }];
      saveHistory(history);
      renderThread();
      enterIdle();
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

    const handleUserText = (rawText) => {
      const text = String(rawText || '').trim();
      if (!text) return;

      const mentioned = detectPropertyMention(text);
      if (mentioned && knowledge.properties?.[mentioned]) {
        setScopeById(mentioned, false);
      }
      const propId = selectedScope || 'general';

      history.push({ role: 'user', text });
      const cleanedPrior = sanitizeHistory(history.slice(0, -1));
      const intent = detectIntentWithHistory(text, cleanedPrior);
      const reply = safeReply(answer(knowledge, propId, intent));

      history.push({ role: 'assistant', text: reply, intent });
      saveHistory(history);
      renderThread();

      // Trigger full-clip animation independently so reply text is immediate and clips never cut/flicker
      requestTalkingClip();
    };

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const val = input.value;
      input.value = '';
      handleUserText(val);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !drawer.hidden) setOpen(false);
    });
  } catch (err) {
    console.warn('Pepper concierge could not initialize:', err);
  }
}
