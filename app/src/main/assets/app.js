/* =========================================================================
 * RADAR DISPLAY SYSTEM — app.js
 * Sections: Configuration, State, Diagnostics, Bridge, Buffer, Parser,
 *           Normalized Data, Radar Engine, Renderer, Simulation,
 *           UI Controls, Initialization
 * Protocol (fixed, Arduino-side, DO NOT CHANGE):  "ANGLE,VALUE1,VALUE2."
 * ========================================================================= */
(function () {
'use strict';

/* ============================== CONFIGURATION ========================== */
const CONFIG = {
  baudRate: 9600,               // must match Arduino firmware
  maxRange: 400,                // configured sensor range (display units)
  minValidValue: 0,             // values below are rejected as noise
  maxValidValue: 10000,         // values above are rejected as outliers
  filterStrength: 2,            // 0=off, 1=light, 2=medium, 3=strong outlier rejection
  targetLifetimeMs: 4000,       // targets fade out after this
  trailLifetimeMs: 6000,        // trails fade out after this
  sweepSmoothing: 0.25,         // 0..1 sweep interpolation factor
  maxHistory: 720,              // scan history ring buffer size
  angleWrapAt180: false,        // true if sensor sweeps 0..180
  // VALUE1 / VALUE2 interpretation — intentionally generic by default.
  // 'range'  : plotted as radial distance
  // 'strength': plotted as target brightness/intensity
  // 'none'   : ignored for rendering (still tracked & displayed)
  value1Interpretation: 'range',
  value2Interpretation: 'strength',
  noiseBinSizeDeg: 3,           // angular quantization for target bins
  // Rendering
  render: {
    gridRings: 4,
    fadeFloor: 0.03,            // alpha below which a target is dropped
    sweepTrail: 0.85,           // afterglow of the sweep beam (0..1)
    backgroundGrid: true,
    showAngleLabels: true,
    showRangeLabels: true,
    dimSweep: false
  },
  // Simulation
  sim: {
    packetsPerSecond: 30,
    sweepStepDeg: 2,
    baseRange: 400,
    targetCount: 4,
    noiseAmp: 14
  },
  // Timeouts
  noDataTimeoutMs: 3000,        // -> NO DATA state if nothing received
  invalidBurstThreshold: 10     // N consecutive invalid packets -> INVALID DATA state
};

/* ============================== STATE ================================== */
const State = {
  conn: 'DISCONNECTED', // DISCONNECTED|CONNECTING|CONNECTED|RECEIVING|NO DATA|
                        // INVALID DATA|USB ERROR|DISCONNECTED UNEXPECTEDLY|
                        // SIMULATION|BRIDGE UNAVAILABLE|OFFLINE
  mode: 'OFFLINE',      // OFFLINE|LIVE|SIM
  running: false,
  paused: false,
  started: false,
  packetsTotal: 0,
  packetsValid: 0,
  packetsInvalid: 0,
  bytesReceived: 0,
  lastPacketRaw: '',
  lastPacketAt: 0,
  lastValidAt: 0,
  ratePerSec: 0,        // EMA of packets/second
  consecutiveInvalid: 0,
  currentAngle: 0,
  value1: 0,
  value2: 0,
  bridgeAvailable: false,
  lastError: ''
};

/* ============================== DIAGNOSTICS ============================ */
const Diagnostics = (function () {
  const MAX = 200;
  const lines = [];
  const logEl = () => document.getElementById('diag-log');
  function push(level, msg) {
    const line = { t: new Date(), level, msg: String(msg) };
    lines.push(line);
    if (lines.length > MAX) lines.shift();
    const el = logEl();
    if (el) {
      const div = document.createElement('div');
      div.className = 'diag-line ' + level;
      div.textContent = fmt(line);            // textContent: never inject into HTML
      el.appendChild(div);
      while (el.childNodes.length > MAX) el.removeChild(el.firstChild);
      el.scrollTop = el.scrollHeight;
    }
    if (level === 'err') { State.lastError = line.msg; }
  }
  function fmt(l) {
    const p = n => String(n).padStart(2, '0');
    const ts = p(l.t.getHours()) + ':' + p(l.t.getMinutes()) + ':' + p(l.t.getSeconds());
    return ts + ' [' + l.level.toUpperCase() + '] ' + l.msg;
  }
  return {
    info: m => push('info', m),
    warn: m => push('warn', m),
    err: m => push('err', m),
    renderAll() {
      const el = logEl();
      if (!el) return;
      el.innerHTML = '';                     // safe: only our own empty string
      for (const l of lines) {
        const div = document.createElement('div');
        div.className = 'diag-line ' + l.level;
        div.textContent = fmt(l);
        el.appendChild(div);
      }
      el.scrollTop = el.scrollHeight;
    }
  };
})();

/* ============================== BRIDGE COMMUNICATION =================== */
/* The frontend talks to the Android bridge ONLY through this module.
 * Bridge contract (implemented by Android WebView interface):
 *   window.RadarBridge.connect(baud) -> string state
 *   window.RadarBridge.disconnect()
 *   window.RadarBridge.isConnected() -> bool
 *   window.RadarBridge.getBaud() -> number
 *   window.RadarBridge.state() -> string
 * The bridge pushes raw serial data into:  window.__radarOnSerialData(str)
 */
const Bridge = (function () {
  let native = null;
  let reconnectTimer = null;
  let pollTimer = null;
  const POLL_MS = 2000;

  function available() {
    return typeof window.RadarBridge !== 'undefined' && window.RadarBridge !== null;
  }

  function setConn(s) {
    State.conn = s;
    UI.setConnectionState(s);
  }

  function onSerialData(data) {
    // Raw data arrives as string; forward untouched to the stream buffer.
    Stream.feed(typeof data === 'string' ? data : String(data));
  }

  function connect() {
    if (!available()) {
      setConn('BRIDGE UNAVAILABLE');
      Diagnostics.err('RadarBridge interface not found. Open this app via the Android bridge WebView, or use SIMULATION mode.');
      return false;
    }
    if (State.mode === 'SIM') return false;
    setConn('CONNECTING');
    Diagnostics.info('Requesting USB connection @ ' + CONFIG.baudRate + ' baud...');
    try {
      const result = native.connect(CONFIG.baudRate);
      Diagnostics.info('Bridge: ' + result);
      if (result === 'CONNECTED' || result === 'RECEIVING') {
        State.mode = 'LIVE';
        State.started = true;
        State.running = true;
        UI.setModeBadge('LIVE');
        setConn('CONNECTED');
        startPolling();
        return true;
      }
      if (result === 'USB ERROR') setConn('USB ERROR');
      else if (result === 'PERMISSION DENIED') setConn('USB ERROR');
      else setConn('DISCONNECTED');
      Diagnostics.err('Bridge connect failed: ' + result);
      return false;
    } catch (e) {
      setConn('USB ERROR');
      Diagnostics.err('Bridge exception: ' + (e && e.message ? e.message : e));
      return false;
    }
  }

  function disconnect(reason) {
    stopPolling();
    if (available()) {
      try { native.disconnect(); } catch (e) { Diagnostics.warn('disconnect: ' + e); }
    }
    State.mode = 'OFFLINE';
    State.running = false;
    UI.setModeBadge('OFFLINE');
    setConn(reason || 'DISCONNECTED');
    Diagnostics.info('Disconnected (' + (reason || 'manual') + ')');
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (State.mode !== 'LIVE') { stopPolling(); return; }
      let st = 'DISCONNECTED';
      try { st = native.state(); } catch (e) { st = 'USB ERROR'; }
      if (st === 'DISCONNECTED UNEXPECTEDLY') {
        Diagnostics.err('USB device disconnected unexpectedly.');
        disconnect('DISCONNECTED UNEXPECTEDLY');
        scheduleReconnect();
      } else if (st === 'USB ERROR') {
        Diagnostics.err('Bridge reported USB ERROR.');
        setConn('USB ERROR');
      } else if (State.conn !== 'RECEIVING' && st === 'CONNECTED') {
        // keep current; NO DATA watchdog handles silence
      }
      watchdog();
    }, POLL_MS);
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }

  function watchdog() {
    if (State.mode !== 'LIVE' || !State.running) return;
    const silent = Date.now() - State.lastPacketAt;
    if (State.packetsTotal > 0 && silent > CONFIG.noDataTimeoutMs) {
      if (State.conn !== 'NO DATA') {
        setConn('NO DATA');
        Diagnostics.warn('No data for ' + Math.round(silent / 1000) + 's — check Arduino & USB.');
      }
    } else if (State.conn === 'NO DATA') {
      setConn('CONNECTED');
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    Diagnostics.info('Will attempt reconnect in 3s...');
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (State.mode === 'OFFLINE' && !State.paused) connect();
    }, 3000);
  }

  function init() {
    State.bridgeAvailable = available();
    native = available() ? window.RadarBridge : null;
    window.__radarOnSerialData = onSerialData;
    if (available()) Diagnostics.info('Android bridge detected.');
    else Diagnostics.warn('Bridge interface unavailable — running standalone (GitHub Pages / browser). Use SIMULATION mode to preview.');
    setConn(State.bridgeAvailable ? 'DISCONNECTED' : 'BRIDGE UNAVAILABLE');
  }

  return { init, connect, disconnect, available, watchdog,
           get conn() { return State.conn; } };
})();

