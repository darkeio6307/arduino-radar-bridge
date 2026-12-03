/* =========================================================================
 * TACTICAL RADAR HUD SYSTEM — app.js (Ultra Pro Edition)
 * Engineered by Mohammad Arshad
 * Arduino Serial Protocol (UNCHANGED): "ANGLE,VALUE1,VALUE2."
 * ========================================================================= */
(function () {
'use strict';

const STORAGE_KEY = 'radar_hud_arshad_v2';

/* ============================== DEFAULT CONFIG ========================= */
const DEFAULT_CONFIG = {
  baudRate: 9600,
  maxRange: 400,
  minValidValue: 1,
  maxValidValue: 400,
  angleMode: 360,              // 360 or 180
  dualSensor: true,            // true = V1 at angle, V2 at (angle+180)%360
  buzzerThreshold: 40,         // cm — triggers buzzer alert when <= this
  buzzerSource: 'both',        // 'both' | 'v1' | 'v2'
  buzzerAudio: true,           // phone speaker tactical beep
  filterStrength: 1,           // 0..3
  targetLifetimeMs: 3600,
  trailLifetimeMs: 4500,
  sweepSmoothing: 0.35,
  gridRings: 4,
  schoolName: 'R.M. Gyan Dayini Inter College, Rajajipuram, Rajapur, Lakhimpur Kheri',
  className: 'Class 12-A',
  projectTitle: 'Arduino Dual-Sensor Tactical Radar & Alert System',
  watermarkName: 'Mohammad Arshad',
  members: [
    { name: 'Mohammad Arshad', role: 'Lead Developer, UI & Hardware' }
  ]
};

function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    const saved = JSON.parse(raw);
    return Object.assign(JSON.parse(JSON.stringify(DEFAULT_CONFIG)), saved);
  } catch (e) {
    return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }
}

function saveConfig() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(CONFIG));
  } catch (e) {}
}

const CONFIG = loadConfig();

/* ============================== STATE ================================== */
const State = {
  conn: 'DISCONNECTED',
  mode: 'OFFLINE',             // OFFLINE | LIVE | SIM
  running: false,
  paused: false,
  packetsTotal: 0,
  packetsValid: 0,
  packetsInvalid: 0,
  bytesReceived: 0,
  lastPacketRaw: '',
  lastPacketAt: 0,
  lastValidAt: 0,
  ratePerSec: 0,
  currentAngle: 0,
  value1: 400,
  value2: 400,
  buzzerActive: false,
  buzzerLastTrigger: 0,
  bridgeAvailable: false
};

/* ============================== DIAGNOSTICS ============================ */
const Diagnostics = (function () {
  const MAX = 150;
  const lines = [];
  function push(level, msg) {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    const ts = p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    const entry = { level, text: ts + ' [' + level.toUpperCase() + '] ' + msg };
    lines.push(entry);
    if (lines.length > MAX) lines.shift();
    const el = document.getElementById('diag-log');
    if (el) {
      const div = document.createElement('div');
      div.className = 'log-line ' + level;
      div.textContent = entry.text;
      el.appendChild(div);
      while (el.childNodes.length > MAX) el.removeChild(el.firstChild);
      el.scrollTop = el.scrollHeight;
    }
  }
  return {
    info: m => push('info', m),
    warn: m => push('warn', m),
    err:  m => push('err', m),
    renderAll() {
      const el = document.getElementById('diag-log');
      if (!el) return;
      el.innerHTML = '';
      for (const l of lines) {
        const div = document.createElement('div');
        div.className = 'log-line ' + l.level;
        div.textContent = l.text;
        el.appendChild(div);
      }
      el.scrollTop = el.scrollHeight;
    }
  };
})();

/* ============================== TACTICAL BUZZER AUDIO ================== */
const BuzzerSound = (function () {
  let ctx = null;
  let lastBeep = 0;

  function ensureCtx() {
    try {
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) ctx = new AC();
      }
      if (ctx && ctx.state === 'suspended') ctx.resume();
    } catch (e) {}
  }

  function trigger(distance) {
    if (!CONFIG.buzzerAudio) return;
    const now = Date.now();
    // Closer object = faster beep cadence (140ms to 380ms)
    const ratio = Math.max(0.2, Math.min(1, distance / Math.max(1, CONFIG.buzzerThreshold)));
    const interval = 130 + ratio * 240;
    if (now - lastBeep < interval) return;
    lastBeep = now;

    ensureCtx();
    if (!ctx) return;
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(1150 + (1 - ratio) * 550, ctx.currentTime);
      gain.gain.setValueAtTime(0.11, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.085);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.09);
    } catch (e) {}
  }

  return { trigger, unlock: ensureCtx };
})();

