/* Runs on the audio thread. js/core.js is loaded into this scope first. */
registerProcessor('sound-monitor', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.monitor = new globalThis.SoundCore.Monitor(sampleRate, (m) => this.port.postMessage(m));
    this.port.onmessage = (e) => this.monitor.command(e.data);
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) this.monitor.process(channel);
    return true;
  }
});