/* ============================== RAW DATA BUFFER ======================== */
const Stream = (function () {
  let buf = '';
  function feed(chunk) {
    if (!chunk) return;
    State.bytesReceived += chunk.length;
    buf += chunk;
    if (buf.length > 65536) {          // runaway buffer guard
      Diagnostics.warn('Serial buffer overflow — dropped ' + buf.length + ' bytes.');
      buf = '';
      return;
    }
    let idx;
    while ((idx = buf.indexOf('.')) !== -1) {
      const packet = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (packet.length > 0) Parser.handle(packet);
    }
  }
  function reset() { buf = ''; }
  return { feed, reset };
})();

/* ============================== PACKET PARSER ========================== */
/* Input : "45,400,400"   (terminator '.' already stripped by Stream)
 * Output: {angle:45, value1:400, value2:400, timestamp:Date.now()}  or null
 * Fully independent from the Radar UI. */
const Parser = (function () {
  const MAX_PARTS = 8;

  function handle(raw) {
    State.packetsTotal++;
    State.lastPacketRaw = raw;
    State.lastPacketAt = Date.now();

    const parsed = parsePacket(raw);
    if (parsed === null) {
      State.packetsInvalid++;
      State.consecutiveInvalid++;
      if (State.consecutiveInvalid >= CONFIG.invalidBurstThreshold &&
          State.conn === 'RECEIVING') {
        State.conn = 'INVALID DATA';
        UI.setConnectionState(State.conn);
        Diagnostics.warn('Invalid data burst (' + State.consecutiveInvalid + ' consecutive bad packets). Last raw: "' + raw + '"');
      }
      return;
    }

    State.consecutiveInvalid = 0;
    if (State.conn === 'INVALID DATA' || State.conn === 'NO DATA' || State.conn === 'CONNECTED') {
      State.conn = 'RECEIVING';
      UI.setConnectionState(State.conn);
    }
    State.packetsValid++;
    // update rate (EMA)
    const now = Date.now();
    const inst = State.lastValidAt ? 1000 / Math.max(1, now - State.lastValidAt) : 0;
    State.ratePerSec = State.ratePerSec === 0 ? inst : State.ratePerSec * 0.9 + inst * 0.1;
    State.lastValidAt = now;

    const n = Normalize.fromParsed(parsed);
    Engine.ingest(n);
    UI.onReading(n, raw);
  }

  function parsePacket(raw) {
    if (typeof raw !== 'string') return null;
    const s = raw.trim();
    if (s.length === 0 || s.length > 64) return null;

    const parts = s.split(',');
    if (parts.length < 2 || parts.length > MAX_PARTS) return null;

    const nums = new Array(parts.length);
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i].trim();
      if (p.length === 0) return null;
      // strict numeric check: digits, optional sign, optional single decimal point
      if (!/^[-+]?\d+(\.\d+)?$/.test(p)) return null;
      const v = Number(p);
      if (!isFinite(v)) return null;
      nums[i] = v;
    }
    // Protocol requires at least ANGLE,VALUE1; VALUE2 optional
    const angle = nums[0];
    if (angle < -360 || angle > 360) return null;
    const value1 = nums.length > 1 ? nums[1] : 0;
    const value2 = nums.length > 2 ? nums[2] : value1;
    return { angle: angle, value1: value1, value2: value2, timestamp: Date.now() };
  }

  return { handle };
})();

