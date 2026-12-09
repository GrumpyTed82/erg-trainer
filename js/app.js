// UI glue. Everything protocol- or format-related lives in ftms.js / workout.js / player.js.
import * as W from './workout.js';
import { Player } from './player.js';
import { encodeActivity, encodeWorkout } from './fit.js';
import { WebFtmsTrainer, WebHeartRate, SimTrainer, webBluetoothSupport } from './ble-web.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (sec) => { sec = Math.max(0, Math.round(sec)); const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`; };
const parseDur = (txt) => { const p = String(txt).trim().split(':').map(Number); if (p.some(isNaN)) return 0;
  if (p.length === 1) return Math.round(p[0] * 60); if (p.length === 2) return p[0] * 60 + p[1]; return p[0] * 3600 + p[1] * 60 + p[2]; };

// ---- storage -------------------------------------------------------------
const store = {
  get(k, d) { try { const v = localStorage.getItem('erg.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('erg.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const settings = Object.assign({ ftp: 200, beep: true, ergCorr: 0 }, store.get('settings', {}));
let workouts = store.get('workouts', null) || W.SAMPLES.map((w) => ({ ...w }));
let currentId = store.get('current', workouts[0]?.id);
const saveAll = () => { store.set('workouts', workouts); store.set('settings', settings); store.set('current', currentId); };

// ---- logging / toast ----------------------------------------------------
const logLines = [];
let lastLog = '', lastLogN = 0;
function log(text) {
  const t = new Date().toLocaleTimeString('de-DE');
  if (text === lastLog) { lastLogN++; logLines[logLines.length - 1] = `${t}  ${text} (×${lastLogN})`; }
  else { lastLog = text; lastLogN = 1; logLines.push(`${t}  ${text}`); if (logLines.length > 200) logLines.shift(); }
  $('log').textContent = logLines.join('\n');
}
let toastT;
function toast(text) { const el = $('toast'); el.textContent = text; el.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => (el.hidden = true), 3500); }

// ---- routing ------------------------------------------------------------
const VIEWS = ['ride', 'workouts', 'edit', 'history', 'settings'];
function route() {
  let v = location.hash.slice(1);
  if (!VIEWS.includes(v)) v = 'ride';
  if (v === 'edit' && !draft) v = 'workouts';
  for (const n of VIEWS) $('v-' + n).hidden = n !== v;
  document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('on', a.dataset.view === v || (v === 'edit' && a.dataset.view === 'workouts')));
  if (v === 'workouts') renderList();
  if (v === 'ride') drawRide();
  if (v === 'edit') renderEditor();
  if (v === 'history') renderHistory();
  if (v === 'settings') backupInfo();
}
addEventListener('hashchange', route);

// ---- chart --------------------------------------------------------------
const zoneColor = (w) => `var(--z${W.zoneOf(w, settings.ftp)})`;
function drawProfile(svg, segs, { elapsed = null, samples = null, labels = true } = {}) {
  const Wd = svg.clientWidth, H = svg.clientHeight;
  if (!Wd || !H) return;
  const total = W.totalDuration(segs) || 1;
  let maxW = Math.max(settings.ftp * 1.2, ...segs.map((s) => Math.max(s.from, s.to)));
  if (samples?.length) maxW = Math.max(maxW, ...samples.map((s) => s.power));
  maxW *= 1.08;
  const x = (t) => (t / total) * Wd, y = (w) => H - (w / maxW) * H;
  let h = '';
  for (const s of segs) {
    const mid = (s.from + s.to) / 2;
    h += `<polygon points="${x(s.start)},${H} ${x(s.start)},${y(s.from)} ${x(s.end)},${y(s.to)} ${x(s.end)},${H}" fill="${zoneColor(mid)}" opacity="${elapsed != null && s.end <= elapsed ? 0.45 : 0.9}"/>`;
  }
  if (labels && Wd > 300) {
    const fy = y(settings.ftp);
    h += `<line x1="0" x2="${Wd}" y1="${fy}" y2="${fy}" stroke="currentColor" stroke-dasharray="3 4" opacity=".35"/>`;
    h += `<text x="6" y="${fy - 4}" font-size="11" fill="currentColor" opacity=".6">FTP ${settings.ftp} W</text>`;
  }
  if (samples?.length > 1) {
    const pts = samples.map((s) => `${x(s.t).toFixed(1)},${y(s.power).toFixed(1)}`).join(' ');
    h += `<polyline points="${pts}" fill="none" stroke="var(--acc)" stroke-width="2" stroke-linejoin="round"/>`;
  }
  if (elapsed != null) h += `<line x1="${x(elapsed)}" x2="${x(elapsed)}" y1="0" y2="${H}" stroke="currentColor" stroke-width="2"/>`;
  svg.innerHTML = h;
}

// ---- trainer ------------------------------------------------------------
let trainer = null, hrDev = null;
// ERG correction: the trainer gets the planned watts scaled by the user's correction (e.g. +10 %).
const ergW = (w) => Math.round(w * (1 + (settings.ergCorr || 0) / 100));
const live = { power: null, cadence: null, heartRate: null, speed: null, at: 0 };
function bindTrainer(t) {
  t.on('state', ({ state, name }) => {
    if (t !== trainer) return; // events from an old, replaced connection
    const dot = $('connDot');
    dot.className = 'dot' + (state === 'connected' ? ' ok' : state === 'disconnected' ? '' : ' wait');
    $('connText').textContent = { connecting: `Verbinde mit ${name || 'Trainer'} …`, reconnecting: `Verbindung weg, versuche erneut …`,
      connected: `${name || 'Trainer'} verbunden · ERG aktiv`, disconnected: 'Trainer nicht verbunden' }[state];
    $('btnConnect').textContent = state === 'disconnected' ? 'Trainer verbinden' : 'Trennen';
    log(`Trainer: ${state}${name ? ' (' + name + ')' : ''}`);
    if (state === 'disconnected') { trainer = null; t.dispose?.(); }
    if (state === 'connected' && player) t.setTargetPower(ergW(player.ergTarget()));
  });
  t.on('data', (d) => {
    if (t !== trainer) return;
    if (d.power != null) live.power = d.power;
    if (d.cadence != null) live.cadence = d.cadence;
    if (d.speed != null) live.speed = d.speed;
    if (d.heartRate != null && d.heartRate > 0 && !hrDev) live.heartRate = d.heartRate;
    live.at = Date.now(); paintLive();
  });
  t.on('log', ({ text }) => { if (t === trainer) log(text); });
  t.on('range', (r) => log(`Leistungsbereich: ${r.min}–${r.max} W`));
}
async function connect(kind) {
  if (trainer) { const t = trainer; await t.disconnect(); trainer = null; return; }
  trainer = kind === 'sim' ? new SimTrainer() : new WebFtmsTrainer();
  bindTrainer(trainer);
  try { await trainer.connect(); if (kind === 'sim') location.hash = '#ride'; }
  catch (e) {
    trainer?.dispose?.(); trainer = null; $('connDot').className = 'dot'; $('connText').textContent = 'Trainer nicht verbunden';
    const msg = e.name === 'SecurityError' ? 'Bluetooth ist hier gesperrt (Vorschau). Öffne die App über ihre eigene https-Adresse in Chrome.' : e.message;
    if (e.name !== 'NotFoundError') { toast(msg); log('Fehler: ' + msg); }
  }
}
$('btnConnect').onclick = () => connect('ble');
$('btnSim').onclick = () => connect('sim');
$('btnHr').onclick = async () => {
  if (hrDev) { hrDev.disconnect(); hrDev = null; $('hrText').textContent = ''; $('btnHr').textContent = 'Pulsgurt verbinden'; return; }
  const h = new WebHeartRate();
  h.on('data', (d) => { live.heartRate = d.heartRate; paintLive(); });
  h.on('state', ({ state, name }) => { $('hrText').textContent = state === 'connected' ? `${name} verbunden` : 'getrennt'; if (state !== 'connected') hrDev = null; });
  try { await h.connect(); hrDev = h; $('btnHr').textContent = 'Pulsgurt trennen'; }
  catch (e) { if (e.name !== 'NotFoundError') toast(e.message); }
};
const support = webBluetoothSupport();
if (support) { $('bleWarn').textContent = support + ' Zum Ausprobieren gibt es unter Einstellungen einen Simulator.'; $('bleWarn').hidden = false; }

// ---- ride ---------------------------------------------------------------
let player = null, segs = [], loop = null, lastBeep = 0, lastTick = 0, wakeLock = null, audio = null;
const current = () => workouts.find((w) => w.id === currentId) || workouts[0];

function loadRide() {
  const w = current();
  segs = w ? W.flatten(w, settings.ftp) : [];
  player = segs.length ? new Player(segs, { pauseWatts: 50 }) : null;
  $('rideName').textContent = w ? w.name : 'Kein Workout gewählt';
  $('summary').hidden = true;
  paintRide();
}

function beep(freq = 880, ms = 140) {
  if (!settings.beep || !audio) return;
  const o = audio.createOscillator(), g = audio.createGain();
  o.frequency.value = freq; g.gain.value = 0.15; o.connect(g); g.connect(audio.destination);
  o.start(); o.stop(audio.currentTime + ms / 1000);
}
async function keepAwake() {
  try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => (wakeLock = null)); } } catch { /* not allowed */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && player?.state === 'running') keepAwake(); });

