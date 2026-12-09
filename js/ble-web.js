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
    this.device = null; this.server = null; this.cp = null; this.queue = Promise.resolve();
    this.target = null; this.sentTarget = null; this.wantConnected = false; this.disposed = false;
    this.ready = false; this.setupRunning = false; this.lastCrank = null;
    this.hasBikeCadence = false; this.hasBikePower = false; this.range = null;
    this.subs = []; this.drops = []; this.controlLostAt = []; this.startUnsupported = false;
    this.onGattDisconnect = () => this.onDisconnect();
  }

  log(text) { if (!this.disposed) this.emit('log', { text }); }
  state(state) { if (!this.disposed) this.emit('state', { state, name: this.device?.name }); }

  // Serialise ALL GATT operations: Android/Chrome reject overlapping ones,
  // and a write racing a startNotifications() can make the link unstable.
  op(fn) { const p = this.queue.then(fn, fn); this.queue = p.catch(() => {}); return p; }

  // Subscribe and remember the handler so a reconnect never stacks duplicate listeners.
  async sub(ch, handler) {
    ch.addEventListener('characteristicvaluechanged', handler);
    this.subs.push([ch, handler]);
    await this.op(() => ch.startNotifications());
  }
  unsubAll() { for (const [ch, h] of this.subs) ch.removeEventListener('characteristicvaluechanged', h); this.subs = []; }

  async connect() {
    const err = webBluetoothSupport();
    if (err) throw new Error(err);
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [F.UUID.FTMS_SERVICE] }],
      optionalServices: [F.UUID.CPS_SERVICE, F.UUID.HR_SERVICE],
    });
    this.device.addEventListener('gattserverdisconnected', this.onGattDisconnect);
    this.wantConnected = true;
    // Android often fails the first GATT connect after a stale link; retry a few times
    // with a clean disconnect in between before giving up.
    this.connecting = true;
    try { await this.connectWithRetry(); } finally { this.connecting = false; }
  }

  async connectWithRetry() {
    for (let attempt = 1; ; attempt++) {
      try { await this.setup(); return; }
      catch (e) {
        if (attempt >= 3 || this.disposed) throw new Error('Verbindung fehlgeschlagen (' + e.message + '). Ist noch ein anderes Gerät (Fenix, Edge, JetBlack-App, Zwift) per Bluetooth mit dem Trainer verbunden? Sonst: Bluetooth am Handy aus/ein und Trainer kurz vom Strom nehmen.');
        this.log(`Verbinden fehlgeschlagen (${e.message}), Versuch ${attempt + 1} von 3 …`);
        this.wantConnected = false;
        try { this.device.gatt.disconnect(); } catch { /* ignore */ }
        await new Promise((r) => setTimeout(r, 1500 * attempt));
        this.wantConnected = true;
      }
    }
  }

  async setup() {
    if (this.setupRunning || this.disposed) return;
    this.setupRunning = true; this.ready = false;
    try {
      this.unsubAll(); this.cp = null; this.lastCrank = null; this.sentTarget = null;
      this.queue = Promise.resolve();
      this.state('connecting');
      const server = this.server = await this.device.gatt.connect();
      const ftms = await this.op(() => server.getPrimaryService(F.UUID.FTMS_SERVICE));

      if (!this.range) {
        try {
          const ch = await this.op(() => ftms.getCharacteristic(F.UUID.FTMS_FEATURE));
          const feat = F.parseFeatures(await this.op(() => ch.readValue()));
          this.log(`Funktionen: ERG ${feat.targetPower ? 'ja' : 'nein'}, Trittfrequenz ${feat.cadence ? 'ja' : 'nein'}`);
        } catch { /* optional */ }
        try {
          const ch = await this.op(() => ftms.getCharacteristic(F.UUID.SUPPORTED_POWER_RANGE));
          this.range = F.parseSupportedPowerRange(await this.op(() => ch.readValue()));
          this.emit('range', this.range);
        } catch { /* optional */ }
      }

      const bike = await this.op(() => ftms.getCharacteristic(F.UUID.INDOOR_BIKE_DATA));
      await this.sub(bike, (e) => {
        const d = F.parseIndoorBikeData(e.target.value);
        if (d.cadence != null) this.hasBikeCadence = true;
        if (d.power != null) this.hasBikePower = true;
        if (!this.disposed) this.emit('data', d);
      });

      try {
        const st = await this.op(() => ftms.getCharacteristic(F.UUID.MACHINE_STATUS));
        await this.sub(st, (e) => {
          const s = F.parseMachineStatus(e.target.value);
          if (s.op === 0xff) this.onControlLost();
          else if (s.op === 0x08) { if (!this.confirmed) this.log(`Trainer bestätigt ERG-Ziel ${s.targetPower} W`); this.confirmed = true; }
          else if (s.op === 0x01 || s.op === 0x02 || s.op === 0x03) { this.log(`Trainer meldet: ${s.name}`); this.onControlLost(); }
        });
      } catch { /* optional */ }

      this.cp = await this.op(() => ftms.getCharacteristic(F.UUID.CONTROL_POINT));
      await this.sub(this.cp, (e) => this.onControlResponse(F.parseControlPointResponse(e.target.value)));

      try {
        const cps = await this.op(() => server.getPrimaryService(F.UUID.CPS_SERVICE));
        const m = await this.op(() => cps.getCharacteristic(F.UUID.CP_MEASUREMENT));
        await this.sub(m, (e) => {
          const d = F.parseCyclingPower(e.target.value);
          const out = {};
          if (!this.hasBikePower) out.power = d.power;
          if (!this.hasBikeCadence) {
            const c = F.cadenceFromCrank(this.lastCrank, d);
            if (c != null && c < 250) out.cadence = c;
            if (d.crankRevs != null) this.lastCrank = d;
          }
          if (Object.keys(out).length && !this.disposed) this.emit('data', out);
        });
      } catch { /* not offered */ }

      try {
        const hrs = await this.op(() => server.getPrimaryService(F.UUID.HR_SERVICE));
        const hr = await this.op(() => hrs.getCharacteristic(F.UUID.HR_MEASUREMENT));
        await this.sub(hr, (e) => { if (!this.disposed) this.emit('data', F.parseHeartRate(e.target.value)); });
      } catch { /* not offered */ }

      await this.takeControl();
      this.ready = true;
      this.state('connected');
      if (this.target != null) await this.sendTarget(this.target);
    } finally { this.setupRunning = false; }
  }

  async write(bytes) {
    if (!this.cp || !this.device?.gatt.connected) return;
    const cp = this.cp;
    return this.op(() => (cp.writeValueWithResponse ? cp.writeValueWithResponse(bytes) : cp.writeValue(bytes)));
  }

  async takeControl(withStart = true) {
    await this.write(F.encodeRequestControl());
    // Start/Resume: the Victory answers "operation failed", but sending it once per connection
    // matches what worked on the first real ride. Never repeated in a loop.
    if (withStart) await this.write(F.encodeStart()).catch(() => {});
  }

  onControlResponse(r) {
    if (!r || r.ok || this.disposed) return;
    if (r.requestOp === F.OP.START_RESUME) {
      if (!this.startUnsupported) this.log('Trainer lehnt Start-Kommando ab (harmlos)');
      this.startUnsupported = true; return;
    }
    if (r.requestOp === F.OP.SET_TARGET_POWER) { this.sentTarget = null; this.log(`Trainer lehnt Zielwatt ab: ${r.message}, fordere Steuerung neu an`); this.onControlLost(); return; }
    if (r.requestOp === F.OP.REQUEST_CONTROL || r.result === 5) {
      this.log('Trainer verweigert die Steuerung. Läuft noch die JetBlack-App, Zwift oder ein Garmin Edge mit dem Trainer?'); return;
    }
    this.log(`Trainer lehnt Befehl 0x${r.requestOp.toString(16)} ab: ${r.message}`);
  }

  // Trainer dropped control (another device, or its own reset): take it back and resend the target.
  // Throttled to once per 2 s so it can never turn into a command storm, but never gives up.
  onControlLost() {
    const now = Date.now();
    this.controlLostAt = this.controlLostAt.filter((t) => now - t < 60000);
    this.controlLostAt.push(now);
    if (this.controlLostAt.length === 10) this.log('Steuerung geht ständig verloren. Ist noch ein Garmin Edge, Zwift oder die JetBlack-App mit dem Trainer verbunden?');
    else if (this.controlLostAt.length < 10) this.log('Trainer meldet: Steuerung verloren, fordere neu an');
    this.sentTarget = null;
    if (this.reclaimTimer) return;
    const wait = Math.max(0, 2000 - (now - (this.lastReclaim || 0)));
    this.reclaimTimer = setTimeout(() => {
      this.reclaimTimer = null; this.lastReclaim = Date.now();
      if (!this.ready) return;
      this.takeControl(false).then(() => this.target != null && this.sendTarget(this.target)).catch(() => {});
    }, wait);
  }

  async sendTarget(w) {
    this.sentTarget = w; this.lastSentAt = Date.now();
    await this.write(F.encodeSetTargetPower(w)).catch((e) => { this.sentTarget = null; this.log('Senden fehlgeschlagen: ' + e.message); });
  }

  async setTargetPower(watts) {
    let w = Math.round(watts);
    if (this.range) w = Math.max(this.range.min, Math.min(this.range.max, w));
    this.target = w;
    if (!this.ready) return;   // setup sends the latest target when done
    // send on change, and repeat every 5 s as keep-alive in case the trainer dropped the target.
    // The Victory ignores a target equal to the last one it got (e.g. sent before pedalling started),
    // so the keep-alive wiggles by 1 W to make it a real change.
    if (this.sentTarget != null && Math.abs(w - this.sentTarget) <= 1 && Date.now() - (this.lastSentAt || 0) < 5000) return;
    if (this.sentTarget != null && Math.abs(w - this.sentTarget) <= 1) w = this.sentTarget === w ? w + 1 : w;
    await this.sendTarget(w);
  }

  /** Force the trainer to (re)apply the current target, e.g. when the workout starts. */
  async nudge() {
    if (!this.ready || this.target == null) return;
    await this.sendTarget(this.target + 1);
    setTimeout(() => { if (this.ready) this.sendTarget(this.target); }, 1200);
  }

  async onDisconnect() {
    this.ready = false; this.cp = null; this.sentTarget = null;
    if (this.disposed || this.connecting) return; // initial connect handles its own retries
    if (!this.wantConnected) { this.state('disconnected'); return; }
    const now = Date.now();
    this.drops = this.drops.filter((t) => now - t < 120000); this.drops.push(now);
    if (this.drops.length >= 4) {
      this.log('Verbindung bricht immer wieder ab. Ich höre auf, neu zu verbinden. Prüfe, ob ein anderes Gerät (JetBlack-App, Zwift, Garmin Edge per Bluetooth) mit dem Trainer verbunden ist, und verbinde dann neu.');
      this.wantConnected = false; this.state('disconnected'); return;
    }
    this.state('reconnecting');
    for (let i = 0; i < 6 && this.wantConnected && !this.disposed; i++) {
      await new Promise((r) => setTimeout(r, 1500 + i * 1500));
      if (!this.wantConnected || this.disposed || this.device.gatt.connected) return;
      try { await this.setup(); this.log('Wieder verbunden'); return; } catch (e) { this.log('Neuer Versuch fehlgeschlagen: ' + e.message); }
    }
    if (!this.disposed) { this.wantConnected = false; this.state('disconnected'); }
  }

  async disconnect() {
    this.wantConnected = false;
    this.state('disconnected');
    this.dispose();
  }

  dispose() {
    this.wantConnected = false; this.ready = false; this.disposed = true; clearTimeout(this.reclaimTimer);
    this.unsubAll();
    this.device?.removeEventListener('gattserverdisconnected', this.onGattDisconnect);
    try { this.device?.gatt.disconnect(); } catch { /* ignore */ }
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
  async nudge() {}
  async disconnect() { clearInterval(this.timer); this.emit('state', { state: 'disconnected' }); }
  dispose() { clearInterval(this.timer); }
}
