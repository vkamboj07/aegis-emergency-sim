/* AEGIS browser control centre.
 *
 * The server owns the simulation and does the geometry: every position in a
 * state payload is already projected into the 800x720 map space that
 * aegis/core/geo.py defines, which is the same space the Pygame build draws
 * in. This file therefore does no simulation and no projection. It polls,
 * draws, and sends commands.
 *
 * Two clocks:
 *   - a poll every POLL_MS, which is what makes simulated time pass at all
 *     (the server advances a session when it is asked for state);
 *   - requestAnimationFrame for drawing, which extrapolates between the last
 *     two polls so vehicles glide instead of stepping ten times a second.
 */
'use strict';

const POLL_MS = 100;            // how often state is fetched
const TOAST_MS = 4500;
const MAX_LOG = 120;
const MAX_EXTRAPOLATE = 2.0;    // poll intervals of dead reckoning before giving up
const STORE_KEY = 'aegis.session';

/* Events worth interrupting someone over, and how loud each one is. */
const TOAST_LEVEL = {
  resolved: 'good', repaired: 'good', breakdown: 'bad', random_event: 'bad',
  replan: 'info', rule: 'warn', escalation: 'warn', requeued: 'warn',
};

/* Map ink. The palette matches aegis/desktop/map_view.py. */
const C = {
  landDot: '#e2dbca', grid: '#dfd8c7',
  water: '#9ac6e2', waterEdge: '#70a4cc', hills: 'rgba(214,198,160,.55)',
  state: '#bcb199', roadCase: '#b09254', roadFill: '#f6d476',
  closedCase: '#821414', closedFill: '#d63a3a',
  ink: '#282832', inkSoft: '#706a5e', white: '#ffffff', select: '#0096d2',
  base: '#285aaa', ghostTrail: '#78787f',
};

const el = (id) => document.getElementById(id);
const api = {
  map: null, meta: null, id: null,
};

/* ---- state held between frames --------------------------------------- */
let cur = null;             // latest state payload
let prev = null;            // the one before, for extrapolation
let curAt = 0, prevAt = 0;  // performance.now() when each arrived
let cursor = -1;            // records already seen
let logLines = [];
let toasts = [];
let selected = { city: null, vehicle: null, road: null };
let hover = null;
let pointer = null;
let polling = false;
let stopped = false;

/* ====================================================================== *
 * Session lifecycle
 * ====================================================================== */

async function request(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (res.status === 404 && api.id && path.includes(api.id)) {
    // The run expired or the instance restarted. Start a fresh one rather
    // than leaving a dead page on screen.
    throw Object.assign(new Error('session expired'), { expired: true });
  }
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch { /* not JSON */ }
    throw Object.assign(new Error(detail), { status: res.status });
  }
  return res.status === 204 ? null : res.json();
}

async function newSession() {
  const data = await request('/api/sessions', { method: 'POST' });
  api.id = data.state.session;
  api.map = data.map;
  sessionStorage.setItem(STORE_KEY, api.id);
  cursor = -1;
  logLines = [];
  prev = null;
  accept(data.state);
  return data;
}

async function resumeOrCreate() {
  const saved = sessionStorage.getItem(STORE_KEY);
  if (saved) {
    try {
      api.map = await request(`/api/sessions/${saved}/map`);
      api.id = saved;
      accept(await request(`/api/sessions/${saved}/state?since=-1`));
      return;
    } catch (e) {
      // A saved run that the server no longer knows (it restarted, or it expired): start afresh.
      if (!e.expired && e.status !== 404) throw e;
    }
  }
  await newSession();
}

function boot(message, isError = false) {
  const curtain = el('boot');
  const msg = el('boot-msg');
  if (message === null) {
    curtain.hidden = true;
    el('app').hidden = false;
    return;
  }
  curtain.hidden = false;
  el('app').hidden = true;
  msg.textContent = message;
  msg.classList.toggle('error', isError);
  el('boot-retry').hidden = !isError;
}

async function start() {
  try {
    api.meta = await request('/api/meta');
    await resumeOrCreate();
    buildControls();
    boot(null);
    loadLlmStatus();
    initBase();
    resize();
    requestAnimationFrame(frame);
    poll();
  } catch (e) {
    boot(`Could not reach the AEGIS service: ${e.message}`, true);
  }
}

/* ---- polling --------------------------------------------------------- */
function accept(state) {
  // Keep the previous sample only if it is from the same run; a reset rewinds
  // the clock and extrapolating across that would fling vehicles backwards.
  prev = cur && cur.t <= state.t ? cur : null;
  prevAt = curAt;
  cur = state;
  curAt = performance.now();
  if (state.records && state.records.length) {
    ingestRecords(state.records);
  }
  cursor = state.cursor;
  renderPanel(state);
}

async function poll() {
  if (polling || stopped) return;
  polling = true;
  try {
    accept(await request(`/api/sessions/${api.id}/state?since=${cursor}`));
  } catch (e) {
    if (e.expired) {
      try { await newSession(); } catch { /* retried on the next tick */ }
    }
  } finally {
    polling = false;
    if (!stopped) setTimeout(poll, POLL_MS);
  }
}

