import assert from 'node:assert/strict';
import * as F from '../js/ftms.js';
import * as W from '../js/workout.js';
import { Player } from '../js/player.js';
// Indoor bike data: flags = speed present (bit0=0), cadence(bit2), power(bit6), HR(bit9)
const flags = (1<<2)|(1<<6)|(1<<9);
const buf = new DataView(new ArrayBuffer(9));
buf.setUint16(0, flags, true); buf.setUint16(2, 3050, true); buf.setUint16(4, 180, true); buf.setInt16(6, 215, true); buf.setUint8(8, 142);
assert.deepEqual(F.parseIndoorBikeData(buf), { flags, speed: 30.5, cadence: 90, power: 215, heartRate: 142 });
// with More Data bit -> no speed
const b2 = new DataView(new ArrayBuffer(4)); b2.setUint16(0, 1|(1<<6), true); b2.setInt16(2, 300, true);
assert.equal(F.parseIndoorBikeData(b2).power, 300); assert.equal(F.parseIndoorBikeData(b2).speed, undefined);
assert.deepEqual([...F.encodeSetTargetPower(250)], [0x05, 0xfa, 0x00]);
assert.deepEqual([...F.encodeSetTargetPower(300)], [0x05, 0x2c, 0x01]);
assert.deepEqual(F.parseControlPointResponse(Uint8Array.of(0x80, 0x05, 0x01)).ok, true);
assert.equal(F.parseControlPointResponse(Uint8Array.of(0x80, 0x00, 0x05)).message, 'control not permitted');
assert.deepEqual(F.parseSupportedPowerRange(Uint8Array.of(0, 0, 0xd0, 0x07, 1, 0)), { min: 0, max: 2000, step: 1 });
assert.equal(F.parseHeartRate(Uint8Array.of(0, 77)).heartRate, 77);
assert.equal(Math.round(F.cadenceFromCrank({ crankRevs: 65535, crankTime: 65000 }, { crankRevs: 0, crankTime: (65000 + 683) & 0xffff })), 90);
// workout
const segs = W.flatten(W.SAMPLES[0], 200);
assert.equal(W.totalDuration(segs), 600 + 3 * 900 + 300);
assert.equal(W.targetAt(segs, 0), 90); assert.equal(W.targetAt(segs, 300), 115); assert.equal(Math.round(W.targetAt(segs, 700)), 180);
assert.equal(W.targetAt(segs, 99999), null);
assert.throws(() => W.validate({ steps: [] }));
const v = W.validate(JSON.parse(JSON.stringify(W.SAMPLES[1]))); assert.equal(v.steps[1].count, 5);
// player
const p = new Player(segs, { pauseWatts: 50 });
assert.equal(p.tick(1).target, 90); p.start(); for (let i = 0; i < 600; i++) p.tick(1, { power: 150 });
assert.equal(p.segment().label, 'Sweet Spot'); assert.equal(p.ergTarget(), 180);
p.adjust(0.05); assert.equal(p.ergTarget(), 189); p.pause(); assert.equal(p.ergTarget(), 50);
p.start(); p.skip(); assert.equal(p.segment().label, 'Erholung'); p.back(); assert.equal(p.segment().label, 'Sweet Spot'); 
p.elapsed = W.totalDuration(segs) - 1; const r = p.tick(2); assert.equal(r.done, true);
console.log('alle Tests ok');
// FIT: file CRC over whole file incl. trailing CRC must be 0
import { encodeActivity, encodeWorkout, crc16 } from '../js/fit.js';
{
  const t0 = Date.UTC(2026, 11, 6, 7);
  const samples = Array.from({ length: 120 }, (_, i) => ({ ts: t0 + (i + 1) * 1000, power: 200, cadence: 90, heartRate: 140, speed: 30, seg: i < 60 ? 0 : 1 }));
  const a = encodeActivity({ samples, ftp: 250, summary: { np: 200, tss: 3, if: 0.8 } });
  assert.equal(String.fromCharCode(...a.subarray(8, 12)), '.FIT'); assert.equal(crc16(a), 0);
  assert.equal(crc16(encodeWorkout(W.SAMPLES[1])), 0);
  console.log('FIT ok');
}
