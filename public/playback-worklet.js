// Jitter buffer for the incoming target stream. Main thread converts incoming
// Int16 frames to Float32 and posts them here; process() drains the ring to the
// output. Send the string 'reset' when the target changes (kill-chain splice).
class PlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 16000 * 2; // up to 2 s buffered
    this.ring = new Float32Array(this.cap);
    this.r = 0;
    this.w = 0;
    this.count = 0;
    this.port.onmessage = (e) => {
      if (e.data === "reset") {
        this.r = this.w = this.count = 0;
        return;
      }
      const f = new Float32Array(e.data);
      for (let i = 0; i < f.length; i++) {
        this.ring[this.w] = f[i];
        this.w = (this.w + 1) % this.cap;
        if (this.count < this.cap) this.count++;
        else this.r = (this.r + 1) % this.cap; // overflow: drop oldest
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0][0];
    for (let i = 0; i < out.length; i++) {
      if (this.count > 0) {
        out[i] = this.ring[this.r];
        this.r = (this.r + 1) % this.cap;
        this.count--;
      } else {
        out[i] = 0;
      }
    }
    return true;
  }
}
registerProcessor("playback-processor", PlaybackProcessor);