/* A command returns the state it produced, so the page updates at once
 * instead of waiting for the next poll. */
async function command(path, body, method = 'POST') {
  try {
    const data = await request(`/api/sessions/${api.id}${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
    });
    accept(data && data.state ? data.state : data);
    return data;
  } catch (e) {
    if (e.expired) { await newSession(); return null; }
    pushToast(e.message, 'bad');
    return null;
  }
}

/* ====================================================================== *
 * Panel
 * ====================================================================== */

function option(value, label) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = label === undefined ? value : label;
  return o;
}

function buildControls() {
  const kind = el('kind');
  api.meta.incident_types.forEach((t) => kind.append(option(t)));

  const loc = el('location');
  api.map.cities.forEach((c) => loc.append(option(c.name)));
  loc.value = api.map.cities.some((c) => c.name === 'Cyber City') ? 'Cyber City' : api.map.cities[0].name;
  selected.city = loc.value;

  const vehicle = el('vehicle');
  cur.vehicles.forEach((v) => vehicle.append(option(v.name)));

  wireControls();
}

function form() {
  return {
    kind: el('kind').value,
    location: el('location').value,
    severity: Number(el('severity').value),
    people: Number(el('people').value),
  };
}


function wireControls() {
  el('severity').addEventListener('input', (e) => { el('sev-out').textContent = e.target.value; });
  el('people').addEventListener('input', (e) => { el('ppl-out').textContent = e.target.value; });
  el('location').addEventListener('change', (e) => { selected.city = e.target.value; });
  el('vehicle').addEventListener('change', (e) => { selected.vehicle = e.target.value; renderPanel(cur); });

  el('report').addEventListener('click', () => command('/incidents', form()));
  el('breakdown').addEventListener('click', () => {
    command(`/vehicles/${encodeURIComponent(el('vehicle').value)}/breakdown`, undefined);
  });
  el('close-ahead').addEventListener('click', () => {
    command(`/vehicles/${encodeURIComponent(el('vehicle').value)}/close-ahead`, undefined);
  });

  el('pause').addEventListener('click', () => command('/control', { paused: !cur.paused }));
  el('slower').addEventListener('click', () => changeSpeed(-1));
  el('faster').addEventListener('click', () => changeSpeed(1));
  el('reset').addEventListener('click', async () => {
    logLines = [];
    cursor = -1;
    await command('/reset', undefined);
  });
  el('demo').addEventListener('click', () => command('/demo', { name: 'delhi_showcase', reset: true }));

  el('scenario-form').addEventListener('submit', (e) => {
    e.preventDefault();
    runScenario(true);
  });
  el('scenario-preview').addEventListener('click', () => runScenario(false));
  el('lab-toggle').addEventListener('click', () => labSetOpen(el('lab').hidden));
  el('reader').addEventListener('change', loadLlmStatus);
  document.querySelectorAll('.chip[data-example]').forEach((chip) =>
    chip.addEventListener('click', () => {
      el('scenario').value = chip.dataset.example;
      runScenario(false);
    }));

  el('boot-retry').addEventListener('click', () => { stopped = false; start(); });
  document.addEventListener('keydown', onKey);
  window.addEventListener('resize', resize);
}

function changeSpeed(d) {
  const speeds = api.meta.speeds;
  const i = speeds.indexOf(cur.speed);
  const next = speeds[Math.max(0, Math.min(speeds.length - 1, (i < 0 ? speeds.indexOf(1) : i) + d))];
  if (next !== cur.speed) command('/control', { speed: next });
}


function onKey(e) {
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  const keys = {
    ' ': () => command('/control', { paused: !cur.paused }),
    '+': () => changeSpeed(1), '=': () => changeSpeed(1),
    '-': () => changeSpeed(-1), '_': () => changeSpeed(-1),
    Enter: () => command('/incidents', form()),
    r: () => el('reset').click(),
    d: () => el('demo').click(),
    c: () => el('close-ahead').click(),
    b: () => el('breakdown').click(),
    Tab: () => cycleVehicle(),
  };
  const fn = keys[e.key] || keys[e.key.toLowerCase()];
  if (fn) { e.preventDefault(); fn(); }
}

function cycleVehicle() {
  const sel = el('vehicle');
  sel.selectedIndex = (sel.selectedIndex + 1) % sel.options.length;
  selected.vehicle = sel.value;
  renderPanel(cur);
}

/* ---- log and notifications ------------------------------------------- */
function ingestRecords(records) {
  for (const rec of records) {
    if (rec.detail) logLines.push({ text: rec.detail, kind: rec.event });
    // A new job: explain the route on the map, in the same words as the side panel.
    if (rec.event === 'dispatch' && rec.vehicle) {
      const v = (cur && cur.vehicles ? cur.vehicles : []).find((x) => x.name === rec.vehicle);
      if (v && v.decision) {
        pushToast(v.decision.reason, 'info', {
          title: `${v.name} → ${v.decision.destination}`, badge: v.decision.algorithm, ms: 9000,
        });
      }
      continue;
    }
    // A closure under a moving vehicle: say what it did, not just that it replanned.
    if (rec.event === 'replan' && rec.detail && rec.detail.includes('U-turn')) {
      pushToast(rec.detail.replace(/^[^:]*: /, '').replace(/^U-turn - /, ''), 'warn', {
        title: `${rec.vehicle} makes a U-turn`, ms: 9000,
      });
      continue;
    }
    const level = TOAST_LEVEL[rec.event];
    if (level && rec.detail) pushToast(rec.detail, level);
  }
  if (logLines.length > MAX_LOG) logLines = logLines.slice(-MAX_LOG);
}

let toastSeq = 0;
let lastToastKey = '';

function pushToast(text, level = 'info', extra = {}) {
  // The same explanation can arrive twice (a command reply and the next poll both carry it).
  if (extra.title && toasts.some((t) => t.title === extra.title && t.text === text)) return;
  toasts.push({ id: ++toastSeq, text, level, until: performance.now() + (extra.ms || TOAST_MS), ...extra });
  toasts = toasts.slice(-4);
  renderToasts();
}

function renderToasts() {
  const now = performance.now();
  toasts = toasts.filter((t) => t.until > now);
  // Rebuild only when the set changes: rebuilding 60 times a second restarts the
  // fade-in every frame, so the toasts never finish appearing.
  const key = toasts.map((t) => t.id).join(',');
  if (key === lastToastKey) return;
  lastToastKey = key;
  const box = el('toasts');
  box.innerHTML = '';
  for (const t of toasts) {
    const div = document.createElement('div');
    if (t.title) {
      div.className = `toast ${t.level} rich`;
      const head = h('div', { class: 'toast-head' }, h('strong', { text: t.title }));
      if (t.badge) head.append(h('span', { class: 'pill', text: t.badge }));
      div.append(head, h('div', { class: 'toast-body', text: t.text }));
    } else {
      div.className = `toast ${t.level}`;
      div.textContent = t.text.length > 110 ? `${t.text.slice(0, 107)}…` : t.text;
    }
    box.append(div);
  }
}

/* ---- panel rendering -------------------------------------------------- */
function renderPanel(s) {
  if (!s) return;

  el('clock').textContent = `t = ${s.t.toFixed(1)} h   ${s.paused ? 'PAUSED' : `${s.speed}x`}`;
  el('clock').classList.toggle('paused', s.paused);
  el('pause').textContent = s.paused ? 'Resume' : 'Pause';
  el('speed-out').textContent = `${s.speed}x`;

  const chosen = s.vehicles.find((v) => v.name === el('vehicle').value);
  const driving = !!chosen && chosen.moving && ['dispatched', 'returning'].includes(chosen.status);
  el('breakdown').disabled = !driving;
  el('close-ahead').disabled = !driving || chosen.backtrack;

  renderQueue(s);
  renderFleet(s);
  renderLog();
  renderDecision(s);

  if (s.allocation) {
    const a = s.allocation;
    el('csp-note').textContent =
      `CSP: ${Object.keys(a.assignment).length} assigned · ${a.nodes} nodes · ${a.pruned} pruned`;
  }
}

function renderQueue(s) {
  const open = s.ranked
    .map((id) => s.incidents.find((i) => i.id === id))
    .filter(Boolean);
  const list = el('queue');
  list.innerHTML = '';
  if (!open.length) {
    list.innerHTML = '<li class="empty">No open incidents.</li>';
    return;
  }
  open.slice(0, 6).forEach((inc, i) => {
    const li = document.createElement('li');
    li.innerHTML = `<i class="dot level-${inc.level}"></i>`
      + `<span><span class="rank">${i + 1}.</span> ${escape(inc.summary)}</span>`;
    list.append(li);
  });
  if (open.length > 6) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = `+${open.length - 6} more`;
    list.append(li);
  }
}

function renderFleet(s) {
  const list = el('fleet');
  list.innerHTML = '';
  for (const v of s.vehicles) {
    const li = document.createElement('li');
    const mark = v.name === el('vehicle').value ? ' ◂' : '';
    li.innerHTML = `<i class="dot level-${v.level}"></i>`
      + `<span><span class="vname">${escape(v.name)}</span>${mark} — `
      + `<span class="vstate level-${v.level}">${escape(v.status_text)}</span></span>`;
    list.append(li);
  }
}

function renderLog() {
  const list = el('log');
  const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 24;
  list.innerHTML = '';
  for (const line of logLines.slice(-40)) {
    const li = document.createElement('li');
    li.className = `kind-${line.kind}`;
    li.textContent = line.text;
    list.append(li);
  }
  if (atBottom) list.scrollTop = list.scrollHeight;
}

/* Why the selected vehicle takes its route: the four searches, compared. */
function renderDecision(s) {
  const v = s.vehicles.find((x) => x.name === el('vehicle').value);
  const d = v && v.decision;
  el('decision').hidden = !d;
  el('decision-empty').hidden = !!d;
  if (!d) return;
  el('decision-title').textContent = `${v.name} → ${d.destination}`;
  el('decision-algo').textContent = d.algorithm;
  el('decision-reason').textContent = d.reason;
  el('decision-note').textContent = d.note;
  el('decision-rows').replaceChildren(...d.rows.map((r) => h('tr', { class: r.chosen ? 'best' : '' },
    h('td', { text: r.algorithm + (r.chosen ? '  ✔' : '') }),
    h('td', { text: r.distance_km === null ? 'no route' : `${r.distance_km} km` }),
    h('td', { text: String(r.nodes) }))));
}

function escape(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ====================================================================== *
 * Map
 * ====================================================================== */

const canvas = el('map');
const ctx = canvas.getContext('2d');
const view = { scale: 1, dx: 0, dy: 0 };

/* ---- real map tiles ---------------------------------------------------- */
/* The server places cities in Web Mercator with one scale for both axes
 * (api.map.projection). Leaflet draws the same Mercator, so every point on the
 * canvas can be given its tile position exactly: a plain scale and shift. That
 * shift becomes `view`, so all the drawing code below stays as it was. */
let base = null;          // the Leaflet map under the canvas, once it has loaded
let baseZoom = null;      // the zoom that frames the whole network

function mercatorY(latDeg) {
  const phi = latDeg * Math.PI / 180;
  return Math.log(Math.tan(Math.PI / 4 + phi / 2));
}

function mapToLatLng(x, y) {
  const p = api.map.projection;
  const lon = p.lon0 * Math.PI / 180 + (x - p.x0) / p.k;
  const m = mercatorY(p.lat0) - (y - p.y0) / p.k;
  const lat = 2 * Math.atan(Math.exp(m)) - Math.PI / 2;
  return L.latLng(lat * 180 / Math.PI, lon * 180 / Math.PI);
}

function syncView() {
  // Leaflet rounds each screen point to a whole pixel, so the scale is measured
  // over a long baseline: a 1 px rounding error then costs well under 0.1 %.
  const origin = base.latLngToContainerPoint(mapToLatLng(0, 0));
  const far = base.latLngToContainerPoint(mapToLatLng(4000, 4000));
  view.scale = (far.x - origin.x) / 4000;
  view.dx = origin.x;
  view.dy = origin.y;
}

function fitNetwork() {
  base.fitBounds(L.latLngBounds(api.map.cities.map((c) => [c.lat, c.lon])), { padding: [36, 36], animate: false });
  baseZoom = base.getZoom();
  base.setMinZoom(baseZoom - 1);
  base.setMaxZoom(baseZoom + 2);
}

function initBase() {
  // Offline, or if the CDN is blocked, there is no Leaflet: keep the schematic backdrop.
  if (!window.L || !api.map || !api.map.projection) return;
  base = L.map('tiles', { zoomSnap: 0.25, worldCopyJump: false, attributionControl: true });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    minZoom: 4, maxZoom: 13,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(base);
  el('map').parentElement.classList.add('has-tiles');
}

function resize() {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  view.dpr = dpr;
  if (!api.map) return;
  if (base) {
    base.invalidateSize();
    if (baseZoom === null) fitNetwork();
    syncView();
    return;
  }
  // Fit the fixed 800x720 map space into whatever the pane is, centred.
  view.scale = Math.min(rect.width / api.map.width, rect.height / api.map.height);
  view.dx = (rect.width - api.map.width * view.scale) / 2;
  view.dy = (rect.height - api.map.height * view.scale) / 2;
  view.dpr = dpr;
}

function applyTransform() {
  ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
  ctx.translate(view.dx, view.dy);
  ctx.scale(view.scale, view.scale);
}

function toMap(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: (clientX - rect.left - view.dx) / view.scale,
    y: (clientY - rect.top - view.dy) / view.scale,
  };
}

/* ---- interpolation ---------------------------------------------------- */
/* Positions arrive 10 times a second; drawing happens 60. Each moving thing
 * is carried forward along the velocity implied by the last two samples, so
 * motion looks continuous without the client simulating anything. */
function alpha() {
  if (!prev || !cur || curAt === prevAt) return 0;
  const interval = curAt - prevAt;
  return Math.min(MAX_EXTRAPOLATE, (performance.now() - curAt) / interval);
}

function glide(now, before, a) {
  if (!before || a <= 0) return { x: now.x, y: now.y, heading: now.heading };
  const dx = now.x - before.x;
  const dy = now.y - before.y;
  // A jump means a replan, a reset or a teleport to base, not movement.
  if (Math.hypot(dx, dy) > 120) return { x: now.x, y: now.y, heading: now.heading };
  return { x: now.x + dx * a, y: now.y + dy * a, heading: now.heading };
}

function glidedVehicles() {
  const a = alpha();
  const was = new Map((prev ? prev.vehicles : []).map((v) => [v.name, v]));
  return cur.vehicles.map((v) => ({ ...v, ...glide(v, was.get(v.name), a) }));
}


/* ---- drawing helpers -------------------------------------------------- */
function line(points, width, colour, dash) {
  if (points.length < 2) return;
  ctx.save();
  ctx.setLineDash(dash || []);
  ctx.strokeStyle = colour;
  ctx.lineWidth = width;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (const p of points.slice(1)) ctx.lineTo(p.x, p.y);
  ctx.stroke();
  ctx.restore();
}

function disc(x, y, r, fill, stroke, width = 2) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = width; ctx.stroke(); }
}

function label(text, x, y, { font = '600 11px "Segoe UI", sans-serif', fill = C.ink,
  align = 'center', baseline = 'middle', pad = 0, box = null } = {}) {
  ctx.font = font;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  if (box) {
    const w = ctx.measureText(text).width + pad * 2;
    const h = 14;
    const bx = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
    roundRect(bx, y - h / 2, w, h, 4);
    ctx.fillStyle = box;
    ctx.fill();
  }
  ctx.fillStyle = fill;
  ctx.fillText(text, x, y);
}

function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}

/* ---- static background ------------------------------------------------ */
let backdrop = null;

function drawBackdrop() {
  // Rebuilt only when the scale changes; it is the same every frame otherwise.
  const key = `${view.scale}|${canvas.width}|${canvas.height}`;
  if (backdrop && backdrop.key === key) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(backdrop.canvas, 0, 0);
    applyTransform();
    return;
  }
  const off = document.createElement('canvas');
  off.width = canvas.width;
  off.height = canvas.height;
  const octx = off.getContext('2d');
  const saved = ctx.canvas;
  const realCtx = ctx;
  paintBackdrop(octx);
  backdrop = { key, canvas: off };
  realCtx.setTransform(1, 0, 0, 1, 0, 0);
  realCtx.drawImage(off, 0, 0);
  applyTransform();
  void saved;
}

function paintBackdrop(g) {
  const m = api.map;
  g.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
  g.translate(view.dx, view.dy);
  g.scale(view.scale, view.scale);

  g.fillStyle = '#ece7d9';
  g.fillRect(-2000, -2000, 6000, 6000);

  // graticule
  g.strokeStyle = C.grid;
  g.lineWidth = 1;
  g.font = '10px "Segoe UI", sans-serif';
  g.fillStyle = C.state;
  for (const row of m.scenery.graticule.lat) {
    g.beginPath(); g.moveTo(0, row.y); g.lineTo(m.width, row.y); g.stroke();
    g.textAlign = 'left'; g.textBaseline = 'bottom';
    g.fillText(row.label, 4, row.y - 2);
  }
  for (const col of m.scenery.graticule.lon) {
    g.beginPath(); g.moveTo(col.x, 0); g.lineTo(col.x, m.height); g.stroke();
    g.textAlign = 'left'; g.textBaseline = 'bottom';
    g.fillText(col.label, col.x + 3, m.height - 4);
  }

  // hills, then rivers
  const hills = m.scenery.hills.points;
  g.save();
  g.strokeStyle = C.hills;
  g.lineJoin = 'round'; g.lineCap = 'round';
  for (const w of [58, 34]) {
    g.lineWidth = w;
    g.beginPath();
    g.moveTo(hills[0].x, hills[0].y);
    for (const p of hills.slice(1)) g.lineTo(p.x, p.y);
    g.stroke();
  }
  g.restore();

  for (const river of m.scenery.rivers) {
    for (const [w, colour] of [[6, C.waterEdge], [4, C.water]]) {
      g.save();
      g.strokeStyle = colour; g.lineWidth = w;
      g.lineJoin = 'round'; g.lineCap = 'round';
      g.beginPath();
      g.moveTo(river.points[0].x, river.points[0].y);
      for (const p of river.points.slice(1)) g.lineTo(p.x, p.y);
      g.stroke();
      g.restore();
    }
  }

  // state and feature names
  g.fillStyle = C.state;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = '700 14px "Segoe UI", sans-serif';
  for (const s of m.scenery.states) {
    g.fillText(s.name.split('').join(' '), s.x, s.y);
  }
  g.font = 'italic 11px "Segoe UI", sans-serif';
  g.fillStyle = C.inkSoft;
  const mid = hills[Math.floor(hills.length / 2)];
  g.fillText('Aravalli Range', mid.x - 26, mid.y - 24);
  for (const river of m.scenery.rivers) {
    const p = river.points[Math.floor(river.points.length / 3)];
    g.fillStyle = C.waterEdge;
    g.fillText(river.name, p.x + 22, p.y);
  }
}

/* ---- per-frame layers -------------------------------------------------- */
function drawRoads(s) {
  const closed = new Set(s.closed_roads.map((p) => p.join('|')));
  const sel = selected.road;

  if (sel) {
    const r = api.map.roads.find((x) => x.a === sel.a && x.b === sel.b);
    if (r) line(r.points, 16, C.select);
  }
  for (const r of api.map.roads) {
    const isClosed = closed.has([r.a, r.b].sort().join('|'));
    line(r.points, 9, isClosed ? C.closedCase : C.roadCase);
    line(r.points, 6, isClosed ? C.closedFill : C.roadFill);
    if (isClosed) line(r.points, 2, C.white, [7, 7]);
  }
  for (const r of api.map.roads) {
    const isClosed = closed.has([r.a, r.b].sort().join('|'));
    const mid = r.points[Math.floor(r.points.length / 2)];
    const mx = mid.x;
    const my = mid.y;
    if (isClosed) {
      disc(mx, my, 10, C.closedFill, C.white, 2);
      ctx.strokeStyle = C.white;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(mx - 4, my - 4); ctx.lineTo(mx + 4, my + 4);
      ctx.moveTo(mx - 4, my + 4); ctx.lineTo(mx + 4, my - 4);
      ctx.stroke();
    } else {
      label(String(r.distance), mx, my, {
        font: '10px "Segoe UI", sans-serif', fill: C.inkSoft, pad: 4, box: C.white,
      });
    }
  }
}

function drawRoutes(s, vehicles) {
  for (const v of vehicles) {
    if (!v.moving || v.route.length < 2) continue;
    const pts = [{ x: v.x, y: v.y }, ...v.route.slice(1)];
    if (v.status === 'dispatched') {
      line(pts, 8, C.white);
      line(pts, 4, api.map.algorithm_colors[v.algorithm] || C.ink);
    } else {
      line(pts, 2, C.ghostTrail, [4, 5]);
    }
    if (v.pending_route.length > 1) {
      line(v.pending_route, 4, api.map.algorithm_colors[v.algorithm] || C.ink, [10, 6]);
    }
  }
}

const TAG_BADGE = {
  hospital: ['#ffffff', '#c82828', '+'],
  fuel_depot: ['#e87814', '#ffffff', '⛽'],
  tourist_hub: ['#7850be', '#ffffff', '★'],
};

function drawCities(s) {
  for (const c of api.map.cities) {
    if (c.name === selected.city) disc(c.x, c.y, c.radius + 9, null, C.select, 3);
    disc(c.x, c.y, c.radius, C.white, C.ink, 2);
    disc(c.x, c.y, 2, C.ink);

    c.tags.forEach((tag, k) => {
      const badge = TAG_BADGE[tag];
      if (!badge) return;
      const bx = c.x + c.radius + 4 + k * 15;
      const by = c.y - c.radius - 3;
      disc(bx, by, 7, badge[0], badge[1] === '#ffffff' ? badge[0] : badge[1], 2);
      label(badge[2], bx, by + 0.5, { font: '700 9px "Segoe UI", sans-serif', fill: badge[1] });
    });

    const r = c.radius;
    const side = c.label;
    const anchors = {
      left: [c.x - r - 5, c.y, 'right', 'middle'],
      right: [c.x + r + 5, c.tags.length ? c.y + 9 : c.y, 'left', 'middle'],
      top: [c.x, c.y - r - 9, 'center', 'middle'],
      bottom: [c.x, c.y + r + 9, 'center', 'middle'],
    };
    const [lx, ly, align, baseline] = anchors[side] || anchors.bottom;
    label(c.name, lx, ly, { font: '700 12px "Segoe UI", sans-serif', fill: C.ink, align, baseline });
  }
}

function drawBase(s) {
  const b = api.map.base;
  ctx.save();
  roundRect(b.x + 2, b.y + 3, b.w, b.h, 8);
  ctx.fillStyle = 'rgba(0,0,0,.12)';
  ctx.fill();
  roundRect(b.x, b.y, b.w, b.h, 8);
  ctx.fillStyle = C.white;
  ctx.fill();
  ctx.strokeStyle = C.base;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.save();
  roundRect(b.x, b.y, b.w, 17, 8);
  ctx.clip();
  ctx.fillStyle = C.base;
  ctx.fillRect(b.x, b.y, b.w, 17);
  ctx.restore();
  label(`AEGIS BASE · ${s.ready}/${s.vehicles.length} ready`, b.x + b.w / 2, b.y + 9,
    { font: '700 10px "Segoe UI", sans-serif', fill: C.white });
  ctx.restore();

  const depot = api.map.cities.find((c) => c.name === s.depot);
  if (depot) line([{ x: b.x + b.w, y: b.y + b.h / 2 }, { x: depot.x - 10, y: depot.y - 6 }],
    2, C.base, [5, 4]);
}

const INCIDENT_GLYPH = { Fire: '🔥', Medical: '✚', Accident: '!' };

function drawIncidents(s, pulse) {
  for (const inc of s.incidents) {
    if (inc.status === 'resolved') continue;
    marker(inc.x, inc.y, inc.type, api.map.status_colors[inc.status],
      `${inc.type.toUpperCase()} #${inc.id}  S${inc.severity}`, pulse);
  }
  for (const h of s.handled) {
    marker(h.x, h.y, 'Medical', api.map.status_colors.resolved, `HANDLED #${h.incident}`, 0);
  }
}

function marker(x, y, kind, colour, tag, pulse) {
  ctx.save();
  ctx.globalAlpha = 0.28;
  disc(x, y, 24 + pulse, colour);
  ctx.globalAlpha = 0.9;
  disc(x, y, 24 + pulse, null, colour, 3);
  ctx.restore();
  disc(x, y, 13, C.white, colour, 3);
  label(INCIDENT_GLYPH[kind] || '!', x, y + 1,
    { font: '700 13px "Segoe UI Emoji", "Segoe UI", sans-serif', fill: colour });
  label(tag, x, y - 32, { font: '700 10px "Segoe UI", sans-serif', fill: C.white, pad: 5, box: colour });
}

function truck(x, y, heading, colour, { ghost = null, selectedRing = false } = {}) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate((heading * Math.PI) / 180);
  if (ghost) ctx.globalAlpha = 0.45;
  roundRect(-15, -8, 28, 13, 3);
  ctx.fillStyle = colour;
  ctx.fill();
  ctx.fillStyle = 'rgba(0,0,0,.18)';
  roundRect(6, -7, 7, 11, 2);
  ctx.fill();
  ctx.fillStyle = '#b9d7eb';
  ctx.fillRect(9, -6, 3, 8);
  roundRect(-15, -8, 28, 13, 3);
  ctx.strokeStyle = ghost ? ghost : '#191922';
  ctx.lineWidth = ghost ? 2 : 1;
  ctx.stroke();
  ctx.restore();
  if (selectedRing) disc(x, y, 18, null, C.select, 3);
}


