// Workout format + timeline math. Pure, no DOM, no Bluetooth.
//
// Workout JSON (version 1):
// {
//   "format": "erg-workout", "version": 1,
//   "name": "Sweet Spot 3x10",
//   "unit": "ftp" | "watts",           // how "power" values are meant
//   "steps": [
//     { "type": "steady", "duration": 600, "power": 0.55, "label": "Warm-up" },
//     { "type": "ramp",   "duration": 300, "from": 0.5, "to": 0.75 },
//     { "type": "repeat", "count": 3, "steps": [
//         { "type": "steady", "duration": 600, "power": 0.9, "label": "On" },
//         { "type": "steady", "duration": 300, "power": 0.5, "label": "Off" } ] }
//   ]
// }
// durations in seconds; power as FTP fraction (unit "ftp") or watts (unit "watts").

export const FORMAT = 'erg-workout';
export const VERSION = 1;

/** Expand repeats into a flat list of segments with absolute start times and watt targets. */
export function flatten(workout, ftp) {
  const toW = (p) => (workout.unit === 'watts' ? p : p * ftp);
  const segs = [];
  let t = 0;
  const push = (s, rep) => {
    const dur = Math.max(1, Math.round(s.duration || 0));
    const from = toW(s.type === 'ramp' ? s.from : s.power);
    const to = toW(s.type === 'ramp' ? s.to : s.power);
    segs.push({ start: t, end: t + dur, duration: dur, from, to, type: s.type,
      label: s.label || '', rep });
    t += dur;
  };
  for (const s of workout.steps || []) {
    if (s.type === 'repeat') {
      const n = Math.max(1, Math.round(s.count || 1));
      for (let i = 0; i < n; i++) for (const c of s.steps || []) push(c, { i: i + 1, n });
    } else push(s, null);
  }
  return segs;
}

export function totalDuration(segs) { return segs.length ? segs[segs.length - 1].end : 0; }

export function segmentIndexAt(segs, t) {
  for (let i = 0; i < segs.length; i++) if (t < segs[i].end) return i;
  return -1;
}

/** target watts at time t (seconds), linear inside ramps. null after the end. */
export function targetAt(segs, t) {
  const i = segmentIndexAt(segs, t);
  if (i < 0) return null;
  const s = segs[i];
  const f = (t - s.start) / s.duration;
  return s.from + (s.to - s.from) * f;
}

/** Normalised Power-like stats from 1 Hz samples */
export function summarize(samples) {
  const p = samples.map((s) => s.power || 0);
  const n = p.length;
  if (!n) return { seconds: 0, avgPower: 0, np: 0, kj: 0, avgCadence: 0, maxPower: 0 };
  const avg = p.reduce((a, b) => a + b, 0) / n;
  let np = avg;
  if (n >= 30) {
    const roll = [];
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += p[i]; if (i >= 30) sum -= p[i - 30];
      if (i >= 29) roll.push((sum / 30) ** 4);
    }
    np = (roll.reduce((a, b) => a + b, 0) / roll.length) ** 0.25;
  }
  const cads = samples.map((s) => s.cadence).filter((c) => c > 0);
  const hrs = samples.map((s) => s.heartRate).filter((c) => c > 0);
  return {
    seconds: n,
    avgPower: Math.round(avg),
    np: Math.round(np),
    maxPower: Math.max(...p),
    kj: Math.round((avg * n) / 1000),
    avgCadence: cads.length ? Math.round(cads.reduce((a, b) => a + b, 0) / cads.length) : 0,
    avgHeartRate: hrs.length ? Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length) : 0,
  };
}

/** Validate + normalise imported JSON. Throws Error with German message on failure. */
export function validate(obj) {
  if (!obj || typeof obj !== 'object') throw new Error('Kein gültiges Workout.');
  const unit = obj.unit === 'watts' ? 'watts' : 'ftp';
  const step = (s, nested) => {
    const d = Number(s.duration);
    if (s.type === 'repeat') {
      if (nested) throw new Error('Wiederholungen dürfen nicht verschachtelt sein.');
      if (!Array.isArray(s.steps) || !s.steps.length) throw new Error('Leere Wiederholung.');
      return { type: 'repeat', count: Math.max(1, Math.round(Number(s.count) || 1)), steps: s.steps.map((c) => step(c, true)) };
    }
    if (!(d > 0)) throw new Error('Jeder Abschnitt braucht eine Dauer.');
    if (s.type === 'ramp') {
      if (!(Number(s.from) >= 0 && Number(s.to) >= 0)) throw new Error('Rampe braucht Start- und Zielwert.');
      return { type: 'ramp', duration: Math.round(d), from: Number(s.from), to: Number(s.to), label: String(s.label || '') };
    }
    if (!(Number(s.power) >= 0)) throw new Error('Abschnitt ohne Leistung.');
    return { type: 'steady', duration: Math.round(d), power: Number(s.power), label: String(s.label || '') };
  };
  if (!Array.isArray(obj.steps) || !obj.steps.length) throw new Error('Workout hat keine Abschnitte.');
  return { format: FORMAT, version: VERSION, id: obj.id || newId(), name: String(obj.name || 'Workout'), unit, steps: obj.steps.map((s) => step(s, false)) };
}

export function newId() { return 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

/** Coggan zone (1..7) for a watt value */
export function zoneOf(watts, ftp) {
  const r = watts / ftp;
  if (r < 0.56) return 1; if (r < 0.76) return 2; if (r < 0.91) return 3;
  if (r < 1.06) return 4; if (r < 1.21) return 5; if (r < 1.5) return 6; return 7;
}

export const SAMPLES = [
  { format: FORMAT, version: VERSION, id: 'sample-sst', name: 'Sweet Spot 3 × 10', unit: 'ftp', steps: [
    { type: 'ramp', duration: 600, from: 0.45, to: 0.7, label: 'Einfahren' },
    { type: 'repeat', count: 3, steps: [
      { type: 'steady', duration: 600, power: 0.9, label: 'Sweet Spot' },
      { type: 'steady', duration: 300, power: 0.55, label: 'Erholung' }] },
    { type: 'ramp', duration: 300, from: 0.6, to: 0.4, label: 'Ausfahren' }] },
  { format: FORMAT, version: VERSION, id: 'sample-vo2', name: 'VO2max 5 × 3 min', unit: 'ftp', steps: [
    { type: 'ramp', duration: 600, from: 0.45, to: 0.75, label: 'Einfahren' },
    { type: 'repeat', count: 5, steps: [
      { type: 'steady', duration: 180, power: 1.15, label: 'Hart' },
      { type: 'steady', duration: 180, power: 0.5, label: 'Locker' }] },
    { type: 'steady', duration: 300, power: 0.45, label: 'Ausfahren' }] },
  { format: FORMAT, version: VERSION, id: 'sample-ga1', name: 'Grundlage 45 min', unit: 'ftp', steps: [
    { type: 'ramp', duration: 300, from: 0.45, to: 0.65, label: 'Einfahren' },
    { type: 'steady', duration: 2100, power: 0.68, label: 'Grundlage' },
    { type: 'steady', duration: 300, power: 0.5, label: 'Ausfahren' }] },
];
