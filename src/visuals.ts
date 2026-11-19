/**
 * The header sound-bar meter and the take waveform.
 * The meter follows real audio: the analyser during playback, and the level
 * of each newly generated piece of speech during generation.
 */

const reduceMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
export const prefersReducedMotion = () => reduceMotionQuery.matches;

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function fitCanvas(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const { width, height } = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(width * dpr));
  const h = Math.max(1, Math.round(height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  return canvas.getContext("2d")!;
}

type MeterMode = "idle" | "generating" | "playing";

export class SoundMeter {
  private ctx: CanvasRenderingContext2D;
  private levels: Float32Array = new Float32Array(0);
  private targets: Float32Array = new Float32Array(0);
  private mode: MeterMode = "idle";
  private analyser: AnalyserNode | null = null;
  private freq: Uint8Array<ArrayBuffer> | null = null;
  private genEnvelope: Float32Array | null = null;
  private genStart = 0;
  private genDuration = 1;
  private raf = 0;
  private barCount = 0;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = fitCanvas(canvas);
    new ResizeObserver(() => {
      this.ctx = fitCanvas(canvas);
      this.layout();
      this.draw();
    }).observe(canvas);
    this.layout();
    reduceMotionQuery.addEventListener("change", () => this.kick());
    this.kick();
  }

  private layout() {
    const cssWidth = this.canvas.getBoundingClientRect().width;
    const count = Math.max(24, Math.min(96, Math.floor(cssWidth / 14)));
    if (count === this.barCount) return;
    this.barCount = count;
    this.levels = new Float32Array(count);
    this.targets = new Float32Array(count);
    this.setIdleTargets();
    this.levels.set(this.targets);
  }

  private setIdleTargets() {
    // A gentle resting "skyline" so the header reads as a meter even when silent.
    for (let i = 0; i < this.barCount; i++) {
      const x = i / this.barCount;
      this.targets[i] = 0.08 + 0.06 * Math.sin(x * Math.PI * 3.1) ** 2 + 0.05 * Math.sin(x * 17.3) ** 2;
    }
  }

  setAnalyser(analyser: AnalyserNode | null) {
    this.analyser = analyser;
    this.freq = analyser ? new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount)) : null;
  }

  playing(isPlaying: boolean) {
    this.mode = isPlaying ? "playing" : "idle";
    if (!isPlaying) this.setIdleTargets();
    this.kick();
  }

  /** Shows the loudness shape of a freshly generated chunk. */
  pulse(envelope: Float32Array, durationSeconds: number) {
    this.mode = "generating";
    this.genEnvelope = envelope;
    this.genStart = performance.now();
    this.genDuration = Math.max(0.4, durationSeconds);
    this.kick();
  }

  generating(active: boolean) {
    if (!active && this.mode === "generating") {
      this.mode = "idle";
      this.genEnvelope = null;
      this.setIdleTargets();
    }
    this.kick();
  }

  private kick() {
    if (prefersReducedMotion()) {
      // No continuous animation: draw a single still frame for the current state.
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      this.computeTargets(performance.now());
      this.levels.set(this.targets);
      this.draw();
      return;
    }
    if (!this.raf) this.raf = requestAnimationFrame(this.tick);
  }

  private computeTargets(now: number) {
    const n = this.barCount;
    if (this.mode === "playing" && this.analyser && this.freq) {
      this.analyser.getByteFrequencyData(this.freq);
      // Map speech-relevant bins (≈80 Hz – 5 kHz) to bars, mirrored from the centre.
      const bins = this.freq.length;
      const maxBin = Math.floor(bins * 0.45);
      for (let i = 0; i < n; i++) {
        const d = Math.abs(i - (n - 1) / 2) / ((n - 1) / 2); // 0 centre → 1 edges
        const bin = Math.min(maxBin, 2 + Math.floor(d ** 1.6 * maxBin));
        this.targets[i] = Math.max(0.05, (this.freq[bin] / 255) ** 1.4);
      }
    } else if (this.mode === "generating" && this.genEnvelope) {
      const env = this.genEnvelope;
      const t = ((now - this.genStart) / 1000 / this.genDuration) % 1;
      for (let i = 0; i < n; i++) {
        const idx = Math.floor(((i / n + t) % 1) * env.length);
        this.targets[i] = 0.08 + Math.min(1, env[idx] * 1.5) * 0.85;
      }
    }
  }

  private tick = (now: number) => {
    this.raf = 0;
    this.computeTargets(now);
    let moving = false;
    for (let i = 0; i < this.levels.length; i++) {
      const diff = this.targets[i] - this.levels[i];
      this.levels[i] += diff * (diff > 0 ? 0.45 : 0.12);
      if (Math.abs(diff) > 0.002) moving = true;
    }
    this.draw();
    if (this.mode !== "idle" || moving) this.raf = requestAnimationFrame(this.tick);
  };

  private draw() {
    const { ctx, canvas } = this;
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    const n = this.barCount;
    if (!n) return;
    const slot = w / n;
    const barW = Math.max(2, slot * 0.56);
    const grad = ctx.createLinearGradient(0, h, 0, 0);
    grad.addColorStop(0, cssVar("--meter-low") || "#ff4f8b");
    grad.addColorStop(0.6, cssVar("--meter-mid") || "#ff9a4d");
    grad.addColorStop(1, cssVar("--meter-high") || "#ffd166");
    ctx.fillStyle = grad;
    const radius = barW / 2;
    for (let i = 0; i < n; i++) {
      const bh = Math.max(barW, this.levels[i] * h * 0.95);
      const x = i * slot + (slot - barW) / 2;
      const y = h - bh;
      ctx.beginPath();
      ctx.roundRect(x, y, barW, bh + radius, [radius, radius, 0, 0]);
      ctx.fill();
    }
  }
}

export class Waveform {
  private ctx: CanvasRenderingContext2D;
  private env: Float32Array | null = null;
  private progress = 0;

  constructor(private canvas: HTMLCanvasElement, onSeek: (fraction: number) => void) {
    this.ctx = fitCanvas(canvas);
    new ResizeObserver(() => {
      this.ctx = fitCanvas(canvas);
      this.draw();
    }).observe(canvas);
    canvas.addEventListener("click", (e) => {
      const r = canvas.getBoundingClientRect();
      onSeek(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
    });
  }

  set(env: Float32Array | null) {
    this.env = env;
    this.progress = 0;
    this.draw();
  }

  setProgress(fraction: number) {
    this.progress = fraction;
    this.draw();
  }

  draw() {
    const { ctx, canvas } = this;
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    if (!this.env) return;
    const env = this.env;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const step = 3 * dpr;
    const barW = 2 * dpr;
    const bars = Math.floor(w / step);
    const played = cssVar("--wave-played") || "#c21d63";
    const rest = cssVar("--wave-rest") || "#c9c2dd";
    const mid = h / 2;
    let peak = 0;
    for (const v of env) peak = Math.max(peak, v);
    const scale = peak > 0 ? 1 / peak : 1;
    for (let i = 0; i < bars; i++) {
      const v = env[Math.floor((i / bars) * env.length)] * scale;
      const bh = Math.max(dpr * 1.5, v * (h * 0.92));
      ctx.fillStyle = i / bars <= this.progress ? played : rest;
      ctx.fillRect(i * step, mid - bh / 2, barW, bh);
    }
  }
}
