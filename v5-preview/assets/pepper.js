import {
  answer,
  detectIntentWithHistory,
  detectPropertyMention,
  INTENTS,
  safeReply,
  sanitizeHistory,
  stateFor,
} from './pepper-core.js?v=20261209e';

const HISTORY_KEY = 'ovr-pepper-history-v5';
const SESSION_KEY = 'ovr-pepper-session-v5';

const root = document.querySelector('[data-concierge]');
if (root) {
  try {
    const knowledgeResp = await fetch(new URL('./pepper-knowledge.json', import.meta.url));
    if (!knowledgeResp.ok) throw new Error('knowledge unavailable');
    const knowledge = await knowledgeResp.json();

    const mediaBase = new URL('../media/', import.meta.url).href;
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
            <div class="pepper-top-bar">
              <label class="pepper-unit-select">
                <span>Home:</span>
                <select id="pepper-property" name="property"></select>
              </label>
            </div>
            <details class="pepper-chips-box">
              <summary>Quick questions</summary>
              <div class="pepper-taps" aria-label="Quick questions"></div>
            </details>
            <div class="pepper-thread" role="log" aria-live="polite" aria-label="Conversation history"></div>
            <form class="pepper-form">
              <label class="sr" for="pepper-message">Ask Pepper a question</label>
              <div class="pepper-send">
                <input id="pepper-message" maxlength="1000" autocomplete="off" placeholder="Say hi or ask about units, beds, parking, nearby spots...">
                <button type="button" class="pepper-mic" aria-label="Speak your question" aria-pressed="false" title="Speak your question" hidden><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.93V21h2v-3.07A7 7 0 0 0 19 11h-2Z"/></svg></button>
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
    const select = root.querySelector('#pepper-property');
    const thread = root.querySelector('.pepper-thread');
    const input = root.querySelector('#pepper-message');
    const stage = root.querySelector('.pepper-stage');
    const stateLabel = root.querySelector('.pepper-state-label');
    const stillImg = root.querySelector('.pepper-still');
    const videoEl = root.querySelector('.pepper-video');
    const taps = root.querySelector('.pepper-taps');
    const form = root.querySelector('.pepper-form');

    // Interactive 3D tilt + parallax specular highlight on hover
    if (fab && !reducedMotion) {
      fab.addEventListener('pointermove', (e) => {
        const rect = fab.getBoundingClientRect();
        const nx = Math.max(-1, Math.min(1, ((e.clientX - rect.left) / rect.width) * 2 - 1));
        const ny = Math.max(-1, Math.min(1, ((e.clientY - rect.top) / rect.height) * 2 - 1));
        fab.classList.add('is-tilting');
        fab.style.setProperty('--rx', `${(-ny * 16).toFixed(2)}deg`);
        fab.style.setProperty('--ry', `${(nx * 16).toFixed(2)}deg`);
        fab.style.setProperty('--tx', `${(nx * 4.5).toFixed(2)}px`);
        fab.style.setProperty('--ty', `${(ny * 4.5).toFixed(2)}px`);
        fab.style.setProperty('--px', `${((nx + 1) * 50).toFixed(1)}%`);
        fab.style.setProperty('--py', `${((ny + 1) * 50).toFixed(1)}%`);
      });
      fab.addEventListener('pointerleave', () => {
        fab.classList.remove('is-tilting');
        fab.style.setProperty('--rx', '0deg');
        fab.style.setProperty('--ry', '0deg');
        fab.style.setProperty('--tx', '0px');
        fab.style.setProperty('--ty', '0px');
        fab.style.setProperty('--px', '50%');
        fab.style.setProperty('--py', '35%');
      });
    }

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

    // Populate properties
    const propEntries = Object.entries(knowledge.properties || {});
    propEntries.forEach(([id, info]) => {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = info.name;
      select.appendChild(opt);
    });
    const pageProp = root.getAttribute('data-property');
    if (pageProp && knowledge.properties?.[pageProp]) {
      select.value = pageProp;
    }

    // Populate quick question taps
    const quickQuestions = [
      ['Units', 'Tell me about your three Akron homes'],
      ['Check-in', 'When do I get my door code and check in?'],
      ['Cleaning fees', 'Are there any cleaning fees?'],
      ['Parking', 'Where do we park?'],
      ['Nearby spots', 'What is nearby in Akron?'],
      ['Pets', 'Are pets allowed?'],
    ];
    quickQuestions.forEach(([label, prompt]) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.addEventListener('click', () => handleUserText(prompt));
      taps.appendChild(btn);
    });

    // Pepper's six states. Each has its own clip when one exists in media/ (pepper-<state>.mp4);
    // until then it borrows the closest existing clip and gets its own label, color and motion.
    const STATE_UI = {
      idle: { label: 'Ready', clip: 'idle' },
      researching: { label: 'Looking that up...', clip: 'thinking' },
      working: { label: 'Answering', clip: 'talking' },
      building: { label: 'Putting it together', clip: 'talking' },
      waiting: { label: 'Needs the host', clip: 'thinking' },
      stuck: { label: 'Not sure, ask the host', clip: 'thinking' },
    };
    // A dedicated clip is used as soon as its state is listed in pepper-knowledge.json "avatarClips"
    // and the file media/pepper-<state>.mp4 is uploaded.
    const ownClips = new Set(Array.isArray(knowledge.avatarClips) ? knowledge.avatarClips : []);
    let currentState = 'idle';
    const setAvatarState = (state) => {
      if (!stage) return;
      const ui = STATE_UI[state] || STATE_UI.idle;
      currentState = state;
      stage.setAttribute('data-state', state);
      if (stateLabel) stateLabel.textContent = ui.label;
      const clip = ownClips.has(state) ? state : ui.clip;
      if (stillImg) stillImg.src = `${mediaBase}pepper-${ui.clip}.webp`;
      if (videoEl && !reducedMotion) {
        // Idle loops; every answer clip plays once, all the way through (about 15 s), then returns to idle.
        videoEl.loop = state === 'idle' || state === 'researching';
        const nextSrc = `${mediaBase}pepper-${clip}.mp4`;
        if (videoEl.getAttribute('data-src') !== nextSrc) {
          videoEl.setAttribute('data-src', nextSrc);
          videoEl.poster = `${mediaBase}pepper-${ui.clip}.webp`;
          videoEl.src = nextSrc;
          videoEl.load();
        } else if (!videoEl.loop) {
          videoEl.currentTime = 0;
        }
        videoEl.play().catch(() => {});
      }
    };
    if (videoEl) {
      videoEl.addEventListener('ended', () => {
        if (currentState !== 'idle' && currentState !== 'researching') setAvatarState('idle');
      });
    }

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
      // The floating head steps aside while Pepper is on screen; it comes back when the chat closes.
      root.classList.toggle('is-open', open);
      if (open) {
        if (currentState === 'idle') setAvatarState('idle');
        renderThread();
        warmSemantic();
        setTimeout(() => input?.focus(), 40);
      } else {
        setTimeout(() => fab.focus({ preventScroll: true }), 40);
      }
    };

    fab.addEventListener('click', () => setOpen(drawer.hidden));
    closeBtn.addEventListener('click', () => setOpen(false));
    clearBtn.addEventListener('click', () => {
      history = [{
        role: 'assistant',
        text: "Chat cleared! I'm Pepper — ask me anything about our three private 3-bedroom Akron homes.",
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

    // Third layer: meaning-based matching with a small open-source embedding model
    // (all-MiniLM-L6-v2 via transformers.js) that runs entirely in the guest's browser.
    // It compares the question with the public example questions in pepper-knowledge.json,
    // so "can I bring my iguana" or "how do I get inside" land on the right topic. No server,
    // no API cost, and it only ever sees the guest's question and public examples.
    const EMBED_LIB = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
    const EMBED_MODEL = 'Xenova/all-MiniLM-L6-v2';
    const SEMANTIC_MIN = 0.55;
    let semanticPromise = null;
    const loadSemantic = () => {
      if (!semanticPromise) {
        semanticPromise = (async () => {
          const { pipeline } = await import(EMBED_LIB);
          const embed = await pipeline('feature-extraction', EMBED_MODEL, { dtype: 'q8' });
          const bank = [];
          for (const [topic, list] of Object.entries(knowledge.examples || {})) {
            if (INTENTS.includes(topic)) list.forEach(q => bank.push({ topic, q }));
          }
          const out = await embed(bank.map(b => b.q), { pooling: 'mean', normalize: true });
          const dim = out.dims[1];
          bank.forEach((b, i) => { b.v = out.data.slice(i * dim, (i + 1) * dim); });
          return { embed, bank };
        })();
        semanticPromise.catch(() => { semanticPromise = null; });
      }
      return semanticPromise;
    };
    const warmSemantic = () => {
      if (navigator.connection?.saveData) return;
      const go = () => loadSemantic().catch(() => {});
      (window.requestIdleCallback || ((f) => setTimeout(f, 1200)))(go);
    };
    const semanticIntent = async (text) => {
      try {
        const work = loadSemantic().then(async ({ embed, bank }) => {
          const qv = (await embed(text, { pooling: 'mean', normalize: true })).data;
          let best = null;
          for (const b of bank) {
            let dot = 0;
            for (let i = 0; i < qv.length; i++) dot += qv[i] * b.v[i];
            if (!best || dot > best.score) best = { topic: b.topic, score: dot };
          }
          return best && best.score >= SEMANTIC_MIN ? best.topic : null;
        });
        // Never keep a guest waiting long: give up after 8 s and answer honestly.
        return await Promise.race([work, new Promise(r => setTimeout(() => r(null), 8000))]);
      } catch {
        return null;
      }
    };

    const handleUserText = async (rawText) => {
      const text = String(rawText || '').trim();
      if (!text) return;
      const mentioned = detectPropertyMention(text);
      if (mentioned && knowledge.properties?.[mentioned]) {
        select.value = mentioned;
      }
      const propId = select.value || '603326';
      history.push({ role: 'user', text });
      saveHistory(history);
      renderThread();

      setAvatarState('researching');
      const started = performance.now();

      const cleaned = sanitizeHistory(history.slice(0, -1));
      let intent = detectIntentWithHistory(text, cleaned, knowledge.examples);
      if (intent === 'unknown') intent = (await semanticIntent(text)) || 'unknown';
      const reply = safeReply(answer(knowledge, propId, intent));

      const minThink = reducedMotion ? 20 : 650;
      const waited = performance.now() - started;
      if (waited < minThink) await new Promise(r => setTimeout(r, minThink - waited));
      history.push({ role: 'assistant', text: reply, intent });
      saveHistory(history);
      renderThread();
      setAvatarState(stateFor(intent));
      if (reducedMotion) setTimeout(() => setAvatarState('idle'), 4000);
    };

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const val = input.value;
      input.value = '';
      handleUserText(val);
    });

    // Dictation: free, open-source OpenAI Whisper running entirely in the guest's browser
    // (transformers.js, WebGPU when available, otherwise WASM). Audio never leaves the device.
    // Falls back to the browser's built-in speech recognition if Whisper can't run.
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
      mic.classList.toggle('is-listening', state === 'listening');
      mic.classList.toggle('is-busy', state === 'busy');
      mic.setAttribute('aria-pressed', state === 'listening' ? 'true' : 'false');
      mic.setAttribute('aria-label', state === 'listening' ? 'Stop and send' : 'Speak your question');
      input.placeholder = state === 'listening' ? 'Listening... tap the mic again when done'
        : state === 'busy' ? 'Transcribing...' : PLACEHOLDER;
    };
    const sendSpoken = (text) => {
      const t = String(text || '').replace(/\s+/g, ' ').trim();
      if (t && !/^\[.*\]$|^\(.*\)$/.test(t)) handleUserText(t);
    };

    // Fallback: browser speech recognition (Chrome, Edge, Safari).
    let nativeRec = null;
    const nativeDictate = () => {
      if (nativeRec) { nativeRec.stop(); return; }
      nativeRec = new NativeRecognition();
      nativeRec.lang = 'en-US';
      nativeRec.interimResults = true;
      let finalText = '';
      nativeRec.onresult = (e) => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const t = e.results[i][0].transcript;
          if (e.results[i].isFinal) finalText += t; else interim += t;
        }
        input.value = (finalText + interim).trim();
      };
      nativeRec.onerror = () => { nativeRec = null; setMic('idle'); };
      nativeRec.onend = () => { nativeRec = null; setMic('idle'); input.value = ''; sendSpoken(finalText); };
      setMic('listening');
      input.value = '';
      try { nativeRec.start(); } catch { nativeRec = null; setMic('idle'); }
    };

    // Whisper path: record, auto-stop after a pause (or 30 s), transcribe locally.
    let recording = null;
    const stopRecording = () => { if (recording && recording.recorder.state !== 'inactive') recording.recorder.stop(); };
    const whisperDictate = async () => {
      if (recording) { stopRecording(); return; }
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      } catch {
        if (NativeRecognition) nativeDictate();
        else addNote('Microphone access was blocked. Allow the mic in your browser to use dictation.');
        return;
      }
      loadWhisper(); // start the one-time model download while the guest talks
      const recorder = new MediaRecorder(stream);
      const chunks = [];
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const meterCtx = new Ctx();
      const analyser = meterCtx.createAnalyser();
      analyser.fftSize = 1024;
      meterCtx.createMediaStreamSource(stream).connect(analyser);
      const buf = new Uint8Array(analyser.fftSize);
      let heard = false, quietSince = performance.now();
      const started = performance.now();
      recording = { recorder };
      const meter = setInterval(() => {
        analyser.getByteTimeDomainData(buf);
        let peak = 0;
        for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
        const now = performance.now();
        if (peak > 10) { heard = true; quietSince = now; }
        if ((heard && now - quietSince > 1600) || now - started > 30000) stopRecording();
      }, 100);
      recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      recorder.onstop = async () => {
        clearInterval(meter);
        stream.getTracks().forEach(t => t.stop());
        meterCtx.close().catch(() => {});
        recording = null;
        if (!heard || !chunks.length) { setMic('idle'); return; }
        setMic('busy');
        try {
          const decodeCtx = new Ctx({ sampleRate: 16000 });
          const audioBuf = await decodeCtx.decodeAudioData(await new Blob(chunks, { type: recorder.mimeType }).arrayBuffer());
          decodeCtx.close().catch(() => {});
          const audio = audioBuf.getChannelData(0);
          if (!whisperPromise) loadWhisper();
          let slow = setTimeout(() => { input.placeholder = 'Loading free speech model (first time only)...'; }, 1500);
          const asr = await loadWhisper();
          clearTimeout(slow);
          input.placeholder = 'Transcribing...';
          const out = await asr(audio);
          setMic('idle');
          sendSpoken(out?.text);
        } catch {
          setMic('idle');
          addNote(NativeRecognition ? 'Dictation hit a snag. Tap the mic to try again.' : 'Dictation isn’t available in this browser. Please type your question.');
          if (NativeRecognition) useWhisper = false;
        }
      };
      recorder.start();
      setMic('listening');
    };

    const addNote = (text) => {
      history.push({ role: 'assistant', text, intent: 'contact' });
      saveHistory(history);
      renderThread();
    };
    let useWhisper = canRecord;
    if (mic && (canRecord || NativeRecognition)) {
      mic.hidden = false;
      mic.addEventListener('click', () => (useWhisper ? whisperDictate() : nativeDictate()));
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !drawer.hidden) setOpen(false);
    });
  } catch (err) {
    console.warn('Pepper concierge could not initialize:', err);
  }
}