function drawVehicles(s, vehicles) {
  for (const v of vehicles) {
    const colour = api.map.vehicle_kinds[v.kind].color;
    truck(v.x, v.y, v.heading, colour, { selectedRing: v.name === selected.vehicle });
    if (v.status === 'dispatched' && v.moving && v.algorithm) {
      label(v.algorithm, v.x, v.y - 15, {
        font: '700 9px "Segoe UI", sans-serif', fill: C.white, pad: 4,
        box: api.map.algorithm_colors[v.algorithm] || C.ink,
      });
    }
    if (v.status === 'broken') {
      disc(v.x, v.y - 17, 8, '#cd2323', C.white, 2);
      label('!', v.x, v.y - 17, { font: '700 11px "Segoe UI", sans-serif', fill: C.white });
      label(`repair ${v.repair_left_h.toFixed(1)} h`, v.x, v.y + 16,
        { font: '700 10px "Segoe UI", sans-serif', fill: '#aa1414' });
    }
  }
}

/* ---- frame ------------------------------------------------------------- */
function frame() {
  if (cur && api.map) {
    const pulse = 3 * Math.sin(performance.now() / 160);
    if (base) {
      syncView();                               // follow any pan or zoom of the tiles
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      applyTransform();
    } else {
      drawBackdrop();
    }
    const vehicles = glidedVehicles();
    drawRoads(cur);
    drawRoutes(cur, vehicles);
    drawCities(cur);
    drawBase(cur);
    drawIncidents(cur, pulse);
    drawVehicles(cur, vehicles);
    renderToasts();
    updateTooltip(vehicles);
  }
  requestAnimationFrame(frame);
}