/* ============================== ANDROID BRIDGE ========================= */
const Bridge = (function () {
  let native = null;
  let pollTimer = null;

  function available() {
    return typeof window.RadarBridge !== 'undefined' && window.RadarBridge !== null;
  }

  function setConn(s) {
    State.conn = s;
    UI.setConnectionState(s);
  }

  function onSerialData(data) {
    let str = typeof data === 'string' ? data : String(data);
    if (str && !str.endsWith('.')) str += '.';
    Stream.feed(str);
  }

  function connect() {
    BuzzerSound.unlock();
    if (!available()) {
      setConn('BRIDGE N/A');
      Diagnostics.err('Android RadarBridge not found. Use SIMULATION mode in browser.');
      return false;
    }
    if (State.mode === 'SIM') Simulation.stop();
    setConn('CONNECTING');
    Diagnostics.info('Connecting USB @ ' + CONFIG.baudRate + ' baud...');
    try {
      const res = native.connect(CONFIG.baudRate);
      Diagnostics.info('Bridge response: ' + res);
      if (res === 'CONNECTED' || res === 'RECEIVING') {
        State.mode = 'LIVE';
        State.running = true;
        State.paused = false;
        UI.setModeBadge('LIVE');
        setConn('CONNECTED');
        startPolling();
        return true;
      }
      setConn(res || 'USB ERROR');
      Diagnostics.err('Connect failed: ' + res);
      return false;
    } catch (e) {
      setConn('USB ERROR');
      Diagnostics.err('Bridge exception: ' + e.message);
      return false;
    }
  }

  function disconnect(reason) {
    stopPolling();
    if (available()) {
      try { native.disconnect(); } catch (e) {}
    }
    State.mode = 'OFFLINE';
    State.running = false;
    State.buzzerActive = false;
    UI.updateBuzzerUI();
    UI.setModeBadge('OFFLINE');
    setConn(reason || 'DISCONNECTED');
    Diagnostics.info('Disconnected (' + (reason || 'manual') + ')');
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (State.mode !== 'LIVE') { stopPolling(); return; }
      try {
        const st = native.state();
        if (st === 'DISCONNECTED UNEXPECTEDLY') {
          Diagnostics.err('USB disconnected unexpectedly.');
          disconnect('USB DETACHED');
        }
      } catch (e) {}
      if (State.packetsTotal > 0 && Date.now() - State.lastPacketAt > 3500) {
        if (State.conn !== 'NO DATA') setConn('NO DATA');
      }
    }, 1800);
  }

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  function init() {
    State.bridgeAvailable = available();
    native = available() ? window.RadarBridge : null;
    window.__radarOnSerialData = onSerialData;
    if (available()) {
      Diagnostics.info('Android USB Bridge ready.');
      setConn('READY');
    } else {
      Diagnostics.warn('Browser preview mode — tap SIM to test radar.');
      setConn('PREVIEW');
    }
  }

  return { init, connect, disconnect, available };
})();

/* ============================== SERIAL BUFFER & PARSER ================= */
const Stream = (function () {
  let buf = '';
  function feed(chunk) {
    if (!chunk) return;
    State.bytesReceived += chunk.length;
    buf += chunk;
    if (buf.length > 32768) { buf = ''; return; }
    let idx;
    while ((idx = buf.indexOf('.')) !== -1) {
      const pkt = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (pkt.length > 0) Parser.handle(pkt);
    }
  }
  function reset() { buf = ''; }
  return { feed, reset };
})();

const Parser = (function () {
  function handle(raw) {
    State.packetsTotal++;
    State.lastPacketRaw = raw;
    State.lastPacketAt = Date.now();

    const s = raw.trim();
    const parts = s.split(',');
    if (parts.length < 2 || parts.length > 6) {
      State.packetsInvalid++;
      return;
    }

    const nums = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i].trim();
      if (!/^[-+]?\d+(\.\d+)?$/.test(p)) { State.packetsInvalid++; return; }
      const v = Number(p);
      if (!isFinite(v)) { State.packetsInvalid++; return; }
      nums.push(v);
    }

    const angle = nums[0];
    if (angle < -360 || angle > 360) { State.packetsInvalid++; return; }
    const v1 = nums[1];
    const v2 = nums.length > 2 ? nums[2] : CONFIG.maxRange;

    State.packetsValid++;
    if (State.mode === 'LIVE' && State.conn !== 'RECEIVING') {
      State.conn = 'RECEIVING';
      UI.setConnectionState('RECEIVING');
    }

    const now = Date.now();
    const inst = State.lastValidAt ? 1000 / Math.max(1, now - State.lastValidAt) : 0;
    State.ratePerSec = State.ratePerSec === 0 ? inst : State.ratePerSec * 0.88 + inst * 0.12;
    State.lastValidAt = now;

    Engine.ingest({ angle, value1: v1, value2: v2, timestamp: now });
  }
  return { handle };
})();

