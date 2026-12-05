// FTMS / Cycling Power / Heart Rate protocol layer.
// Pure functions only: bytes in, objects out (and objects in, bytes out).
// No Web Bluetooth, no DOM. This file is the reference for the Kotlin port
// (see docs/PROTOCOL.md).

export const UUID = {
  FTMS_SERVICE: 0x1826,
  FTMS_FEATURE: 0x2acc,
  INDOOR_BIKE_DATA: 0x2ad2,
  TRAINING_STATUS: 0x2ad3,
  SUPPORTED_POWER_RANGE: 0x2ad8,
  CONTROL_POINT: 0x2ad9,
  MACHINE_STATUS: 0x2ada,
  CPS_SERVICE: 0x1818,
  CP_MEASUREMENT: 0x2a63,
  HR_SERVICE: 0x180d,
  HR_MEASUREMENT: 0x2a37,
};

export const OP = {
  REQUEST_CONTROL: 0x00,
  RESET: 0x01,
  SET_TARGET_RESISTANCE: 0x04,
  SET_TARGET_POWER: 0x05,
  START_RESUME: 0x07,
  STOP_PAUSE: 0x08,
  SET_SIM_PARAMS: 0x11,
  RESPONSE: 0x80,
};

export const RESULT = {
  1: 'success',
  2: 'op code not supported',
  3: 'invalid parameter',
  4: 'operation failed',
  5: 'control not permitted',
};

// ---- helpers -------------------------------------------------------------
function toView(data) {
  if (data instanceof DataView) return data;
  if (data instanceof ArrayBuffer) return new DataView(data);
  if (ArrayBuffer.isView(data)) return new DataView(data.buffer, data.byteOffset, data.byteLength);
  return new DataView(Uint8Array.from(data).buffer);
}

// ---- encoders (app -> trainer) ---------------------------------------------
export function encodeRequestControl() { return Uint8Array.of(OP.REQUEST_CONTROL); }
export function encodeReset() { return Uint8Array.of(OP.RESET); }
export function encodeStart() { return Uint8Array.of(OP.START_RESUME); }
/** stop: 1 = stop, 2 = pause */
export function encodeStopPause(kind = 2) { return Uint8Array.of(OP.STOP_PAUSE, kind); }

/** ERG target, watts as sint16 little-endian, resolution 1 W */
export function encodeSetTargetPower(watts) {
  const w = Math.max(-32768, Math.min(32767, Math.round(watts)));
  const b = new Uint8Array(3);
  const v = new DataView(b.buffer);
  b[0] = OP.SET_TARGET_POWER;
  v.setInt16(1, w, true);
  return b;
}

/** resistance level, unitless, resolution 0.1 (FTMS spec: uint8 in 0.1 units for older, sint16 0.1 for v1.0) */
export function encodeSetTargetResistance(level) {
  const b = new Uint8Array(3);
  const v = new DataView(b.buffer);
  b[0] = OP.SET_TARGET_RESISTANCE;
  v.setInt16(1, Math.round(level * 10), true);
  return b;
}

// ---- decoders (trainer -> app) ---------------------------------------------

/** Indoor Bike Data 0x2AD2 */
export function parseIndoorBikeData(data) {
  const v = toView(data);
  const flags = v.getUint16(0, true);
  let o = 2;
  const out = { flags };
  const has = (bit) => (flags & (1 << bit)) !== 0;
  // bit 0 "More Data" is inverted: 0 means Instantaneous Speed IS present
  if (!has(0)) { out.speed = v.getUint16(o, true) / 100; o += 2; }       // km/h
  if (has(1)) { out.avgSpeed = v.getUint16(o, true) / 100; o += 2; }
  if (has(2)) { out.cadence = v.getUint16(o, true) / 2; o += 2; }        // rpm
  if (has(3)) { out.avgCadence = v.getUint16(o, true) / 2; o += 2; }
  if (has(4)) { out.distance = v.getUint16(o, true) | (v.getUint8(o + 2) << 16); o += 3; } // m
  if (has(5)) { out.resistance = v.getInt16(o, true); o += 2; }
  if (has(6)) { out.power = v.getInt16(o, true); o += 2; }               // W
  if (has(7)) { out.avgPower = v.getInt16(o, true); o += 2; }
  if (has(8)) {
    out.energyTotal = v.getUint16(o, true); o += 2;                       // kcal
    out.energyPerHour = v.getUint16(o, true); o += 2;
    out.energyPerMinute = v.getUint8(o); o += 1;
  }
  if (has(9)) { out.heartRate = v.getUint8(o); o += 1; }
  if (has(10)) { out.met = v.getUint8(o) / 10; o += 1; }
  if (has(11)) { out.elapsed = v.getUint16(o, true); o += 2; }
  if (has(12)) { out.remaining = v.getUint16(o, true); o += 2; }
  return out;
}

