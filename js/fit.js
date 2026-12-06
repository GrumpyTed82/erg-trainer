// Minimal FIT encoder (Garmin Flexible and Interoperable Data Transfer).
// Pure: objects in, Uint8Array out. No DOM. Port target: FitWriter.kt.
// Writes two file types:
//   encodeActivity(ride)   -> indoor cycling activity for Garmin Connect / Strava
//   encodeWorkout(workout) -> structured workout for Edge / watch (Garmin/NewFiles)

const T = { enum: 0x00, uint8: 0x02, sint16: 0x83, uint16: 0x84, uint32: 0x86, string: 0x07, uint32z: 0x8c };
const SIZE = { 0x00: 1, 0x02: 1, 0x83: 2, 0x84: 2, 0x86: 4, 0x8c: 4 };
const INVALID = { 0x00: 0xff, 0x02: 0xff, 0x83: 0x7fff, 0x84: 0xffff, 0x86: 0xffffffff, 0x8c: 0 };
const FIT_EPOCH = 631065600; // 1989-12-31T00:00:00Z in unix seconds
export const fitTime = (ms) => Math.round(ms / 1000) - FIT_EPOCH;

const CRC_TABLE = [0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401, 0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400];
export function crc16(bytes, crc = 0) {
  for (const b of bytes) {
    let t = CRC_TABLE[crc & 0xf]; crc = (crc >> 4) & 0x0fff; crc = crc ^ t ^ CRC_TABLE[b & 0xf];
    t = CRC_TABLE[crc & 0xf]; crc = (crc >> 4) & 0x0fff; crc = crc ^ t ^ CRC_TABLE[(b >> 4) & 0xf];
  }
  return crc;
}

class Writer {
  constructor() { this.buf = []; this.defs = new Map(); this.nextLocal = 0; }
  // fields: [[fieldNum, type, value, size?]] ; size only for strings
  msg(global, fields) {
    const key = global + ':' + fields.map((f) => f[0] + '/' + f[1] + '/' + (f[3] || '')).join(',');
    let local = this.defs.get(key);
    if (local == null) {
      local = this.nextLocal++ % 16; // 16 local slots; redefine when reused
      for (const [k, v] of this.defs) if (v === local) this.defs.delete(k);
      this.defs.set(key, local);
      this.buf.push(0x40 | local, 0, 0, global & 0xff, global >> 8, fields.length);
      for (const [num, type, , size] of fields) this.buf.push(num, type === T.string ? size : SIZE[type], type);
    }
    this.buf.push(local);
    for (const [, type, value, size] of fields) this.val(type, value, size);
  }
  val(type, v, size) {
    if (type === T.string) {
      const enc = new TextEncoder().encode(String(v ?? ''));
      let n = Math.min(enc.length, size - 1);
      while (n > 0 && (enc[n] & 0xc0) === 0x80) n--; // don't cut UTF-8 sequences
      for (let i = 0; i < size; i++) this.buf.push(i < n ? enc[i] : 0);
      return;
    }
    const s = SIZE[type];
    const bad = v == null || !Number.isFinite(v);
    let x = bad ? INVALID[type] : Math.round(v);
    if (!bad) {
      if (s === 1) x = Math.max(0, Math.min(0xfe, x));
      if (type === T.uint16) x = Math.max(0, Math.min(0xfffe, x));
      if (type === T.uint32) x = Math.max(0, Math.min(0xfffffffe, x));
      if (type === T.sint16 && x < 0) x += 0x10000;
    }
    for (let i = 0; i < s; i++) this.buf.push(Math.floor(x / 2 ** (8 * i)) & 0xff);
  }
  finish() {
    const data = Uint8Array.from(this.buf);
    const h = new Uint8Array(14); const dv = new DataView(h.buffer);
    h[0] = 14; h[1] = 0x20; dv.setUint16(2, 2132, true); dv.setUint32(4, data.length, true);
    h.set([0x2e, 0x46, 0x49, 0x54], 8); dv.setUint16(12, crc16(h.subarray(0, 12)), true);
    const out = new Uint8Array(14 + data.length + 2);
    out.set(h); out.set(data, 14);
    const c = crc16(out.subarray(0, 14 + data.length));
    out[out.length - 2] = c & 0xff; out[out.length - 1] = c >> 8;
    return out;
  }
}