function tick() {
  const now = Date.now();
  const dt = (now - lastTick) / 1000; lastTick = now;
  if (!player) return;
  const fresh = now - live.at < 4000;
  const r = player.tick(dt, fresh ? live : {});
  if (trainer) trainer.setTargetPower(ergW(r.target));
  if (player.state === 'running') {
    const s = player.segment();
    if (r.stepChanged) { lastBeep = 0; if (player.elapsed > 1) beep(990, 260); }
    if (s) { const sec = Math.ceil(s.end - player.elapsed); if (sec >= 1 && sec <= 3 && sec !== lastBeep) { lastBeep = sec; beep(660, 90); } }
  }
  if (r.done) finish();
  paintRide();
}

$('btnPlay').onclick = () => {
  if (!player) { location.hash = '#workouts'; return; }
  if (!audio) { try { audio = new (window.AudioContext || window.webkitAudioContext)(); } catch { /* no audio */ } }
  if (player.state === 'done') loadRide();
  if (player.state === 'running') { player.pause(); log('Pause'); }
  else {
    if (!trainer) toast('Kein Trainer verbunden – das Workout läuft trotzdem.');
    player.start(); keepAwake(); log('Start');
    if (trainer) { trainer.setTargetPower(ergW(player.ergTarget())); trainer.nudge?.(); }
    if (!loop) { lastTick = Date.now(); loop = setInterval(tick, 250); }
  }
  tick();
};
$('btnSkip').onclick = () => { player?.skip(); tick(); };
$('btnBack').onclick = () => { player?.back(); tick(); };
$('btnPlus').onclick = () => { player?.adjust(0.05); tick(); };
$('btnMinus').onclick = () => { player?.adjust(-0.05); tick(); };
let stopArm = 0;
$('btnStop').onclick = () => {
  if (!player || player.state === 'ready') return;
  if (Date.now() - stopArm > 3000) { stopArm = Date.now(); $('btnStop').textContent = 'Wirklich?'; setTimeout(() => ($('btnStop').textContent = 'Beenden'), 3000); return; }
  $('btnStop').textContent = 'Beenden'; player.stop(); finish(); paintRide();
};