/* ============================== RADAR ENGINE =========================== */
const Engine = (function () {
  const DEG2RAD = Math.PI / 180;
  let sweepAngle = 0;
  const targets = new Map();

  function normAngle(a) {
    const span = CONFIG.angleMode === 180 ? 180 : 360;
    if (span === 180) return Math.max(0, Math.min(180, a));
    return ((a % 360) + 360) % 360;
  }

  function recordTarget(sensorTag, angleDeg, dist, now) {
    // Only plot actual detections inside maxRange (ignore open-space max readings like 400)
    if (dist < CONFIG.minValidValue || dist >= CONFIG.maxRange - 1) return;
    const a = normAngle(angleDeg);
    const bin = sensorTag + '_' + Math.round(a / 3);
    const isDanger = dist <= CONFIG.buzzerThreshold;

    let t = targets.get(bin);
    if (!t) {
      t = { sensor: sensorTag, angle: a, dist, t: now, danger: isDanger, trail: [] };
      targets.set(bin, t);
    } else {
      t.dist = t.dist * 0.45 + dist * 0.55;
      t.angle = a;
      t.t = now;
      t.danger = isDanger;
    }

    const last = t.trail[t.trail.length - 1];
    if (!last || now - last.t > 120) {
      t.trail.push({ angle: a, dist: t.dist, t: now });
      if (t.trail.length > 16) t.trail.shift();
    }
  }

  function evaluateBuzzer(v1, v2, now) {
    const v1Hit = v1 >= CONFIG.minValidValue && v1 <= CONFIG.buzzerThreshold;
    const v2Hit = v2 >= CONFIG.minValidValue && v2 <= CONFIG.buzzerThreshold;
    let triggered = false;
    let minDist = CONFIG.buzzerThreshold;

    if (CONFIG.buzzerSource === 'both') {
      triggered = v1Hit || v2Hit;
      if (v1Hit && v2Hit) minDist = Math.min(v1, v2);
      else if (v1Hit) minDist = v1;
      else if (v2Hit) minDist = v2;
    } else if (CONFIG.buzzerSource === 'v1') {
      triggered = v1Hit;
      minDist = v1;
    } else {
      triggered = v2Hit;
      minDist = v2;
    }

    if (triggered) {
      State.buzzerActive = true;
      State.buzzerLastTrigger = now;
      BuzzerSound.trigger(minDist);
    } else if (now - State.buzzerLastTrigger > 450) {
      State.buzzerActive = false;
    }
    UI.updateBuzzerUI();
  }

  function ingest(n) {
    if (State.paused) return;
    State.currentAngle = n.angle;
    State.value1 = n.value1;
    State.value2 = n.value2;

    if (CONFIG.angleMode === 180) {
      const targetA = Math.max(0, Math.min(180, n.angle));
      sweepAngle = sweepAngle + (targetA - sweepAngle) * CONFIG.sweepSmoothing;
    } else {
      let diff = ((n.angle - sweepAngle) % 360 + 540) % 360 - 180;
      sweepAngle = (sweepAngle + diff * CONFIG.sweepSmoothing + 360) % 360;
    }

    recordTarget('F', n.angle, n.value1, n.timestamp);
    if (CONFIG.dualSensor && CONFIG.angleMode === 360) {
      recordTarget('R', (n.angle + 180) % 360, n.value2, n.timestamp);
    }

    evaluateBuzzer(n.value1, n.value2, n.timestamp);
    UI.onReading(n);
  }

  function prune(now) {
    for (const [k, t] of targets) {
      if (now - t.t > CONFIG.targetLifetimeMs) targets.delete(k);
      else {
        while (t.trail.length && now - t.trail[0].t > CONFIG.trailLifetimeMs) t.trail.shift();
      }
    }
    if (State.buzzerActive && now - State.buzzerLastTrigger > 900) {
      State.buzzerActive = false;
      UI.updateBuzzerUI();
    }
  }

  function clear() {
    targets.clear();
    sweepAngle = 0;
    State.buzzerActive = false;
    UI.updateBuzzerUI();
  }

  function activeTargetCount(now) {
    let c = 0;
    for (const t of targets.values()) if (now - t.t < CONFIG.targetLifetimeMs) c++;
    return c;
  }

  // Unified coordinate mapper for 180° Semi-Circle & 360° Full Circle
  function angleToXY(angleDeg, radius) {
    if (CONFIG.angleMode === 180) {
      // 0° = right, 90° = straight up, 180° = left
      const rad = -angleDeg * DEG2RAD;
      return { x: Math.cos(rad) * radius, y: Math.sin(rad) * radius };
    } else {
      // 0° = straight up, clockwise
      const rad = (angleDeg - 90) * DEG2RAD;
      return { x: Math.cos(rad) * radius, y: Math.sin(rad) * radius };
    }
  }

  return {
    ingest, prune, clear, angleToXY, activeTargetCount,
    get sweepAngle() { return sweepAngle; },
    get targets() { return targets; }
  };
})();

