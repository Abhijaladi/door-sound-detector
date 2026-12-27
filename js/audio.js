/* Microphone, alarm sound and headphone guard. Audio never leaves this file. */
(function (root) {
  'use strict';
  const { Monitor, alarmSamples } = root.SoundCore;

  const PROBE_GAIN = 0.03;   // very quiet test notes
  const PROBE_MS = 1000;
  const CONFIRM_MS = 500;    // quiet start of each alarm while the guard listens
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const volumeToGain = (v) => 0.9 * (v / 100) ** 1.4;
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  /** Events: level, trigger, leak, trouble(reason), devices */
  class AudioEngine extends EventTarget {
    constructor() {
      super();
      this.running = false;
      this.ringing = false;
      this.mode = '';
      this.lastData = 0;
      this.session = 0;
    }

    emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

    /** Call directly from a tap: iPhone only unlocks audio inside one. */
    async start(deviceId) {
      const session = ++this.session;
      this.teardown();
      const Ctx = root.AudioContext || root.webkitAudioContext;
      if (!Ctx || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw Object.assign(new Error('unsupported'), { name: 'Unsupported' });
      }
      let ctx = this.ctx = new Ctx({ latencyHint: 'interactive' });
      const unlocked = ctx.resume().catch(() => {});
      const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
      if (deviceId) audio.deviceId = { ideal: deviceId };

      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio });
      } catch (err) {
        if (session === this.session) this.teardown();
        throw err;
      }
      if (session !== this.session) { // stopped while the permission prompt was up
        stream.getTracks().forEach((t) => t.stop());
        throw Object.assign(new Error('cancelled'), { name: 'Cancelled' });
      }
      this.stream = stream;
      this.track = stream.getAudioTracks()[0];
      this.track.addEventListener('ended', () => this.fail(session, 'ended'));

      try {
        ctx = await this.freshContext(Ctx, ctx, unlocked);
        if (session !== this.session) {
          ctx.close().catch(() => {});
          throw Object.assign(new Error('cancelled'), { name: 'Cancelled' });
        }
        this.ctx = ctx;
        if (ctx.state !== 'running') throw Object.assign(new Error('locked'), { name: 'AudioLocked' });
        this.master = ctx.createGain();
        this.master.gain.value = 0;
        this.master.connect(ctx.destination);
        const samples = alarmSamples(ctx.sampleRate);
        const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
        buffer.getChannelData(0).set(samples);
        this.alarmBuffer = buffer;

        this.source = ctx.createMediaStreamSource(stream);
        await this.connectMonitor(ctx);
      } catch (err) {
        if (session === this.session) this.teardown();
        throw err;
      }
      if (session !== this.session) throw Object.assign(new Error('cancelled'), { name: 'Cancelled' });

      this.lastData = performance.now();
      this.silentSince = 0;
      this.running = true;
      ctx.addEventListener('statechange', () => {
        if (session === this.session && ctx.state !== 'running') this.recover(session, ctx);
      });
      this.watchdog = setInterval(() => this.checkHealth(session), 1000);
    }

    /**
     * Opening the mic can change the iPhone's audio rate (Bluetooth does), and a
     * context made before that may play nothing. Prefer one made afterwards.
     */
    async freshContext(Ctx, first, unlocked) {
      const next = new Ctx({ latencyHint: 'interactive' });
      await Promise.race([next.resume().catch(() => {}), wait(1000)]);
      if (next.state === 'running') {
        first.close().catch(() => {});
        return next;
      }
      next.close().catch(() => {});
      await Promise.race([unlocked, wait(1500)]);
      if (first.state !== 'running') await Promise.race([first.resume().catch(() => {}), wait(1000)]);
      return first;
    }

    /** Route changes pause audio for a moment. Only report it if it does not come back. */
    async recover(session, ctx) {
      if (this.recovering) return;
      this.recovering = true;
      for (let i = 0; i < 8 && session === this.session && ctx.state !== 'running'; i++) {
        ctx.resume().catch(() => {});
        await wait(250);
      }
      this.recovering = false;
      if (session === this.session && ctx.state !== 'running') this.fail(session, 'suspended');
    }

    /**
     * An iPhone listening through a headset's microphone also plays through that
     * headset, and that mic can hear its own earpiece. So there is nothing to check.
     */
    get headsetMic() {
      const label = this.track ? this.track.label : '';
      return isIOS && label !== '' && !/iphone|ipad|ipod|built-in/i.test(label);
    }

    async connectMonitor(ctx) {
      const receive = (m) => this.receive(m);
      const sink = ctx.createGain(); // keeps the graph pulled, always silent
      sink.gain.value = 0;
      sink.connect(ctx.destination);
      if (ctx.audioWorklet && root.AudioWorkletNode) {
        try {
          await ctx.audioWorklet.addModule('js/core.js');
          await ctx.audioWorklet.addModule('js/worklet.js');
          const node = new AudioWorkletNode(ctx, 'sound-monitor');
          node.port.onmessage = (e) => receive(e.data);
          node.onprocessorerror = () => this.fail(this.session, 'ended');
          this.source.connect(node).connect(sink);
          this.command = (m) => node.port.postMessage(m);
          this.mode = 'worklet';
          return;
        } catch (err) {
          console.warn('AudioWorklet unavailable, using AnalyserNode', err);
        }
      }
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 4096;
      this.source.connect(analyser).connect(sink);
      const monitor = new Monitor(ctx.sampleRate, receive);
      const data = new Float32Array(analyser.fftSize);
      let last = ctx.currentTime;
      this.poll = setInterval(() => {
        const fresh = Math.min(data.length, Math.round((ctx.currentTime - last) * ctx.sampleRate));
        last = ctx.currentTime;
        if (fresh <= 0) return;
        analyser.getFloatTimeDomainData(data);
        monitor.process(data.subarray(data.length - fresh));
      }, 15);
      this.command = (m) => monitor.command(m);
      this.mode = 'analyser';
    }

    receive(m) {
      if (m.type === 'level') {
        this.lastData = performance.now();
        if (!m.silent) this.silentSince = 0;
        else if (!this.silentSince) this.silentSince = this.lastData;
      }
      if (m.type === 'leak') {
        this.leaking = true;
        this.stopSound(); // cut it here, before anything else runs
      }
      this.emit(m.type, m);
    }

    checkHealth(session) {
      const now = performance.now();
      if (this.ctx.state !== 'running') this.recover(session, this.ctx);
      else if (now - this.lastData > 2500) this.fail(session, 'stalled');
      else if (this.silentSince && now - this.silentSince > 4000) this.fail(session, 'silent');
    }

    fail(session, reason) {
      if (session !== this.session || !this.running) return;
      this.stop();
      this.emit('trouble', reason);
    }

    async microphones() {
      const all = await navigator.mediaDevices.enumerateDevices();
      return all.filter((d) => d.kind === 'audioinput' && d.deviceId);
    }

    ramp(gain, seconds) {
      const g = this.master.gain;
      const now = this.ctx.currentTime;
      g.cancelScheduledValues(now);
      g.setTargetAtTime(gain, now, seconds);
    }

    playLoop() {
      this.stopSound();
      this.voice = this.ctx.createBufferSource();
      this.voice.buffer = this.alarmBuffer;
      this.voice.loop = true;
      this.voice.connect(this.master);
      this.voice.start();
    }

    stopSound() {
      clearTimeout(this.confirmTimer);
      this.ringing = false;
      if (this.master) {
        this.master.gain.cancelScheduledValues(0);
        this.master.gain.value = 0;
      }
      if (this.voice) {
        this.voice.stop();
        this.voice.disconnect();
        this.voice = null;
      }
    }

    /** Plays quiet notes. Resolves true if the mic did NOT hear them. */
    async headphoneCheck(volume) {
      const session = this.session;
      this.leaking = false;
      this.command({ checkLeak: !this.headsetMic });
      this.playLoop();
      this.ramp(Math.max(PROBE_GAIN, Math.min(volumeToGain(volume), 0.05)), 0.003);
      const until = performance.now() + PROBE_MS;
      while (performance.now() < until && !this.leaking && session === this.session) await wait(25);
      if (session !== this.session) return null;
      if (!this.leaking) {
        this.stopSound();
        await wait(200); // let the last notes arrive through a slow (Bluetooth) output
      }
      if (session !== this.session) return null;
      this.command({ checkLeak: false });
      return !this.leaking;
    }

    /** With the guard on, the first moments are quiet until the mic confirms no leak. */
    ring(volume, guard) {
      const full = volumeToGain(volume);
      guard = guard && !this.headsetMic;
      this.leaking = false;
      this.playLoop();
      this.ringing = true;
      this.volume = volume;
      this.command({ checkLeak: guard });
      this.ramp(guard ? Math.min(full, 0.05) : full, 0.003);
      if (guard) this.confirmTimer = setTimeout(() => {
        this.confirmTimer = null;
        this.ramp(volumeToGain(this.volume), 0.03);
      }, CONFIRM_MS);
    }

    setVolume(volume) {
      this.volume = volume;
      if (this.ringing && !this.confirmTimer) this.ramp(volumeToGain(volume), 0.03);
    }

    silence() {
      this.stopSound();
      if (this.command) this.command({ checkLeak: false });
    }

    stop() {
      this.session++;
      this.teardown();
    }

    teardown() {
      this.running = false;
      clearInterval(this.watchdog);
      clearInterval(this.poll);
      this.stopSound();
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      if (this.ctx && this.ctx.state !== 'closed') this.ctx.close().catch(() => {});
      this.stream = this.track = this.ctx = this.master = this.source = this.command = null;
    }
  }

  root.AudioEngine = AudioEngine;
})(globalThis);
