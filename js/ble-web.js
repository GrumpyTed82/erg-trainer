// Web Bluetooth transport for an FTMS trainer (JetBlack Victory and others).
// All byte work is delegated to ftms.js; this file only moves bytes.
// Events: 'state' {state, name}, 'data' {power, cadence, speed, heartRate},
//         'log' {text}, 'range' {min,max,step}
import * as F from './ftms.js';

class Emitter {
  constructor() { this.l = {}; }
  on(e, fn) { (this.l[e] ||= []).push(fn); return this; }
  emit(e, d) { for (const fn of this.l[e] || []) fn(d); }
}

export function webBluetoothSupport() {
  if (!('bluetooth' in navigator)) return 'Dieser Browser kann kein Bluetooth. Öffne die App in Chrome auf Android.';
  if (!window.isSecureContext) return 'Bluetooth braucht eine https-Adresse.';
  return null;
}

export class WebFtmsTrainer extends Emitter {
  constructor() {
    super();
    this.device = null; this.cp = null; this.queue = Promise.resolve();
    this.target = null; this.wantConnected = false; this.lastCrank = null;
    this.hasBikeCadence = false; this.hasBikePower = false; this.range = null;
  }

  log(text) { this.emit('log', { text }); }

  // Serialise GATT operations: Chrome rejects overlapping ones.
  op(fn) { const p = this.queue.then(fn, fn); this.queue = p.catch(() => {}); return p; }

  async connect() {
    const err = webBluetoothSupport();
    if (err) throw new Error(err);
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [F.UUID.FTMS_SERVICE] }],
      optionalServices: [F.UUID.CPS_SERVICE, F.UUID.HR_SERVICE],
    });
    this.device.addEventListener('gattserverdisconnected', () => this.onDisconnect());
    this.wantConnected = true;
    await this.setup();
  }

  async setup() {
    this.emit('state', { state: 'connecting', name: this.device.name });
    const server = await this.device.gatt.connect();
    const ftms = await server.getPrimaryService(F.UUID.FTMS_SERVICE);

    try {
      const feat = F.parseFeatures(await (await ftms.getCharacteristic(F.UUID.FTMS_FEATURE)).readValue());
      this.log(`Funktionen: ERG ${feat.targetPower ? 'ja' : 'nein'}, Trittfrequenz ${feat.cadence ? 'ja' : 'nein'}`);
    } catch { /* optional */ }
    try {
      this.range = F.parseSupportedPowerRange(await (await ftms.getCharacteristic(F.UUID.SUPPORTED_POWER_RANGE)).readValue());
      this.emit('range', this.range);
      this.log(`Leistungsbereich ${this.range.min}–${this.range.max} W`);
    } catch { /* optional */ }

    const bike = await ftms.getCharacteristic(F.UUID.INDOOR_BIKE_DATA);
    bike.addEventListener('characteristicvaluechanged', (e) => {
      const d = F.parseIndoorBikeData(e.target.value);
      if (d.cadence != null) this.hasBikeCadence = true;
      if (d.power != null) this.hasBikePower = true;
      this.emit('data', d);
    });
    await bike.startNotifications();

    try {
      const st = await ftms.getCharacteristic(F.UUID.MACHINE_STATUS);
      st.addEventListener('characteristicvaluechanged', (e) => {
        const s = F.parseMachineStatus(e.target.value);
        if (s.op === 0xff) { this.log('Trainer meldet: Steuerung verloren, fordere neu an'); this.takeControl(); }
      });
      await st.startNotifications();
    } catch { /* optional */ }

    this.cp = await ftms.getCharacteristic(F.UUID.CONTROL_POINT);
    this.cp.addEventListener('characteristicvaluechanged', (e) => {
      const r = F.parseControlPointResponse(e.target.value);
      if (r && !r.ok) this.log(`Trainer lehnt Befehl 0x${r.requestOp.toString(16)} ab: ${r.message}`);
    });
    await this.cp.startNotifications(); // indications

    // Fallback cadence from Cycling Power crank data, if the trainer offers it.
    try {
      const cps = await server.getPrimaryService(F.UUID.CPS_SERVICE);
      const m = await cps.getCharacteristic(F.UUID.CP_MEASUREMENT);
      m.addEventListener('characteristicvaluechanged', (e) => {
        const d = F.parseCyclingPower(e.target.value);
        const out = {};
        if (!this.hasBikePower) out.power = d.power;
        if (!this.hasBikeCadence) {
          const c = F.cadenceFromCrank(this.lastCrank, d);
          if (c != null && c < 250) out.cadence = c;
          if (d.crankRevs != null) this.lastCrank = d;
        }
        if (Object.keys(out).length) this.emit('data', out);
      });
      await m.startNotifications();
    } catch { /* not offered */ }

    // Heart rate via the Victory's Bluetooth bridge, if exposed.
    try {
      const hrs = await server.getPrimaryService(F.UUID.HR_SERVICE);
      const hr = await hrs.getCharacteristic(F.UUID.HR_MEASUREMENT);
      hr.addEventListener('characteristicvaluechanged', (e) => this.emit('data', F.parseHeartRate(e.target.value)));
      await hr.startNotifications();
    } catch { /* not offered */ }

    await this.takeControl();
    this.emit('state', { state: 'connected', name: this.device.name });
    if (this.target != null) await this.setTargetPower(this.target, true);
  }

  async write(bytes) {
    if (!this.cp) return;
    return this.op(() => (this.cp.writeValueWithResponse ? this.cp.writeValueWithResponse(bytes) : this.cp.writeValue(bytes)));
  }

  async takeControl() {
    await this.write(F.encodeRequestControl());
    await this.write(F.encodeStart());
  }

  async setTargetPower(watts, force = false) {
    let w = Math.round(watts);
    if (this.range) w = Math.max(this.range.min, Math.min(this.range.max, w));
    if (!force && w === this.target) return;
    this.target = w;
    if (this.device?.gatt.connected) await this.write(F.encodeSetTargetPower(w)).catch((e) => this.log('Senden fehlgeschlagen: ' + e.message));
  }

  async onDisconnect() {
    this.cp = null; this.lastCrank = null;
    if (!this.wantConnected) { this.emit('state', { state: 'disconnected' }); return; }
    this.emit('state', { state: 'reconnecting', name: this.device?.name });
    for (let i = 0; i < 10 && this.wantConnected; i++) {
      await new Promise((r) => setTimeout(r, 1000 + i * 1000));
      try { await this.setup(); this.log('Wieder verbunden'); return; } catch { /* retry */ }
    }
    this.wantConnected = false;
    this.emit('state', { state: 'disconnected' });
  }

  async disconnect() {
    this.wantConnected = false;
    try { await this.write(F.encodeStopPause(1)); } catch { /* ignore */ }
    this.device?.gatt.disconnect();
    this.emit('state', { state: 'disconnected' });
  }
}