/* ---- pointer ----------------------------------------------------------- */
function nearestRoad(p, radius = 9) {
  let best = null;
  let bestD = radius;
  for (const r of api.map.roads) {
    for (let i = 1; i < r.points.length; i++) {
      const d = distToSegment(p, r.points[i - 1], r.points[i]);
      if (d <= bestD) { best = r; bestD = d; }
    }
  }
  return best;
}

function distToSegment(p, a, b) {
  const vx = b.x - a.x, vy = b.y - a.y;
  const len = vx * vx + vy * vy;
  const t = len ? Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / len)) : 0;
  return Math.hypot(p.x - (a.x + vx * t), p.y - (a.y + vy * t));
}

function hitTest(p, vehicles) {
  for (const v of vehicles) {
    if (Math.abs(p.x - v.x) < 16 && Math.abs(p.y - v.y) < 12) return { kind: 'vehicle', v };
  }
  let city = null, cityD = 17;
  for (const c of api.map.cities) {
    const d = Math.hypot(p.x - c.x, p.y - c.y);
    if (d <= cityD) { city = c; cityD = d; }
  }
  if (city) return { kind: 'city', city };
  const road = nearestRoad(p);
  return road ? { kind: 'road', road } : null;
}

/* The canvas ignores the pointer (so the tiles can be dragged and zoomed), and the
 * tile container passes the same events on to the logic below. */
