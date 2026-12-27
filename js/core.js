/*
 * Signal processing shared by the AudioWorklet, the AnalyserNode fallback and the
 * Node tests. A plain script (not a module) so one file loads in all three.
 */
(function (root) {
  'use strict';

  const HOP = 256;            // samples per level measurement (~5 ms)
  const ENVELOPE_HOPS = 4;    // level = mean power of the last ~21 ms
  const CONFIRM_HOPS = 2;     // hops in a row over the line, rejects single-sample glitches
  const FLOOR_DB = -72;       // a silent room counts as this loud, so a rustle is not a "jump"
  const SILENCE_DB = -120;
  const TONES = [1900, 2600]; // Hz: the two alternating alarm notes
  const TONE_WINDOW = 16;     // blocks (~340 ms) searched for both notes
  const TONE_HITS = 3;        // blocks of each note needed to call it a leak
  const TONE_MIN_DB = -80;
  const TONE_CONTRAST_DB = 10;

  const toDb = (power) => (power > 1e-12 ? 10 * Math.log10(power) : SILENCE_DB);

  /** Sensitivity 1-100 to the jump above background (dB) that sets off the alarm. */
  const sensitivityToJump = (s) => 36 - 0.3 * Math.min(100, Math.max(1, s));

  /** Second-order high-pass: removes DC and handling rumble below voices and knocks. */
  class HighPass {
    constructor(sampleRate, freq) {
      const w = (2 * Math.PI * freq) / sampleRate;
      const alpha = Math.sin(w) / Math.SQRT2;
      const cos = Math.cos(w);
      const a0 = 1 + alpha;
      this.b0 = (1 + cos) / 2 / a0;
      this.b1 = -(1 + cos) / a0;
      this.a1 = (-2 * cos) / a0;
      this.a2 = (1 - alpha) / a0;
      this.x1 = this.x2 = this.y1 = this.y2 = 0;
    }
    next(x) {
      const y = this.b0 * (x + this.x2) + this.b1 * this.x1 - this.a1 * this.y1 - this.a2 * this.y2;
      this.x2 = this.x1; this.x1 = x;
      this.y2 = this.y1; this.y1 = y;
      return y;
    }
  }

  /** Finds sudden jumps above a slowly moving background level. */
  class KnockDetector {
    constructor(sampleRate) {
      this.filter = new HighPass(sampleRate, 90);
      this.hopSeconds = HOP / sampleRate;
      this.jump = sensitivityToJump(60);
      this.enabled = false;
      this.level = SILENCE_DB;
      this.reset();
    }
    /** Learn the background from scratch (~1.5 s) before triggering again. */
    reset() {
      this.background = null;
      this.learnLeft = Math.round(1.5 / this.hopSeconds);
      this.over = 0;
      this.sum = 0;
      this.count = 0;
      this.powers = [];
    }
    get line() {
      return Math.max(this.background === null ? FLOOR_DB : this.background, FLOOR_DB) + this.jump;
    }
    /** Feed one sample. Returns {level, over} at the moment of a trigger, else null. */
    push(sample) {
      const y = this.filter.next(sample);
      this.sum += y * y;
      if (++this.count < HOP) return null;
      this.powers.push(this.sum / HOP);
      if (this.powers.length > ENVELOPE_HOPS) this.powers.shift();
      this.sum = 0;
      this.count = 0;
      return this.measure();
    }
    measure() {
      const mean = this.powers.reduce((a, b) => a + b, 0) / this.powers.length;
      const level = this.level = toDb(mean);
      if (this.background === null) this.background = level;

      const learning = this.learnLeft > 0;
      const isOver = !learning && level > this.line;
      // Follow falls quickly, rises slowly, and very slowly while over the line, so
      // a shout cannot drag the background up with it but a new fan is absorbed.
      let tau = level < this.background ? 1 : isOver ? 8 : 3;
      if (learning) { tau = 0.4; this.learnLeft--; }
      this.background += (level - this.background) * (1 - Math.exp(-this.hopSeconds / tau));

      this.over = isOver && this.enabled ? this.over + 1 : 0;
      if (this.over < CONFIRM_HOPS) return null;
      this.over = 0;
      return { level, over: level - Math.max(this.background, FLOOR_DB) };
    }
  }

  /**
   * Listens for the app's own alternating alarm notes in the microphone. Hearing
   * both means the sound is in the room (phone speaker), not only in the headphones.
   */
  class LeakDetector {
    constructor(sampleRate) {
      // About 20 ms at any rate (Bluetooth mics run at 16 or 24 kHz), so timing stays the same.
      const size = this.size = 2 ** Math.round(Math.log2(sampleRate * 0.0213));
      this.block = new Float32Array(size);
      this.window = new Float32Array(size);
      for (let i = 0; i < size; i++) {
        this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
      }
      const coeff = (f) => 2 * Math.cos((2 * Math.PI * f) / sampleRate);
      this.probes = TONES.map((f) => ({
        tone: coeff(f),
        around: [-300, -200, 200, 300].map((d) => coeff(f + d)),
      }));
      this.reset();
    }
    reset() {
      this.fill = 0;
      this.history = [];
    }
    power(coeff) {
      let s1 = 0, s2 = 0;
      for (let i = 0; i < this.size; i++) {
        const s0 = this.block[i] * this.window[i] + coeff * s1 - s2;
        s2 = s1; s1 = s0;
      }
      // Scaled so a sine of amplitude 1 reads about 0 dB.
      return ((s1 * s1 + s2 * s2 - coeff * s1 * s2) * 16) / (this.size * this.size);
    }
    /** Feed one sample. Returns true when both notes were recently heard. */
    push(sample) {
      this.block[this.fill++] = sample;
      if (this.fill < this.size) return false;
      this.fill = 0;
      let heard = -1;
      this.probes.forEach((p, i) => {
        const tone = toDb(this.power(p.tone));
        if (tone < TONE_MIN_DB) return;
        const around = toDb(p.around.reduce((a, c) => a + this.power(c), 0) / p.around.length);
        if (tone - around > TONE_CONTRAST_DB) heard = i;
      });
      this.history.push(heard);
      if (this.history.length > TONE_WINDOW) this.history.shift();
      return TONES.every((_, i) => this.history.filter((h) => h === i).length >= TONE_HITS);
    }
  }

  /** Runs both detectors on a stream of audio and reports through `emit`. */
  class Monitor {
    constructor(sampleRate, emit) {
      this.detector = new KnockDetector(sampleRate);
      this.leak = new LeakDetector(sampleRate);
      this.emit = emit;
      this.checkLeak = false;
      this.reportEvery = Math.round(sampleRate / 20);
      this.sinceReport = 0;
      this.peak = SILENCE_DB;
      this.heardSignal = false;
    }
    command(msg) {
      if ('jump' in msg) this.detector.jump = msg.jump;
      if ('enabled' in msg) this.detector.enabled = msg.enabled;
      if (msg.relearn) this.detector.reset();
      if ('checkLeak' in msg) {
        this.checkLeak = msg.checkLeak;
        this.leak.reset();
      }
    }
    process(samples) {
      for (let i = 0; i < samples.length; i++) {
        const x = samples[i];
        if (x !== 0) this.heardSignal = true;
        const hit = this.detector.push(x);
        if (hit) {
          this.detector.enabled = false; // one trigger only, until the app re-enables
          this.emit({ type: 'trigger', level: hit.level, over: hit.over });
        }
        if (this.checkLeak && this.leak.push(x)) {
          this.checkLeak = false;
          this.emit({ type: 'leak' });
        }
        if (this.detector.level > this.peak) this.peak = this.detector.level;
        if (++this.sinceReport >= this.reportEvery) {
          this.emit({
            type: 'level',
            level: this.peak,
            background: this.detector.background === null ? SILENCE_DB : this.detector.background,
            line: this.detector.line,
            silent: !this.heardSignal,
          });
          this.sinceReport = 0;
          this.peak = SILENCE_DB;
          this.heardSignal = false;
        }
      }
    }
  }

  /** One loop of the alarm: four pairs of alternating notes, then a short gap. */
  function alarmSamples(sampleRate) {
    const note = Math.round(sampleRate * 0.1);
    const out = new Float32Array(note * 10);
    const fade = Math.round(sampleRate * 0.004);
    for (let n = 0; n < 8; n++) {
      const w = (2 * Math.PI * TONES[n % 2]) / sampleRate;
      for (let i = 0; i < note; i++) {
        const edge = Math.min(1, i / fade, (note - i) / fade);
        out[n * note + i] = edge * (0.8 * Math.sin(w * i) + 0.2 * Math.sin(3 * w * i));
      }
    }
    return out;
  }

  root.SoundCore = { KnockDetector, LeakDetector, Monitor, alarmSamples, sensitivityToJump, FLOOR_DB, SILENCE_DB };
})(globalThis);
