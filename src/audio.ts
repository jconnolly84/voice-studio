/** Audio assembly and export helpers. Everything runs locally. */

/** Removes long leading/trailing silence from a generated chunk, keeping a little air. */
export function trimSilence(samples: Float32Array, sampleRate: number, threshold = 0.006, keepSeconds = 0.04): Float32Array {
  const win = Math.max(1, Math.round(sampleRate * 0.005));
  const loud = (start: number) => {
    let peak = 0;
    for (let i = start; i < Math.min(samples.length, start + win); i++) peak = Math.max(peak, Math.abs(samples[i]));
    return peak > threshold;
  };
  let start = 0;
  while (start < samples.length && !loud(start)) start += win;
  let end = samples.length;
  while (end > start && !loud(Math.max(0, end - win))) end -= win;
  if (start >= end) return new Float32Array(0);
  const keep = Math.round(sampleRate * keepSeconds);
  return samples.slice(Math.max(0, start - keep), Math.min(samples.length, end + keep));
}

/** Short fade in/out to avoid clicks where chunks meet. */
export function applyFades(samples: Float32Array, sampleRate: number, seconds = 0.008): void {
  const n = Math.min(Math.round(sampleRate * seconds), Math.floor(samples.length / 2));
  for (let i = 0; i < n; i++) {
    const g = i / n;
    samples[i] *= g;
    samples[samples.length - 1 - i] *= g;
  }
}

export function applyGain(samples: Float32Array, gain: number): void {
  if (gain === 1) return;
  for (let i = 0; i < samples.length; i++) samples[i] *= gain;
}

/**
 * Soft limiter: leaves normal speech untouched and smoothly compresses peaks
 * above the threshold so louder "shout" sections never hard-clip. Then makes
 * sure the overall peak is below -0.3 dBFS. Quiet takes are not boosted, so
 * whispers stay quieter than normal speech.
 */
export function limit(samples: Float32Array, threshold = 0.8, ceiling = 0.97): void {
  const knee = 1 - threshold;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const a = Math.abs(x);
    if (a > threshold) {
      const y = threshold + knee * Math.tanh((a - threshold) / knee);
      samples[i] = x < 0 ? -y : y;
    }
    peak = Math.max(peak, Math.abs(samples[i]));
  }
  if (peak > ceiling) {
    const g = ceiling / peak;
    for (let i = 0; i < samples.length; i++) samples[i] *= g;
  }
}

export function concat(parts: Float32Array[]): Float32Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function silence(seconds: number, sampleRate: number): Float32Array {
  return new Float32Array(Math.max(0, Math.round(seconds * sampleRate)));
}

/** High-quality resampling using the browser's audio engine, with a linear fallback. */
export async function resample(samples: Float32Array, from: number, to: number): Promise<Float32Array> {
  if (from === to || samples.length === 0) return samples;
  const length = Math.ceil((samples.length * to) / from);
  try {
    const Ctx = window.OfflineAudioContext;
    const ctx = new Ctx(1, length, to);
    const buffer = ctx.createBuffer(1, samples.length, from);
    buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.start();
    const rendered = await ctx.startRendering();
    return rendered.getChannelData(0).slice();
  } catch {
    const out = new Float32Array(length);
    const ratio = from / to;
    for (let i = 0; i < length; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(samples.length - 1, i0 + 1);
      const f = pos - i0;
      out[i] = samples[i0] * (1 - f) + samples[i1] * f;
    }
    return out;
  }
}

export function toInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

/** Standard 16-bit PCM mono WAV. */
export function encodeWav(pcm: Int16Array, sampleRate: number): Blob {
  const dataBytes = pcm.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buffer);
  const str = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  v.setUint32(4, 36 + dataBytes, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true); // fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  str(36, "data");
  v.setUint32(40, dataBytes, true);
  new Int16Array(buffer, 44).set(pcm);
  return new Blob([buffer], { type: "audio/wav" });
}

/** Peak envelope for drawing a waveform. */
export function envelope(samples: Float32Array, buckets: number): Float32Array {
  const out = new Float32Array(buckets);
  if (!samples.length) return out;
  const size = samples.length / buckets;
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * size);
    const end = Math.min(samples.length, Math.floor((b + 1) * size));
    let peak = 0;
    for (let i = start; i < end; i++) peak = Math.max(peak, Math.abs(samples[i]));
    out[b] = peak;
  }
  return out;
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