function finish() {
  clearInterval(loop); loop = null;
  wakeLock?.release().catch(() => {}); wakeLock = null;
  if (trainer) trainer.setTargetPower(ergW(50));
  const s = W.summarize(player.samples);
  const tss = s.seconds ? Math.round((s.seconds * s.np * (s.np / settings.ftp)) / (settings.ftp * 3600) * 100) : 0;
  const el = $('summary');
  if (!s.seconds) { el.hidden = true; return; }
  const ride = saveRide({ name: current()?.name || 'Workout', ftp: settings.ftp, samples: player.samples,
    summary: { ...s, tss, if: Math.round(s.np / settings.ftp * 1000) / 1000 } });
  el.innerHTML = `<h2>Geschafft: ${esc(current()?.name || '')}</h2><div class="sgrid">
    <div>${fmt(s.seconds)}<span>Dauer</span></div><div>${s.avgPower} W<span>Ø Leistung</span></div>
    <div>${s.np} W<span>Normalized Power</span></div><div>${s.kj} kJ<span>Arbeit</span></div>
    <div>${s.avgCadence || '–'}<span>Ø Trittfrequenz</span></div><div>${s.avgHeartRate || '–'}<span>Ø Puls</span></div>
    <div>${tss}<span>TSS (geschätzt)</span></div></div>
    <div class="row gap wrap" style="margin-top:14px"><button class="btn primary" data-fit="${ride.id}">FIT für Garmin Connect</button>${canShare ? `<button class="btn ghost" data-share="${ride.id}">Teilen …</button>` : ''}</div>
    <p class="small muted">Hochladen: connect.garmin.com → Symbol „Importieren“ → „Daten importieren“. Die Fahrt bleibt auch im Verlauf gespeichert.</p>`;
  el.hidden = false; log(`Workout beendet: ${s.avgPower} W Ø, ${fmt(s.seconds)}`); beep(520, 400);
}

function paintLive() {
  $('mPower').textContent = live.power ?? '–';
  $('mCad').textContent = live.cadence != null ? Math.round(live.cadence) : '–';
  $('mHr').textContent = live.heartRate ?? '–';
}
function paintRide() {
  paintLive();
  const p = player;
  if (!p) { ['mTarget', 'mStep', 'mTotal'].forEach((id) => ($(id).textContent = '–')); $('rideChart').innerHTML = ''; return; }
  const s = p.segment(), n = p.next();
  $('mTarget').textContent = p.state === 'done' ? '–' : p.ergTarget();
  $('mCorr').textContent = settings.ergCorr && p.state !== 'done' ? `Trainer bekommt ${ergW(p.ergTarget())} W (${settings.ergCorr > 0 ? '+' : ''}${settings.ergCorr} %)` : '';
  $('mStep').textContent = s ? fmt(s.end - p.elapsed) : '0:00';
  $('mStepName').textContent = s ? `${s.label || (s.type === 'ramp' ? 'Rampe' : 'Abschnitt')}${s.rep ? ` · ${s.rep.i}/${s.rep.n}` : ''}` : '';
  $('mTotal').textContent = fmt(p.total - p.elapsed);
  $('mElapsed').textContent = `${fmt(p.elapsed)} gefahren`;
  $('mIntensity').textContent = Math.round(p.intensity * 100) + ' %';
  $('nextUp').innerHTML = n ? `Danach: <b>${esc(n.label || 'Abschnitt')}</b> · ${Math.round((n.from + n.to) / 2 * p.intensity)} W · ${fmt(n.duration)}` : (p.state === 'done' ? '' : 'Danach: Ende');
  $('btnPlay').textContent = { ready: 'Start', running: 'Pause', paused: 'Weiter', done: 'Nochmal' }[p.state];
  drawRide();
}
function drawRide() { if (player) drawProfile($('rideChart'), segs, { elapsed: player.elapsed, samples: player.samples }); }
const roRide = new ResizeObserver(drawRide); roRide.observe($('rideChart'));