const pointerArea = el('tiles');
pointerArea.addEventListener('pointermove', (e) => { pointer = { client: e, map: toMap(e.clientX, e.clientY) }; });
pointerArea.addEventListener('pointerleave', () => { pointer = null; hover = null; el('tooltip').hidden = true; });

pointerArea.addEventListener('click', (e) => {
  if (!cur) return;
  const p = toMap(e.clientX, e.clientY);
  const hit = hitTest(p, glidedVehicles());
  if (!hit) return;
  if (hit.kind === 'vehicle') {
    el('vehicle').value = hit.v.name;
    selected.vehicle = hit.v.name;
    renderPanel(cur);
  } else if (hit.kind === 'city') {
    el('location').value = hit.city.name;
    selected.city = hit.city.name;
  } else {
    selected.road = { a: hit.road.a, b: hit.road.b };
    renderPanel(cur);
  }
});

pointerArea.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (!cur) return;
  const road = nearestRoad(toMap(e.clientX, e.clientY));
  if (!road) return;
  selected.road = { a: road.a, b: road.b };
  command('/roads', { a: road.a, b: road.b });
});

function updateTooltip(vehicles) {
  const tip = el('tooltip');
  if (!pointer) { tip.hidden = true; return; }
  const hit = hitTest(pointer.map, vehicles);
  if (!hit) { tip.hidden = true; return; }
  let html = '';
  if (hit.kind === 'vehicle') {
    const v = hit.v;
    html = `<b>${escape(v.name)}</b><span>${escape(v.status_text)}</span>`
      + `<span>${v.algorithm ? `algorithm: ${v.algorithm}` : 'no route yet'}</span>`
      + (v.incident ? `<span>incident #${v.incident}</span>` : '');
  } else if (hit.kind === 'city') {
    const c = hit.city;
    const here = cur.incidents.filter((i) => i.location === c.name && i.status !== 'resolved');
    html = `<b>${escape(c.name)}${c.name === cur.depot ? ' (base)' : ''}</b>`
      + `<span>facilities: ${c.tags.map((t) => t.replace('_', ' ')).join(', ') || 'none'}</span>`
      + (here.length
        ? here.slice(0, 3).map((i) =>
          `<span>${i.type} #${i.id}: S${i.severity}, ${i.people} ppl, ${i.status}</span>`).join('')
        : '<span>no open incidents</span>');
  } else {
    const r = hit.road;
    const isClosed = cur.closed_roads.some((pair) => pair.join('|') === [r.a, r.b].sort().join('|'));
    html = `<b>${escape(r.a)} – ${escape(r.b)}</b>`
      + `<span>${r.distance} km, ${isClosed ? 'CLOSED' : 'open'}</span>`
      + '<span>click to select · right-click to close or reopen</span>';
  }
  tip.innerHTML = html;
  tip.hidden = false;
  const rect = canvas.getBoundingClientRect();
  const box = tip.getBoundingClientRect();
  const x = Math.min(pointer.client.clientX - rect.left + 14, rect.width - box.width - 8);
  const y = Math.min(pointer.client.clientY - rect.top + 14, rect.height - box.height - 8);
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${Math.max(8, y)}px`;
}

/* Stop polling while the tab is hidden: a background tab cannot be watched,
 * and a paused clock is better than a backlog of simulated hours. */
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopped = true;
  } else if (stopped && api.id) {
    stopped = false;
    poll();
  }
});

/* ====================================================================== *
 * Typed emergencies: preview what the prompt engine understood, then run it
 * ====================================================================== */

async function loadLlmStatus() {
  const out = el('llm-status');
  if (el('reader').value !== 'local') {
    out.textContent = 'Keyword rules: always available';
    out.style.color = '';
    return;
  }
  try {
    const st = await request('/api/llm/status');
    out.textContent = st.message;
    out.style.color = st.ready ? 'var(--green)' : 'var(--amber)';
  } catch (e) {
    out.textContent = 'Local AI status unknown';
  }
}

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

async function runScenario(run) {
  const input = el('scenario');
  const text = input.value.trim();
  const out = el('scenario-preview-out');
  if (!text) {
    pushToast('Type an emergency first, or pick one of the examples.', 'warn');
    return;
  }
  const data = await command('/scenario', { text, run, reader: el('reader').value });
  if (!data || !data.scenario) return;
  const sc = data.scenario;
  out.hidden = false;
  if (!sc.events.length) {
    out.replaceChildren(h('p', { class: 'warn', text:
      'The prompt engine could not find an event in that. Name a city from the map, an incident type ' +
      '(fire, accident or medical) and, if you like, a number of people and a time such as "at 2 hours".' }));
    return;
  }
  const head = run ? 'Simulated: these events were queued at the current time'
                   : 'Understood as (press Simulate to run it):';
  const items = sc.described.map((line) => h('li', { text: line }));
  const notes = sc.warnings.map((w) => h('li', { class: 'warn', text: 'Note: ' + w }));
  out.replaceChildren(h('p', { class: 'preview-head', text: head }), h('ul', {}, ...items, ...notes));
  if (run) input.value = '';
}

start();
