/* =========================================================================
 * TACTICAL RADAR HUD SYSTEM — app.js (Ultra Pro Max Edition)
 * Permanent Author Credit: Mohammad Arshad (Locked)
 * Arduino Serial Protocol (UNCHANGED): "ANGLE,VALUE1,VALUE2."
 * ========================================================================= */
(function () {
'use strict';

// Permanently locked developer identity (non-editable)
const LOCKED_AUTHOR = Object.freeze('Mohammad Arshad');
const STORAGE_KEY = 'radar_hud_arshad_v3';

/* ============================== SVG ICONS ============================== */
const ICONS = {
  buzzerOn: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path></svg>`,
  buzzerAlert: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>`,
  buzzerMuted: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>`
};

/* ============================== DEFAULT CONFIG ========================= */
const DEFAULT_CONFIG = {
  baudRate: 9600,
  maxRange: 400,               // 400 cm max range
  minValidValue: 1,
  angleMode: 360,              // 360 or 180
  dualSensor: true,            // V1 Front, V2 Rear (angle+180)
  buzzerThreshold: 25,         // 25 cm buzzer limit
  buzzerSource: 'both',        // 'both' | 'v1' | 'v2'
  buzzerAudio: true,           // Phone tactical beep
  targetLifetimeMs: 3600,
  trailLifetimeMs: 4200,
  sweepSmoothing: 0.35,
  gridRings: 4,
  schoolName: 'R.M. Gyan Dayini Inter College, Rajajipuram, Rajapur, Lakhimpur Kheri',
  className: 'Class 12-A',
  projectTitle: 'Arduino Dual-Sensor Ultrasonic Radar & Buzzer Alert System',
  members: [
    { name: 'Mohammad Arshad', role: 'Lead Developer, UI & Hardware' }
  ]
};

function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    return Object.assign(JSON.parse(JSON.stringify(DEFAULT_CONFIG)), JSON.parse(raw));
  } catch (e) {
    return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }
}

function saveConfig() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(CONFIG)); } catch (e) {}
}

const CONFIG = loadConfig();

/* ============================== STATE ================================== */
const State = {
  conn: 'READY',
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
  buzzerMinDist: 400,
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
    const ratio = Math.max(0.15, Math.min(1, distance / Math.max(1, CONFIG.buzzerThreshold)));
    const interval = 120 + ratio * 220;
    if (now - lastBeep < interval) return;
    lastBeep = now;

    ensureCtx();
    if (!ctx) return;
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(1250 + (1 - ratio) * 600, ctx.currentTime);
      gain.gain.setValueAtTime(0.12, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.08);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.085);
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
      Diagnostics.err('Android USB Bridge not detected. Tap SIMULATE to test UI.');
      return false;
    }
    if (State.mode === 'SIM') Simulation.stop();
    setConn('CONNECTING');
    Diagnostics.info('Opening USB serial @ ' + CONFIG.baudRate + ' baud...');
    try {
      const res = native.connect(CONFIG.baudRate);
      Diagnostics.info('Bridge: ' + res);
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
      Diagnostics.err('Bridge error: ' + e.message);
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
          Diagnostics.err('USB cable detached.');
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
      Diagnostics.warn('Browser preview mode — tap SIMULATE.');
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
    if (parts.length < 2 || parts.length > 6) { State.packetsInvalid++; return; }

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
    if (CONFIG.angleMode === 180) return Math.max(0, Math.min(180, a));
    return ((a % 360) + 360) % 360;
  }

  function recordTarget(sensorTag, angleDeg, dist, now) {
    if (dist < CONFIG.minValidValue || dist >= CONFIG.maxRange - 1) return;
    const a = normAngle(angleDeg);
    const bin = sensorTag + '_' + Math.round(a / 3);
    const isDanger = dist <= CONFIG.buzzerThreshold;

    let t = targets.get(bin);
    if (!t) {
      t = { sensor: sensorTag, angle: a, dist, t: now, danger: isDanger, trail: [] };
      targets.set(bin, t);
    } else {
      t.dist = t.dist * 0.4 + dist * 0.6;
      t.angle = a;
      t.t = now;
      t.danger = isDanger;
    }

    const last = t.trail[t.trail.length - 1];
    if (!last || now - last.t > 120) {
      t.trail.push({ angle: a, dist: t.dist, t: now });
      if (t.trail.length > 14) t.trail.shift();
    }
  }

  function evaluateBuzzer(v1, v2, now) {
    const v1Hit = v1 >= CONFIG.minValidValue && v1 <= CONFIG.buzzerThreshold;
    const v2Hit = v2 >= CONFIG.minValidValue && v2 <= CONFIG.buzzerThreshold;
    let triggered = false;
    let minDist = CONFIG.maxRange;

    if (CONFIG.buzzerSource === 'both') {
      triggered = v1Hit || v2Hit;
      if (v1Hit && v2Hit) minDist = Math.min(v1, v2);
      else if (v1Hit) minDist = v1;
      else if (v2Hit) minDist = v2;
    } else if (CONFIG.buzzerSource === 'v1') {
      triggered = v1Hit; minDist = v1;
    } else {
      triggered = v2Hit; minDist = v2;
    }

    if (triggered) {
      State.buzzerActive = true;
      State.buzzerMinDist = Math.round(minDist);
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

  function angleToXY(angleDeg, radius) {
    if (CONFIG.angleMode === 180) {
      const rad = -angleDeg * DEG2RAD;
      return { x: Math.cos(rad) * radius, y: Math.sin(rad) * radius };
    }
    const rad = (angleDeg - 90) * DEG2RAD;
    return { x: Math.cos(rad) * radius, y: Math.sin(rad) * radius };
  }

  return {
    ingest, prune, clear, angleToXY, activeTargetCount,
    get sweepAngle() { return sweepAngle; },
    get targets() { return targets; }
  };
})();

/* ============================== ULTRA PRO CANVAS RENDERER ============== */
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
    const cy = is180 ? H - 58 : H / 2;
    const R = is180
      ? Math.max(60, Math.min(W / 2 - 22, H - 102))
      : Math.max(60, Math.min(W, H) / 2 - 22);

    const rgb = State.buzzerActive ? '255, 30, 66' : '0, 255, 178';

    // Outer Ambient Radar Aura
    const aura = ctx.createRadialGradient(cx, cy, R * 0.75, cx, cy, R * 1.15);
    aura.addColorStop(0, `rgba(${rgb}, 0.14)`);
    aura.addColorStop(1, `rgba(${rgb}, 0)`);
    ctx.fillStyle = aura;
    ctx.beginPath();
    if (is180) { ctx.moveTo(cx, cy); ctx.arc(cx, cy, R * 1.15, Math.PI, Math.PI * 2); ctx.closePath(); }
    else { ctx.arc(cx, cy, R * 1.15, 0, Math.PI * 2); }
    ctx.fill();

    // Inner Tactical Scope Fill
    const bg = ctx.createRadialGradient(cx, cy, R * 0.04, cx, cy, R);
    bg.addColorStop(0, State.buzzerActive ? 'rgba(65, 8, 22, 0.85)' : 'rgba(6, 42, 54, 0.82)');
    bg.addColorStop(0.7, 'rgba(3, 18, 28, 0.92)');
    bg.addColorStop(1, 'rgba(1, 7, 14, 0.98)');
    ctx.fillStyle = bg;
    ctx.beginPath();
    if (is180) { ctx.moveTo(cx, cy); ctx.arc(cx, cy, R, Math.PI, Math.PI * 2); ctx.closePath(); }
    else { ctx.arc(cx, cy, R, 0, Math.PI * 2); }
    ctx.fill();

    // 25 cm Buzzer Danger Zone Core
    const bzR = Math.max(14, Math.min(R, R * (CONFIG.buzzerThreshold / CONFIG.maxRange)));
    ctx.fillStyle = State.buzzerActive ? 'rgba(255, 30, 66, 0.28)' : 'rgba(255, 30, 66, 0.1)';
    ctx.beginPath();
    if (is180) { ctx.moveTo(cx, cy); ctx.arc(cx, cy, bzR, Math.PI, Math.PI * 2); ctx.closePath(); }
    else { ctx.arc(cx, cy, bzR, 0, Math.PI * 2); }
    ctx.fill();

    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = State.buzzerActive ? 'rgba(255, 75, 105, 0.98)' : 'rgba(255, 30, 66, 0.6)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    if (is180) ctx.arc(cx, cy, bzR, Math.PI, Math.PI * 2);
    else ctx.arc(cx, cy, bzR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    drawGrid(cx, cy, R, is180, rgb);
    drawTargets(cx, cy, R, now);
    if (State.mode === 'LIVE' || State.mode === 'SIM') {
      drawSweep(cx, cy, R, is180, rgb);
    }
    drawCenterHub(cx, cy, rgb, now);
    drawBottomHud(cx, cy, R, is180);
  }

  function drawGrid(cx, cy, R, is180, rgb) {
    const rings = CONFIG.gridRings;
    for (let i = 1; i <= rings; i++) {
      const rr = (R * i) / rings;
      ctx.lineWidth = i === rings ? 1.8 : 1;
      ctx.strokeStyle = i === rings ? `rgba(${rgb}, 0.65)` : `rgba(${rgb}, 0.16)`;
      ctx.beginPath();
      if (is180) ctx.arc(cx, cy, rr, Math.PI, Math.PI * 2);
      else ctx.arc(cx, cy, rr, 0, Math.PI * 2);
      ctx.stroke();

      // Clear "cm" range pill labels
      const distTxt = Math.round((CONFIG.maxRange * i) / rings) + ' cm';
      ctx.font = '700 9px monospace';
      ctx.fillStyle = `rgba(${rgb}, 0.78)`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(distTxt, cx + 5, cy - rr + 9);
    }

    // Outer Compass Bezel Ticks
    const maxDeg = is180 ? 180 : 360;
    for (let a = 0; a <= maxDeg; a += 5) {
      if (!is180 && a === 360) continue;
      const major = a % 30 === 0;
      const mid = a % 15 === 0;
      const inner = R - (major ? 10 : mid ? 6 : 3);
      const p1 = Engine.angleToXY(a, inner);
      const p2 = Engine.angleToXY(a, R);
      ctx.lineWidth = major ? 1.4 : 0.9;
      ctx.strokeStyle = major ? `rgba(${rgb}, 0.7)` : `rgba(${rgb}, 0.22)`;
      ctx.beginPath();
      ctx.moveTo(cx + p1.x, cy + p1.y);
      ctx.lineTo(cx + p2.x, cy + p2.y);
      ctx.stroke();
    }

    // Spokes & Degree Labels
    const step = is180 ? 30 : 45;
    for (let a = 0; a <= maxDeg; a += step) {
      if (!is180 && a === 360) continue;
      const p = Engine.angleToXY(a, R);
      ctx.lineWidth = 1;
      ctx.strokeStyle = `rgba(${rgb}, 0.13)`;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + p.x, cy + p.y);
      ctx.stroke();

      const lp = Engine.angleToXY(a, R + 12);
      ctx.fillStyle = 'rgba(175, 222, 238, 0.9)';
      ctx.font = '800 9.5px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(a + '°', cx + lp.x, cy + lp.y);
    }

    if (is180) {
      ctx.strokeStyle = `rgba(${rgb}, 0.7)`;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(cx - R, cy);
      ctx.lineTo(cx + R, cy);
      ctx.stroke();
    }
  }

  function drawSweep(cx, cy, R, is180, rgb) {
    const a = Engine.sweepAngle;
    const trailArc = is180 ? 32 : 48;
    const steps = 16;
    for (let i = 0; i < steps; i++) {
      const a1 = a - (trailArc * i) / steps;
      const a2 = a - (trailArc * (i + 1)) / steps;
      if (is180 && (a1 < 0 || a2 < 0)) continue;
      const alpha = (1 - i / steps) * 0.26;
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

    // Main Glowing Beam
    const head = Engine.angleToXY(a, R);
    ctx.save();
    ctx.shadowColor = `rgba(${rgb}, 0.9)`;
    ctx.shadowBlur = 10;
    ctx.strokeStyle = `rgba(${rgb}, 1)`;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + head.x, cy + head.y);
    ctx.stroke();
    ctx.restore();

    // Rear Sensor Beam (360° dual mode)
    if (!is180 && CONFIG.dualSensor) {
      const rear = Engine.angleToXY((a + 180) % 360, R);
      ctx.strokeStyle = 'rgba(0, 217, 255, 0.58)';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([5, 5]);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + rear.x, cy + rear.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(cx + head.x, cy + head.y, 3.2, 0, Math.PI * 2);
    ctx.fill();
  }

  function drawTargets(cx, cy, R, now) {
    for (const t of Engine.targets.values()) {
      const age = now - t.t;
      if (age > CONFIG.targetLifetimeMs) continue;
      const fade = Math.max(0.1, 1 - age / CONFIG.targetLifetimeMs);
      const rr = Math.min(R, (R * t.dist) / CONFIG.maxRange);
      const p = Engine.angleToXY(t.angle, rr);
      const x = cx + p.x;
      const y = cy + p.y;

      // Trail dots
      for (let i = 0; i < t.trail.length; i++) {
        const tr = t.trail[i];
        const trFade = Math.max(0, 1 - (now - tr.t) / CONFIG.trailLifetimeMs);
        const trP = Engine.angleToXY(tr.angle, Math.min(R, (R * tr.dist) / CONFIG.maxRange));
        ctx.fillStyle = t.danger
          ? `rgba(255, 30, 66, ${(0.4 * trFade).toFixed(2)})`
          : `rgba(0, 217, 255, ${(0.35 * trFade).toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(cx + trP.x, cy + trP.y, 2, 0, Math.PI * 2);
        ctx.fill();
      }

      const rgb = t.danger ? '255, 30, 66' : (t.sensor === 'R' ? '0, 217, 255' : '0, 255, 178');
      const sz = t.danger ? 5.5 : 4.2;

      // Glow Halo
      const g = ctx.createRadialGradient(x, y, 0, x, y, sz * 4.5);
      g.addColorStop(0, `rgba(${rgb}, ${(0.75 * fade).toFixed(2)})`);
      g.addColorStop(1, `rgba(${rgb}, 0)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, sz * 4.5, 0, Math.PI * 2);
      ctx.fill();

      // Core Target Dot
      ctx.fillStyle = `rgba(${rgb}, ${fade.toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(x, y, sz, 0, Math.PI * 2);
      ctx.fill();

      // Tactical Crosshair + Live "XX cm" Tag on every fresh detection
      if (age < 1500) {
        const b = t.danger ? 11 : 8;
        ctx.strokeStyle = `rgba(${rgb}, ${(0.9 * fade).toFixed(2)})`;
        ctx.lineWidth = t.danger ? 1.5 : 1;
        // Corner reticle brackets
        ctx.beginPath();
        ctx.moveTo(x - b, y - b + 4); ctx.lineTo(x - b, y - b); ctx.lineTo(x - b + 4, y - b);
        ctx.moveTo(x + b - 4, y - b); ctx.lineTo(x + b, y - b); ctx.lineTo(x + b, y - b + 4);
        ctx.moveTo(x - b, y + b - 4); ctx.lineTo(x - b, y + b); ctx.lineTo(x - b + 4, y + b);
        ctx.moveTo(x + b - 4, y + b); ctx.lineTo(x + b, y + b); ctx.lineTo(x + b, y + b - 4);
        ctx.stroke();

        // Distance cm pill label
        const tag = Math.round(t.dist) + ' cm';
        ctx.font = '800 9.5px monospace';
        const tw = ctx.measureText(tag).width + 8;
        const tx = Math.min(W - tw - 6, x + b + 4);
        const ty = Math.max(14, y - 6);
        ctx.fillStyle = t.danger ? 'rgba(130, 8, 28, 0.9)' : 'rgba(4, 18, 30, 0.86)';
        ctx.fillRect(tx, ty - 8, tw, 14);
        ctx.strokeStyle = `rgba(${rgb}, 0.7)`;
        ctx.lineWidth = 0.8;
        ctx.strokeRect(tx, ty - 8, tw, 14);
        ctx.fillStyle = t.danger ? '#ffd1d9' : '#e8faf4';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(tag, tx + 4, ty - 1);
      }
    }
  }

  function drawCenterHub(cx, cy, rgb, now) {
    // Pulsing ping wave on active alert
    if (State.buzzerActive) {
      const k = (now % 900) / 900;
      ctx.strokeStyle = `rgba(255, 30, 66, ${(1 - k).toFixed(2)})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, 8 + k * 34, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.fillStyle = `rgba(${rgb}, 1)`;
    ctx.beginPath();
    ctx.arc(cx, cy, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }

  function drawBottomHud(cx, cy, R, is180) {
    const y = H - 8;
    ctx.font = '700 9.5px monospace';
    ctx.fillStyle = 'rgba(0, 255, 178, 0.78)';
    ctx.textAlign = 'right';
    ctx.fillText('MAX ' + CONFIG.maxRange + ' cm  |  AZ ' + String(Math.round(Engine.sweepAngle)).padStart(3, '0') + '°', W - 14, y);
  }

  return { init, resize };
})();

/* ============================== SIMULATION MODE ======================== */
const Simulation = (function () {
  let timer = null;
  let angle = 0;
  let dir = 1;
  const mockTargets = [
    { a: 45,  d: 18,  back: false },  // Inside 25 cm -> triggers Buzzer!
    { a: 130, d: 185, back: false },
    { a: 75,  d: 260, back: true }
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
      if (Math.abs(angle - m.a) < 7) {
        const jitter = Math.round((Math.random() - 0.5) * 4);
        if (!m.back) v1 = Math.max(5, m.d + jitter);
        else v2 = Math.max(5, m.d + jitter);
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
    Diagnostics.info('Simulation running (targets at 18 cm, 185 cm, 260 cm).');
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
    { id: 'c-ang', label: 'ANGLE',       cls: '',     val: () => String(Math.round(State.currentAngle)).padStart(3, '0'), unit: '°' },
    { id: 'c-v1',  label: 'FRONT (V1)',  cls: '',     val: () => String(Math.round(State.value1)), unit: 'cm',
      bar: () => Math.max(4, 100 - (State.value1 / CONFIG.maxRange) * 100),
      alert: () => State.value1 >= CONFIG.minValidValue && State.value1 <= CONFIG.buzzerThreshold },
    { id: 'c-v2',  label: 'REAR (V2)',   cls: 'cyan', val: () => String(Math.round(State.value2)), unit: 'cm',
      bar: () => Math.max(4, 100 - (State.value2 / CONFIG.maxRange) * 100),
      alert: () => State.value2 >= CONFIG.minValidValue && State.value2 <= CONFIG.buzzerThreshold },
    { id: 'c-bz',  label: 'BUZZER',      cls: '',     val: () => State.buzzerActive ? 'ON' : 'SAFE',
      unit: () => State.buzzerActive ? (State.buzzerMinDist + ' cm') : ('≤' + CONFIG.buzzerThreshold + ' cm'),
      alert: () => State.buzzerActive },
    { id: 'c-tgt', label: 'TARGETS',     cls: 'cyan', val: () => String(Engine.activeTargetCount(Date.now())), unit: 'LOCK' },
    { id: 'c-rt',  label: 'DATA RATE',   cls: '',     val: () => State.ratePerSec.toFixed(1), unit: 'pkt/s' },
    { id: 'c-raw', label: 'RAW SERIAL',  cls: 'wide', small: true, val: () => State.lastPacketRaw || 'WAITING...', unit: '' }
  ];

  function buildTelemetry() {
    const el = document.getElementById('telemetry');
    el.innerHTML = '';
    for (const c of CARDS) {
      const card = document.createElement('div');
      card.className = 't-card' + (c.cls ? ' ' + c.cls : '');
      card.id = c.id;
      card.innerHTML =
        `<div class="t-label">${c.label}</div>` +
        `<div class="t-val${c.small ? ' mono-sm' : ''}"><span class="v-num">—</span><span class="unit"></span></div>` +
        (c.bar ? `<div class="t-bar-track"><div class="t-bar-fill"></div></div>` : '');
      el.appendChild(card);
    }
  }

  function refreshTelemetry() {
    if (State.paused) return;
    for (const c of CARDS) {
      const card = document.getElementById(c.id);
      if (!card) continue;
      card.querySelector('.v-num').textContent = c.val();
      const u = typeof c.unit === 'function' ? c.unit() : c.unit;
      card.querySelector('.unit').textContent = u || '';
      if (c.bar) {
        const pct = Math.max(0, Math.min(100, c.bar()));
        card.querySelector('.t-bar-fill').style.width = pct + '%';
      }
      if (c.alert) card.classList.toggle('alert-card', !!c.alert());
    }
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, s => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[s]));
  }

  function syncBranding() {
    document.getElementById('bar-school-name').textContent = CONFIG.schoolName;
    document.getElementById('bar-class-name').textContent = CONFIG.className;
    document.getElementById('btn-angle-mode').textContent = CONFIG.angleMode + '°';

    document.getElementById('modal-school-name').textContent = CONFIG.schoolName;
    document.getElementById('modal-class-name').textContent = CONFIG.className;
    document.getElementById('modal-project-title').textContent = CONFIG.projectTitle;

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
    updateBuzzerUI();
  }

  function updateBuzzerUI() {
    const pill = document.getElementById('buzzer-pill');
    const iconSlot = document.getElementById('buzzer-icon-slot');
    const pillTxt = document.getElementById('buzzer-pill-text');
    const podIcon = document.getElementById('pod-icon-slot');
    const podState = document.getElementById('hud-bz-state');
    const podDist = document.getElementById('hud-bz-dist');
    const bannerTxt = document.getElementById('alert-banner-text');

    document.body.classList.toggle('alert-active', State.buzzerActive);
    pill.classList.remove('alert', 'muted');

    if (State.buzzerActive) {
      pill.classList.add('alert');
      iconSlot.innerHTML = ICONS.buzzerAlert;
      podIcon.innerHTML = ICONS.buzzerAlert;
      pillTxt.textContent = State.buzzerMinDist + ' cm';
      podState.textContent = 'BUZZER ON!';
      podDist.textContent = 'OBJECT @ ' + State.buzzerMinDist + ' cm';
      bannerTxt.textContent = 'BUZZER ALERT • OBJECT AT ' + State.buzzerMinDist + ' cm';
    } else if (!CONFIG.buzzerAudio) {
      pill.classList.add('muted');
      iconSlot.innerHTML = ICONS.buzzerMuted;
      podIcon.innerHTML = ICONS.buzzerMuted;
      pillTxt.textContent = 'MUTED';
      podState.textContent = 'BUZZER MUTE';
      podDist.textContent = 'LIMIT ≤ ' + CONFIG.buzzerThreshold + ' cm';
    } else {
      iconSlot.innerHTML = ICONS.buzzerOn;
      podIcon.innerHTML = ICONS.buzzerOn;
      pillTxt.textContent = 'SAFE';
      podState.textContent = 'BUZZER SAFE';
      podDist.textContent = 'LIMIT ≤ ' + CONFIG.buzzerThreshold + ' cm';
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
      'AZ ' + String(Math.round(n.angle)).padStart(3, '0') + '° • F: ' + Math.round(n.value1) + ' cm • R: ' + Math.round(n.value2) + ' cm';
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
    addBtn('SIMULATE', 'amber-on', b => {
      if (Simulation.active) { Simulation.stop(); b.textContent = 'SIMULATE'; }
      else { Simulation.start(); b.textContent = 'STOP SIM'; }
    });
    addBtn('PAUSE', '', b => {
      State.paused = !State.paused;
      b.textContent = State.paused ? 'RESUME' : 'PAUSE';
      b.classList.toggle('amber-on', State.paused);
    });
    addBtn('CLEAR', '', () => { Engine.clear(); Stream.reset(); });
    addBtn('TEAM', 'cyan-on', () => { syncBranding(); document.getElementById('team-modal').classList.add('open'); });
    addBtn('LOGS', '', () => { Diagnostics.renderAll(); document.getElementById('diag-modal').classList.add('open'); });
  }

  /* -------- SETTINGS PANEL (AUTHOR WATERMARK PERMANENTLY LOCKED) -------- */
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
        if (isFinite(v) && v >= min && v <= max) { onChange(v); saveConfig(); syncBranding(); }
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
      s.addEventListener('change', () => { onChange(s.value); saveConfig(); syncBranding(); });
      return s;
    };

    // 1. Buzzer System
    cap('BUZZER & ALERT SYSTEM');
    row('Buzzer Limit (cm)', 'Default 25 cm — red alert & buzzer icon trigger',
      numIn(CONFIG.buzzerThreshold, 2, 400, v => { CONFIG.buzzerThreshold = v; }));
    row('Buzzer Sensor Source', 'Select active proximity sensor',
      selIn([['both', 'Both (V1 & V2)'], ['v1', 'Front (V1)'], ['v2', 'Rear (V2)']],
        CONFIG.buzzerSource, v => { CONFIG.buzzerSource = v; }));
    row('Phone Speaker Beep', 'Play tactical beep alongside hardware buzzer',
      selIn([['true', 'Sound ON'], ['false', 'Muted']], CONFIG.buzzerAudio, v => {
        CONFIG.buzzerAudio = (v === 'true');
        updateBuzzerUI();
      }));

    // 2. Radar Hardware
    cap('RADAR CALIBRATION');
    row('Max Range (cm)', 'Default 400 cm for ultrasonic sensor',
      numIn(CONFIG.maxRange, 40, 2000, v => { CONFIG.maxRange = v; }));
    row('Radar View Mode', 'Switch full 360° or half 180° arc',
      selIn([['360', '360° Full'], ['180', '180° Half']], CONFIG.angleMode, v => {
        CONFIG.angleMode = Number(v);
        Engine.clear();
      }));
    row('Dual Sensor Mode', 'Plot V2 on rear opposite side (360°)',
      selIn([['true', 'Dual (V1 + V2)'], ['false', 'Single (V1)']], CONFIG.dualSensor, v => {
        CONFIG.dualSensor = (v === 'true');
      }));
    row('USB Baud Rate', 'Must match Arduino firmware',
      numIn(CONFIG.baudRate, 300, 115200, v => { CONFIG.baudRate = v; }));

    // 3. School Branding (Developer name is locked and NOT editable here)
    cap('SCHOOL & EXHIBITION DETAILS');
    row('School Name', 'Editable for school banner',
      txtIn(CONFIG.schoolName, v => { CONFIG.schoolName = v; }), true);
    row('Class / Section', '',
      txtIn(CONFIG.className, v => { CONFIG.className = v; }), true);
    row('Project Title', '',
      txtIn(CONFIG.projectTitle, v => { CONFIG.projectTitle = v; }), true);

    // 4. Member Manager
    cap('PROJECT TEAM MEMBERS');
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
          saveConfig(); syncBranding(); renderEditMembers();
        });
        item.appendChild(del);
        mList.appendChild(item);
      });
    }
    renderEditMembers();
    body.appendChild(mList);

    const addBox = document.createElement('div');
    addBox.className = 'add-member-grid';
    const nameIn = document.createElement('input');
    nameIn.className = 'set-input'; nameIn.placeholder = 'Member Name';
    const roleIn = document.createElement('input');
    roleIn.className = 'set-input'; roleIn.placeholder = 'Role (e.g. Circuit)';
    const addBtn = document.createElement('button');
    addBtn.className = 'add-member-btn';
    addBtn.textContent = '+ ADD TEAM MEMBER';
    addBtn.addEventListener('click', () => {
      const n = nameIn.value.trim();
      if (!n) return;
      CONFIG.members.push({ name: n, role: roleIn.value.trim() || 'Team Member' });
      nameIn.value = ''; roleIn.value = '';
      saveConfig(); syncBranding(); renderEditMembers();
    });
    addBox.appendChild(nameIn);
    addBox.appendChild(roleIn);
    addBox.appendChild(addBtn);
    body.appendChild(addBox);

    // Locked Author Footer inside Settings
    const credit = document.createElement('div');
    credit.className = 'locked-credit-box';
    credit.innerHTML = `<span>🔒 Developer Credit Locked:</span> <strong>${LOCKED_AUTHOR}</strong>`;
    body.appendChild(credit);
  }

  function bindEvents() {
    document.getElementById('btn-angle-mode').addEventListener('click', () => {
      CONFIG.angleMode = CONFIG.angleMode === 360 ? 180 : 360;
      saveConfig();
      Engine.clear();
      syncBranding();
      Diagnostics.info('Switched view to ' + CONFIG.angleMode + '°');
    });

    document.getElementById('buzzer-pill').addEventListener('click', () => {
      BuzzerSound.unlock();
      CONFIG.buzzerAudio = !CONFIG.buzzerAudio;
      saveConfig();
      updateBuzzerUI();
    });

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

    document.getElementById('btn-settings').addEventListener('click', () => {
      buildSettings();
      document.getElementById('settings-modal').classList.add('open');
    });
    document.getElementById('settings-close').addEventListener('click', () => {
      document.getElementById('settings-modal').classList.remove('open');
      syncBranding();
      Renderer.resize();
    });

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
    setInterval(refreshTelemetry, 180);
  }

  return { init, setConnectionState, setModeBadge, onReading, updateBuzzerUI };
})();

/* ============================== BOOT =================================== */
function boot() {
  UI.init();
  Renderer.init();
  Bridge.init();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();

})();