/** Separate Bluetooth heart-rate strap (optional). */
export class WebHeartRate extends Emitter {
  async connect() {
    const err = webBluetoothSupport();
    if (err) throw new Error(err);
    this.device = await navigator.bluetooth.requestDevice({ filters: [{ services: [F.UUID.HR_SERVICE] }] });
    this.device.addEventListener('gattserverdisconnected', () => this.emit('state', { state: 'disconnected' }));
    const s = await (await this.device.gatt.connect()).getPrimaryService(F.UUID.HR_SERVICE);
    const c = await s.getCharacteristic(F.UUID.HR_MEASUREMENT);
    c.addEventListener('characteristicvaluechanged', (e) => this.emit('data', F.parseHeartRate(e.target.value)));
    await c.startNotifications();
    this.emit('state', { state: 'connected', name: this.device.name });
  }
  disconnect() { this.device?.gatt.disconnect(); }
}

/** Fake trainer for trying the app without hardware. Follows the ERG target with lag + noise. */
export class SimTrainer extends Emitter {
  constructor() { super(); this.target = 100; this.p = 0; this.timer = null; }
  async connect() {
    this.emit('state', { state: 'connected', name: 'Simulator' });
    this.emit('range', { min: 0, max: 2000, step: 1 });
    this.timer = setInterval(() => {
      this.p += (this.target - this.p) * 0.35;
      const power = Math.max(0, Math.round(this.p + (Math.random() - 0.5) * 14));
      const cadence = Math.round(88 + (Math.random() - 0.5) * 6);
      this.emit('data', { power, cadence, speed: 20 + power / 12, heartRate: Math.round(95 + this.p / 4) });
    }, 1000);
  }
  async setTargetPower(w) { this.target = Math.round(w); }
  async disconnect() { clearInterval(this.timer); this.emit('state', { state: 'disconnected' }); }
}