const SPORT_CYCLING = 2, SUB_INDOOR = 6;
const fileId = (w, type, created) => w.msg(0, [[0, T.enum, type], [1, T.uint16, 255], [2, T.uint16, 1], [3, T.uint32z, 12345], [4, T.uint32, created]]);

function stats(recs) {
  const nz = (k) => recs.map((r) => r[k]).filter((v) => v > 0);
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const max = (a) => (a.length ? Math.max(...a) : null);
  const p = recs.map((r) => r.power || 0);
  return { avgP: avg(p), maxP: max(p), avgHr: avg(nz('heartRate')), maxHr: max(nz('heartRate')), avgCad: avg(nz('cadence')), maxCad: max(nz('cadence')),
    work: p.reduce((a, b) => a + b, 0) };
}

/**
 * ride = { startedAt: ms, ftp, name, samples: [{ts(ms), power, cadence, heartRate, speed(km/h), seg}], summary: {np, tss, if} }
 * Samples are 1 Hz while the workout was running. A lap is written per workout segment.
 */
export function encodeActivity(ride) {
  const w = new Writer();
  const s = ride.samples;
  if (!s.length) throw new Error('Keine Daten zum Exportieren.');
  const t0 = fitTime(s[0].ts) - 1, tEnd = fitTime(s[s.length - 1].ts);
  fileId(w, 4, t0);
  w.msg(21, [[253, T.uint32, t0], [0, T.enum, 0], [1, T.enum, 0]]); // timer start

  let dist = 0; const recs = [];
  for (const r of s) {
    dist += ((r.speed || 0) / 3.6); // 1 s per sample
    const rec = { t: fitTime(r.ts), power: r.power, cadence: r.cadence, heartRate: r.heartRate, speed: r.speed, dist, seg: r.seg };
    recs.push(rec);
    w.msg(20, [[253, T.uint32, rec.t], [7, T.uint16, r.power ?? null], [4, T.uint8, r.cadence > 0 ? r.cadence : null],
      [3, T.uint8, r.heartRate > 0 ? r.heartRate : null], [6, T.uint16, r.speed != null ? (r.speed / 3.6) * 1000 : null], [5, T.uint32, dist * 100]]);
  }
  w.msg(21, [[253, T.uint32, tEnd], [0, T.enum, 0], [1, T.enum, 4]]); // timer stop_all

  // laps: one per contiguous segment index
  const laps = [];
  for (const r of recs) { const l = laps[laps.length - 1]; if (!l || l.seg !== r.seg) laps.push({ seg: r.seg, recs: [r] }); else l.recs.push(r); }
  let prevDist = 0;
  laps.forEach((l, i) => {
    const st = stats(l.recs), a = l.recs[0], z = l.recs[l.recs.length - 1];
    const start = i === 0 ? t0 : a.t - 1, d = z.dist - prevDist; prevDist = z.dist;
    w.msg(19, [[254, T.uint16, i], [253, T.uint32, z.t], [2, T.uint32, start], [0, T.enum, 9], [1, T.enum, 1],
      [7, T.uint32, (z.t - start) * 1000], [8, T.uint32, l.recs.length * 1000], [9, T.uint32, d * 100],
      [19, T.uint16, st.avgP], [20, T.uint16, st.maxP], [15, T.uint8, st.avgHr], [16, T.uint8, st.maxHr],
      [17, T.uint8, st.avgCad], [18, T.uint8, st.maxCad], [11, T.uint16, st.work / 1000], [25, T.enum, SPORT_CYCLING], [39, T.enum, SUB_INDOOR]]);
  });

  const st = stats(recs), sum = ride.summary || {};
  w.msg(18, [[254, T.uint16, 0], [253, T.uint32, tEnd], [2, T.uint32, t0], [0, T.enum, 8], [1, T.enum, 1], [5, T.enum, SPORT_CYCLING], [6, T.enum, SUB_INDOOR],
    [7, T.uint32, (tEnd - t0) * 1000], [8, T.uint32, recs.length * 1000], [9, T.uint32, dist * 100], [11, T.uint16, st.work / 1000],
    [16, T.uint8, st.avgHr], [17, T.uint8, st.maxHr], [18, T.uint8, st.avgCad], [19, T.uint8, st.maxCad], [20, T.uint16, st.avgP], [21, T.uint16, st.maxP],
    [25, T.uint16, 0], [26, T.uint16, laps.length], [34, T.uint16, sum.np], [35, T.uint16, sum.tss != null ? sum.tss * 10 : null],
    [36, T.uint16, sum.if != null ? sum.if * 1000 : null], [45, T.uint16, ride.ftp], [48, T.uint32, st.work]]);
  const tzOffset = -new Date(s[0].ts).getTimezoneOffset() * 60;
  w.msg(34, [[253, T.uint32, tEnd], [0, T.uint32, recs.length * 1000], [1, T.uint16, 1], [2, T.enum, 0], [3, T.enum, 26], [4, T.enum, 1], [5, T.uint32, tEnd + tzOffset]]);
  return w.finish();
}

