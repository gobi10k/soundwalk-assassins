// Runs at the AudioContext sample rate (we force 16 kHz). Batches the mic into
// ~32 ms chunks of little-endian Int16 and ships them to the main thread, which
// forwards them over the WebSocket.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.batch = [];
    this.target = 512; // samples per message (~32 ms at 16 kHz)
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        let s = Math.max(-1, Math.min(1, ch[i]));
        this.batch.push(s < 0 ? s * 0x8000 : s * 0x7fff);
      }
      while (this.batch.length >= this.target) {
        const chunk = this.batch.splice(0, this.target);
        const i16 = Int16Array.from(chunk);
        this.port.postMessage(i16.buffer, [i16.buffer]);
      }
    }
    return true;
  }
}
registerProcessor("capture-processor", CaptureProcessor);