/** Control Point indication: 0x80, request op, result */
export function parseControlPointResponse(data) {
  const v = toView(data);
  if (v.byteLength < 3 || v.getUint8(0) !== OP.RESPONSE) return null;
  const requestOp = v.getUint8(1);
  const result = v.getUint8(2);
  return { requestOp, result, ok: result === 1, message: RESULT[result] || `code ${result}` };
}

/** Supported Power Range 0x2AD8 */
export function parseSupportedPowerRange(data) {
  const v = toView(data);
  return { min: v.getInt16(0, true), max: v.getInt16(2, true), step: v.getUint16(4, true) };
}

/** FTMS Feature 0x2ACC: two uint32 bitfields */
export function parseFeatures(data) {
  const v = toView(data);
  const machine = v.getUint32(0, true);
  const target = v.byteLength >= 8 ? v.getUint32(4, true) : 0;
  return {
    machine, target,
    cadence: !!(machine & (1 << 1)),
    power: !!(machine & (1 << 14)),
    heartRate: !!(machine & (1 << 10)),
    targetResistance: !!(target & (1 << 2)),
    targetPower: !!(target & (1 << 3)),
    simulation: !!(target & (1 << 13)),
  };
}

const STATUS_NAMES = {
  0x01: 'reset', 0x02: 'stopped/paused', 0x03: 'safety stop', 0x04: 'started/resumed',
  0x07: 'target resistance changed', 0x08: 'target power changed',
  0x12: 'sim params changed', 0xff: 'control lost',
};
/** Fitness Machine Status 0x2ADA */
export function parseMachineStatus(data) {
  const v = toView(data);
  const op = v.getUint8(0);
  const out = { op, name: STATUS_NAMES[op] || `0x${op.toString(16)}` };
  if (op === 0x08 && v.byteLength >= 3) out.targetPower = v.getInt16(1, true);
  return out;
}

/** Cycling Power Measurement 0x2A63 (fallback for power + crank data) */
export function parseCyclingPower(data) {
  const v = toView(data);
  const flags = v.getUint16(0, true);
  const out = { flags, power: v.getInt16(2, true) };
  let o = 4;
  if (flags & 0x01) o += 1;                // pedal power balance
  if (flags & 0x04) o += 2;                // accumulated torque
  if (flags & 0x10) {                      // wheel revolution data
    out.wheelRevs = v.getUint32(o, true); out.wheelTime = v.getUint16(o + 4, true); o += 6;
  }
  if (flags & 0x20) {                      // crank revolution data
    out.crankRevs = v.getUint16(o, true); out.crankTime = v.getUint16(o + 2, true); o += 4;
  }
  return out;
}

/** cadence from two crank samples (uint16 counters, time in 1/1024 s). null if unknown */
export function cadenceFromCrank(prev, cur) {
  if (!prev || cur.crankRevs == null || prev.crankRevs == null) return null;
  const dRev = (cur.crankRevs - prev.crankRevs + 0x10000) & 0xffff;
  const dT = (cur.crankTime - prev.crankTime + 0x10000) & 0xffff;
  if (dT === 0) return dRev === 0 ? null : null;
  return (dRev * 1024 * 60) / dT;
}

/** Heart Rate Measurement 0x2A37 */
export function parseHeartRate(data) {
  const v = toView(data);
  const flags = v.getUint8(0);
  return { heartRate: flags & 0x01 ? v.getUint16(1, true) : v.getUint8(1) };
}