// ---- library ------------------------------------------------------------
let delArm = null;
function stats(w) {
  const sg = W.flatten(w, settings.ftp), tot = W.totalDuration(sg);
  let sum4 = 0; for (let t = 0; t < tot; t++) sum4 += W.targetAt(sg, t) ** 4;
  const np = tot ? (sum4 / tot) ** 0.25 : 0, ifac = np / settings.ftp;
  return { segs: sg, total: tot, tss: Math.round(tot * np * ifac / (settings.ftp * 3600) * 100), if: ifac };
}
function renderList() {
  $('list').innerHTML = workouts.map((w) => { const s = stats(w);
    const today = w.plan && w.plan.date === isoDay();
    return `<li class="item${w.plan ? ' plan' : ''}" data-id="${esc(w.id)}"><div class="row between"><h3>${w.plan ? `<span class="tag${today ? ' on' : ''}">${today ? 'Heute' : 'Plan'}</span> ` : ''}${esc(w.name)}</h3>
      <span class="meta">${fmt(s.total)} · TSS ${s.tss} · IF ${s.if.toFixed(2)}</span></div>${w.plan?.note ? `<p class="muted note">${esc(w.plan.note)}</p>` : ''}
      <div class="fig mini"><svg></svg></div>
      <div class="acts"><button class="btn primary sm" data-a="ride">Fahren</button><button class="btn ghost sm" data-a="edit">Bearbeiten</button>
      <button class="btn ghost sm" data-a="dup">Duplizieren</button><button class="btn ghost sm" data-a="export">Exportieren</button><button class="btn ghost sm" data-a="garmin">Für Garmin (FIT)</button>
      <button class="btn ghost sm danger" data-a="del">${delArm === w.id ? 'Wirklich löschen?' : 'Löschen'}</button></div></li>`; }).join('')
    || '<li class="muted">Noch keine Workouts. Leg mit „Neues Workout“ los.</li>';
  $('list').querySelectorAll('.item').forEach((li) => { const w = workouts.find((x) => x.id === li.dataset.id);
    requestAnimationFrame(() => drawProfile(li.querySelector('svg'), W.flatten(w, settings.ftp), { labels: false })); });
}
$('list').onclick = async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const id = b.closest('.item').dataset.id, w = workouts.find((x) => x.id === id);
  const a = b.dataset.a;
  if (a === 'ride') { if (player?.state === 'running') { toast('Erst das laufende Workout beenden.'); return; } currentId = id; saveAll(); loadRide(); location.hash = '#ride'; }
  if (a === 'edit') openEditor(structuredClone(w));
  if (a === 'dup') { const c = structuredClone(w); c.id = W.newId(); c.name += ' (Kopie)'; workouts.splice(workouts.indexOf(w) + 1, 0, c); saveAll(); renderList(); }
  if (a === 'del') { if (delArm !== id) { delArm = id; renderList(); setTimeout(() => { if (delArm === id) { delArm = null; renderList(); } }, 3000); return; }
    if (w.plan) store.set('planDismissed', { ...store.get('planDismissed', {}), [w.id]: w.plan.rev });
    workouts = workouts.filter((x) => x !== w); delArm = null; saveAll(); renderList(); toast('Gelöscht'); }
  if (a === 'garmin') {
    try { const bytes = encodeWorkout(w); const name = w.name.replace(/[^\w\-]+/g, '_') + '.fit';
      const file = new File([bytes], name, { type: 'application/vnd.ant.fit' });
      download(file); setTimeout(() => toast('Für den Edge: Datei per USB in den Ordner Garmin/NewFiles kopieren'), 2500); }
    catch (err) { toast(err.message); }
    return;
  }
  if (a === 'export') {
    const json = JSON.stringify(w, null, 2);
    try {
      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      const link = Object.assign(document.createElement('a'), { href: url, download: w.name.replace(/[^\w\- ]+/g, '').trim() + '.json' });
      document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch { /* downloads blocked */ }
    try { await navigator.clipboard.writeText(json); toast('Als Datei gespeichert und in die Zwischenablage kopiert'); } catch { toast('Als Datei gespeichert'); }
  }
};
$('btnImport').onclick = () => { $('importBox').hidden = !$('importBox').hidden; };
$('importFile').onchange = async (e) => { const f = e.target.files[0]; if (f) $('importText').value = await f.text(); };
$('btnImportGo').onclick = () => {
  try { const w = W.validate(JSON.parse($('importText').value)); if (workouts.some((x) => x.id === w.id)) w.id = W.newId();
    workouts.unshift(w); saveAll(); $('importBox').hidden = true; $('importText').value = ''; $('importErr').hidden = true; renderList(); toast('Importiert'); }
  catch (err) { $('importErr').textContent = err instanceof SyntaxError ? 'Das ist kein gültiges JSON.' : err.message; $('importErr').hidden = false; }
};