/**
 * Structured workout for Garmin Edge / watches. Ramps become 1-minute steps (FIT has no ramps).
 * unit "ftp": targets in % FTP (device uses its own FTP); unit "watts": absolute watts.
 */
export function encodeWorkout(workout, createdMs = Date.now()) {
  const w = new Writer();
  fileId(w, 5, fitTime(createdMs));
  const steps = [];
  const pushSteady = (dur, p, label, intensity) => steps.push({ kind: 'step', dur, p, label, intensity });
  const expand = (s, idx, n) => {
    const intensity = intensityOf(s, idx, n);
    if (s.type === 'ramp') {
      const k = Math.max(1, Math.round(s.duration / 60));
      for (let i = 0; i < k; i++) {
        const a = Math.round((i * s.duration) / k), b = Math.round(((i + 1) * s.duration) / k);
        pushSteady(b - a, s.from + (s.to - s.from) * ((i + 0.5) / k), s.label, intensity);
      }
    } else pushSteady(s.duration, s.power, s.label, intensity);
  };
  const top = workout.steps;
  top.forEach((s, i) => {
    if (s.type === 'repeat') {
      const first = steps.length;
      s.steps.forEach((c, j) => expand(c, j === s.steps.length - 1 ? -2 : -1, 0));
      steps.push({ kind: 'repeat', from: first, count: s.count });
    } else expand(s, i, top.length);
  });
  w.msg(26, [[4, T.enum, SPORT_CYCLING], [11, T.enum, SUB_INDOOR], [6, T.uint16, steps.length], [8, T.string, workout.name, 32]]);
  steps.forEach((st, i) => {
    if (st.kind === 'repeat') {
      w.msg(27, [[254, T.uint16, i], [0, T.string, '', 16], [1, T.enum, 6], [2, T.uint32, st.from], [3, T.enum, 2], [4, T.uint32, st.count],
        [5, T.uint32, null], [6, T.uint32, null], [7, T.enum, null]]);
      return;
    }
    let lo, hi;
    if (workout.unit === 'watts') { lo = Math.max(0, Math.round(st.p) - 5) + 1000; hi = Math.round(st.p) + 5 + 1000; }
    else { const pct = Math.round(st.p * 100); lo = Math.max(1, pct - 2); hi = Math.min(1000, pct + 2); }
    w.msg(27, [[254, T.uint16, i], [0, T.string, st.label || '', 16], [1, T.enum, 0], [2, T.uint32, st.dur * 1000], [3, T.enum, 4], [4, T.uint32, 0],
      [5, T.uint32, lo], [6, T.uint32, hi], [7, T.enum, st.intensity]]);
  });
  return w.finish();
}

// 0 active, 1 rest, 2 warmup, 3 cooldown
function intensityOf(s, idx, n) {
  if (idx === -2) return 1;               // last step inside a repeat = recovery
  if (idx === -1) return 0;
  if (idx === 0 && n > 1 && (s.type === 'ramp' || /ein|warm/i.test(s.label || ''))) return 2;
  if (idx === n - 1 && n > 1 && /aus|cool/i.test(s.label || '')) return 3;
  return 0;
}