/* ============================== NORMALIZED DATA LAYER ================== */
/* Everything downstream consumes ONLY this structure:
 * { angle:Number, value1:Number, value2:Number, timestamp:Number } */
const Normalize = (function () {
  function fromParsed(p) {
    return {
      angle: p.angle,
      value1: p.value1,
      value2: p.value2,
      timestamp: p.timestamp
    };
  }
  function create(angle, value1, value2) {
    return { angle: angle, value1: value1, value2: value2, timestamp: Date.now() };
  }
  return { fromParsed, create };
})();

/* ============================== RADAR ENGINE =========================== */
/* Pure data processing — no DOM, no canvas. Consumes normalized readings,
 * produces renderable targets with lifecycle management. */
const Engine = (function () {
  const DEG2RAD = Math.PI / 180;

  let sweepAngle = 0;              // smoothed sweep position (degrees)
  let latestReading = null;
  const targets = new Map();       // binKey -> target {angle,val1,val2,t,trail[]}
  const history = [];              // ring buffer of readings
  let hIdx = 0;

  function binKey(angle) {
    const span = CONFIG.angleWrapAt180 ? 180 : 360;
    const a = ((angle % span) + span) % span;
    return Math.round(a / CONFIG.noiseBinSizeDeg);
  }

  function normAngle(angle) {
    const span = CONFIG.angleWrapAt180 ? 180 : 360;
    return ((angle % span) + span) % span;
  }

  // ---- outlier rejection: median of the bin's recent values ----
  const binHistory = new Map();    // binKey -> number[]
  function isOutlier(bin, value) {
    if (CONFIG.filterStrength === 0) return false;
    const hist = binHistory.get(bin);
    if (!hist || hist.length < 3) return false;
    const sorted = hist.slice().sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    // tolerance tightens with filter strength
    const tolFrac = [0, 0.50, 0.30, 0.15][CONFIG.filterStrength] || 0.3;
    const tol = Math.max(2, median * tolFrac);
    return Math.abs(value - median) > tol;
  }
  function recordBin(bin, value) {
    let h = binHistory.get(bin);
    if (!h) { h = []; binHistory.set(bin, h); }
    h.push(value);
    if (h.length > 7) h.shift();
  }

  function ingest(n) {
    if (State.paused) return;
    latestReading = n;
    State.currentAngle = n.angle;
    State.value1 = n.value1;
    State.value2 = n.value2;

    // smooth sweep toward the reported angle (handles 0/360 wrap)
    const span = CONFIG.angleWrapAt180 ? 180 : 360;
    let diff = ((n.angle - sweepAngle) % span + span * 1.5) % span - span / 2;
    sweepAngle = (sweepAngle + diff * CONFIG.sweepSmoothing + span) % span;

    // value plausibility gate
    if (n.value1 < CONFIG.minValidValue || n.value1 > CONFIG.maxValidValue) return;

    const bin = binKey(n.angle);
    if (isOutlier(bin, n.value1)) return;   // outlier rejection
    recordBin(bin, n.value1);

    // target persistence: update bin or create
    let t = targets.get(bin);
    if (!t) {
      t = { angle: normAngle(n.angle), val1: n.value1, val2: n.value2,
            t: n.timestamp, trail: [], peak: n.value1 };
      targets.set(bin, t);
    } else {
      // small temporal smoothing of value
      t.val1 = t.val1 * 0.6 + n.value1 * 0.4;
      t.val2 = n.value2;
      t.angle = normAngle(t.angle * 0.9 + n.angle * 0.1);
      t.t = n.timestamp;
      if (t.val1 > t.peak) t.peak = t.val1;
    }

    // trail: store recent positions for this target
    const last = t.trail[t.trail.length - 1];
    if (!last || n.timestamp - last.t > 120) {
      t.trail.push({ angle: t.angle, val: t.val1, t: n.timestamp });
      if (t.trail.length > 24) t.trail.shift();
    }

    // scan history ring
    history[hIdx] = { angle: normAngle(n.angle), val1: n.value1, val2: n.value2, t: n.timestamp };
    hIdx = (hIdx + 1) % CONFIG.maxHistory;
  }

  // life-cycle prune: stale targets, dead trails — called from render loop
  function prune(now) {
    for (const [k, t] of targets) {
      if (now - t.t > CONFIG.targetLifetimeMs) targets.delete(k);
      else if (t.trail.length) {
        while (t.trail.length && now - t.trail[0].t > CONFIG.trailLifetimeMs) t.trail.shift();
      }
    }
  }

  function clear() {
    targets.clear();
    binHistory.clear();
    history.length = 0;
    hIdx = 0;
    sweepAngle = 0;
    latestReading = null;
  }

  function activeTargetCount(now) {
    let c = 0;
    for (const t of targets.values()) if (now - t.t < CONFIG.targetLifetimeMs) c++;
    return c;
  }

  function angleToXY(angleDeg, range) {
    // radar convention: 0 deg = up, clockwise
    const a = (angleDeg - 90) * DEG2RAD;
    return { x: Math.cos(a) * range, y: Math.sin(a) * range };
  }

  return {
    ingest, prune, clear, angleToXY,
    get sweepAngle() { return sweepAngle; },
    get targets() { return targets; },
    get history() { return history; },
    get latest() { return latestReading; },
    activeTargetCount
  };
})();

