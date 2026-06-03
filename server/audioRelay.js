import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { CONFIG } from "./config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REC_DIR = path.join(__dirname, "..", "recordings");

/**
 * Keeps a rolling buffer of the last CONFIG.BUFFER_SECONDS of every player's
 * microphone (raw 16-bit PCM, mono, CONFIG.AUDIO_SAMPLE_RATE) and forwards each
 * incoming chunk to whoever is hunting that player. On elimination the buffer
 * is dumped to a .wav for review on the master site.
 */
export class AudioRelay {
  constructor(gm, hooks) {
    this.gm = gm; // GameManager: resolves who hears whom
    this.hooks = hooks; // { sendAudio(playerId, arrayBuffer) }
    this.capacity = CONFIG.AUDIO_SAMPLE_RATE * CONFIG.BUFFER_SECONDS;
    this.ring = new Map(); // playerId -> { buf:Int16Array, w:int, filled:bool }
    if (!fs.existsSync(REC_DIR)) fs.mkdirSync(REC_DIR, { recursive: true });
  }

  ensure(id) {
    if (!this.ring.has(id)) {
      this.ring.set(id, { buf: new Int16Array(this.capacity), w: 0, filled: false });
    }
    return this.ring.get(id);
  }

  /** A player's mic produced `frame` (an ArrayBuffer of little-endian Int16). */
  ingest(senderId, frame) {
    const samples = new Int16Array(frame);
    // append to ring
    const r = this.ensure(senderId);
    for (let i = 0; i < samples.length; i++) {
      r.buf[r.w] = samples[i];
      r.w = (r.w + 1) % this.capacity;
      if (r.w === 0) r.filled = true;
    }
    // route to the hunter (the one who hears this player)
    const listenerId = this.gm.listenerOf(senderId);
    if (listenerId) this.hooks.sendAudio(listenerId, frame);
  }

  /** Player left for the buffer: write the last N seconds to a WAV. */
  flush(playerId, meta = {}) {
    const r = this.ring.get(playerId);
    if (!r) return null;
    const ordered = r.filled
      ? Int16Array.from([...r.buf.subarray(r.w), ...r.buf.subarray(0, r.w)])
      : r.buf.subarray(0, r.w);
    if (ordered.length === 0) return null;

    const safe = (s) => String(s).replace(/[^a-z0-9_-]/gi, "_");
    const fname = `${safe(meta.code || "game")}_${safe(meta.name || playerId)}_${safe(
      (meta.at || new Date().toISOString()).replace(/[:.]/g, "-")
    )}.wav`;
    const fpath = path.join(REC_DIR, fname);
    fs.writeFileSync(fpath, wavFromPCM16(ordered, CONFIG.AUDIO_SAMPLE_RATE));
    this.ring.delete(playerId);
    return fname;
  }

  drop(playerId) {
    this.ring.delete(playerId);
  }
}

function wavFromPCM16(samples, sampleRate) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], 44 + i * 2);
  return buf;
}
