const $ = (id) => document.getElementById(id);
const usd = (v, d = 2) => (v == null ? '—' : '$' + Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const cents = (v) => (v == null ? '—' : `${(v * 100).toFixed(1)}¢`);
const pct = (v, d = 1) => (v == null ? '—' : `${Number(v).toFixed(d)}%`);
const mmss = (ms) => { if (ms == null) return '--:--'; const s = Math.max(0, Math.ceil(ms / 1000)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const hhmm = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fullTime = (ts) => new Date(ts).toLocaleString([], { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SRC_NAME = { market: 'Market', manual: 'Manual', model: 'Model' };

let state = null;
let path = [];
let pathCandle = null;
let lastPrice = null;
let observations = [];
let stats = null;
let statSource = null;

// ---------------- notifications ----------------
const NOTIFY_KEY = 'btc15m.notify';
const NOTIFIED_KEY = 'btc15m.notified';
let notifyPrefs = JSON.parse(localStorage.getItem(NOTIFY_KEY) || '{"enabled":false,"sources":["market","manual"]}');
const notified = new Set(JSON.parse(localStorage.getItem(NOTIFIED_KEY) || '[]'));
function saveNotified() { localStorage.setItem(NOTIFIED_KEY, JSON.stringify([...notified].slice(-500))); }
function renderNotifyBtn() {
  const b = $('notifyBtn');
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  if (perm === 'unsupported') { b.textContent = 'Notifications unsupported'; b.disabled = true; return; }
  if (perm === 'denied') { b.textContent = 'Notifications blocked in browser'; b.className = 'btn'; return; }
  b.textContent = notifyPrefs.enabled ? `Notifications ON (${notifyPrefs.sources.map((s) => SRC_NAME[s]).join(', ')})` : 'Enable notifications';
  b.className = notifyPrefs.enabled ? 'btn on' : 'btn';
}
$('notifyBtn').onclick = async () => {
  if (!('Notification' in window)) return;
  if (Notification.permission !== 'granted') {
    const p = await Notification.requestPermission();
    if (p !== 'granted') return renderNotifyBtn();
    notifyPrefs.enabled = true;
  } else if (!notifyPrefs.enabled) notifyPrefs.enabled = true;
  else if (!notifyPrefs.sources.includes('model')) notifyPrefs.sources = ['market', 'manual', 'model'];
  else { notifyPrefs.enabled = false; notifyPrefs.sources = ['market', 'manual']; }
  localStorage.setItem(NOTIFY_KEY, JSON.stringify(notifyPrefs));
  renderNotifyBtn();
};
renderNotifyBtn();

function notify(o) {
  if (notified.has(o.id)) return;
  notified.add(o.id); saveNotified();
  const prices = o.upPrice != null ? `UP ${cents(o.upPrice)} / DOWN ${cents(o.downPrice)}` : `P(UP) ${pct(o.upPct)} / P(DOWN) ${pct(100 - o.upPct)} (model estimate)`;
  const kind = o.source === 'model' ? 'Model-estimate observation' : o.source === 'manual' ? 'Market observation (manual entry)' : 'Market observation';
  const title = `${kind} · ${o.label} favoring ${o.favoredSide}`;
  const body = `${SRC_NAME[o.source]} · BTC ${usd(o.btcPrice)} · ${prices} · ${mmss(o.remainingSec * 1000)} left\nObservation only, not a trading recommendation.`;
  // Model readings are frequent; only toast them when the user opted in to model notifications.
  if (o.source !== 'model' || (notifyPrefs.enabled && notifyPrefs.sources.includes('model'))) toast(title, body);
  if (notifyPrefs.enabled && notifyPrefs.sources.includes(o.source) && 'Notification' in window && Notification.permission === 'granted') {
    try { new Notification(title, { body, tag: o.id }); } catch {}
  }
}
function toast(title, body) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<b>${esc(title)}</b>${esc(body).replace(/\n/, '<br><small>')}</small>`;
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), 9000);
}

// ---------------- stream ----------------
function connect() {
  const es = new EventSource('/api/stream');
  const conn = $('conn');
  es.onopen = () => { conn.className = 'chip ok'; conn.lastChild.textContent = 'Server live'; };
  es.onerror = () => { conn.className = 'chip err'; conn.lastChild.textContent = 'Server disconnected — retrying'; };
  es.addEventListener('state', (e) => onState(JSON.parse(e.data)));
  es.addEventListener('observation', (e) => {
    const o = JSON.parse(e.data);
    if (!observations.some((x) => x.id === o.id)) observations.unshift(o);
    renderLog(); notify(o); loadStats();
  });
  es.addEventListener('resolved', () => { loadObservations(); loadStats(); });
}

function onState(s) {
  const prevCandle = state?.candle?.start;
  state = s;
  const c = s.candle;
  if (c) {
    if (c.path) { path = c.path.slice(); pathCandle = c.start; }
    else if (pathCandle !== c.start) { path = []; pathCandle = c.start; }
    if (c.price != null && (!path.length || s.now - path[path.length - 1][0] >= 1000)) path.push([s.now, c.price]);
  }
  if (prevCandle && c && prevCandle !== c.start) { loadObservations(); loadStats(); }
  render();
}

// ---------------- render ----------------
function setChip(id, cls, text) { const el = $(id); el.className = `chip ${cls}`; el.lastChild.textContent = text; }

function render() {
  const s = state; const c = s.candle;
  // feed
  const f = s.feed || {};
  const fcls = f.state === 'live' ? 'ok' : f.state === 'connecting' || f.state === 'reconnecting' || f.state === 'stale' ? 'warn' : 'err';
  setChip('feedChip', fcls, `Feed: ${f.label || '—'} · ${f.state || '—'}`);
  $('feedLabel').textContent = f.label || '—';
  // market chip
  const m = s.market;
  if (!m.enabled) setChip('marketChip', 'err', 'Market data: none (manual/model only)');
  else setChip('marketChip', m.status.state === 'ok' ? (m.quote?.usable ? 'ok' : 'warn') : m.status.state === 'starting' ? 'warn' : 'err', `Market: ${m.label} · ${m.status.state}`);

  // price
  const pe = $('price');
  if (c?.price != null) {
    pe.textContent = usd(c.price);
    if (lastPrice != null && c.price !== lastPrice) { pe.classList.remove('tick-up', 'tick-down'); pe.classList.add(c.price > lastPrice ? 'tick-up' : 'tick-down'); }
    lastPrice = c.price;
  }
  const d = $('delta');
  if (c?.change != null) { d.textContent = `${c.change >= 0 ? '+' : ''}${usd(c.change).replace('$-', '-$')} (${c.changePct >= 0 ? '+' : ''}${c.changePct.toFixed(3)}%) vs open · currently ${c.change > 0 ? 'ABOVE' : c.change < 0 ? 'BELOW' : 'AT'} open`; d.className = `delta ${c.change >= 0 ? 'pos' : 'neg'}`; }
  else d.textContent = 'Waiting for data…';
  if (c) {
    $('candleWin').textContent = `${hhmm(c.start)}–${hhmm(c.end)}`;
    $('open').textContent = usd(c.open);
    $('openSrc').textContent = c.openSource ? `source: ${c.openSource}` : '';
    $('high').textContent = usd(c.high); $('low').textContent = usd(c.low);
  }
  // countdown + scanner
  const rem = s.remainingMs;
  $('countdown').textContent = mmss(rem);
  const final = s.scanner.active;
  $('countdown').parentElement.classList.toggle('final', final);
  const prog = $('bar').parentElement;
  prog.classList.toggle('final', final);
  $('bar').style.width = `${100 * (1 - rem / 900000)}%`;
  $('zone').style.width = `${(100 * s.scanner.windowSec) / 900}%`;
  const sc = $('scanner');
  if (final) { sc.className = 'scanner active'; $('scannerState').textContent = '● SCANNER ACTIVE'; $('scannerSub').textContent = `Monitoring final ${s.scanner.windowSec / 60} min · ${mmss(rem)} to close`; }
  else { sc.className = s.scanner.startsInMs < 60000 ? 'scanner armed' : 'scanner'; $('scannerState').textContent = s.scanner.startsInMs < 60000 ? 'SCANNER ARMING' : 'SCANNER IDLE'; $('scannerSub').textContent = `Activates in ${mmss(s.scanner.startsInMs)} (≤ ${s.scanner.windowSec / 60}:00 left)`; }

  renderMarket(s); renderManual(s); renderModel(s); renderLadder(s); drawSpark();
}

function renderMarket(s) {
  const m = s.market; const q = m.quote; const note = $('mktNote');
  $('mktTitle').textContent = m.enabled ? `Market-implied · ${m.label}` : 'Market-implied';
  $('mkt').classList.toggle('unavailable', !q?.usable);
  if (!m.enabled) {
    $('mktUp').textContent = '—'; $('mktDown').textContent = '—'; $('mktUpBA').textContent = ''; $('mktDownBA').textContent = ''; $('mktAge').textContent = '';
    note.className = 'note err'; note.textContent = 'No authorized market-data source configured. Robinhood offers no public API for event-contract prices. Values here are never simulated.';
    $('mktMeter').style.width = '50%'; return;
  }
  if (!q) { note.className = 'note warn'; note.textContent = m.status.message || 'Waiting for market quote…'; $('mktUp').textContent = '—'; $('mktDown').textContent = '—'; return; }
  $('mktUp').textContent = cents(q.upPrice); $('mktDown').textContent = cents(q.downPrice);
  $('mktUpBA').textContent = `bid ${cents(q.upBid)} · ask ${cents(q.upAsk)} · ${pct(q.upPct)}`;
  $('mktDownBA').textContent = `bid ${cents(q.downBid)} · ask ${cents(q.downAsk)} · ${pct(q.upPct == null ? null : 100 - q.upPct)}`;
  $('mktAge').textContent = `${q.ticker} · ${(q.ageMs / 1000).toFixed(0)}s ago`;
  $('mktMeter').style.width = `${q.upPct ?? 50}%`;
  const parts = [`Exchange quote (${q.priceBasis}), not Robinhood's own screen.`];
  if (q.strike != null) parts.push(`Target price: ${usd(q.strike)}.`);
  if (m.status.message) parts.push(m.status.message);
  if (q.ageMs > 10000) parts.push('Quote is stale.');
  note.className = `note ${q.usable ? '' : 'warn'}`; note.textContent = parts.join(' ');
}

function renderManual(s) {
  const m = s.manual;
  if (!m) { $('manAge').textContent = ''; return; }
  $('manAge').textContent = m.expired ? 'expired' : `UP ${cents(m.upPrice)} / DOWN ${cents(m.downPrice)} · ${(m.ageMs / 1000).toFixed(0)}s ago`;
}

function renderModel(s) {
  const p = s.model.upPct;
  $('mdlUp').textContent = pct(p); $('mdlDown').textContent = pct(p == null ? null : 100 - p);
  $('mdlMeter').style.width = `${p ?? 50}%`;
  $('mdlNote').textContent = s.model.ready
    ? `Random-walk estimate, realized σ ≈ ${(s.model.sigmaPerMin * 100).toFixed(3)}%/min. Approximation only, NOT market data.${s.model.logged ? ' Logged as source "model".' : ''}`
    : 'Waiting for enough price history to estimate volatility…';
}

function renderLadder(s) {
  const live = {
    market: s.market.quote?.usable ? s.market.quote.classification : null,
    manual: s.manual && !s.manual.expired ? s.manual.classification : null,
    model: s.model.classification,
  };
  const seen = new Set(s.seenThisCandle);
  $('tolNote').textContent = `favored side ±${s.config.tolerance} pts per level`;
  const cell = (src, L) => {
    const cl = live[src]; const hit = cl && cl.bucket === L;
    const mark = ['UP', 'DOWN'].filter((side) => seen.has(`${src}|${L}|${side}`)).map((side) => `●${side[0]}`).join(' ');
    return `<div class="cell ${hit ? 'hit ' + cl.favoredSide : ''}">${hit ? `${cl.favoredSide} ${cl.favoredPct.toFixed(1)}%` : '·'} ${mark}</div>`;
  };
  const head = `<div class="lrow lhead"><div>Range</div><div>Market</div><div>Manual</div><div>Model</div></div>`;
  $('ladder').innerHTML = head + s.config.levels.map((L) => {
    const isLive = Object.values(live).some((cl) => cl && cl.bucket === L) && s.scanner.active;
    return `<div class="lrow ${isLive ? 'live' : ''}"><div class="lbl">${L}/${100 - L}</div>${cell('market', L)}${cell('manual', L)}${cell('model', L)}</div>`;
  }).join('');
}

function drawSpark() {
  const cv = $('spark'); const ctx = cv.getContext('2d');
  const dpr = window.devicePixelRatio || 1; const W = cv.clientWidth; const H = 140;
  if (cv.width !== W * dpr) { cv.width = W * dpr; cv.height = H * dpr; }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  const c = state?.candle; if (!c || path.length < 2) return;
  const open = c.open ?? path[0][1];
  const ys = path.map((p) => p[1]).concat(open);
  let lo = Math.min(...ys), hi = Math.max(...ys); const pad = (hi - lo) * 0.15 || 5; lo -= pad; hi += pad;
  const x = (t) => ((t - c.start) / 900000) * W; const y = (v) => H - ((v - lo) / (hi - lo)) * H;
  // final window shading
  const zx = x(c.end - state.scanner.windowSec * 1000);
  ctx.fillStyle = 'rgba(245,176,65,.06)'; ctx.fillRect(zx, 0, W - zx, H);
  // open line
  ctx.strokeStyle = '#5b6678'; ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(0, y(open)); ctx.lineTo(W, y(open)); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = '#8592a6'; ctx.font = '11px ui-monospace,monospace'; ctx.fillText(`open ${usd(open)}`, 6, y(open) - 4);
  const up = path[path.length - 1][1] >= open;
  ctx.strokeStyle = up ? '#16c784' : '#ea3943'; ctx.lineWidth = 1.6; ctx.beginPath();
  path.forEach(([t, v], i) => (i ? ctx.lineTo(x(t), y(v)) : ctx.moveTo(x(t), y(v)))); ctx.stroke();
  const [lt, lv] = path[path.length - 1]; ctx.fillStyle = ctx.strokeStyle; ctx.beginPath(); ctx.arc(x(lt), y(lv), 3, 0, 7); ctx.fill();
}
window.addEventListener('resize', drawSpark);

// ---------------- manual entry ----------------
$('manForm').onsubmit = async (e) => {
  e.preventDefault();
  const r = await fetch('/api/manual', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ upPrice: $('manUp').value, downPrice: $('manDown').value }) });
  const j = await r.json();
  const n = $('manNote');
  if (!r.ok) { n.className = 'note err'; n.textContent = j.error; return; }
  n.className = 'note'; n.textContent = state?.scanner.active ? 'Recorded. Evaluated against the ranges now.' : 'Recorded, but the scanner is idle; only entries in the final 3 minutes are logged.';
};
$('manClear').onclick = async () => { await fetch('/api/manual', { method: 'DELETE' }); $('manUp').value = ''; $('manDown').value = ''; };

// ---------------- history ----------------
async function loadObservations() { observations = await (await fetch('/api/observations?limit=1000')).json(); renderLog(); }
async function loadStats() { stats = await (await fetch('/api/stats')).json(); renderStats(); }

$('logFilter').onchange = renderLog;
function renderLog() {
  const f = $('logFilter').value;
  const rows = observations.filter((o) => !f || o.source === f).slice(0, 500);
  $('logTbl').innerHTML = `<thead><tr><th>Time</th><th>Candle</th><th>Left</th><th>Source</th><th>Range</th><th>Favored</th><th>UP</th><th>DOWN</th><th>BTC</th><th>Open</th><th>Close</th><th>Finished</th><th>Favored won?</th><th>Contract result</th></tr></thead><tbody>` +
    (rows.length ? rows.map((o) => `<tr>
      <td>${fullTime(o.ts)}</td><td>${hhmm(o.candleStart)}–${hhmm(o.candleEnd)}</td><td>${mmss(o.remainingSec * 1000)}</td>
      <td><span class="pill ${o.source}" title="${esc(o.sourceLabel)}">${SRC_NAME[o.source]}</span></td><td><b>${o.label}</b></td>
      <td><span class="pill ${o.favoredSide}">${o.favoredSide} ${o.favoredPct.toFixed(1)}%</span></td>
      <td>${o.upPrice != null ? cents(o.upPrice) : pct(o.upPct) + '*'}</td><td>${o.downPrice != null ? cents(o.downPrice) : pct(100 - o.upPct) + '*'}</td>
      <td>${usd(o.btcPrice)}</td><td>${usd(o.candleOpen)}</td><td>${o.resolved ? usd(o.close) : '—'}</td>
      <td>${o.resolved ? `<span class="pill ${o.outcome}">${o.outcome}</span>` : '<span class="pill PENDING">pending</span>'}</td>
      <td>${o.resolved ? (o.favoredWon ? 'yes' : 'no') : '—'}</td><td>${o.marketResult ?? '—'}</td></tr>`).join('')
      : `<tr><td colspan="14" style="color:var(--dim);padding:16px">No observations yet. Observations are recorded only during the final ${state?.scanner.windowSec / 60 || 3} minutes, when a reading falls in 55/45–75/25.</td></tr>`) +
    `</tbody>`;
}

function renderStats() {
  if (!stats) return;
  const srcs = Object.keys(stats.sources);
  if (!statSource || !srcs.includes(statSource)) statSource = srcs.includes('market') ? 'market' : srcs[0];
  $('statTabs').innerHTML = srcs.map((s) => `<button class="btn ${s === statSource ? 'sel' : ''}" data-s="${s}">${SRC_NAME[s]}</button>`).join('');
  $('statTabs').querySelectorAll('button').forEach((b) => (b.onclick = () => { statSource = b.dataset.s; renderStats(); }));
  $('statsNote').innerHTML = `Outcome = did BTC finish above (UP) or below (DOWN) its 15-min open after the observation. Each range counts at most once per candle per favored side.
    Candles fully scanned: <b>${stats.scannedCandles}</b>. Conclusions require n ≥ 30 resolved observations; the 95% Wilson interval is shown so you can see the uncertainty.
    ${statSource === 'model' ? '<br><b>Model rows use an independent estimate, not market prices.</b>' : ''}`;
  const rows = stats.sources[statSource] || [];
  $('statsTbl').innerHTML = `<thead><tr><th>Range</th><th>Obs</th><th>Candles</th><th>Freq / scanned candle</th><th>Resolved</th><th>Finished UP</th><th>Finished DOWN</th><th>Flat</th><th>Favored won</th><th>95% CI</th><th>Avg implied</th><th>First / last</th><th>Assessment</th></tr></thead><tbody>` +
    (rows.length ? rows.map((r) => `<tr><td><b>${r.label}</b></td><td>${r.observations}</td><td>${r.candles}</td><td>${r.candleFrequency == null ? '—' : pct(r.candleFrequency * 100)}</td>
      <td>${r.resolved}</td><td>${r.finishedUp}</td><td>${r.finishedDown}</td><td>${r.finishedFlat}</td>
      <td>${r.winRate == null ? '—' : `${pct(r.winRate * 100)} (${r.favoredWins}/${r.resolved})`}</td>
      <td>${r.ci ? `${pct(r.ci[0] * 100)}–${pct(r.ci[1] * 100)}` : '—'}</td><td>${r.meanImplied == null ? '—' : pct(r.meanImplied * 100)}</td>
      <td>${r.firstTs ? `${fullTime(r.firstTs)}<br>${fullTime(r.lastTs)}` : '—'}</td>
      <td class="assess ${r.assessment.code}">${esc(r.assessment.text)}</td></tr>`).join('')
      : `<tr><td colspan="13" style="color:var(--dim);padding:16px">No observations recorded yet.</td></tr>`) + `</tbody>`;
  const max = Math.max(1, ...rows.map((r) => r.observations));
  $('freq').innerHTML = rows.length ? `<div class="note" style="margin:0 0 4px">How often each range occurred (${SRC_NAME[statSource]})</div>` + rows.map((r) =>
    `<div class="frow"><b>${r.label}</b><div class="fbar"><div style="width:${(100 * r.observations) / max}%"></div></div><span>${r.observations} obs · ${r.candles} candles</span></div>`).join('') : '';
}

connect();
loadObservations();
loadStats();
