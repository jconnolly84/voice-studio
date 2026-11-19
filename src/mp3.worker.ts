/// <reference lib="webworker" />
/** Encodes MP3 locally with lamejs. Audio never leaves the device. */
import { Mp3Encoder } from "@breezystack/lamejs";
import type { FromMp3Worker, ToMp3Worker } from "./messages";

declare const self: DedicatedWorkerGlobalScope;
const post = (msg: FromMp3Worker, transfer: Transferable[] = []) => self.postMessage(msg, transfer);

self.onmessage = (ev: MessageEvent<ToMp3Worker>) => {
  const { samples, sampleRate, kbps } = ev.data;
  try {
    const encoder = new Mp3Encoder(1, sampleRate, kbps);
    const block = 1152 * 20;
    const parts: Uint8Array[] = [];
    let lastReport = 0;
    for (let i = 0; i < samples.length; i += block) {
      const buf = encoder.encodeBuffer(samples.subarray(i, i + block));
      if (buf.length) parts.push(new Uint8Array(buf));
      const fraction = Math.min(1, (i + block) / samples.length);
      if (fraction - lastReport > 0.04) {
        lastReport = fraction;
        post({ type: "progress", fraction });
      }
    }
    const end = encoder.flush();
    if (end.length) parts.push(new Uint8Array(end));
    const total = parts.reduce((n, p) => n + p.length, 0);
    const data = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      data.set(p, off);
      off += p.length;
    }
    post({ type: "done", data }, [data.buffer]);
  } catch (err) {
    post({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
