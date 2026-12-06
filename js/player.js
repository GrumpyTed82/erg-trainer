// Workout player: turns a flattened workout + elapsed time into ERG targets.
// No DOM, no Bluetooth: the UI calls tick() once a second and forwards
// `target` to the trainer. Same logic belongs in the Kotlin app's ViewModel.
import { targetAt, segmentIndexAt, totalDuration } from './workout.js';

export class Player {
  constructor(segs, { pauseWatts = 0 } = {}) {
    this.segs = segs; this.total = totalDuration(segs);
    this.elapsed = 0; this.state = 'ready'; // ready | running | paused | done
    this.intensity = 1; this.pauseWatts = pauseWatts; this.samples = [];
    this.lastIndex = -1;
  }

  start() { if (this.state === 'ready' || this.state === 'paused') this.state = 'running'; }
  pause() { if (this.state === 'running') this.state = 'paused'; }
  stop() { this.state = 'done'; }
  adjust(delta) { this.intensity = Math.max(0.5, Math.min(1.5, Math.round((this.intensity + delta) * 100) / 100)); }

  skip() {
    const i = segmentIndexAt(this.segs, this.elapsed);
    if (i >= 0) this.elapsed = this.segs[i].end;
    if (this.elapsed >= this.total) this.state = 'done';
  }
  back() {
    const i = segmentIndexAt(this.segs, this.elapsed);
    if (i < 0) return;
    const s = this.segs[i];
    this.elapsed = (this.elapsed - s.start < 5 && i > 0) ? this.segs[i - 1].start : s.start;
  }

  /** advance by dt seconds; record the live sample. Returns {target, index, stepChanged, done} */
  tick(dt, live = {}, now = Date.now()) {
    if (this.state === 'running') {
      const before = Math.floor(this.elapsed);
      this.elapsed = Math.min(this.total, this.elapsed + dt);
      // one sample per full second of workout time (1 Hz, for stats and FIT export)
      if (Math.floor(this.elapsed) > before) {
        this.samples.push({ t: this.elapsed, ts: now, power: live.power || 0, cadence: live.cadence || 0,
          heartRate: live.heartRate || 0, speed: live.speed ?? null, target: this.currentTarget(),
          seg: segmentIndexAt(this.segs, Math.max(0, this.elapsed - 0.5)) });
      }
      if (this.elapsed >= this.total) this.state = 'done';
    }
    const index = segmentIndexAt(this.segs, this.elapsed);
    const stepChanged = index !== this.lastIndex;
    this.lastIndex = index;
    return { target: this.ergTarget(), index, stepChanged, done: this.state === 'done' };
  }

  currentTarget() {
    const t = targetAt(this.segs, Math.min(this.elapsed, this.total - 0.001));
    return t == null ? 0 : Math.round(t * this.intensity);
  }

  /** what the trainer should hold right now */
  ergTarget() {
    if (this.state === 'running' || this.state === 'ready') return this.currentTarget();
    return this.pauseWatts;
  }

  segment() { const i = segmentIndexAt(this.segs, this.elapsed); return i < 0 ? null : this.segs[i]; }
  next() { const i = segmentIndexAt(this.segs, this.elapsed); return i < 0 ? null : this.segs[i + 1] || null; }
}