/* ============================== CANVAS RENDERER ======================== */
const Renderer = (function () {
  let canvas, ctx, dpr = 1, W = 0, H = 0;
  let rafId = null;
  let sweepAfterglow = 0;          // 0..1 rotating afterglow intensity
  let lastFrame = 0;

  function init() {
    canvas = document.getElementById('radar');
    ctx = canvas.getContext('2d');
    resize();
    window.addEventListener('resize', resize);
    window.addEventListener('orientationchange', () => setTimeout(resize, 120));
    lastFrame = performance.now();
    rafId = requestAnimationFrame(loop);
  }

  function resize() {
    if (!canvas) return;
    const r = canvas.getBoundingClientRect();
    dpr = Math.min(3, window.devicePixelRatio || 1);   // cap DPR for mobile GPU
    W = Math.max(1, Math.round(r.width));
    H = Math.max(1, Math.round(r.height));
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function loop(now) {
    rafId = requestAnimationFrame(loop);
    if (document.hidden) return;               // save battery when backgrounded
    const dt = Math.min(100, now - lastFrame);
    lastFrame = now;
    Engine.prune(Date.now());
    draw(now, dt);
  }

  function draw(now, dt) {
    const cx = W / 2, cy = H / 2;
    const R = Math.min(W, H) / 2 - 14;
    if (R < 20) return;
    ctx.clearRect(0, 0, W, H);

    // background
    const g = ctx.createRadialGradient(cx, cy, R * 0.1, cx, cy, R);
    g.addColorStop(0, '#06202f');
    g.addColorStop(1, '#03101c');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    if (CONFIG.render.backgroundGrid) drawGrid(cx, cy, R);
    drawHistory(cx, cy, R, now);
    drawTargets(cx, cy, R, now);
    if (State.mode === 'LIVE' || State.mode === 'SIM') drawSweep(cx, cy, R, dt);
    drawReadout(cx, cy, R);
  }

  function drawGrid(cx, cy, R) {
    const rings = CONFIG.render.gridRings;
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(0,255,156,0.18)';
    for (let i = 1; i <= rings; i++) {
      ctx.beginPath();
      ctx.arc(cx, cy, R * i / rings, 0, Math.PI * 2);
      ctx.stroke();
    }
    // cross axes
    ctx.beginPath();
    ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy);
    ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R);
    ctx.stroke();
    // angle spokes
    const span = CONFIG.angleWrapAt180 ? 180 : 360;
    ctx.strokeStyle = 'rgba(0,255,156,0.10)';
    for (let a = 0; a < span; a += 30) {
      const p = Engine.angleToXY(a, R);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + p.x, cy + p.y);
      ctx.stroke();
    }
    // labels
    if (CONFIG.render.showAngleLabels) {
      ctx.fillStyle = 'rgba(110,154,138,0.9)';
      ctx.font = '10px ' + getComputedStyle(document.body).fontFamily;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (let a = 0; a < span; a += 45) {
        const p = Engine.angleToXY(a, R + 9);
        ctx.fillText(String(a), cx + p.x, cy + p.y);
      }
    }
    if (CONFIG.render.showRangeLabels) {
      ctx.fillStyle = 'rgba(110,154,138,0.55)';
      ctx.font = '9px ' + getComputedStyle(document.body).fontFamily;
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      for (let i = 1; i <= rings; i++) {
        ctx.fillText(String(Math.round(CONFIG.maxRange * i / rings)), cx + 3, cy - R * i / rings - 3);
      }
    }
  }

  function drawHistory(cx, cy, R, now) {
    const h = Engine.history;
    const span = CONFIG.angleWrapAt180 ? 180 : 360;
    for (let i = 0; i < h.length; i++) {
      const rec = h[i];
      if (!rec) continue;
      const age = now - rec.t;
      if (age > CONFIG.trailLifetimeMs) continue;
      const alpha = 0.25 * (1 - age / CONFIG.trailLifetimeMs);
      const p = Engine.angleToXY(rec.angle, Math.min(R, R * rec.val1 / CONFIG.maxRange));
      ctx.fillStyle = 'rgba(0,255,156,' + alpha.toFixed(3) + ')';
      ctx.fillRect(cx + p.x - 1, cy + p.y - 1, 2, 2);
    }
  }

  function intensityOf(val2) {
    // interpret VALUE2 as brightness when configured, else constant
    if (CONFIG.value2Interpretation === 'strength') {
      const v = Math.max(0, Math.min(1, val2 / Math.max(1, CONFIG.maxValidValue)));
      return 0.35 + v * 0.65;
    }
    return 1;
  }

  function drawTargets(cx, cy, R, now) {
    for (const t of Engine.targets.values()) {
      // --- trail ---
      for (let i = 0; i < t.trail.length; i++) {
        const tr = t.trail[i];
        const age = now - tr.t;
        if (age > CONFIG.trailLifetimeMs) continue;
        const fade = (1 - age / CONFIG.trailLifetimeMs);
        const rr = Math.min(R, R * tr.val / CONFIG.maxRange);
        const p = Engine.angleToXY(tr.angle, rr);
        ctx.fillStyle = 'rgba(0,200,255,' + (0.35 * fade).toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(cx + p.x, cy + p.y, 1.5 + fade * 1.5, 0, Math.PI * 2);
        ctx.fill();
      }
      // --- target blip ---
      const age = now - t.t;
      if (age > CONFIG.targetLifetimeMs) continue;
      const fade = Math.max(0, 1 - age / CONFIG.targetLifetimeMs);
      if (fade < CONFIG.render.fadeFloor) continue;

      let rr, size, alpha;
      if (CONFIG.value1Interpretation === 'range') {
        rr = Math.min(R, R * t.val1 / CONFIG.maxRange);
      } else {
        rr = R * 0.5;   // VALUE1 not a range: plot at mid-ring, use value for size
      }
      size = 3 + fade * 3;
      alpha = fade * intensityOf(t.val2);

      const p = Engine.angleToXY(t.angle, rr);
      const x = cx + p.x, y = cy + p.y;

      // glow
      const glow = ctx.createRadialGradient(x, y, 0, x, y, size * 4);
      glow.addColorStop(0, 'rgba(0,255,156,' + (0.5 * alpha).toFixed(3) + ')');
      glow.addColorStop(1, 'rgba(0,255,156,0)');
      ctx.fillStyle = glow;
      ctx.beginPath(); ctx.arc(x, y, size * 4, 0, Math.PI * 2); ctx.fill();

      ctx.fillStyle = 'rgba(0,255,156,' + alpha.toFixed(3) + ')';
      ctx.beginPath(); ctx.arc(x, y, size, 0, Math.PI * 2); ctx.fill();

      // ring marker for fresh targets
      if (age < 700) {
        const k = age / 700;
        ctx.strokeStyle = 'rgba(0,255,156,' + (0.6 * (1 - k)).toFixed(3) + ')';
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(x, y, size + k * 16, 0, Math.PI * 2); ctx.stroke();
      }
    }
  }

  function drawSweep(cx, cy, R, dt) {
    if (CONFIG.render.dimSweep) return;
    sweepAfterglow = Math.min(1, sweepAfterglow + dt / 250);
    const a = Engine.sweepAngle;
    const span = CONFIG.angleWrapAt180 ? 180 : 360;

    // afterglow sector behind beam
    const trailDeg = span * 0.18;
    const grad = ctx.createConicGradient
      ? ctx.createConicGradient((a - 90) * Math.PI / 180, cx, cy)
      : null;
    if (grad) {
      const start = ((a - trailDeg - 90) % 360) * Math.PI / 180;
      grad.addColorStop(0, 'rgba(0,255,156,0)');
      grad.addColorStop(1, 'rgba(0,255,156,0.22)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, R, start, (a - 90) * Math.PI / 180);
      ctx.closePath();
      ctx.fill();
    }

    // beam line
    const p = Engine.angleToXY(a, R);
    ctx.strokeStyle = 'rgba(0,255,156,0.9)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + p.x, cy + p.y);
    ctx.stroke();

    // beam head
    ctx.fillStyle = 'rgba(180,255,220,0.95)';
    ctx.beginPath(); ctx.arc(cx + p.x, cy + p.y, 3, 0, Math.PI * 2); ctx.fill();
  }

  function drawReadout(cx, cy, R) {
    ctx.fillStyle = 'rgba(0,255,156,0.75)';
    ctx.font = '700 12px ' + getComputedStyle(document.body).fontFamily;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText('RNG ' + CONFIG.maxRange, cx - R, cy + R + 12);
    const sweepTxt = 'AZ ' + String(Math.round(Engine.sweepAngle)).padStart(3, '0') + '°';
    const w = ctx.measureText(sweepTxt).width;
    ctx.fillText(sweepTxt, cx + R - w, cy + R + 12);
  }

  function stop() { if (rafId) cancelAnimationFrame(rafId); rafId = null; }

  return { init, stop, resize };
})();

