/* Hellcat Drive — phone controller page (phone.html).
   Touch steering pad + pedals + buttons; sends input over the relay WebSocket
   to the TV, and shows the game's speed / gear telemetry. */
(function () {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const st = { s: 0, th: 0, br: 0, hb: 0 };   // steer, throttle, brake, handbrake
  let ws = null, tv = false, lastJSON = '', lastSend = 0;

  // Steering wheel + gyroscope state (relative drag so grabbing off-center never flips direction)
  const WHEEL_MAX_DEG = 100;   // keeps the red marker on the top half so it never looks upside-down
  const GYRO_MAX_DEG = 28;     // degrees of tilt for full lock
  const GYRO_DZ_DEG = 2.0;     // deadzone around center
  const TOUCH_DZ = 0.06;       // original 6% deadzone
  const TOUCH_EXPO = 1.0;      // original linear response
  const GYRO_EXPO = 1.0;       // linear tilt response
  const HELD_ACTS = new Set(); // active [data-hold] buttons (other than hb)
  let touchActive = false, touchTgt = 0;
  let gyroOn = false, gyroListening = false, gyroSeen = false, gyroSrc = 'none', gyroLast = 0;
  let gyroZero = null, gyroRaw = 0, gyroFilt = 0, gyroTgt = 0;
  let smoothSteer = 0, lastRaf = performance.now();

  function applyCurve(n, dz, expo) {
    const a = Math.abs(n);
    if (a < dz) return 0;
    const lin = clamp((a - dz) / (1 - dz), 0, 1);
    return Math.sign(n) * Math.pow(lin, expo);
  }

  // ---------------------------------------------------------------- link
  function wsCandidates() {
    const list = [];
    const params = new URLSearchParams(location.search);
    const q = params.get('ws');
    const room = params.get('room') || 'default';
    if (q) list.push(q);
    list.push(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?room=${encodeURIComponent(room)}`);
    list.push(`ws://${location.hostname}:8124/ws`);
    return list;
  }

  function send(o) {
    if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(o)); } catch (e) { /* gone */ } }
  }

  function sendInput(force) {
    const msg = { t: 'i', s: +st.s.toFixed(3), th: st.th, br: st.br, hb: st.hb };
    const j = JSON.stringify(msg);
    const now = performance.now();
    if (force || (j !== lastJSON && now - lastSend >= 8) || now - lastSend > 300) {
      lastJSON = j; lastSend = now;
      send(msg);
    }
  }

  function connect(i) {
    const urls = wsCandidates();
    if (i >= urls.length) { setTimeout(() => connect(0), 2500); return; }
    let w;
    try { w = new WebSocket(urls[i]); } catch (e) { connect(i + 1); return; }
    ws = w;
    const fail = () => {
      if (ws !== w) return;
      tv = false; setStatus();
      setTimeout(() => connect(i + 1 < urls.length ? i + 1 : 0), 1800);
    };
    w.onopen = () => {
      if (ws !== w) return;
      send({ t: 'hello', role: 'phone' });
      setStatus();
      sendInput(true);
    };
    w.onerror = fail;
    w.onclose = fail;
    w.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.t === 'g') {
        $('#speed').innerHTML = `${m.sp}<i>mph</i>`;
        $('#gear').textContent = m.g;
      } else if (m.t === 'info' || m.t === 'peers') {
        tv = (m.tvs || 0) > 0;
        setStatus();
      }
    };
  }

  function setStatus() {
    const dot = $('#dot'), sub = $('#sub');
    const open = ws && ws.readyState === 1;
    dot.className = open && tv ? 'ok' : '';
    sub.textContent = !open ? 'connecting…'
      : tv ? 'controller ready — drive!'
      : 'open the game on the TV';
  }

  // ---------------------------------------------------------------- controls
  function vibrate(ms) { try { navigator.vibrate && navigator.vibrate(ms || 12); } catch (e) { /* nope */ } }

  function bindTap(el, action) {
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault(); vibrate();
      el.classList.add('on');
      send({ t: 'a', k: action });
    });
    const up = () => el.classList.remove('on');
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('pointerleave', up);
  }

  function bindHold(el, down, up) {
    let id = null;
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault(); vibrate();
      if (id !== null) return;
      id = e.pointerId;
      try { el.setPointerCapture(id); } catch (err) { /* old browser */ }
      el.classList.add('on');
      down();
    });
    const release = (e) => {
      if (id !== null && e.pointerId !== id) return;
      id = null;
      el.classList.remove('on');
      up();
    };
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
  }

  document.querySelectorAll('[data-act]').forEach((el) => bindTap(el, el.dataset.act));
  document.querySelectorAll('[data-hold]').forEach((el) => {
    const k = el.dataset.hold;
    if (k === 'hb') bindHold(el, () => { st.hb = 1; sendInput(true); }, () => { st.hb = 0; sendInput(true); });
    else bindHold(el,
      () => { HELD_ACTS.add(k); send({ t: 'a', k, d: true }); },
      () => { HELD_ACTS.delete(k); send({ t: 'a', k, d: false }); });
  });

  bindHold($('#gas'), () => { st.th = 1; sendInput(true); }, () => { st.th = 0; sendInput(true); });
  bindHold($('#brake'), () => { st.br = 1; sendInput(true); }, () => { st.br = 0; sendInput(true); });

  // ---------------------------------------------------------------- gyroscope
  function orientAngle() {
    if (screen.orientation && typeof screen.orientation.angle === 'number') return screen.orientation.angle;
    return typeof window.orientation === 'number' ? window.orientation : 0;
  }

  function feedTilt(raw, src) {
    if (raw === null || !Number.isFinite(raw)) return;
    gyroSeen = true;
    gyroSrc = src;
    gyroLast = performance.now();
    gyroRaw = raw;
    if (gyroZero === null) { gyroZero = raw; gyroFilt = raw; }
    // fast adaptive low-pass filter: crisp, immediate turn-in with light tremor smoothing
    const alpha = Math.abs(raw - gyroFilt) > 2.0 ? 0.78 : 0.6;
    gyroFilt += (raw - gyroFilt) * alpha;
    const delta = clamp(gyroFilt - gyroZero, -GYRO_MAX_DEG, GYRO_MAX_DEG);
    gyroTgt = applyCurve(delta / GYRO_MAX_DEG, GYRO_DZ_DEG / GYRO_MAX_DEG, GYRO_EXPO);
  }

  function onDeviceOrientation(e, src) {
    if (!gyroOn) return;
    const ang = ((orientAngle() % 360) + 360) % 360;
    let raw = null;
    if (ang === 90 && typeof e.beta === 'number') raw = e.beta;
    else if (ang === 270 && typeof e.beta === 'number') raw = -e.beta;
    else if (typeof e.gamma === 'number') raw = e.gamma;
    feedTilt(raw, src || 'orient');
  }

  // Fallback for Android devices without gyroscope / missing deviceorientation events
  function onDeviceMotion(e) {
    if (!gyroOn) return;
    if (gyroSrc !== 'motion' && gyroSrc !== 'none' && (performance.now() - gyroLast) < 400) return;
    const a = e.accelerationIncludingGravity;
    if (!a || typeof a.x !== 'number' || typeof a.y !== 'number') return;
    const ang = ((orientAngle() % 360) + 360) % 360;
    const deg = ang === 90 ? Math.atan2(a.y, a.x) * (180 / Math.PI)
      : ang === 270 ? -Math.atan2(a.y, -a.x) * (180 / Math.PI)
      : Math.atan2(-a.x, a.y) * (180 / Math.PI);
    feedTilt(deg, 'motion');
  }

  function setGyroUI() {
    const btn = $('#gyroBtn'), cal = $('#calBtn'), lbl = $('#steerLbl'), gs = $('#gstat');
    if (btn) {
      btn.classList.toggle('on', gyroOn);
      btn.textContent = gyroOn ? 'TILT ON' : 'TILT OFF';
    }
    if (cal) cal.classList.toggle('show', gyroOn);
    if (gs) gs.classList.toggle('show', gyroOn);
    if (lbl) lbl.textContent = gyroOn ? 'TILT STEER (GRAB WHEEL TO OVERRIDE)' : 'STEERING WHEEL';
  }

  async function toggleGyro() {
    if (gyroOn) {
      gyroOn = false;
      gyroTgt = 0;
      setGyroUI();
      toast('Touch steering enabled');
      return;
    }
    if (!window.isSecureContext) {
      toast('Tilt steering requires HTTPS — use the HTTPS phone link or steering wheel');
      return;
    }
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      try {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res !== 'granted') {
          toast('Motion permission denied — allow it in browser settings');
          return;
        }
      } catch (err) {
        toast('Motion permission failed (iOS requires HTTPS)');
        return;
      }
    }
    if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
      try { await DeviceMotionEvent.requestPermission(); } catch (err) { /* orient may still work */ }
    }
    if (!gyroListening) {
      window.addEventListener('deviceorientation', (e) => onDeviceOrientation(e, 'orient'), true);
      window.addEventListener('deviceorientationabsolute', (e) => onDeviceOrientation(e, 'abs'), true);
      window.addEventListener('devicemotion', onDeviceMotion, true);
      gyroListening = true;
    }
    gyroOn = true;
    gyroSeen = false;
    gyroSrc = 'none';
    gyroLast = 0;
    gyroZero = null;
    gyroTgt = 0;
    setGyroUI();
    toast('Tilt steering ON — hold comfortable angle & tap ZERO anytime');
    setTimeout(() => {
      if (gyroOn && !gyroSeen) toast('No tilt data yet — check phone sensors/browser permissions');
    }, 1800);
  }

  const gyroBtn = $('#gyroBtn'), calBtn = $('#calBtn');
  if (gyroBtn) gyroBtn.addEventListener('click', toggleGyro);
  if (calBtn) calBtn.addEventListener('click', () => {
    gyroZero = gyroRaw;
    gyroFilt = gyroRaw;
    gyroTgt = 0;
    vibrate(15);
    toast('Tilt center calibrated');
  });

  // Relative steering drag: starts from 0° wherever your finger lands (no sudden snap/flip to opposite side!)
  (function steerWheel() {
    const pad = $('#steer');
    let id = null, startX = 0;
    const apply = (clientX) => {
      const r = pad.getBoundingClientRect();
      const raw = clamp((clientX - startX) / (r.width * 0.36), -1, 1);
      touchTgt = applyCurve(raw, TOUCH_DZ, TOUCH_EXPO);
    };
    pad.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (id !== null) return;
      id = e.pointerId;
      startX = e.clientX;
      touchActive = true;
      touchTgt = 0;
      try { pad.setPointerCapture(id); } catch (err) { /* old browser */ }
      pad.classList.add('active');
    });
    pad.addEventListener('pointermove', (e) => { if (e.pointerId === id) apply(e.clientX); });
    const release = (e) => {
      if (id !== null && e.pointerId !== id) return;
      id = null;
      touchActive = false;
      touchTgt = 0;
      pad.classList.remove('active');
    };
    pad.addEventListener('pointerup', release);
    pad.addEventListener('pointercancel', release);
  })();

  // smooth 60fps steering interpolation loop (single clean filter — no double lag)
  const wheelEl = $('#wheel'), degEl = $('#deg'), gstatEl = $('#gstat');
  let statT = 0;
  function steerTick(now) {
    requestAnimationFrame(steerTick);
    const dt = clamp((now - lastRaf) / 1000, 0.001, 0.05);
    lastRaf = now;
    const tgt = touchActive ? touchTgt : (gyroOn ? gyroTgt : 0);
    // Zero lag on touch drag; crisp responsive follow on gyro and center return
    if (touchActive) smoothSteer = tgt;
    else smoothSteer += (tgt - smoothSteer) * (1 - Math.exp(-(gyroOn ? 40 : 26) * dt));
    if (Math.abs(smoothSteer) < 0.003 && tgt === 0) smoothSteer = 0;
    const prev = st.s;
    st.s = smoothSteer;
    const deg = smoothSteer * WHEEL_MAX_DEG;
    if (wheelEl) wheelEl.style.transform = `rotate(${deg.toFixed(1)}deg)`;
    if (degEl) degEl.textContent = `${Math.round(deg)}°`;
    if (gyroOn && gstatEl && now - statT > 120) {
      statT = now;
      gstatEl.textContent = `HTTPS:${window.isSecureContext ? 'Y' : 'N'} src:${gyroSrc} ang:${orientAngle()}° raw:${gyroRaw.toFixed(1)}° s:${Math.round(smoothSteer * 100)}%`;
    }
    if (Math.abs(st.s - prev) > 0.001 || (st.s === 0 && prev !== 0)) sendInput(st.s === 0 && prev !== 0);
  }
  requestAnimationFrame(steerTick);

  // ---------------------------------------------------------------- housekeeping
  function releaseAll() {
    st.s = 0; st.th = 0; st.br = 0; st.hb = 0;
    touchActive = false; touchTgt = 0; gyroTgt = 0; smoothSteer = 0;
    if (wheelEl) wheelEl.style.transform = 'rotate(0deg)';
    if (degEl) degEl.textContent = '0°';
    $('#gas').classList.remove('on');
    $('#brake').classList.remove('on');
    document.querySelectorAll('.grid button.on').forEach((b) => b.classList.remove('on'));
    for (const k of HELD_ACTS) send({ t: 'a', k, d: false });
    HELD_ACTS.clear();
    sendInput(true);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) releaseAll(); });
  window.addEventListener('pagehide', releaseAll);
  window.addEventListener('blur', releaseAll);
  document.addEventListener('contextmenu', (e) => e.preventDefault());
  document.addEventListener('touchstart', (e) => { if (e.target.closest('#steer,.pedal,.grid')) e.preventDefault(); }, { passive: false });

  // heartbeat — the TV releases the pedals if these stop arriving
  setInterval(() => sendInput(true), 300);

  // keep the screen awake while driving (needs a user gesture on iOS)
  document.addEventListener('pointerdown', function wake() {
    document.removeEventListener('pointerdown', wake);
    try { navigator.wakeLock && navigator.wakeLock.request('screen').catch(() => {}); } catch (e) { /* nope */ }
  });

  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(t._h);
    t._h = setTimeout(() => t.classList.remove('show'), 2600);
  }

  connect(0);
  setStatus();

  // test hooks (used by the automated screenshot / input tests)
  window.__ph = {
    act: (k) => send({ t: 'a', k }),
    hold: (k, d) => send({ t: 'a', k, d }),
    steer: (v) => { st.s = v; sendInput(true); },
    set: (k, v) => { st[k] = v; sendInput(true); },
    state: () => Object.assign({}, st, { tv, open: !!(ws && ws.readyState === 1) }),
    toast,
  };
})();
