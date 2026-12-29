/**
 * Oilgate Vacation Rentals v5 — Interactive Runtime
 *  1. 21st.dev Wave Mesh Light Animated Background (inspired by @ham7a311/wave-mesh)
 *     in warm ivory (#f7f4ee) with flowing navy (#012342) and luminous gold (#FEA802) silk waves
 *  2. Categorized Kinetic Photo Tour:
 *     - When a category has > 3 photos: gently auto-scrolls continuously, pauses on hover/touch,
 *       supports touch swipe, mouse drag, wheel/trackpad, AND prev/next buttons
 *  3. "See All Photos" Modal & Lightbox Viewer
 *  4. Accessible Rental Picker (WAI-ARIA combobox/listbox with photo preview)
 *  5. Combined Reserve Booking Form -> direct checkout URL
 *  6. Live 7-Night Average Price Hydration (strict 48h freshness)
 */
(() => {
  'use strict';

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const pad = n => String(n).padStart(2, '0');
  const getAkronTodayIso = (now = new Date()) => {
    const safeNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = fmt.formatToParts(safeNow);
    const y = parts.find(p => p.type === 'year')?.value || '';
    const m = parts.find(p => p.type === 'month')?.value || '';
    const d = parts.find(p => p.type === 'day')?.value || '';
    return `${y}-${m}-${d}`;
  };

  // =========================================================================
  // 1. 21st.dev-Inspired Light Wave Mesh Canvas (#012342 Navy & #FEA802 Gold)
  //    Applied ONLY to plain/light bands (.wave-band) — photo backgrounds stay untouched
  // =========================================================================
  const waveCanvases = [...document.querySelectorAll('canvas.wave-mesh-canvas')];
  if (waveCanvases.length) {
    const instances = waveCanvases.map((canvas, idx) => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      const state = {
        canvas,
        ctx,
        w: 0,
        h: 0,
        visible: true,
        phaseOffset: idx * 1.35,
        ribbons: [
          { amp: 28, freq: 0.0024, speed: 0.72, yFrac: 0.22, width: 88, color: 'rgba(254, 168, 2, 0.22)', stroke: 'rgba(254, 168, 2, 0.44)' },
          { amp: 36, freq: 0.0019, speed: -0.56, yFrac: 0.44, width: 110, color: 'rgba(1, 35, 66, 0.095)', stroke: 'rgba(1, 35, 66, 0.24)' },
          { amp: 24, freq: 0.0031, speed: 0.92, yFrac: 0.62, width: 76, color: 'rgba(254, 168, 2, 0.19)', stroke: 'rgba(254, 168, 2, 0.4)' },
          { amp: 32, freq: 0.0022, speed: -0.68, yFrac: 0.80, width: 96, color: 'rgba(1, 35, 66, 0.085)', stroke: 'rgba(1, 35, 66, 0.22)' },
        ],
        motes: Array.from({ length: 14 }, (_, m) => ({
          xFrac: ((m * 0.173 + idx * 0.29) % 1),
          yFrac: ((m * 0.311 + idx * 0.19) % 1),
          r: 2.2 + (m % 4) * 1.4,
          vx: (m % 2 === 0 ? 1 : -1) * (0.012 + (m % 3) * 0.006),
          vy: (m % 3 === 0 ? -0.008 : 0.007),
          isGold: m % 3 !== 0,
          pulse: m * 0.9,
        })),
      };

      const resize = () => {
        const rect = canvas.parentElement.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        state.w = Math.max(1, Math.floor(rect.width));
        state.h = Math.max(1, Math.floor(rect.height));
        canvas.width = Math.floor(state.w * dpr);
        canvas.height = Math.floor(state.h * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      };
      state.resize = resize;
      resize();
      return state;
    }).filter(Boolean);

    if ('IntersectionObserver' in window) {
      const io = new IntersectionObserver((entries) => {
        entries.forEach(ent => {
          const inst = instances.find(s => s.canvas === ent.target);
          if (inst) inst.visible = ent.isIntersecting;
        });
      }, { rootMargin: '120px' });
      instances.forEach(s => io.observe(s.canvas));
    }

    const drawWave = (s, tSec) => {
      const { ctx, w, h, ribbons, motes, phaseOffset } = s;
      ctx.clearRect(0, 0, w, h);

      // Soft warm daylight gradient wash with drifting gold & pearl bloom
      const gx = w * (0.28 + 0.18 * Math.sin(tSec * 0.42 + phaseOffset));
      const gy = h * (0.34 + 0.14 * Math.cos(tSec * 0.35 + phaseOffset));
      const glow = ctx.createRadialGradient(gx, gy, 10, gx, gy, Math.max(w, h) * 0.65);
      glow.addColorStop(0, 'rgba(254, 168, 2, 0.16)');
      glow.addColorStop(0.55, 'rgba(1, 35, 66, 0.04)');
      glow.addColorStop(1, 'rgba(247, 244, 238, 0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, w, h);

      // Flowing translucent Wave Mesh silk bands
      const step = Math.max(24, Math.floor(w / 42));
      for (let r = 0; r < ribbons.length; r++) {
        const rb = ribbons[r];
        const baseY = h * rb.yFrac;
        const ph = tSec * rb.speed + phaseOffset + r * 0.9;

        ctx.beginPath();
        for (let x = -step; x <= w + step; x += step) {
          const y = baseY
            + Math.sin(x * rb.freq + ph) * rb.amp
            + Math.cos(x * rb.freq * 0.55 - ph * 0.7) * (rb.amp * 0.45);
          if (x === -step) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        // Top highlight hairline
        ctx.strokeStyle = rb.stroke;
        ctx.lineWidth = 1.6;
        ctx.stroke();

        // Soft ribbon body fill
        for (let x = w + step; x >= -step; x -= step) {
          const y2 = baseY + rb.width
            + Math.sin(x * rb.freq + ph + 0.45) * (rb.amp * 0.78)
            + Math.cos(x * rb.freq * 0.5 - ph * 0.65) * (rb.amp * 0.35);
          ctx.lineTo(x, y2);
        }
        ctx.closePath();
        ctx.fillStyle = rb.color;
        ctx.fill();
      }

      // Gentle drifting gold & navy shimmer motes
      for (const m of motes) {
        const mx = ((m.xFrac + tSec * m.vx) % 1 + 1) % 1 * w;
        const my = ((m.yFrac + tSec * m.vy) % 1 + 1) % 1 * h;
        const a = 0.24 + 0.22 * Math.sin(tSec * 1.4 + m.pulse);
        ctx.beginPath();
        ctx.arc(mx, my, m.r, 0, Math.PI * 2);
        ctx.fillStyle = m.isGold
          ? `rgba(254, 168, 2, ${a.toFixed(3)})`
          : `rgba(1, 35, 66, ${(a * 0.65).toFixed(3)})`;
        ctx.fill();
      }
    };

    const onResize = () => {
      instances.forEach(s => {
        s.resize();
        drawWave(s, 0.8);
      });
    };
    window.addEventListener('resize', onResize, { passive: true });
    if ('ResizeObserver' in window) {
      const ro = new ResizeObserver(onResize);
      instances.forEach(s => ro.observe(s.canvas.parentElement));
    }

    if (reducedMotion) {
      instances.forEach(s => drawWave(s, 0.8));
    } else {
      const start = performance.now();
      const tick = (now) => {
        const tSec = (now - start) / 1000;
        for (const s of instances) {
          if (s.visible) drawWave(s, tSec);
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }
  }

  // =========================================================================
  // 2. Categorized Kinetic Photo Tour (>3 photos auto-scroll + pause + swipe/drag/wheel + buttons)
  // =========================================================================
  document.querySelectorAll('[data-kinetic-gallery]').forEach(gallery => {
    const track = gallery.querySelector('[data-kinetic-track]');
    const origCards = [...gallery.querySelectorAll('.kinetic-card')];
    const prevBtn = gallery.querySelector('[data-kinetic-prev]');
    const nextBtn = gallery.querySelector('[data-kinetic-next]');
    if (!track || !origCards.length) return;

    const shouldAutoScroll = origCards.length > 3;

    // Seamless infinite loop for >3 photos by appending aria-hidden visual clones
    let loopHalfWidth = 0;
    if (shouldAutoScroll) {
      const frag = document.createDocumentFragment();
      origCards.forEach(card => {
        const clone = card.cloneNode(true);
        clone.setAttribute('data-kinetic-clone', 'true');
        clone.setAttribute('aria-hidden', 'true');
        const btn = clone.querySelector('button');
        if (btn) btn.setAttribute('tabindex', '-1');
        frag.appendChild(clone);
      });
      track.appendChild(frag);
      track.setAttribute('data-autoscroll', 'true');
    }

    const allCards = [...track.querySelectorAll('.kinetic-card')];
    const computeHalf = () => {
      if (!shouldAutoScroll) return;
      // Exact pixel distance from first original card to first clone
      const firstOrig = origCards[0];
      const firstClone = track.querySelector('[data-kinetic-clone="true"]');
      if (firstOrig && firstClone) {
        loopHalfWidth = Math.max(1, firstClone.offsetLeft - firstOrig.offsetLeft);
      } else {
        loopHalfWidth = Math.max(1, track.scrollWidth / 2);
      }
    };
    computeHalf();
    window.addEventListener('resize', computeHalf, { passive: true });
    window.addEventListener('load', computeHalf, { once: true });

    // Velocity-skew spring animation on manual scroll/drag
    let lastScrollLeft = track.scrollLeft;
    let lastTime = performance.now();
    let targetSkew = 0;
    let currentSkew = 0;
    let skewRaf = null;

    const animateSkew = () => {
      currentSkew += (targetSkew - currentSkew) * 0.16;
      targetSkew *= 0.84;
      if (Math.abs(currentSkew) < 0.04 && Math.abs(targetSkew) < 0.04) {
        currentSkew = 0;
        allCards.forEach(c => { c.style.transform = ''; });
        skewRaf = null;
        return;
      }
      const scale = 1 - Math.min(0.03, Math.abs(currentSkew) * 0.0035);
      const tf = `skewX(${currentSkew.toFixed(2)}deg) scale(${scale.toFixed(4)})`;
      allCards.forEach(c => { c.style.transform = tf; });
      skewRaf = requestAnimationFrame(animateSkew);
    };

    // Pause/resume state for gentle auto-scroll
    let hovered = false;
    let touching = false;
    let isDown = false;
    let focused = false;
    let pausedUntil = 0;
    let inView = true;

    const bumpCooldown = (ms = 1600) => {
      pausedUntil = Math.max(pausedUntil, performance.now() + ms);
    };

    if ('IntersectionObserver' in window) {
      const io = new IntersectionObserver((entries) => {
        inView = entries[0]?.isIntersecting ?? true;
      }, { rootMargin: '80px' });
      io.observe(gallery);
    }

    gallery.addEventListener('mouseenter', () => { hovered = true; });
    gallery.addEventListener('mouseleave', () => { hovered = false; });
    gallery.addEventListener('focusin', () => { focused = true; });
    gallery.addEventListener('focusout', () => { focused = false; });
    track.addEventListener('touchstart', () => { touching = true; }, { passive: true });
    track.addEventListener('touchend', () => { touching = false; bumpCooldown(1800); }, { passive: true });
    track.addEventListener('touchcancel', () => { touching = false; bumpCooldown(1200); }, { passive: true });

    // Wheel / trackpad support (horizontal trackpad scroll + Shift+wheel)
    track.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaX) > 0) {
        bumpCooldown(1600);
      } else if (e.shiftKey && Math.abs(e.deltaY) > 0) {
        e.preventDefault();
        track.scrollLeft += e.deltaY;
        bumpCooldown(1600);
      }
    }, { passive: false });

    // Seamless infinite wrap + velocity skew on scroll
    let autoScrollingNow = false;
    track.addEventListener('scroll', () => {
      if (shouldAutoScroll && loopHalfWidth > 0) {
        if (track.scrollLeft >= loopHalfWidth) {
          track.scrollLeft -= loopHalfWidth;
          lastScrollLeft = track.scrollLeft;
        } else if (track.scrollLeft < 0) {
          track.scrollLeft += loopHalfWidth;
          lastScrollLeft = track.scrollLeft;
        }
      }
      if (reducedMotion || autoScrollingNow) {
        lastScrollLeft = track.scrollLeft;
        return;
      }
      const now = performance.now();
      const dt = Math.max(8, now - lastTime);
      const dx = track.scrollLeft - lastScrollLeft;
      const vel = dx / dt;
      if (Math.abs(vel) > 0.15) {
        targetSkew = Math.max(-8, Math.min(8, -vel * 3.8));
        if (!skewRaf) skewRaf = requestAnimationFrame(animateSkew);
      }
      lastScrollLeft = track.scrollLeft;
      lastTime = now;
    }, { passive: true });

    // Smooth mouse-drag left/right scrolling
    let startX = 0;
    let startLeft = 0;
    let dragged = false;

    track.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      isDown = true;
      dragged = false;
      startX = e.pageX;
      startLeft = track.scrollLeft;
      track.classList.add('is-dragging');
    });
    window.addEventListener('mousemove', (e) => {
      if (!isDown) return;
      const delta = e.pageX - startX;
      if (Math.abs(delta) > 5) dragged = true;
      track.scrollLeft = startLeft - delta * 1.15;
    });
    window.addEventListener('mouseup', () => {
      if (!isDown) return;
      isDown = false;
      track.classList.remove('is-dragging');
      bumpCooldown(1600);
      setTimeout(() => { dragged = false; }, 60);
    });
    track.addEventListener('click', (e) => {
      if (dragged) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);

    const step = () => Math.max(270, track.clientWidth * 0.72);
    prevBtn?.addEventListener('click', () => {
      bumpCooldown(2200);
      if (shouldAutoScroll && loopHalfWidth > 0 && track.scrollLeft < 40) {
        track.scrollLeft += loopHalfWidth;
      }
      track.scrollBy({ left: -step(), behavior: 'smooth' });
    });
    nextBtn?.addEventListener('click', () => {
      bumpCooldown(2200);
      track.scrollBy({ left: step(), behavior: 'smooth' });
    });

    // Gentle auto-scroll loop for categories with > 3 photos
    if (shouldAutoScroll && !reducedMotion) {
      let prevTs = performance.now();
      let fracCarry = 0;
      const speedPxPerSec = 34; // calm, unmistakably moving glide
      const stepAuto = (ts) => {
        const dt = Math.min(0.06, Math.max(0, (ts - prevTs) / 1000));
        prevTs = ts;
        if (inView && !hovered && !touching && !isDown && !focused && ts >= pausedUntil && !document.hidden) {
          if (loopHalfWidth <= 1) computeHalf();
          fracCarry += speedPxPerSec * dt;
          if (fracCarry >= 1) {
            const move = Math.floor(fracCarry);
            fracCarry -= move;
            autoScrollingNow = true;
            track.scrollLeft += move;
            if (loopHalfWidth > 0 && track.scrollLeft >= loopHalfWidth) {
              track.scrollLeft -= loopHalfWidth;
            }
            autoScrollingNow = false;
          }
        }
        requestAnimationFrame(stepAuto);
      };
      requestAnimationFrame(stepAuto);
    }
  });

  // =========================================================================
  // 3. "See All Photos" Modal & Lightbox Viewer
  // =========================================================================
  const allPhotosModal = document.getElementById('all-photos-modal');
  const lightboxModal = document.getElementById('lightbox-modal');
  const allTriggers = [...document.querySelectorAll('[data-lightbox-src]')];

  const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), details > summary, [tabindex]:not([tabindex="-1"])';
  const getFocusableElements = (container) => {
    if (!container || typeof container.querySelectorAll !== 'function') return [];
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
  const trapModalFocus = (e, container) => {
    const focusables = getFocusableElements(container);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    const inside = typeof container.contains === 'function' ? container.contains(active) : focusables.includes(active);
    if (e.shiftKey) {
      if (active === first || !inside) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last || !inside) {
      e.preventDefault();
      first.focus();
    }
  };

  let lastAllPhotosTrigger = null;
  const closeAllPhotos = () => {
    if (!allPhotosModal || allPhotosModal.hidden) return;
    allPhotosModal.hidden = true;
    document.body.style.overflow = '';
    const trigger = lastAllPhotosTrigger;
    lastAllPhotosTrigger = null;
    if (trigger && trigger.isConnected) trigger.focus();
  };

  if (allPhotosModal) {
    document.querySelectorAll('[data-open-all-photos]').forEach(btn => {
      btn.addEventListener('click', () => {
        lastAllPhotosTrigger = btn;
        allPhotosModal.hidden = false;
        document.body.style.overflow = 'hidden';
        const closeBtn = allPhotosModal.querySelector('[data-close-modal]');
        if (closeBtn && closeBtn.isConnected) closeBtn.focus();
      });
    });
    allPhotosModal.querySelector('[data-close-modal]')?.addEventListener('click', closeAllPhotos);
    allPhotosModal.addEventListener('click', (e) => {
      if (e.target === allPhotosModal) closeAllPhotos();
    });
  }

  if (lightboxModal && allTriggers.length) {
    const lbImg = lightboxModal.querySelector('[data-lb-img]');
    const lbCap = lightboxModal.querySelector('[data-lb-cap]');
    const lbCount = lightboxModal.querySelector('[data-lb-count]');
    const uniquePhotos = [];
    const seenSrc = new Set();
    allTriggers.forEach(el => {
      const src = el.getAttribute('data-lightbox-src');
      const alt = el.getAttribute('data-lightbox-alt') || '';
      const cat = el.getAttribute('data-lightbox-cat') || '';
      if (src && !seenSrc.has(src)) {
        seenSrc.add(src);
        uniquePhotos.push({ src, alt, cat });
      }
    });

    let currentIdx = 0;
    let lastLbTrigger = null;
    const renderLb = () => {
      const item = uniquePhotos[currentIdx];
      if (!item) return;
      lbImg.src = item.src;
      lbImg.alt = item.alt;
      lbCap.textContent = item.cat ? `${item.cat} — ${item.alt}` : item.alt;
      if (lbCount) lbCount.textContent = `${currentIdx + 1} / ${uniquePhotos.length}`;
    };
    const openLb = (src, triggerEl = null) => {
      lastLbTrigger = triggerEl || document.activeElement;
      const idx = uniquePhotos.findIndex(p => p.src === src);
      currentIdx = idx >= 0 ? idx : 0;
      renderLb();
      lightboxModal.hidden = false;
      document.body.style.overflow = 'hidden';
      const closeBtn = lightboxModal.querySelector('[data-lb-close]');
      if (closeBtn && closeBtn.isConnected) closeBtn.focus();
    };
    const closeLb = () => {
      lightboxModal.hidden = true;
      if (!allPhotosModal || allPhotosModal.hidden) document.body.style.overflow = '';
      const trigger = lastLbTrigger;
      lastLbTrigger = null;
      if (trigger && trigger.isConnected) trigger.focus();
    };

    document.addEventListener('click', (e) => {
      const trig = e.target.closest?.('[data-lightbox-src]');
      if (!trig) return;
      openLb(trig.getAttribute('data-lightbox-src'), trig);
    });

    lightboxModal.querySelector('[data-lb-prev]')?.addEventListener('click', () => {
      currentIdx = (currentIdx - 1 + uniquePhotos.length) % uniquePhotos.length;
      renderLb();
    });
    lightboxModal.querySelector('[data-lb-next]')?.addEventListener('click', () => {
      currentIdx = (currentIdx + 1) % uniquePhotos.length;
      renderLb();
    });
    lightboxModal.querySelector('[data-lb-close]')?.addEventListener('click', closeLb);
    lightboxModal.addEventListener('click', (e) => {
      if (e.target === lightboxModal) closeLb();
    });
    document.addEventListener('keydown', (e) => {
      if (!lightboxModal.hidden) {
        if (e.key === 'Tab') trapModalFocus(e, lightboxModal);
        else if (e.key === 'Escape') closeLb();
        else if (e.key === 'ArrowLeft') { currentIdx = (currentIdx - 1 + uniquePhotos.length) % uniquePhotos.length; renderLb(); }
        else if (e.key === 'ArrowRight') { currentIdx = (currentIdx + 1) % uniquePhotos.length; renderLb(); }
      } else if (allPhotosModal && !allPhotosModal.hidden) {
        if (e.key === 'Tab') trapModalFocus(e, allPhotosModal);
        else if (e.key === 'Escape') closeAllPhotos();
      }
    });
  } else if (allPhotosModal) {
    document.addEventListener('keydown', (e) => {
      if (!allPhotosModal.hidden) {
        if (e.key === 'Tab') trapModalFocus(e, allPhotosModal);
        else if (e.key === 'Escape') closeAllPhotos();
      }
    });
  }

  // =========================================================================
  // 4. Accessible Rental Picker (WAI-ARIA combobox/listbox with photo preview)
  // =========================================================================
  document.querySelectorAll('[data-stay-picker]').forEach(picker => {
    const trigger = picker.querySelector('.stay-trigger');
    const popover = picker.querySelector('.stay-popover');
    const listbox = picker.querySelector('[role="listbox"]');
    const options = [...picker.querySelectorAll('[role="option"]')];
    const hiddenInput = picker.querySelector('input[name="stay"]');
    const triggerThumb = picker.querySelector('.stay-trigger-thumb');
    const triggerName = picker.querySelector('.stay-trigger-name');
    const triggerMeta = picker.querySelector('.stay-trigger-meta');
    const previewImg = picker.querySelector('[data-preview-img]');
    const previewTitle = picker.querySelector('[data-preview-title]');
    const previewDesc = picker.querySelector('[data-preview-desc]');
    if (!trigger || !popover || !listbox || !options.length) return;

    let activeIndex = Math.max(0, options.findIndex(o => o.getAttribute('aria-selected') === 'true'));

    const updatePreview = (opt) => {
      if (!opt) return;
      if (previewImg) {
        previewImg.src = opt.dataset.img || '';
        previewImg.alt = opt.dataset.alt || '';
      }
      if (previewTitle) previewTitle.textContent = opt.dataset.name || '';
      if (previewDesc) previewDesc.textContent = opt.dataset.summary || '';
    };

    const setActive = (idx) => {
      activeIndex = (idx + options.length) % options.length;
      options.forEach((o, i) => o.classList.toggle('is-active', i === activeIndex));
      listbox.setAttribute('aria-activedescendant', options[activeIndex].id);
      updatePreview(options[activeIndex]);
    };

    const selectOption = (idx, closeAfter = true) => {
      setActive(idx);
      const opt = options[activeIndex];
      options.forEach((o, i) => o.setAttribute('aria-selected', i === activeIndex ? 'true' : 'false'));
      if (hiddenInput) hiddenInput.value = opt.dataset.id || '';
      if (triggerThumb) {
        triggerThumb.src = opt.dataset.img || '';
        triggerThumb.alt = opt.dataset.alt || '';
      }
      if (triggerName) triggerName.textContent = opt.dataset.name || '';
      if (triggerMeta) triggerMeta.textContent = opt.dataset.facts || '';
      if (closeAfter) close(true);
    };

    const open = () => {
      popover.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      setActive(activeIndex);
      listbox.focus();
    };
    const close = (refocus = false) => {
      popover.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (refocus) trigger.focus();
    };

    trigger.addEventListener('click', () => (popover.hidden ? open() : close(false)));
    trigger.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    });
    listbox.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive(activeIndex + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(activeIndex - 1); }
      else if (e.key === 'Home') { e.preventDefault(); setActive(0); }
      else if (e.key === 'End') { e.preventDefault(); setActive(options.length - 1); }
      else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectOption(activeIndex, true); }
      else if (e.key === 'Escape') { e.preventDefault(); close(true); }
      else if (e.key === 'Tab') { close(false); }
    });
    options.forEach((opt, i) => {
      opt.addEventListener('mouseenter', () => setActive(i));
      opt.addEventListener('click', () => selectOption(i, true));
    });
    document.addEventListener('click', (e) => {
      if (!popover.hidden && !picker.contains(e.target)) close(false);
    });
  });

  // =========================================================================
  // 5. Combined Reserve Booking Form (root-relative direct checkout, zero popup-blocker dead-ends)
  // =========================================================================
  const paymentsConfigPath = '/payments/payments-config.json';
  const directCheckoutPath = '/direct/checkout.html';
  try {
    const urlRef = String(new URLSearchParams(location.search).get('ref') || new URLSearchParams(location.search).get('referral') || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32);
    if (urlRef && window.localStorage) window.localStorage.setItem('ovr_referral_code', urlRef);
  } catch (_) {}
  let paymentsConfigCache = null;
  let paymentsConfigPromise = null;
  const loadPaymentsConfig = () => {
    if (!paymentsConfigPromise) {
      paymentsConfigPromise = fetch(paymentsConfigPath, { cache: 'no-store' })
        .then(r => (r.ok ? r.json() : null))
        .then(cfg => { paymentsConfigCache = cfg; return cfg; })
        .catch(() => null);
    }
    return paymentsConfigPromise;
  };
  loadPaymentsConfig();

  const MAX_NIGHTS = 90;
  const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  const parseIsoDate = (str) => {
    if (typeof str !== 'string') return null;
    const m = ISO_DATE_RE.exec(str.trim());
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const d = new Date(Date.UTC(year, month - 1, day));
    if (
      Number.isNaN(d.getTime()) ||
      d.getUTCFullYear() !== year ||
      d.getUTCMonth() + 1 !== month ||
      d.getUTCDate() !== day
    ) {
      return null;
    }
    return { year, month, day, date: d, utcMs: d.getTime() };
  };
  const addDaysIso = (isoStr, days) => {
    const parsed = parseIsoDate(isoStr);
    if (!parsed) return '';
    const d = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + days));
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  };
  const diffNights = (inParsed, outParsed) => Math.round((outParsed.utcMs - inParsed.utcMs) / 86400000);

  document.querySelectorAll('form[data-book]').forEach((form, formIdx) => {
    form.noValidate = true;
    const inEl = form.querySelector('[name="arrival"]');
    const outEl = form.querySelector('[name="departure"]');
    const msg = form.querySelector('[data-book-msg]');
    if (msg) {
      const msgId = msg.id || msg.getAttribute?.('id') || (inEl?.id ? `${inEl.id}-msg` : `book-msg-${formIdx + 1}`);
      msg.id = msgId;
      msg.setAttribute?.('id', msgId);
    }

    const minIn = getAkronTodayIso();
    const minOut = addDaysIso(minIn, 1);
    if (inEl) inEl.min = minIn;
    if (outEl) outEl.min = minOut;

    const clearFieldError = (el) => {
      if (!el) return;
      el.removeAttribute?.('aria-invalid');
      if (msg?.id) {
        const existing = (el.getAttribute?.('aria-describedby') || '').trim();
        if (existing) {
          const remaining = existing.split(/\s+/).filter(token => token && token !== msg.id);
          if (remaining.length) el.setAttribute?.('aria-describedby', remaining.join(' '));
          else el.removeAttribute?.('aria-describedby');
        }
      }
    };

    const clearAllErrors = () => {
      clearFieldError(inEl);
      clearFieldError(outEl);
      if (msg) msg.textContent = '';
    };

    const showFieldError = (el, message) => {
      clearFieldError(inEl);
      clearFieldError(outEl);
      if (el) {
        el.setAttribute?.('aria-invalid', 'true');
        if (msg?.id) {
          const existing = (el.getAttribute?.('aria-describedby') || '').trim();
          const tokens = existing ? existing.split(/\s+/).filter(Boolean) : [];
          if (!tokens.includes(msg.id)) tokens.push(msg.id);
          el.setAttribute?.('aria-describedby', tokens.join(' '));
        }
        el.focus?.();
      }
      if (msg) msg.textContent = message;
    };

    const validateDates = () => {
      const todayIso = getAkronTodayIso();
      const arrival = (inEl?.value || '').trim();
      const departure = (outEl?.value || '').trim();
      if (!arrival && !departure) {
        return { ok: false, el: inEl, message: 'Please select both check-in and check-out dates.' };
      }
      if (!arrival) {
        return { ok: false, el: inEl, message: 'Please select a check-in date.' };
      }
      if (!departure) {
        return { ok: false, el: outEl, message: 'Please select a check-out date.' };
      }
      const parsedIn = parseIsoDate(arrival);
      if (!parsedIn) {
        return { ok: false, el: inEl, message: 'Please enter a valid check-in date.' };
      }
      const parsedOut = parseIsoDate(departure);
      if (!parsedOut) {
        return { ok: false, el: outEl, message: 'Please enter a valid check-out date.' };
      }
      if (arrival < todayIso) {
        return { ok: false, el: inEl, message: 'Check-in date cannot be in the past.' };
      }
      const nights = diffNights(parsedIn, parsedOut);
      if (nights < 1) {
        return { ok: false, el: outEl, message: 'Check-out must be after check-in.' };
      }
      if (nights > MAX_NIGHTS) {
        return { ok: false, el: outEl, message: `Stays over ${MAX_NIGHTS} nights require a direct request.` };
      }
      return { ok: true, arrival, departure, nights };
    };

    const handleFieldEdit = (editedEl) => {
      const result = validateDates();
      if (result.ok) {
        clearAllErrors();
        return;
      }
      const todayIso = getAkronTodayIso();
      const tomorrowIso = addDaysIso(todayIso, 1);
      if (editedEl === inEl && inEl?.getAttribute?.('aria-invalid') === 'true') {
        const val = (inEl.value || '').trim();
        if (parseIsoDate(val) && val >= todayIso) {
          clearFieldError(inEl);
          if (msg) msg.textContent = '';
        }
      } else if (editedEl === outEl && outEl?.getAttribute?.('aria-invalid') === 'true') {
        const outVal = (outEl.value || '').trim();
        const parsedOut = parseIsoDate(outVal);
        const inVal = (inEl?.value || '').trim();
        const parsedIn = parseIsoDate(inVal);
        const outValid = parsedOut && (
          parsedIn
            ? (diffNights(parsedIn, parsedOut) >= 1 && diffNights(parsedIn, parsedOut) <= MAX_NIGHTS)
            : outVal >= tomorrowIso
        );
        if (outValid) {
          clearFieldError(outEl);
          if (msg) msg.textContent = '';
        }
      }
    };

    const applyBookingQueryParams = () => {
      const qs = new URLSearchParams(location.search);
      const rawIn = (qs.get('checkin') || qs.get('arrival') || '').trim();
      const rawOut = (qs.get('checkout') || qs.get('departure') || '').trim();
      const rawGuests = (qs.get('guests') || qs.get('adults') || '').trim();
      const rawUnit = (qs.get('unit') || qs.get('stay') || qs.get('property') || '').trim().toLowerCase();

      if (rawUnit) {
        const unitMap = {
          '603326': '603326', 'unit-1-at-oilgate-at-oakdale': '603326', 'oakdale-1': '603326', 'unit-1': '603326',
          '603323': '603323', 'unit-2-at-oilgate-at-oakdale': '603323', 'oakdale-2': '603323', 'unit-2': '603323',
          '728474': '728474', 'oilgate-at-parkgate': '728474', 'parkgate': '728474',
        };
        const targetId = unitMap[rawUnit];
        if (targetId) {
          const picker = form.querySelector('[data-stay-picker]');
          const opt = picker?.querySelector(`[role="option"][data-id="${targetId}"]`);
          if (opt) {
            opt.click();
            const stayInput = form.querySelector('input[name="stay"]');
            if (stayInput) stayInput.value = targetId;
          }
        }
      }

      const guestsEl = form.querySelector('[name="guests"]');
      let guestsClampedNotice = '';
      if (guestsEl && /^\d+$/.test(rawGuests)) {
        const requestedGuests = Number(rawGuests);
        const clampedNum = Math.max(1, Math.min(6, requestedGuests));
        const clamped = String(clampedNum);
        if ([...guestsEl.options].some(o => o.value === clamped)) guestsEl.value = clamped;
        if (requestedGuests !== clampedNum) {
          guestsClampedNotice = `Guest count was adjusted from ${requestedGuests} to ${clampedNum} (homes accommodate 1–6 guests).`;
        }
      }

      const setQueryNotice = (dateMessage = '') => {
        if (!msg) return;
        if (dateMessage && guestsClampedNotice) {
          msg.textContent = `${dateMessage} ${guestsClampedNotice}`;
        } else if (dateMessage) {
          msg.textContent = dateMessage;
        } else if (guestsClampedNotice) {
          msg.textContent = guestsClampedNotice;
        }
      };

      if (!rawIn && !rawOut) {
        if (guestsClampedNotice) setQueryNotice();
        return;
      }

      const todayIso = getAkronTodayIso();
      const tomorrowIso = addDaysIso(todayIso, 1);

      if (rawIn) {
        const parsedIn = parseIsoDate(rawIn);
        if (!parsedIn) {
          if (inEl) inEl.value = '';
          if (outEl) {
            outEl.value = '';
            outEl.min = tomorrowIso;
          }
          setQueryNotice('The dates in this link are not valid. Please choose your check-in and check-out dates.');
          return;
        }
        if (rawIn < todayIso) {
          if (inEl) inEl.value = '';
          if (outEl) {
            outEl.value = '';
            outEl.min = tomorrowIso;
          }
          setQueryNotice('The check-in date in this link is in the past. Please choose your check-in and check-out dates.');
          return;
        }

        if (inEl) inEl.value = rawIn;
        const nextIso = addDaysIso(rawIn, 1);
        if (outEl) outEl.min = nextIso;

        if (!rawOut) {
          if (outEl) outEl.value = nextIso;
          setQueryNotice('Your stay dates are pre-filled — click Reserve to continue.');
          return;
        }

        const parsedOut = parseIsoDate(rawOut);
        if (!parsedOut) {
          if (outEl) outEl.value = '';
          setQueryNotice('The check-out date in this link is not valid. Please choose a valid check-out date.');
          return;
        }

        const nights = diffNights(parsedIn, parsedOut);
        if (nights < 1) {
          if (outEl) outEl.value = '';
          setQueryNotice('Check-out must be after check-in. Please choose a valid check-out date.');
          return;
        }
        if (nights > MAX_NIGHTS) {
          if (outEl) outEl.value = '';
          setQueryNotice(`Stays over ${MAX_NIGHTS} nights require a direct request. Please choose a check-out date within ${MAX_NIGHTS} nights of check-in.`);
          return;
        }

        if (outEl) outEl.value = rawOut;
        setQueryNotice('Your stay dates are pre-filled — click Reserve to continue.');
        return;
      }

      const parsedOutOnly = parseIsoDate(rawOut);
      if (!parsedOutOnly || rawOut < tomorrowIso) {
        if (outEl) outEl.value = '';
        setQueryNotice('The dates in this link are not valid. Please choose your check-in and check-out dates.');
      } else if (outEl) {
        outEl.value = rawOut;
        if (guestsClampedNotice) setQueryNotice();
      }
    };
    applyBookingQueryParams();

    inEl?.addEventListener('change', () => {
      const val = (inEl.value || '').trim();
      const parsedIn = parseIsoDate(val);
      if (parsedIn && outEl) {
        const nextIso = addDaysIso(val, 1);
        if (nextIso) {
          outEl.min = nextIso;
          const parsedOut = parseIsoDate((outEl.value || '').trim());
          if (!parsedOut || diffNights(parsedIn, parsedOut) < 1) outEl.value = nextIso;
        }
      } else if (!val && outEl) {
        outEl.min = addDaysIso(getAkronTodayIso(), 1);
      }
      handleFieldEdit(inEl);
    });
    inEl?.addEventListener('input', () => handleFieldEdit(inEl));
    outEl?.addEventListener('change', () => handleFieldEdit(outEl));
    outEl?.addEventListener('input', () => handleFieldEdit(outEl));

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const stay = form.querySelector('[name="stay"]')?.value || '603326';
      const guests = form.querySelector('[name="guests"]')?.value || '2';
      const check = validateDates();
      if (!check.ok) {
        showFieldError(check.el, check.message);
        return;
      }
      clearAllErrors();
      const { arrival, departure } = check;

      const forcePilot = new URLSearchParams(location.search).get('checkout') === 'pilot';
      if (forcePilot || paymentsConfigCache?.enabled !== false) {
        const checkoutUrl = new URL(directCheckoutPath, location.origin);
        checkoutUrl.searchParams.set('stay', stay);
        checkoutUrl.searchParams.set('arrival', arrival);
        checkoutUrl.searchParams.set('departure', departure);
        checkoutUrl.searchParams.set('guests', guests);
        try {
          const savedRef = String(new URLSearchParams(location.search).get('ref') || window.localStorage?.getItem('ovr_referral_code') || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32);
          if (savedRef) checkoutUrl.searchParams.set('ref', savedRef);
        } catch (_) {}
        location.assign(checkoutUrl.toString());
        return;
      }

      const url = new URL(`https://checkout.lodgify.com/en/ogr/${encodeURIComponent(stay)}/reservation`);
      url.searchParams.set('currency', 'USD');
      url.searchParams.set('arrival', arrival);
      url.searchParams.set('departure', departure);
      url.searchParams.set('adults', guests);
      location.assign(url.toString());
    });
  });

  // =========================================================================
  // 6. Live 7-Night Average Price Hydration (Carry-forward verified quotes, never blank)
  // =========================================================================
  const priceRoot = document.querySelector('[data-prices-url]');
  if (priceRoot) {
    const pricesUrl = priceRoot.getAttribute('data-prices-url');
    const fmt = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? `$${Math.round(v)}` : null);

    fetch(pricesUrl, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error('prices unavailable'))))
      .then(data => {
        priceRoot.querySelectorAll('[data-price-val]').forEach(el => {
          const propId = el.getAttribute('data-prop');
          const ch = el.getAttribute('data-channel');
          const rawVal = propId === 'all'
            ? data.averages?.[ch]?.averageNightly
            : propId
              ? data.properties?.[propId]?.channels?.[ch]?.averageNightly
              : null;
          const formatted = fmt(rawVal);
          if (formatted) el.textContent = formatted;
        });
      })
      .catch(() => {
        // Keep baked verified prices visible if fetch fails
      });
  }
})();