/* ============================== SIMULATION ============================= */
/* Produces the SAME normalized structure through the SAME Engine.
 * Completely independent from Live mode and clearly labelled. */
const Simulation = (function () {
  let timer = null;
  let angle = 0;
  let dir = 1;
  const targets = [];

  function buildTargets() {
    targets.length = 0;
    for (let i = 0; i < CONFIG.sim.targetCount; i++) {
      targets.push({
        angle: Math.random() * 360,
        range: 60 + Math.random() * CONFIG.sim.baseRange * 0.7,
        strength: 0.3 + Math.random() * 0.7,
        wobble: Math.random() * Math.PI * 2
      });
    }
  }

  function step() {
    const span = CONFIG.angleWrapAt180 ? 180 : 360;
    angle = (angle + dir * CONFIG.sim.sweepStepDeg + span) % span;
    let v1 = CONFIG.sim.baseRange * 0.9;   // no echo: far reading
    let v2 = 0;
    const tsec = Date.now() / 1000;
    for (const t of targets) {
      let d = Math.abs(((angle - t.angle) % span + span * 1.5) % span - span / 2);
      const width = 6 + t.strength * 8;
      if (d < width) {
        const k = 1 - d / width;
        const noise = (Math.random() - 0.5) * 2 * CONFIG.sim.noiseAmp;
        v1 = Math.max(5, Math.min(CONFIG.sim.baseRange,
          t.range * (0.9 + 0.1 * Math.sin(tsec * 1.3 + t.wobble)) + noise * (1 - k)));
        v2 = t.strength * (0.6 + 0.4 * k);
      }
    }
    const n = Normalize.create(angle, Math.round(v1), Math.round(v2 * CONFIG.maxValidValue));
    Engine.ingest(n);
    UI.onReading(n, angle + ',' + Math.round(v1) + ',' + n.value2 + '.');
  }

  function start() {
    if (timer) return;
    buildTargets();
    Diagnostics.info('Simulation started (' + CONFIG.sim.packetsPerSecond + ' pkt/s).');
    timer = setInterval(step, 1000 / CONFIG.sim.packetsPerSecond);
  }
  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }
  return { start, stop, get active() { return !!timer; } };
})();