/* ============================== TACTICAL CANVAS RENDERER =============== */
const Renderer = (function () {
  let canvas, ctx, dpr = 1, W = 0, H = 0, rafId = null;

  function init() {
    canvas = document.getElementById('radar');
    ctx = canvas.getContext('2d');
    resize();
    window.addEventListener('resize', resize);
    window.addEventListener('orientationchange', () => setTimeout(resize, 150));
    rafId = requestAnimationFrame(loop);
  }

  function resize() {
    if (!canvas) return;
    const r = canvas.getBoundingClientRect();
    dpr = Math.min(2.5, window.devicePixelRatio || 1);
    W = Math.max(1, Math.round(r.width));
    H = Math.max(1, Math.round(r.height));
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function loop() {
    rafId = requestAnimationFrame(loop);
    if (document.hidden) return;
    const now = Date.now();
    Engine.prune(now);
    draw(now);
  }

  function draw(now) {
    ctx.clearRect(0, 0, W, H);
    const is180 = CONFIG.angleMode === 180;
    const cx = W / 2;
    const cy = is180 ? H - 34 : H / 2;
    const R = is180
      ? Math.max(40, Math.min(W / 2 - 22, H - 64))
      : Math.max(40, Math.min(W, H) / 2 - 26);

    const primaryColor = State.buzzerActive ? '255, 30, 66' : '0, 255, 170';

    // Radar Scope Backdrop
    const bgGrad = ctx.createRadialGradient(cx, cy, R * 0.05, cx, cy, R);
    bgGrad.addColorStop(0, State.buzzerActive ? 'rgba(55, 8, 20, 0.72)' : 'rgba(6, 36, 48, 0.72)');
    bgGrad.addColorStop(1, 'rgba(2, 8, 16, 0.92)');

    ctx.fillStyle = bgGrad;
    ctx.beginPath();
    if (is180) {
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, R, Math.PI, Math.PI * 2);
      ctx.closePath();
    } else {
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
    }
    ctx.fill();

    // Danger Zone Inner Circle (Buzzer Threshold Ring!)
    const bzR = Math.min(R, R * (CONFIG.buzzerThreshold / CONFIG.maxRange));
    if (bzR > 4) {
      ctx.fillStyle = State.buzzerActive ? 'rgba(255, 30, 66, 0.16)' : 'rgba(255, 30, 66, 0.06)';
      ctx.beginPath();
      if (is180) {
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, bzR, Math.PI, Math.PI * 2);
        ctx.closePath();
      } else {
        ctx.arc(cx, cy, bzR, 0, Math.PI * 2);
      }
      ctx.fill();

      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = State.buzzerActive ? 'rgba(255, 30, 66, 0.9)' : 'rgba(255, 30, 66, 0.42)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      if (is180) ctx.arc(cx, cy, bzR, Math.PI, Math.PI * 2);
      else ctx.arc(cx, cy, bzR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    drawGrid(cx, cy, R, is180, primaryColor);
    drawTargets(cx, cy, R, now);
    if (State.mode === 'LIVE' || State.mode === 'SIM') {
      drawSweep(cx, cy, R, is180, primaryColor);
    }
    drawCenterHub(cx, cy, primaryColor);
    drawBottomHud(cx, cy, R, is180);
  }

  function drawGrid(cx, cy, R, is180, rgb) {
    const rings = CONFIG.gridRings;
    ctx.lineWidth = 1;
    for (let i = 1; i <= rings; i++) {
      const rr = (R * i) / rings;
      ctx.strokeStyle = i === rings ? `rgba(${rgb}, 0.45)` : `rgba(${rgb}, 0.16)`;
      ctx.beginPath();
      if (is180) ctx.arc(cx, cy, rr, Math.PI, Math.PI * 2);
      else ctx.arc(cx, cy, rr, 0, Math.PI * 2);
      ctx.stroke();

      // Range distance labels
      ctx.fillStyle = `rgba(${rgb}, 0.65)`;
      ctx.font = '9px monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(Math.round((CONFIG.maxRange * i) / rings) + 'cm', cx + 4, cy - rr + 8);
    }

    // Outer degree ticks
    const maxDeg = is180 ? 180 : 360;
    for (let a = 0; a <= maxDeg; a += 5) {
      if (!is180 && a === 360) continue;
      const major = a % 30 === 0;
      const mid = a % 15 === 0;
      const inner = R - (major ? 9 : mid ? 5 : 3);
      const p1 = Engine.angleToXY(a, inner);
      const p2 = Engine.angleToXY(a, R);
      ctx.strokeStyle = major ? `rgba(${rgb}, 0.55)` : `rgba(${rgb}, 0.2)`;
      ctx.beginPath();
      ctx.moveTo(cx + p1.x, cy + p1.y);
      ctx.lineTo(cx + p2.x, cy + p2.y);
      ctx.stroke();
    }

    // Radial spokes + Angle numbers
    const step = is180 ? 30 : 45;
    for (let a = 0; a <= maxDeg; a += step) {
      if (!is180 && a === 360) continue;
      const p = Engine.angleToXY(a, R);
      ctx.strokeStyle = `rgba(${rgb}, 0.14)`;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + p.x, cy + p.y);
      ctx.stroke();

      const lp = Engine.angleToXY(a, R + 13);
      ctx.fillStyle = 'rgba(155, 200, 215, 0.85)';
      ctx.font = '700 9.5px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(a + '°', cx + lp.x, cy + lp.y);
    }

    // Base line for 180 mode
    if (is180) {
      ctx.strokeStyle = `rgba(${rgb}, 0.55)`;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx - R, cy);
      ctx.lineTo(cx + R, cy);
      ctx.stroke();
    }
  }

  function drawSweep(cx, cy, R, is180, rgb) {
    const a = Engine.sweepAngle;

    // Smooth tactical phosphor trail using layered wedges (works on all Android WebViews)
    const trailArc = is180 ? 28 : 42;
    const steps = 14;
    for (let i = 0; i < steps; i++) {
      const a1 = a - (trailArc * i) / steps;
      const a2 = a - (trailArc * (i + 1)) / steps;
      if (is180 && (a1 < 0 || a2 < 0)) continue;
      const alpha = (1 - i / steps) * 0.22;
      const p1 = Engine.angleToXY(a1, R);
      const p2 = Engine.angleToXY(a2, R);
      ctx.fillStyle = `rgba(${rgb}, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + p1.x, cy + p1.y);
      ctx.lineTo(cx + p2.x, cy + p2.y);
      ctx.closePath();
      ctx.fill();
    }

    // Main laser beam
    const head = Engine.angleToXY(a, R);
    ctx.strokeStyle = `rgba(${rgb}, 0.96)`;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + head.x, cy + head.y);
    ctx.stroke();

    // Dual-sensor back beam in 360 mode
    if (!is180 && CONFIG.dualSensor) {
      const rear = Engine.angleToXY((a + 180) % 360, R);
      ctx.strokeStyle = 'rgba(0, 212, 255, 0.55)';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([5, 5]);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + rear.x, cy + rear.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Glowing tip
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(cx + head.x, cy + head.y, 3, 0, Math.PI * 2);
    ctx.fill();
  }

  function drawTargets(cx, cy, R, now) {
    for (const t of Engine.targets.values()) {
      const age = now - t.t;
      if (age > CONFIG.targetLifetimeMs) continue;
      const fade = Math.max(0.08, 1 - age / CONFIG.targetLifetimeMs);
      const rr = Math.min(R, (R * t.dist) / CONFIG.maxRange);
      const p = Engine.angleToXY(t.angle, rr);
      const x = cx + p.x;
      const y = cy + p.y;

      // Trails
      for (let i = 0; i < t.trail.length; i++) {
        const tr = t.trail[i];
        const trFade = Math.max(0, 1 - (now - tr.t) / CONFIG.trailLifetimeMs);
        const trP = Engine.angleToXY(tr.angle, Math.min(R, (R * tr.dist) / CONFIG.maxRange));
        ctx.fillStyle = t.danger
          ? `rgba(255, 30, 66, ${(0.35 * trFade).toFixed(2)})`
          : `rgba(0, 212, 255, ${(0.32 * trFade).toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(cx + trP.x, cy + trP.y, 2, 0, Math.PI * 2);
        ctx.fill();
      }

      const rgb = t.danger ? '255, 30, 66' : (t.sensor === 'R' ? '0, 212, 255' : '0, 255, 170');
      const sz = t.danger ? 5.5 : 4;

      // Halo glow
      const g = ctx.createRadialGradient(x, y, 0, x, y, sz * 4.2);
      g.addColorStop(0, `rgba(${rgb}, ${(0.65 * fade).toFixed(2)})`);
      g.addColorStop(1, `rgba(${rgb}, 0)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, sz * 4.2, 0, Math.PI * 2);
      ctx.fill();

      // Core blip
      ctx.fillStyle = `rgba(${rgb}, ${fade.toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(x, y, sz, 0, Math.PI * 2);
      ctx.fill();

      // Tactical Target Lock Box for Danger / Close objects
      if (t.danger && age < 1200) {
        const b = 11;
        ctx.strokeStyle = `rgba(255, 30, 66, ${fade.toFixed(2)})`;
        ctx.lineWidth = 1.4;
        ctx.strokeRect(x - b, y - b, b * 2, b * 2);
        ctx.fillStyle = '#ff6b81';
        ctx.font = '800 9.5px monospace';
        ctx.textAlign = 'left';
        ctx.fillText(Math.round(t.dist) + 'cm', x + b + 3, y - 2);
      }
    }
  }

  function drawCenterHub(cx, cy, rgb) {
    ctx.fillStyle = `rgba(${rgb}, 0.95)`;
    ctx.beginPath();
    ctx.arc(cx, cy, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = `rgba(${rgb}, 0.45)`;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, 9, 0, Math.PI * 2);
    ctx.stroke();
  }

  function drawBottomHud(cx, cy, R, is180) {
    const y = is180 ? H - 10 : Math.min(H - 10, cy + R + 20);
    ctx.fillStyle = 'rgba(0, 255, 170, 0.8)';
    ctx.font = '700 10.5px monospace';
    ctx.textAlign = 'left';
    ctx.fillText('RNG ' + CONFIG.maxRange + 'cm  |  BZ ≤' + CONFIG.buzzerThreshold + 'cm', 14, y);
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(0, 212, 255, 0.9)';
    ctx.fillText('AZ ' + String(Math.round(Engine.sweepAngle)).padStart(3, '0') + '°', W - 14, y);
  }

  return { init, resize };
})();

/* ============================== SIMULATION MODE ======================== */
const Simulation = (function () {
  let timer = null;
  let angle = 0;
  let dir = 1;
  const mockTargets = [
    { a: 42, d: 28, back: false },   // triggers buzzer!
    { a: 125, d: 175, back: false },
    { a: 60, d: 230, back: true }
  ];

  function step() {
    if (CONFIG.angleMode === 180) {
      angle += dir * 2;
      if (angle >= 180) { angle = 180; dir = -1; }
      if (angle <= 0)   { angle = 0; dir = 1; }
    } else {
      angle = (angle + 2) % 360;
    }

    let v1 = CONFIG.maxRange;
    let v2 = CONFIG.maxRange;
    for (const m of mockTargets) {
      const diff = Math.abs(angle - m.a);
      if (diff < 7) {
        const jitter = Math.round((Math.random() - 0.5) * 4);
        if (!m.back) v1 = Math.max(8, m.d + jitter);
        else v2 = Math.max(8, m.d + jitter);
      }
    }
    Parser.handle(angle + ',' + v1 + ',' + v2);
  }

  function start() {
    if (timer) return;
    BuzzerSound.unlock();
    if (State.mode === 'LIVE') Bridge.disconnect('SWITCH TO SIM');
    State.mode = 'SIM';
    State.running = true;
    State.paused = false;
    UI.setModeBadge('SIM');
    UI.setConnectionState('SIMULATION');
    Diagnostics.info('Simulation active.');
    timer = setInterval(step, 45);
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (State.mode === 'SIM') {
      State.mode = 'OFFLINE';
      State.running = false;
      State.buzzerActive = false;
      UI.updateBuzzerUI();
      UI.setModeBadge('OFFLINE');
      UI.setConnectionState(State.bridgeAvailable ? 'READY' : 'PREVIEW');
    }
  }

  return { start, stop, get active() { return !!timer; } };
})();

/* ============================== UI CONTROLLER ========================== */
const UI = (function () {
  const CARDS = [
    { id: 'c-ang', label: 'ANGLE',       cls: '',     fn: () => String(Math.round(State.currentAngle)).padStart(3, '0') + '°' },
    { id: 'c-v1',  label: 'FRONT (V1)',  cls: '',     fn: () => State.value1 + ' cm', alert: () => State.value1 >= CONFIG.minValidValue && State.value1 <= CONFIG.buzzerThreshold },
    { id: 'c-v2',  label: 'REAR (V2)',   cls: 'cyan', fn: () => State.value2 + ' cm', alert: () => State.value2 >= CONFIG.minValidValue && State.value2 <= CONFIG.buzzerThreshold },
    { id: 'c-bz',  label: 'BUZZER',      cls: '',     fn: () => State.buzzerActive ? 'ALERT ON' : 'SAFE', alert: () => State.buzzerActive },
    { id: 'c-tgt', label: 'TARGETS',     cls: 'cyan', fn: () => String(Engine.activeTargetCount(Date.now())) },
    { id: 'c-rt',  label: 'PKT RATE',    cls: '',     fn: () => State.ratePerSec.toFixed(1) + '/s' },
    { id: 'c-raw', label: 'LAST PACKET', cls: 'wide', small: true, fn: () => State.lastPacketRaw || 'WAITING...' }
  ];

  function buildTelemetry() {
    const el = document.getElementById('telemetry');
    el.innerHTML = '';
    for (const c of CARDS) {
      const card = document.createElement('div');
      card.className = 't-card' + (c.cls ? ' ' + c.cls : '');
      card.id = c.id;
      card.innerHTML = `<div class="t-label">${c.label}</div><div class="t-val${c.small ? ' mono-sm' : ''}">—</div>`;
      el.appendChild(card);
    }
  }

  function refreshTelemetry() {
    if (State.paused) return;
    for (const c of CARDS) {
      const card = document.getElementById(c.id);
      if (!card) continue;
      card.querySelector('.t-val').textContent = c.fn();
      if (c.alert) card.classList.toggle('alert-card', !!c.alert());
    }
  }

  function syncBranding() {
    document.getElementById('bar-school-name').textContent = CONFIG.schoolName;
    document.getElementById('bar-class-name').textContent = CONFIG.className;
    document.getElementById('bar-watermark').textContent = CONFIG.watermarkName;
    document.getElementById('btn-angle-mode').textContent = CONFIG.angleMode + '°';

    // Team Modal sync
    document.getElementById('modal-school-name').textContent = CONFIG.schoolName;
    document.getElementById('modal-class-name').textContent = CONFIG.className;
    document.getElementById('modal-project-title').textContent = CONFIG.projectTitle;
    document.getElementById('modal-watermark').textContent = CONFIG.watermarkName;

    const list = document.getElementById('modal-member-list');
    list.innerHTML = '';
    if (!CONFIG.members || CONFIG.members.length === 0) {
      list.innerHTML = '<div style="color:var(--muted);font-size:11px;text-align:center;padding:12px;">No members added yet. Add from Settings.</div>';
    } else {
      CONFIG.members.forEach(m => {
        const item = document.createElement('div');
        item.className = 'member-item';
        const initial = (m.name || '?').trim().charAt(0).toUpperCase();
        item.innerHTML = `
          <div class="member-avatar">${escapeHtml(initial)}</div>
          <div class="member-info">
            <div class="member-name">${escapeHtml(m.name)}</div>
            <div class="member-role">${escapeHtml(m.role || 'Team Member')}</div>
          </div>`;
        list.appendChild(item);
      });
    }
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, s => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[s]));
  }

  function updateBuzzerUI() {
    const pill = document.getElementById('buzzer-pill');
    document.body.classList.toggle('alert-active', State.buzzerActive);
    if (State.buzzerActive) {
      pill.classList.add('alert');
      pill.textContent = CONFIG.buzzerAudio ? 'BZ: ALERT!' : 'BZ: MUTE!';
    } else {
      pill.classList.remove('alert');
      pill.textContent = CONFIG.buzzerAudio ? 'BZ: SAFE' : 'BZ: OFF';
    }
  }

  function setConnectionState(s) {
    document.getElementById('conn-state').textContent = s;
    const dot = document.getElementById('conn-dot');
    dot.className = '';
    if (s === 'CONNECTED' || s === 'RECEIVING' || s === 'SIMULATION') dot.classList.add('ok');
    else if (s === 'CONNECTING' || s === 'NO DATA' || s === 'READY' || s === 'PREVIEW') dot.classList.add('warn');
  }

  function setModeBadge(mode) {
    const el = document.getElementById('mode-pill-overlay');
    el.className = '';
    if (mode === 'LIVE') { el.textContent = 'LIVE HARDWARE'; el.classList.add('live'); }
    else if (mode === 'SIM') { el.textContent = 'SIMULATION'; el.classList.add('sim'); }
    else { el.textContent = 'OFFLINE'; }
  }

  function onReading(n) {
    document.getElementById('live-hint').textContent =
      'AZ ' + String(Math.round(n.angle)).padStart(3, '0') + '° | F:' + n.value1 + ' R:' + n.value2;
  }

  function buildDock() {
    const dock = document.getElementById('dock-scroll');
    dock.innerHTML = '';

    function addBtn(label, cls, fn) {
      const b = document.createElement('button');
      b.className = 'c-btn' + (cls ? ' ' + cls : '');
      b.textContent = label;
      b.addEventListener('click', () => fn(b));
      dock.appendChild(b);
      return b;
    }

    addBtn('CONNECT', 'primary', () => Bridge.connect());
    addBtn('DISCONNECT', 'danger', () => Bridge.disconnect('DISCONNECTED'));
    addBtn('PAUSE', '', b => {
      State.paused = !State.paused;
      b.textContent = State.paused ? 'RESUME' : 'PAUSE';
      b.classList.toggle('amber-on', State.paused);
    });
    addBtn('SIMULATE', 'amber-on', b => {
      if (Simulation.active) { Simulation.stop(); b.textContent = 'SIMULATE'; }
      else { Simulation.start(); b.textContent = 'STOP SIM'; }
    });
    addBtn('CLEAR', '', () => { Engine.clear(); Stream.reset(); });
    addBtn(CONFIG.buzzerAudio ? 'SOUND: ON' : 'SOUND: OFF', CONFIG.buzzerAudio ? 'cyan-on' : '', b => {
      CONFIG.buzzerAudio = !CONFIG.buzzerAudio;
      saveConfig();
      b.textContent = CONFIG.buzzerAudio ? 'SOUND: ON' : 'SOUND: OFF';
      b.classList.toggle('cyan-on', CONFIG.buzzerAudio);
      updateBuzzerUI();
    });
    addBtn('TEAM', 'cyan-on', () => { syncBranding(); document.getElementById('team-modal').classList.add('open'); });
    addBtn('LOGS', '', () => { Diagnostics.renderAll(); document.getElementById('diag-modal').classList.add('open'); });
  }

  /* -------- SETTINGS PANEL BUILDER -------- */
  function buildSettings() {
    const body = document.getElementById('settings-body');
    body.innerHTML = '';

    const cap = txt => {
      const d = document.createElement('div');
      d.className = 'section-cap';
      d.textContent = txt;
      body.appendChild(d);
    };

    const row = (label, hint, control, colMode) => {
      const r = document.createElement('div');
      r.className = 'set-row' + (colMode ? ' col' : '');
      const l = document.createElement('div');
      l.className = 'set-label';
      l.innerHTML = escapeHtml(label) + (hint ? `<small>${escapeHtml(hint)}</small>` : '');
      r.appendChild(l);
      r.appendChild(control);
      body.appendChild(r);
    };

    const numIn = (val, min, max, onChange) => {
      const i = document.createElement('input');
      i.type = 'number'; i.className = 'set-input';
      i.min = min; i.max = max; i.value = val;
      i.addEventListener('change', () => {
        const v = Number(i.value);
        if (isFinite(v) && v >= min && v <= max) { onChange(v); saveConfig(); }
      });
      return i;
    };

    const txtIn = (val, onChange) => {
      const i = document.createElement('input');
      i.type = 'text'; i.className = 'set-input'; i.value = val;
      i.addEventListener('input', () => { onChange(i.value); saveConfig(); syncBranding(); });
      return i;
    };

    const selIn = (opts, val, onChange) => {
      const s = document.createElement('select');
      s.className = 'set-select';
      opts.forEach(([v, t]) => {
        const o = document.createElement('option');
        o.value = v; o.textContent = t; s.appendChild(o);
      });
      s.value = String(val);
      s.addEventListener('change', () => { onChange(s.value); saveConfig(); });
      return s;
    };

    // 1. Buzzer Settings
    cap('BUZZER & ALERT SYSTEM');
    row('Buzzer Alert Range (cm)', 'Triggers red alert & beep when object is closer',
      numIn(CONFIG.buzzerThreshold, 5, 400, v => { CONFIG.buzzerThreshold = v; }));
    row('Buzzer Sensor Source', 'Which ultrasonic sensor triggers alarm',
      selIn([['both', 'Both (V1 & V2)'], ['v1', 'Front Only (V1)'], ['v2', 'Rear Only (V2)']],
        CONFIG.buzzerSource, v => { CONFIG.buzzerSource = v; }));
    row('Phone Speaker Beep', 'Play radar alert sound from phone',
      selIn([['true', 'Enabled'], ['false', 'Muted']], CONFIG.buzzerAudio, v => {
        CONFIG.buzzerAudio = (v === 'true');
        updateBuzzerUI();
        buildDock();
      }));

    // 2. Radar Settings
    cap('RADAR & HARDWARE');
    row('Sweep Arc Mode', 'Switch between 360° circle and 180° half radar',
      selIn([['360', '360° Full'], ['180', '180° Half']], CONFIG.angleMode, v => {
        CONFIG.angleMode = Number(v);
        Engine.clear();
        syncBranding();
      }));
    row('Dual Sensor Plotting', 'Plot V2 opposite (angle+180°) in 360° mode',
      selIn([['true', 'Dual (V1 + V2)'], ['false', 'Single (V1 Only)']], CONFIG.dualSensor, v => {
        CONFIG.dualSensor = (v === 'true');
      }));
    row('Maximum Sensor Range (cm)', 'Matches ultrasonic sensor max distance',
      numIn(CONFIG.maxRange, 40, 2000, v => { CONFIG.maxRange = v; }));
    row('USB Baud Rate', 'Must match Arduino Serial.begin()',
      numIn(CONFIG.baudRate, 300, 115200, v => { CONFIG.baudRate = v; }));

    // 3. School & Watermark
    cap('SCHOOL & PROJECT BRANDING');
    row('School Name', 'Shown on top bar & project manifest',
      txtIn(CONFIG.schoolName, v => { CONFIG.schoolName = v; }), true);
    row('Class / Section', '',
      txtIn(CONFIG.className, v => { CONFIG.className = v; }), true);
    row('Project Title', '',
      txtIn(CONFIG.projectTitle, v => { CONFIG.projectTitle = v; }), true);
    row('Developer Watermark', 'Top-right professional credit',
      txtIn(CONFIG.watermarkName, v => { CONFIG.watermarkName = v; }), true);

    // 4. Member Manager
    cap('MANAGE PROJECT MEMBERS');
    const mList = document.createElement('div');
    mList.className = 'member-list';

    function renderEditMembers() {
      mList.innerHTML = '';
      CONFIG.members.forEach((m, idx) => {
        const item = document.createElement('div');
        item.className = 'member-item';
        item.innerHTML = `
          <div class="member-info">
            <div class="member-name">${escapeHtml(m.name)}</div>
            <div class="member-role">${escapeHtml(m.role || 'Member')}</div>
          </div>`;
        const del = document.createElement('button');
        del.className = 'member-del';
        del.textContent = '×';
        del.addEventListener('click', () => {
          CONFIG.members.splice(idx, 1);
          saveConfig();
          syncBranding();
          renderEditMembers();
        });
        item.appendChild(del);
        mList.appendChild(item);
      });
    }
    renderEditMembers();
    body.appendChild(mList);

    // Add New Member Form
    const addBox = document.createElement('div');
    addBox.className = 'add-member-grid';
    const nameIn = document.createElement('input');
    nameIn.className = 'set-input'; nameIn.placeholder = 'Member Name';
    const roleIn = document.createElement('input');
    roleIn.className = 'set-input'; roleIn.placeholder = 'Role (e.g. Hardware)';
    const addBtn = document.createElement('button');
    addBtn.className = 'add-member-btn';
    addBtn.textContent = '+ ADD TEAM MEMBER';
    addBtn.addEventListener('click', () => {
      const n = nameIn.value.trim();
      if (!n) return;
      CONFIG.members.push({ name: n, role: roleIn.value.trim() || 'Project Member' });
      nameIn.value = ''; roleIn.value = '';
      saveConfig();
      syncBranding();
      renderEditMembers();
    });
    addBox.appendChild(nameIn);
    addBox.appendChild(roleIn);
    addBox.appendChild(addBtn);
    body.appendChild(addBox);
  }

  function bindEvents() {
    // Top 180° / 360° instant switch
    document.getElementById('btn-angle-mode').addEventListener('click', () => {
      CONFIG.angleMode = CONFIG.angleMode === 360 ? 180 : 360;
      saveConfig();
      Engine.clear();
      syncBranding();
      Diagnostics.info('Switched radar view to ' + CONFIG.angleMode + '°');
    });

    // Top Buzzer pill toggles sound mute
    document.getElementById('buzzer-pill').addEventListener('click', () => {
      BuzzerSound.unlock();
      CONFIG.buzzerAudio = !CONFIG.buzzerAudio;
      saveConfig();
      updateBuzzerUI();
      buildDock();
    });

    // Open Team Modal from School Bar
    document.getElementById('btn-open-team').addEventListener('click', () => {
      syncBranding();
      document.getElementById('team-modal').classList.add('open');
    });
    document.getElementById('team-close').addEventListener('click', () => {
      document.getElementById('team-modal').classList.remove('open');
    });
    document.getElementById('team-goto-settings').addEventListener('click', () => {
      document.getElementById('team-modal').classList.remove('open');
      buildSettings();
      document.getElementById('settings-modal').classList.add('open');
    });

    // Settings Modal
    document.getElementById('btn-settings').addEventListener('click', () => {
      buildSettings();
      document.getElementById('settings-modal').classList.add('open');
    });
    document.getElementById('settings-close').addEventListener('click', () => {
      document.getElementById('settings-modal').classList.remove('open');
      syncBranding();
      Renderer.resize();
    });

    // Diagnostics Modal
    document.getElementById('diag-close').addEventListener('click', () => {
      document.getElementById('diag-modal').classList.remove('open');
    });
  }

  function init() {
    buildTelemetry();
    buildDock();
    syncBranding();
    updateBuzzerUI();
    bindEvents();
    setInterval(refreshTelemetry, 200);
  }

  return { init, setConnectionState, setModeBadge, onReading, updateBuzzerUI };
})();

/* ============================== INIT =================================== */
function boot() {
  UI.init();
  Renderer.init();
  Bridge.init();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();

})();