// ---- rides / FIT export -------------------------------------------------
const canShare = !!(navigator.canShare && (() => { try { return navigator.canShare({ files: [new File(['x'], 'x.fit')] }); } catch { return false; } })());
// compact storage: samples as [secondsSinceStart, power, cadence, hr, speed*10, seg]
function saveRide({ name, ftp, samples, summary }) {
  const startedAt = samples[0].ts - 1000;
  const ride = { id: 'r' + startedAt, startedAt, name, ftp, summary,
    s: samples.map((x) => [Math.round((x.ts - startedAt) / 1000), x.power, Math.round(x.cadence || 0), x.heartRate || 0, x.speed == null ? -1 : Math.round(x.speed * 10), x.seg]) };
  let rides = store.get('rides', []);
  rides.unshift(ride); rides = rides.slice(0, 30);
  while (rides.length) { try { localStorage.setItem('erg.rides', JSON.stringify(rides)); break; } catch { rides.pop(); } }
  return ride;
}
const rideById = (id) => store.get('rides', []).find((r) => r.id === id);
function rideFile(r) {
  const samples = r.s.map(([t, power, cadence, heartRate, sp, seg]) => ({ ts: r.startedAt + t * 1000, power, cadence, heartRate, speed: sp < 0 ? null : sp / 10, seg }));
  const bytes = encodeActivity({ samples, ftp: r.ftp, name: r.name, summary: r.summary });
  const d = new Date(r.startedAt), pad = (n) => String(n).padStart(2, '0');
  const fname = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}_${r.name.replace(/[^\w\-]+/g, '_')}.fit`;
  return new File([bytes], fname, { type: 'application/vnd.ant.fit' });
}
function download(file) {
  try {
    const url = URL.createObjectURL(file);
    const a = Object.assign(document.createElement('a'), { href: url, download: file.name });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast(`${file.name} gespeichert (Downloads)`);
  } catch (e) { toast('Download nicht möglich: ' + e.message); }
}
async function share(file) {
  try { await navigator.share({ files: [file], title: file.name }); }
  catch (e) { if (e.name !== 'AbortError') toast('Teilen nicht möglich: ' + e.message); }
}
document.addEventListener('click', (e) => {
  const f = e.target.closest('[data-fit],[data-share],[data-delride]'); if (!f) return;
  if (f.dataset.delride) {
    const id = f.dataset.delride;
    if (f.dataset.armed !== '1') { f.dataset.armed = '1'; f.textContent = 'Wirklich?'; setTimeout(() => { f.dataset.armed = ''; f.textContent = 'Löschen'; }, 3000); return; }
    store.set('rides', store.get('rides', []).filter((r) => r.id !== id)); renderHistory(); return;
  }
  const r = rideById(f.dataset.fit || f.dataset.share); if (!r) { toast('Fahrt nicht gefunden'); return; }
  try { const file = rideFile(r); if (f.dataset.share) share(file); else download(file); }
  catch (err) { toast(err.message); log('FIT-Fehler: ' + err.message); }
});
function renderHistory() {
  const rides = store.get('rides', []);
  $('rides').innerHTML = rides.map((r) => { const s = r.summary || {}; const d = new Date(r.startedAt);
    return `<li class="item"><div class="row between"><h3>${esc(r.name)}</h3><span class="meta">${d.toLocaleDateString('de-DE', { weekday: 'short', day: 'numeric', month: 'short' })}, ${d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}</span></div>
      <div class="meta">${fmt(s.seconds || 0)} · Ø ${s.avgPower ?? '–'} W · NP ${s.np ?? '–'} W · ${s.kj ?? '–'} kJ · TSS ${s.tss ?? '–'}${s.avgHeartRate ? ` · Ø ${s.avgHeartRate} bpm` : ''}</div>
      <div class="acts"><button class="btn primary sm" data-fit="${esc(r.id)}">FIT herunterladen</button>${canShare ? `<button class="btn ghost sm" data-share="${esc(r.id)}">Teilen …</button>` : ''}
      <button class="btn ghost sm danger" data-delride="${esc(r.id)}">Löschen</button></div></li>`; }).join('')
    || '<li class="muted">Noch keine Fahrten. Nach jedem Workout landet die Fahrt hier und kann als FIT-Datei zu Garmin Connect.</li>';
}

// ---- editor -------------------------------------------------------------
let draft = null;
$('btnNew').onclick = () => openEditor({ format: W.FORMAT, version: W.VERSION, id: W.newId(), name: 'Neues Workout', unit: 'ftp', steps: [
  { type: 'ramp', duration: 600, from: 0.45, to: 0.7, label: 'Einfahren' },
  { type: 'repeat', count: 4, steps: [{ type: 'steady', duration: 240, power: 1.0, label: 'Intervall' }, { type: 'steady', duration: 120, power: 0.5, label: 'Pause' }] },
  { type: 'steady', duration: 300, power: 0.5, label: 'Ausfahren' }] });
function openEditor(w) { draft = w; location.hash = '#edit'; route(); }

const pctOrW = (v) => (draft.unit === 'ftp' ? Math.round(v * 100) : Math.round(v));
const fromInput = (v) => (draft.unit === 'ftp' ? Number(v) / 100 : Number(v));
const unitLab = () => (draft.unit === 'ftp' ? '% FTP' : 'Watt');
function stepHtml(s, path) {
  const p = path.join('.');
  const tools = `<div class="tools"><button class="btn ghost sm" data-op="up" data-p="${p}" aria-label="nach oben">↑</button>
    <button class="btn ghost sm" data-op="down" data-p="${p}" aria-label="nach unten">↓</button>
    <button class="btn ghost sm danger" data-op="del" data-p="${p}" aria-label="entfernen">✕</button></div>`;
  if (s.type === 'repeat') {
    return `<div class="step"><div class="bar" style="background:var(--line)"></div><div><div class="fields">
      <label>Intervall-Block<input type="number" min="1" max="50" value="${s.count}" data-p="${p}" data-k="count"></label><span class="muted small">× wiederholen</span>${tools}</div>
      <div class="kids">${s.steps.map((c, i) => stepHtml(c, [...path, 'steps', i])).join('')}
      <div class="row gap"><button class="btn ghost sm" data-op="addkid" data-p="${p}" data-t="steady">+ Konstant</button><button class="btn ghost sm" data-op="addkid" data-p="${p}" data-t="ramp">+ Rampe</button></div></div></div></div>`;
  }
  const w = draft.unit === 'watts' ? (s.type === 'ramp' ? (s.from + s.to) / 2 : s.power) : ((s.type === 'ramp' ? (s.from + s.to) / 2 : s.power) * settings.ftp);
  const pw = s.type === 'ramp'
    ? `<label>Von (${unitLab()})<input type="number" value="${pctOrW(s.from)}" data-p="${p}" data-k="from"></label><label>Bis (${unitLab()})<input type="number" value="${pctOrW(s.to)}" data-p="${p}" data-k="to"></label>`
    : `<label>${unitLab()}<input type="number" value="${pctOrW(s.power)}" data-p="${p}" data-k="power"></label>`;
  return `<div class="step"><div class="bar" style="background:${zoneColor(w)}"></div><div class="fields">
    <label>Typ<select data-p="${p}" data-k="type"><option value="steady"${s.type === 'steady' ? ' selected' : ''}>Konstant</option><option value="ramp"${s.type === 'ramp' ? ' selected' : ''}>Rampe</option></select></label>
    <label>Dauer (m:ss)<input type="text" inputmode="numeric" value="${fmt(s.duration)}" data-p="${p}" data-k="duration"></label>${pw}
    <label>Bezeichnung<input type="text" class="lbl" value="${esc(s.label || '')}" data-p="${p}" data-k="label" maxlength="30"></label>${tools}</div></div>`;
}
const getAt = (path) => path.split('.').reduce((o, k) => o[k], draft.steps);
const parentOf = (path) => { const a = path.split('.'); const i = Number(a.pop()); return { arr: a.length ? getAt(a.join('.')) : draft.steps, i }; };
function renderEditor() {
  $('eName').value = draft.name;
  document.querySelectorAll('.seg button').forEach((b) => b.classList.toggle('on', b.dataset.unit === draft.unit));
  $('steps').innerHTML = draft.steps.map((s, i) => stepHtml(s, [i])).join('');
  drawEditChart();
}
function drawEditChart() {
  try { const st = stats(draft); drawProfile($('editChart'), st.segs); $('eStats').textContent = `${fmt(st.total)} · TSS ${st.tss} · IF ${st.if.toFixed(2)} · bei FTP ${settings.ftp} W`; }
  catch { /* incomplete input */ }
}
const roEdit = new ResizeObserver(drawEditChart); roEdit.observe($('editChart'));
$('eName').oninput = (e) => (draft.name = e.target.value);
document.querySelector('.seg').onclick = (e) => {
  const u = e.target.dataset.unit; if (!u || u === draft.unit) return;
  const conv = (v) => (u === 'watts' ? Math.round(v * settings.ftp) : Math.round(v / settings.ftp * 100) / 100);
  const walk = (arr) => arr.forEach((s) => { if (s.type === 'repeat') walk(s.steps); else if (s.type === 'ramp') { s.from = conv(s.from); s.to = conv(s.to); } else s.power = conv(s.power); });
  walk(draft.steps); draft.unit = u; renderEditor();
};
$('steps').addEventListener('change', (e) => {
  const el = e.target, p = el.dataset.p, k = el.dataset.k; if (!p || !k) return;
  const s = getAt(p);
  if (k === 'type') { const pw = s.type === 'ramp' ? s.from : s.power; if (el.value === 'ramp') { s.from = pw; s.to = pw; delete s.power; } else { s.power = pw; delete s.from; delete s.to; } s.type = el.value; renderEditor(); return; }
  if (k === 'duration') { const d = parseDur(el.value); if (d > 0) s.duration = d; el.value = fmt(s.duration); }
  else if (k === 'label') s.label = el.value;
  else if (k === 'count') s.count = Math.max(1, Math.min(50, Math.round(Number(el.value) || 1)));
  else { const v = fromInput(el.value); if (v >= 0) s[k] = v; }
  renderEditor();
});
$('steps').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-op]'); if (!b) return;
  const p = b.dataset.p;
  const def = (t) => (t === 'ramp' ? { type: 'ramp', duration: 300, from: draft.unit === 'ftp' ? 0.5 : 100, to: draft.unit === 'ftp' ? 0.8 : 160, label: '' }
    : { type: 'steady', duration: 300, power: draft.unit === 'ftp' ? 0.7 : 140, label: '' });
  if (b.dataset.op === 'addkid') getAt(p).steps.push(def(b.dataset.t));
  else { const { arr, i } = parentOf(p);
    if (b.dataset.op === 'del') { arr.splice(i, 1); if (!arr.length && arr !== draft.steps) { const q = p.split('.').slice(0, -2).join('.'); const pp = parentOf(q); pp.arr.splice(pp.i, 1); } }
    if (b.dataset.op === 'up' && i > 0) [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]];
    if (b.dataset.op === 'down' && i < arr.length - 1) [arr[i + 1], arr[i]] = [arr[i], arr[i + 1]]; }
  renderEditor();
});
document.querySelectorAll('[data-add]').forEach((b) => (b.onclick = () => {
  const ftp = draft.unit === 'ftp', t = b.dataset.add;
  draft.steps.push(t === 'repeat' ? { type: 'repeat', count: 4, steps: [{ type: 'steady', duration: 180, power: ftp ? 1.05 : 210, label: 'Hart' }, { type: 'steady', duration: 120, power: ftp ? 0.5 : 100, label: 'Locker' }] }
    : t === 'ramp' ? { type: 'ramp', duration: 300, from: ftp ? 0.5 : 100, to: ftp ? 0.8 : 160, label: '' } : { type: 'steady', duration: 300, power: ftp ? 0.7 : 140, label: '' });
  renderEditor();
}));
$('btnSave').onclick = () => {
  try { const w = W.validate(draft); const i = workouts.findIndex((x) => x.id === w.id);
    if (i >= 0) workouts[i] = w; else workouts.unshift(w);
    saveAll(); if (w.id === currentId && player?.state !== 'running') loadRide();
    draft = null; location.hash = '#workouts'; toast('Gespeichert'); }
  catch (e) { toast(e.message); }
};

// ---- settings -----------------------------------------------------------
$('sFtp').value = settings.ftp; $('sBeep').checked = settings.beep;
$('sFtp').onchange = (e) => { const v = Math.round(Number(e.target.value)); if (v >= 50 && v <= 600) { settings.ftp = v; saveAll(); if (player?.state !== 'running') loadRide(); toast(`FTP ${v} W gespeichert`); } else e.target.value = settings.ftp; };
$('sBeep').onchange = (e) => { settings.beep = e.target.checked; saveAll(); };
$('sCorr').value = settings.ergCorr;
$('sCorr').onchange = (e) => { const v = Math.round(Number(e.target.value)); if (v >= -25 && v <= 25) { settings.ergCorr = v; saveAll(); paintRide(); toast(v ? `ERG-Korrektur ${v > 0 ? '+' : ''}${v} % gespeichert` : 'ERG-Korrektur aus'); log(`ERG-Korrektur ${v} %`); } else e.target.value = settings.ergCorr; };
$('btnCopyLog').onclick = async () => { try { await navigator.clipboard.writeText(`ERG Trainer Protokoll ${new Date().toLocaleString('de-DE')}\n${navigator.userAgent}\n\n` + logLines.join('\n')); toast('Protokoll kopiert, einfach im Chat einfügen'); } catch { toast('Kopieren nicht möglich'); } };
addEventListener('pagehide', () => { try { trainer?.dispose?.(); } catch { /* ignore */ } }); // free the trainer's single BT slot

// ---- backup -------------------------------------------------------------
function backupFile() {
  const data = { format: 'erg-backup', version: 1, exportedAt: new Date().toISOString(), settings, current: currentId, workouts, rides: store.get('rides', []) };
  const d = new Date(), pad = (n) => String(n).padStart(2, '0');
  return new File([JSON.stringify(data)], `erg-trainer-sicherung_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.json`, { type: 'application/json' });
}
function backupInfo() {
  const last = store.get('lastBackup', null);
  $('backupInfo').textContent = `${workouts.length} Workouts, ${store.get('rides', []).length} Fahrten gespeichert. ` + (last ? `Letzte Sicherung: ${new Date(last).toLocaleDateString('de-DE')}.` : 'Noch keine Sicherung gemacht.');
}
$('btnBackup').onclick = () => { download(backupFile()); store.set('lastBackup', Date.now()); backupInfo(); };
if (canShare) { $('btnBackupShare').hidden = false; $('btnBackupShare').onclick = async () => { await share(backupFile()); store.set('lastBackup', Date.now()); backupInfo(); }; }
$('restoreFile').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const d = JSON.parse(await f.text());
    if (d.format !== 'erg-backup') throw new Error('Das ist keine Sicherung dieser App.');
    // merge: entries from the backup are added, same id = version from the backup wins
    let nw = 0, nr = 0;
    for (const raw of d.workouts || []) {
      try { const w = W.validate(raw); const i = workouts.findIndex((x) => x.id === w.id); if (i >= 0) workouts[i] = w; else { workouts.push(w); nw++; } } catch { /* skip broken */ }
    }
    const rides = store.get('rides', []);
    for (const r of d.rides || []) if (r && r.id && Array.isArray(r.s) && !rides.some((x) => x.id === r.id)) { rides.push(r); nr++; }
    rides.sort((a, b) => b.startedAt - a.startedAt);
    store.set('rides', rides.slice(0, 30));
    if (d.settings && Number(d.settings.ftp) >= 50) { Object.assign(settings, { ftp: Math.round(d.settings.ftp), beep: d.settings.beep !== false, ergCorr: Number(d.settings.ergCorr) || 0 }); $('sFtp').value = settings.ftp; $('sBeep').checked = settings.beep; $('sCorr').value = settings.ergCorr; }
    saveAll(); if (player?.state !== 'running') loadRide(); backupInfo();
    toast(`Sicherung geladen: ${nw} neue Workouts, ${nr} neue Fahrten`); log(`Sicherung geladen (${f.name})`);
  } catch (err) { toast(err instanceof SyntaxError ? 'Die Datei ist beschädigt oder kein JSON.' : err.message); }
};
backupInfo();

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
// ---- training plan (plan.json, written by the Comeback Coach) -------------
// Plan workouts carry plan: { date, rev, note }. New ones are added, newer revisions replace older ones,
// deleted ones stay deleted, plan workouts older than 14 days or no longer in the plan are removed.
const isoDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
async function syncPlan() {
  let plan;
  try { const r = await fetch('plan.json', { cache: 'no-store' }); if (!r.ok) return; plan = await r.json(); } catch { return; }
  if (!plan || plan.format !== 'erg-plan' || !Array.isArray(plan.workouts)) return;
  const today = isoDay(), cutoff = isoDay(new Date(Date.now() - 14 * 864e5));
  const dismissed = store.get('planDismissed', {});
  let added = 0, updated = 0;
  for (const raw of plan.workouts) {
    if (!raw || !raw.id || !raw.date || raw.date < cutoff || dismissed[raw.id] >= (raw.rev || 1)) continue;
    let w; try { w = W.validate(raw); } catch { continue; }
    w.id = raw.id; w.plan = { date: raw.date, rev: raw.rev || 1, note: String(raw.note || '') };
    const i = workouts.findIndex((x) => x.id === w.id);
    if (i < 0) { workouts.push(w); added++; }
    else if ((workouts[i].plan?.rev || 0) < w.plan.rev) { workouts[i] = w; updated++; }
  }
  const before = workouts.length;
  // plan workouts that are no longer in the plan (e.g. the day became a rest day) go away, as do old ones
  const ids = new Set(plan.workouts.map((w) => w && w.id));
  const [from, to] = Array.isArray(plan.covers) ? plan.covers : ['', ''];
  const dropped = (x) => x.plan && x.plan.date >= from && x.plan.date <= to && !ids.has(x.id);
  workouts = workouts.filter((x) => x.id === currentId && player?.state === 'running' || !x.plan || (x.plan.date >= cutoff && !dropped(x)));
  if (!workouts.some((x) => x.id === currentId)) { currentId = workouts[0]?.id; loadRide(); }
  // plan workouts first, by date; own workouts keep their order below
  workouts.sort((a, b) => (a.plan ? 0 : 1) - (b.plan ? 0 : 1) || (a.plan && b.plan ? a.plan.date.localeCompare(b.plan.date) : 0));
  // today's planned ride becomes the selected workout once per day
  const todays = workouts.find((x) => x.plan?.date === today);
  if (todays && store.get('planPicked') !== today && player?.state !== 'running') { currentId = todays.id; store.set('planPicked', today); loadRide(); }
  if (added || updated || before !== workouts.length || todays) { saveAll(); if (location.hash === '#workouts') renderList(); }
  if (added || updated) { toast(`Trainingsplan: ${added} neu${updated ? `, ${updated} aktualisiert` : ''}`); log(`Plan ${plan.week || ''}: ${added} neu, ${updated} aktualisiert`); }
}

loadRide(); route(); log('App bereit');
syncPlan();