/* ============================== UI CONTROLS ============================ */
const UI = (function () {
  const STATS = [
    ['ANGLE',       () => String(Math.round(State.currentAngle)) + '°'],
    ['VALUE1',      () => String(State.value1)],
    ['VALUE2',      () => String(State.value2)],
    ['PKT TOTAL',   () => String(State.packetsTotal)],
    ['PKT VALID',   () => String(State.packetsValid)],
    ['PKT INVALID', () => String(State.packetsInvalid)],
    ['RATE',        () => State.ratePerSec.toFixed(1) + ' /s'],
    ['SCAN',        () => State.mode === 'SIM' ? 'SIM SWEEP' : (State.conn === 'RECEIVING' ? 'TRACKING' : 'IDLE')],
    ['TARGETS',     () => String(Engine.activeTargetCount(Date.now()))],
    ['RANGE',       () => String(CONFIG.maxRange)],
    ['BYTES RX',    () => String(State.bytesReceived)],
    ['LAST PACKET', () => State.lastPacketRaw || '—', 'small', 'last-packet']
  ];

  function buildStats() {
    const side = document.getElementById('side');
    side.innerHTML = '';
    for (const [label, fn, cls, id] of STATS) {
      const card = document.createElement('div');
      card.className = 'stat-card';
      const l = document.createElement('div'); l.className = 'stat-label'; l.textContent = label;
      const v = document.createElement('div'); v.className = 'stat-value' + (cls ? ' ' + cls : '');
      if (id) v.id = id;
      card.appendChild(l); card.appendChild(v);
      side.appendChild(card);
    }
  }

  function setConnectionState(s) {
    const el = document.getElementById('conn-state');
    const dot = document.getElementById('conn-dot');
    el.textContent = s;
    dot.className = '';
    if (s === 'RECEIVING' || s === 'CONNECTED') dot.classList.add('ok');
    else if (s === 'NO DATA' || s === 'INVALID DATA' || s === 'CONNECTING') dot.classList.add('warn');
  }

  function setModeBadge(mode) {
    const b = document.getElementById('mode-badge');
    b.className = '';
    if (mode === 'LIVE') { b.textContent = 'LIVE HARDWARE'; b.classList.add('live'); }
    else if (mode === 'SIM') { b.textContent = 'SIMULATION'; b.classList.add('sim'); }
    else b.textContent = 'OFFLINE';
  }

  // throttled stat refresh (every ~250ms — avoids layout thrash)
  let statTimer = null;
  function startStatsLoop() {
    if (statTimer) return;
    statTimer = setInterval(() => {
      if (State.paused) return;
      const cards = document.querySelectorAll('#side .stat-card');
      for (let i = 0; i < STATS.length && i < cards.length; i++) {
        cards[i].querySelector('.stat-value').textContent = STATS[i][1]();
      }
    }, 250);
  }

  function onReading(n, raw) {
    document.getElementById('canvas-hint').textContent =
      'AZ ' + String(Math.round(n.angle)).padStart(3, '0') +
      '  V1 ' + n.value1 + '  V2 ' + n.value2;
  }

  /* -------- buttons -------- */
  function mkBtn(label, opts) {
    const b = document.createElement('button');
    b.className = 'btn' + (opts.cls ? ' ' + opts.cls : '');
    b.textContent = label;
    b.addEventListener('click', () => { try { opts.onClick(); } catch (e) { Diagnostics.err(label + ': ' + e.message); } });
    return b;
  }

  function buildControls() {
    const deck = document.getElementById('controls-scroll');
    deck.innerHTML = '';
    deck.appendChild(mkBtn('CONNECT', { cls: 'primary', onClick: () => Bridge.connect() }));
    deck.appendChild(mkBtn('DISCONNECT', { cls: 'danger', onClick: () => Bridge.disconnect('DISCONNECTED') }));
    deck.appendChild(mkBtn('START', { cls: 'primary', onClick: () => { State.running = true; Diagnostics.info('Processing started.'); } }));
    deck.appendChild(mkBtn('STOP', { cls: 'danger', onClick: () => { State.running = false; Simulation.stop(); Diagnostics.info('Stopped.'); } }));
    deck.appendChild(mkBtn('PAUSE', { onClick: () => { State.paused = true; Diagnostics.info('Paused.'); } }));
    deck.appendChild(mkBtn('RESUME', { cls: 'primary', onClick: () => { State.paused = false; Diagnostics.info('Resumed.'); } }));
    deck.appendChild(mkBtn('CLEAR', { onClick: () => { Engine.clear(); Stream.reset(); Diagnostics.info('Targets cleared.'); } }));
    deck.appendChild(mkBtn('RESET', { cls: 'danger', onClick: () => {
      Engine.clear(); Stream.reset();
      State.packetsTotal = State.packetsValid = State.packetsInvalid = 0;
      State.bytesReceived = 0; State.ratePerSec = 0; State.lastPacketRaw = '';
      Diagnostics.info('Radar reset.'); } }));
    deck.appendChild(mkBtn('RANGE+', { onClick: () => { CONFIG.maxRange = Math.min(5000, CONFIG.maxRange + 50); } }));
    deck.appendChild(mkBtn('RANGE−', { onClick: () => { CONFIG.maxRange = Math.max(50, CONFIG.maxRange - 50); } }));
    deck.appendChild(mkBtn('TRAILS', { cls: 'toggle' + (CONFIG.trailLifetimeMs > 0 ? ' on' : ''), onClick: e => {
      const on = CONFIG.trailLifetimeMs === 0;
      CONFIG.trailLifetimeMs = on ? 6000 : 0;
      e.target.classList.toggle('on', on); } }));
    deck.appendChild(mkBtn('SIMULATION', { cls: 'toggle sim-on', onClick: e => {
      if (Simulation.active) { Simulation.stop(); State.mode = State.bridgeAvailable ? 'OFFLINE' : 'OFFLINE'; setModeBadge('OFFLINE'); setConnectionState('DISCONNECTED'); e.target.classList.remove('sim-on'); }
      else {
        if (State.mode === 'LIVE') { Bridge.disconnect('DISCONNECTED'); }
        Simulation.start(); State.mode = 'SIM'; State.running = true; setModeBadge('SIM'); setConnectionState('SIMULATION');
        e.target.classList.add('sim-on');
      } } }));
    deck.appendChild(mkBtn('CONFIG', { onClick: () => document.getElementById('config-panel').classList.add('open') }));
    deck.appendChild(mkBtn('DIAGNOSTICS', { onClick: () => { document.getElementById('diag-panel').classList.add('open'); Diagnostics.renderAll(); } }));
  }

  /* -------- configuration panel -------- */
  function cfgRow(label, hint, input) {
    const row = document.createElement('div'); row.className = 'cfg-row';
    const lab = document.createElement('div'); lab.className = 'cfg-label';
    lab.textContent = label;
    if (hint) { const s = document.createElement('small'); s.textContent = hint; lab.appendChild(s); }
    row.appendChild(lab); row.appendChild(input);
    return row;
  }
  function numberInput(get, set, min, max) {
    const i = document.createElement('input');
    i.className = 'cfg-input'; i.type = 'number'; i.min = min; i.max = max; i.value = get();
    i.addEventListener('change', () => { const v = Number(i.value); if (isFinite(v) && v >= min && v <= max) set(v); else i.value = get(); });
    return i;
  }
  function selectInput(options, get, set) {
    const s = document.createElement('select'); s.className = 'cfg-select';
    for (const [val, lab] of options) { const o = document.createElement('option'); o.value = val; o.textContent = lab; s.appendChild(o); }
    s.value = get();
    s.addEventListener('change', () => set(s.value));
    return s;
  }
  function sliderInput(min, max, step, get, set) {
    const wrap = document.createElement('div'); wrap.style.cssText = 'flex:1 1 auto;display:flex;align-items:center;gap:8px;min-width:0;';
    const r = document.createElement('input'); r.type = 'range'; r.className = 'cfg-range';
    r.min = min; r.max = max; r.step = step; r.value = get();
    const v = document.createElement('span'); v.className = 'cfg-range-val'; v.textContent = get();
    r.addEventListener('input', () => { set(Number(r.value)); v.textContent = r.value; });
    wrap.appendChild(r); wrap.appendChild(v);
    return wrap;
  }

  function buildConfig() {
    const body = document.getElementById('cfg-body');
    body.innerHTML = '';
    body.appendChild(cfgRow('Baud Rate', 'Serial speed — must match Arduino firmware',
      numberInput(() => CONFIG.baudRate, v => { CONFIG.baudRate = v; }, 300, 2000000)));
    body.appendChild(cfgRow('Maximum Range', 'Displayed full-scale range',
      numberInput(() => CONFIG.maxRange, v => { CONFIG.maxRange = v; }, 10, 100000)));
    body.appendChild(cfgRow('Minimum Valid Value', 'Readings below are rejected',
      numberInput(() => CONFIG.minValidValue, v => { CONFIG.minValidValue = v; }, -1000000, 1000000)));
    body.appendChild(cfgRow('Maximum Valid Value', 'Readings above are rejected',
      numberInput(() => CONFIG.maxValidValue, v => { CONFIG.maxValidValue = v; }, 1, 100000000)));
    body.appendChild(cfgRow('Filtering Strength', 'Outlier rejection aggressiveness',
      sliderInput(0, 3, 1, () => CONFIG.filterStrength, v => { CONFIG.filterStrength = v; })));
    body.appendChild(cfgRow('Target Lifetime (ms)', 'Time until blips fade away',
      numberInput(() => CONFIG.targetLifetimeMs, v => { CONFIG.targetLifetimeMs = v; }, 500, 60000)));
    body.appendChild(cfgRow('Trail Lifetime (ms)', '0 disables trails',
      numberInput(() => CONFIG.trailLifetimeMs, v => { CONFIG.trailLifetimeMs = v; }, 0, 60000)));
    body.appendChild(cfgRow('Sweep Smoothing', 'Lower = smoother, higher = snappier',
      sliderInput(0.05, 1, 0.05, () => CONFIG.sweepSmoothing, v => { CONFIG.sweepSmoothing = v; })));
    body.appendChild(cfgRow('VALUE1 Interpretation', 'Generic by default — set per your sensor',
      selectInput([['range', 'Range (radial distance)'], ['strength', 'Signal strength'], ['none', 'Not plotted']],
        () => CONFIG.value1Interpretation, v => { CONFIG.value1Interpretation = v; })));
    body.appendChild(cfgRow('VALUE2 Interpretation', 'Generic by default — set per your sensor',
      selectInput([['strength', 'Signal strength (brightness)'], ['range', 'Range (radial distance)'], ['none', 'Not plotted']],
        () => CONFIG.value2Interpretation, v => { CONFIG.value2Interpretation = v; })));
    body.appendChild(cfgRow('180° Sweep', 'Enable for half-circle sensors',
      selectInput([['false', 'Full 360°'], ['true', 'Half 180°']],
        () => String(CONFIG.angleWrapAt180), v => { CONFIG.angleWrapAt180 = v === 'true'; })));
    body.appendChild(cfgRow('Grid Rings', 'Number of range rings',
      sliderInput(2, 8, 1, () => CONFIG.render.gridRings, v => { CONFIG.render.gridRings = v; })));
    document.getElementById('cfg-close').addEventListener('click', () => document.getElementById('config-panel').classList.remove('open'));
    document.getElementById('diag-close').addEventListener('click', () => document.getElementById('diag-panel').classList.remove('open'));
  }

  /* -------- fullscreen -------- */
  function goFullscreen() {
    const el = document.documentElement;
    if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
    else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
  }

  function init() {
    buildStats();
    buildControls();
    buildConfig();
    startStatsLoop();
    Diagnostics.info('Radar UI initialized. v1.0');
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) Renderer.resize();
    });
  }

  return { init, setConnectionState, setModeBadge, onReading };
})();

/* ============================== INITIALIZATION ========================= */
function initApp() {
  try {
    UI.init();
    Renderer.init();
    Bridge.init();
    // double-tap canvas toggles fullscreen (mobile-friendly)
    let lastTap = 0;
    document.getElementById('radar').addEventListener('click', () => {
      const now = Date.now();
      if (now - lastTap < 350) goFullscreen();
      lastTap = now;
    });
    window.addEventListener('error', ev => Diagnostics.err('JS: ' + ev.message));
    window.addEventListener('unhandledrejection', ev => Diagnostics.err('Promise: ' + (ev.reason && ev.reason.message || ev.reason)));
  } catch (e) {
    const el = document.getElementById('conn-state');
    if (el) el.textContent = 'USB ERROR';
    Diagnostics.err('Init failed: ' + (e && e.message));
  }
}

function goFullscreen() {
  const el = document.documentElement;
  if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
  else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initApp);
else initApp();

})();
