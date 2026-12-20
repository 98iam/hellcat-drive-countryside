/* Hellcat Drive — TV link: scan the QR with your phone and drive with it.
   Adds a "Phone control" button + overlay (QR / URL / status) and feeds the
   phone's touch input into the game's own Input class, so a phone behaves
   exactly like the keyboard: same steering ramp, same speed-sensitive lock,
   same throttle/brake pedal ramp, same action edges (shift, camera, reset…).
   Pairs with relay.py (HTTP + WebSocket). */
(function () {
  'use strict';

  const DEFAULT_WS_PORT = 8124;
  const CLOUD_ORIGIN = 'https://hellcat-relay.rubina-kitchen-98iam.workers.dev';
  const CLOUD_WS = 'wss://hellcat-relay.rubina-kitchen-98iam.workers.dev/ws';
  const ROOM_CODE = (() => {
    try {
      const saved = sessionStorage.getItem('hc_phone_room');
      if (saved) return saved;
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let code = '';
      for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
      sessionStorage.setItem('hc_phone_room', code);
      return code;
    } catch (e) { return 'TV01'; }
  })();
  const STALE_MS = 1500;             // phone silent this long -> release everything
  const L = {
    on: false, ws: null, connected: false, phone: false, lastMsg: 0,
    steer: 0, thr: false, brk: false, hb: false,
    queue: [], hold: new Set(), info: null, curSteer: 0, status: 'starting',
    cloud: false, room: ROOM_CODE,
  };

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  // ---------------------------------------------------------------- input patch
  // fraction of full lock that demands aLat m/s^2 at speed v (bicycle model) —
  // same math as input.js physSteerLimit(), so the phone steers like the keyboard
  function physLimit(v, kb) {
    v = Math.abs(v);
    if (v < 1) return 1;
    if (kb) return clamp((Math.atan(kb.wb * kb.aLat / (v * v)) + 0.02 * Math.min(1, Math.max(0, (kb.aLat - 3) / 7)) * kb.wb / 2.946) / kb.maxSteer, 0, 1);
    return clamp((Math.atan(2.946 * 10 / (v * v)) + 0.02) / 0.545, 0, 1);
  }

  function install() {
    const proto = window.HCInput.Input.prototype;
    const KEYMAP = window.HCInput.KEYMAP;
    const origPoll = proto.poll;
    proto.poll = function (dt, speed, yaw) {
      const fresh = L.on && (performance.now() - L.lastMsg < STALE_MS);
      const added = [];
      const holdCode = (code) => { if (!this.keys.has(code)) { this.keys.add(code); added.push(code); } };
      if (fresh) {
        // pedals / handbrake / held actions ride the keyboard path for one poll:
        // the game then applies its own ramping, edges and arcade logic untouched
        if (L.thr) holdCode('ArrowUp');
        if (L.brk) holdCode('ArrowDown');
        if (L.hb) holdCode('Space');
        for (const a of L.hold) for (const c of (KEYMAP[a] || [])) holdCode(c);
        const q = L.queue; L.queue = [];
        for (const a of q) for (const c of (KEYMAP[a] || [])) holdCode(c);
        this.source = 'keyboard';
      }
      let st;
      try {
        st = origPoll.call(this, dt, speed, yaw);
      } finally {
        for (const c of added) this.keys.delete(c);
      }
      if (fresh) {
        // Use a dedicated steering state (L.curSteer) instead of this.kbSteer:
        // origPoll decays this.kbSteer toward 0 at 3.2/s whenever ArrowLeft/ArrowRight
        // aren't held, which was cancelling out the phone's steering every frame.
        const tgt = clamp(L.steer, -1, 1);
        // Original keyboard-style steering ramp + physLimit (using L.curSteer so origPoll doesn't decay it to 0)
        const stg = this.settings;
        const spdN = Math.min(1, Math.abs(speed) / 45);
        const rate = stg.kbSteerSpeed * (1 - 0.55 * spdN);
        if (tgt !== 0) {
          const r = Math.sign(tgt) !== Math.sign(L.curSteer) && L.curSteer !== 0 ? rate * 2.2 : rate;
          L.curSteer = clamp(L.curSteer + Math.sign(tgt - L.curSteer) * Math.min(Math.abs(tgt - L.curSteer), r * dt), -1, 1);
        } else {
          const r = 3.2 * dt;
          L.curSteer = Math.abs(L.curSteer) < r ? 0 : L.curSteer - Math.sign(L.curSteer) * r;
        }
        let ks = L.curSteer;
        if (!this.rawSteer) ks *= physLimit(speed, this.kbGeom);
        else if (this.rawKb) {
          const k = this.rawKb;
          const f = (a) => Math.min(1, Math.atan(k.wb * a / Math.max(0.25, speed * speed)) / k.maxSteer);
          ks *= f(k.a) / f(k.A);
        }
        if (stg.kbCountersteer && yaw !== undefined && tgt === 0) ks = clamp(ks + yaw * 0.5, -1, 1);
        this.state.steer = clamp(ks, -1, 1);
        this.raw.steer = this.state.steer;
      } else if (L.on && !fresh) {
        L.curSteer = 0;
      }
      return st;
    };
    L.on = true;
  }

  // ---------------------------------------------------------------- overlay UI
  let els = {};
  function buildUI() {
    const style = document.createElement('style');
    style.textContent = `
      #hcl-link-btn{position:fixed;right:14px;bottom:14px;z-index:9998;padding:9px 14px;border-radius:10px;
        border:1px solid rgba(255,255,255,.25);background:rgba(12,16,22,.82);color:#dfe7f2;font:600 13px/1 system-ui,sans-serif;
        cursor:pointer;backdrop-filter:blur(6px);letter-spacing:.3px;user-select:none}
      #hcl-link-btn:hover{background:rgba(28,36,48,.92)}
      #hcl-panel{position:fixed;inset:0;z-index:9999;display:none;align-items:center;justify-content:center;
        background:rgba(4,6,10,.72);backdrop-filter:blur(4px);font-family:system-ui,sans-serif}
      #hcl-panel.open{display:flex}
      #hcl-card{width:min(420px,92vw);background:linear-gradient(180deg,#141a22,#0d1117);border:1px solid rgba(255,255,255,.14);
        border-radius:16px;padding:20px 22px;color:#e7edf5;box-shadow:0 18px 60px rgba(0,0,0,.6)}
      #hcl-card h3{margin:0 0 4px;font-size:19px;letter-spacing:.4px}
      #hcl-card .sub{margin:0 0 14px;font-size:12.5px;opacity:.72;line-height:1.45}
      #hcl-qrwrap{display:flex;justify-content:center;margin:6px 0 10px}
      #hcl-qr{width:230px;height:230px;background:#fff;border-radius:10px;padding:8px;image-rendering:pixelated}
      #hcl-url{display:block;text-align:center;font:600 12px/1.5 ui-monospace,monospace;color:#8fd0ff;
        word-break:break-all;margin:2px 0 12px;text-decoration:underline;cursor:pointer}
      #hcl-status{display:flex;gap:14px;justify-content:center;font-size:13px;margin-bottom:12px;flex-wrap:wrap}
      #hcl-status span{display:inline-flex;align-items:center;gap:6px}
      .hcl-dot{width:9px;height:9px;border-radius:50%;background:#666;display:inline-block}
      .hcl-dot.ok{background:#37d67a;box-shadow:0 0 8px #37d67a}
      .hcl-dot.wait{background:#f0b429}
      .hcl-dot.bad{background:#e5484d}
      #hcl-hint{font-size:11.5px;opacity:.6;text-align:center;line-height:1.5;margin:0 0 12px}
      #hcl-btns{display:flex;gap:8px;justify-content:center}
      #hcl-btns button{padding:8px 14px;border-radius:9px;border:1px solid rgba(255,255,255,.22);
        background:#1d2733;color:#e7edf5;font:600 13px system-ui,sans-serif;cursor:pointer}
      #hcl-btns button:hover{background:#27333f}`;
    document.head.appendChild(style);

    const btn = document.createElement('button');
    btn.id = 'hcl-link-btn';
    btn.textContent = '📱 Phone control';
    btn.addEventListener('click', toggle);
    document.body.appendChild(btn);

    const panel = document.createElement('div');
    panel.id = 'hcl-panel';
    panel.innerHTML = `
      <div id="hcl-card">
        <h3>📱 Drive with your phone</h3>
        <p class="sub">Scan the QR code with your phone (same Wi-Fi). The phone becomes the
        controller — steer, gas, brake, gears — while the game plays on this screen / TV.</p>
        <div id="hcl-qrwrap"><img id="hcl-qr" alt="QR"></div>
        <a id="hcl-url" title="Open on your phone">…</a>
        <div id="hcl-status">
          <span><i class="hcl-dot" id="hcl-relay"></i>Relay</span>
          <span><i class="hcl-dot" id="hcl-phone"></i>Phone</span>
          <span id="hcl-phones" style="opacity:.7"></span>
        </div>
        <p id="hcl-hint">Both devices must be on the same network.<br>
        Relay not running? Start it with: <b>python3 relay.py</b></p>
        <div id="hcl-btns">
          <button id="hcl-fs">⛶ Fullscreen</button>
          <button id="hcl-close">Close</button>
        </div>
      </div>`;
    document.body.appendChild(panel);
    panel.addEventListener('click', (e) => { if (e.target === panel) toggle(false); });
    panel.querySelector('#hcl-close').addEventListener('click', () => toggle(false));
    panel.querySelector('#hcl-fs').addEventListener('click', () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen && document.documentElement.requestFullscreen();
    });
    els = {
      btn, panel,
      qr: panel.querySelector('#hcl-qr'),
      url: panel.querySelector('#hcl-url'),
      relay: panel.querySelector('#hcl-relay'),
      phone: panel.querySelector('#hcl-phone'),
      phones: panel.querySelector('#hcl-phones'),
    };
    els.qr.addEventListener('error', () => { els.qr.style.display = 'none'; });
    document.addEventListener('keydown', (e) => {
      if (e.code === 'KeyL' && !e.repeat && document.activeElement &&
          ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
      if (e.code === 'KeyL' && !e.repeat) toggle();
      if (e.code === 'Escape' && els.panel.classList.contains('open')) toggle(false);
    });
  }

  function toggle(force) {
    const open = force !== undefined ? force : !els.panel.classList.contains('open');
    els.panel.classList.toggle('open', open);
    if (open) refreshQR();
  }

  function refreshQR() {
    // Always point the QR code at the HTTPS Cloudflare relay so iOS & Android
    // never get bounced to plain http:// (where browsers block the gyroscope).
    const phoneUrl = `${CLOUD_ORIGIN}/phone.html?room=${encodeURIComponent(L.room)}`;
    const qrSrc = `https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=${encodeURIComponent(phoneUrl)}`;
    els.url.textContent = phoneUrl;
    els.url.href = phoneUrl;
    els.qr.style.display = '';
    els.qr.src = qrSrc;
  }

  function setStatus() {
    if (!els.relay) return;
    els.relay.className = 'hcl-dot ' + (L.connected ? 'ok' : 'bad');
    els.phone.className = 'hcl-dot ' + (L.phone ? 'ok' : L.connected ? 'wait' : 'bad');
    els.phone.nextSibling; // (label text stays)
    const n = L.info ? L.info.phones : 0;
    els.phones.textContent = L.connected ? (n ? `${n} phone paired` : 'waiting for a phone…') : '';
    els.btn.textContent = L.phone ? '📱 Phone connected' : '📱 Phone control';
  }

  // ---------------------------------------------------------------- websocket
  function wsCandidates() {
    const list = [];
    const q = new URLSearchParams(location.search).get('relay'); // ?relay=host:port
    if (q) list.push(`ws://${q}/ws`);
    // Default: Cloudflare HTTPS relay (real SSL -> unlocks gyroscope on every phone, no relay.py needed)
    list.push(`${CLOUD_WS}?room=${encodeURIComponent(L.room)}`);
    // Fallback: local relay.py on LAN if offline
    list.push(`ws://${location.hostname}:${DEFAULT_WS_PORT}/ws`);
    return list;
  }

  function connect(i) {
    const urls = wsCandidates();
    if (i >= urls.length) { setTimeout(() => connect(0), 3000); return; }
    let ws;
    try { ws = new WebSocket(urls[i]); } catch (e) { connect(i + 1); return; }
    L.ws = ws;
    const fail = () => {
      if (L.ws !== ws) return;
      L.connected = false; setStatus();
      setTimeout(() => connect(i + 1 < urls.length ? i + 1 : 0), 1500);
    };
    ws.onopen = () => {
      if (L.ws !== ws) return;
      L.connected = true; setStatus();
      ws.send(JSON.stringify({ t: 'hello', role: 'tv' }));
      if (els.panel.classList.contains('open')) refreshQR();
    };
    ws.onerror = fail;
    ws.onclose = fail;
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.t === 'info') { L.info = m; if (els.panel.classList.contains('open')) refreshQR(); setStatus(); }
      else if (m.t === 'peers') { L.info = Object.assign({}, L.info, m); L.phone = (m.phones || 0) > 0; setStatus(); }
      else if (m.t === 'i') {
        L.lastMsg = performance.now();
        L.phone = true;
        L.steer = +m.s || 0;
        L.thr = !!m.th;
        L.brk = !!m.br;
        L.hb = !!m.hb;
      } else if (m.t === 'a') {
        L.lastMsg = performance.now();
        if (m.d === false) L.hold.delete(m.k);
        else if (m.d === true) L.hold.add(m.k);
        else L.queue.push(m.k);
      }
    };
  }

  // ---------------------------------------------------------------- telemetry
  function startTelemetry() {
    setInterval(() => {
      if (!L.connected || !L.phone || !L.ws || L.ws.readyState !== 1 || !window.__hc) return;
      const v = window.__hc.veh;
      try {
        L.ws.send(JSON.stringify({
          t: 'g',
          sp: Math.round(Math.abs(v.forwardSpeed) * 2.23694),   // mph
          g: v.gearLabel(),
          r: Math.round((v.eOmega || 0) * 9.5493),              // rpm
          p: !!window.__hc.G.paused,
          st: !!window.__hc.G.started,
        }));
      } catch (e) { /* link gone */ }
    }, 100);
  }

  // ---------------------------------------------------------------- boot
  function boot() {
    if (!window.HCInput) { setTimeout(boot, 50); return; }
    install();
    buildUI();
    connect(0);
    startTelemetry();
    setStatus();
  }
  boot();

  // test hooks (used by the automated screenshot / input tests)
  window.__hclink = L;
})();
