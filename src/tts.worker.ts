/// <reference lib="webworker" />
/**
 * Runs Kokoro in a Web Worker so the page stays responsive while the model
 * downloads and while speech is generated. All synthesis happens here, on the
 * student's own device.
 */
import { env as hfEnv } from "@huggingface/transformers";
import { KokoroTTS } from "kokoro-js";
import { MODEL_DTYPE, MODEL_ID } from "./config";
import type { FromWorker, ToWorker, WebGPUVerdict } from "./messages";

declare const self: DedicatedWorkerGlobalScope;

let tts: KokoroTTS | null = null;
let device: "webgpu" | "wasm" | null = null;
let loading: Promise<void> | null = null;
let lastCheck: { gpuKey: string | null; verdict: WebGPUVerdict | null } = { gpuKey: null, verdict: null };

const post = (msg: FromWorker, transfer: Transferable[] = []) => self.postMessage(msg, transfer);

/**
 * ONNX Runtime Web's WASM binary. Vite emits it as a hashed asset of this site,
 * so it is served from GitHub Pages rather than a third-party CDN. The JS glue
 * code is already bundled, so only the .wasm file needs a URL.
 */
const ORT_WASM_URL = new URL("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm", import.meta.url).href;

function configureEnvironment() {
  // Only fetch models from the Hugging Face Hub; never probe the site itself for /models/.
  hfEnv.allowLocalModels = false;
  hfEnv.allowRemoteModels = true;
  // Store downloaded files with the browser Cache API (transformers.js' supported cache).
  hfEnv.useBrowserCache = true;
  const onnx = hfEnv.backends.onnx;
  if (onnx?.wasm) {
    // Serve ONNX Runtime's WASM from this site rather than a CDN.
    onnx.wasm.wasmPaths = { wasm: ORT_WASM_URL };
    // GitHub Pages cannot send COOP/COEP headers, so SharedArrayBuffer (and
    // therefore multi-threading) is usually unavailable. Run single-threaded.
    if (!self.crossOriginIsolated) onnx.wasm.numThreads = 1;
    onnx.wasm.proxy = false;
  }
  if (onnx) onnx.logLevel = "error";
}

/** Aggregates per-file download progress into one honest total. */
function makeProgressTracker() {
  const files = new Map<string, { loaded: number; total: number; done: boolean }>();
  return (info: unknown) => {
    const p = info as { status?: string; file?: string; loaded?: number; total?: number };
    if (!p || !p.file) return;
    const entry = files.get(p.file) ?? { loaded: 0, total: 0, done: false };
    if (p.status === "progress") {
      entry.loaded = p.loaded ?? entry.loaded;
      entry.total = p.total ?? entry.total;
    } else if (p.status === "done") {
      entry.done = true;
      if (entry.total) entry.loaded = entry.total;
    }
    files.set(p.file, entry);
    let loaded = 0;
    let total = 0;
    for (const f of files.values()) {
      loaded += f.loaded;
      total += f.total;
    }
    post({ type: "load-progress", loaded, total, file: p.file });
  };
}

/** Returns a key describing the GPU (so the WebGPU check is remembered per device), or null. */
async function webGPUKey(): Promise<string | null> {
  try {
    type Adapter = { info?: { vendor?: string; architecture?: string; device?: string; description?: string } };
    const gpu = (self.navigator as Navigator & { gpu?: { requestAdapter(): Promise<Adapter | null> } }).gpu;
    if (!gpu) return null;
    const adapter = await gpu.requestAdapter();
    if (!adapter) return null;
    const i = adapter.info ?? {};
    return [i.vendor, i.architecture, i.device, i.description].filter(Boolean).join("/") || "unknown-gpu";
  } catch {
    return null;
  }
}

function stats(samples: Float32Array) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    if (!Number.isFinite(v)) return { valid: false, rms: 0, seconds: 0 };
    sum += v * v;
  }
  const rms = samples.length ? Math.sqrt(sum / samples.length) : 0;
  return { valid: rms > 0.002 && rms < 0.9, rms, seconds: samples.length / 24000 };
}

const CALIBRATION_TEXT = "The quick brown fox jumps over the lazy dog, then runs into the forest.";

async function timedGenerate(engine: KokoroTTS, voice: string) {
  const t0 = performance.now();
  const out = await engine.generate(CALIBRATION_TEXT, { voice: voice as never, speed: 1 });
  return { ms: performance.now() - t0, ...stats(out.audio as Float32Array) };
}

async function disposeEngine(engine: KokoroTTS | null) {
  try {
    await (engine?.model as unknown as { dispose?: () => Promise<unknown> })?.dispose?.();
  } catch {
    /* ignore */
  }
}

/**
 * Loads the model. The WASM (processor) engine is the reference: Q8 is
 * well-tested there. In "auto" mode we also try WebGPU and only switch to it
 * if, on a test sentence, it produces the same timing as the reference (within
 * 5%) and loudness, and is faster. Q8 on some GPUs produces noticeably different
 * (stretched) speech, and we don't want students to get that silently.
 */
async function load(engine: "auto" | "wasm", voice: string, verdict: WebGPUVerdict | null): Promise<{ gpuKey: string | null; verdict: WebGPUVerdict | null }> {
  configureEnvironment();
  const progress_callback = makeProgressTracker();

  post({ type: "load-stage", stage: "Starting the speech engine…" });
  const reference = await KokoroTTS.from_pretrained(MODEL_ID, { dtype: MODEL_DTYPE, device: "wasm", progress_callback });
  tts = reference;
  device = "wasm";

  if (engine !== "auto") return { gpuKey: null, verdict: null };
  const gpuKey = await webGPUKey();
  if (!gpuKey || verdict === "rejected") return { gpuKey, verdict };

  let candidate: KokoroTTS | null = null;
  try {
    post({ type: "load-stage", stage: "Starting the WebGPU engine (uses your graphics chip)…" });
    candidate = await KokoroTTS.from_pretrained(MODEL_ID, { dtype: MODEL_DTYPE, device: "webgpu", progress_callback });
    if (verdict !== "accepted") {
      post({ type: "load-stage", stage: "Checking WebGPU gives the same result on this device (only done once)…" });
      // First runs include one-off setup (shader compilation, voice download), so warm both up.
      await candidate.generate("Ready.", { voice: voice as never, speed: 1 });
      await reference.generate("Ready.", { voice: voice as never, speed: 1 });
      const gpu = await timedGenerate(candidate, voice);
      const cpu = await timedGenerate(reference, voice);
      console.info("[Voice Studio] WebGPU check", JSON.stringify({ gpu, cpu }));
      const sameTiming = Math.abs(gpu.seconds / cpu.seconds - 1) < 0.05;
      const similarLevel = gpu.rms / cpu.rms > 0.7 && gpu.rms / cpu.rms < 1.4;
      const faster = gpu.ms < cpu.ms * 0.9;
      if (!gpu.valid || !sameTiming || !similarLevel || !faster) {
        const reason = !gpu.valid || !sameTiming || !similarLevel ? "its speech didn’t match the reference engine" : "it wasn’t faster than your processor";
        await disposeEngine(candidate);
        post({
          type: "notice",
          message: `Using the processor (WebAssembly) engine. WebGPU was tested on this device but ${reason}, so it isn’t used.`,
        });
        return { gpuKey, verdict: "rejected" };
      }
    }
    tts = candidate;
    device = "webgpu";
    await disposeEngine(reference);
    return { gpuKey, verdict: "accepted" };
  } catch (err) {
    await disposeEngine(candidate);
    tts = reference;
    device = "wasm";
    post({
      type: "notice",
      message: `WebGPU didn’t work on this device (${errorText(err)}), so Voice Studio is using the processor (WebAssembly) engine instead.`,
    });
    return { gpuKey, verdict: "rejected" };
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function classifyLoadError(err: unknown): string {
  const msg = errorText(err);
  if (/fetch|network|Failed to fetch|NetworkError|load failed/i.test(msg)) {
    return "The voice model couldn’t be downloaded. Check your internet connection (some school networks block huggingface.co) and try again.";
  }
  if (/quota|storage/i.test(msg)) {
    return "Your browser ran out of storage space for the voice model. Free some space or clear old site data, then try again.";
  }
  if (/wasm|WebAssembly|instantiate|memory/i.test(msg)) {
    return "This browser couldn’t start the speech engine. Try an up-to-date Chrome, Edge, Firefox or Safari, and close other heavy tabs.";
  }
  return `The voice model couldn’t be loaded: ${msg}`;
}

self.onmessage = async (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;

  if (msg.type === "load") {
    if (tts) {
      post({ type: "ready", device: device!, ...lastCheck });
      return;
    }
    if (!loading) {
      loading = (async () => {
        const key = msg.engine === "auto" ? await webGPUKey() : null;
        lastCheck = await load(msg.engine, msg.warmupVoice, key ? (msg.verdicts[key] ?? null) : null);
      })().finally(() => {
        loading = null;
      });
    }
    try {
      await loading;
      post({ type: "ready", device: device!, ...lastCheck });
    } catch (err) {
      tts = null;
      device = null;
      post({ type: "load-error", message: classifyLoadError(err), detail: errorText(err) });
    }
    return;
  }

  if (msg.type === "synth") {
    if (!tts) {
      post({ type: "synth-error", id: msg.id, message: "The speech engine isn’t loaded yet." });
      return;
    }
    try {
      const out = await tts.generate(msg.text, { voice: msg.voice as never, speed: msg.speed });
      // Copy so the buffer can be transferred safely.
      const samples = new Float32Array(out.audio as Float32Array);
      post({ type: "synth-result", id: msg.id, samples, sampleRate: out.sampling_rate }, [samples.buffer]);
    } catch (err) {
      const detail = errorText(err);
      const isVoiceDownload = /fetch|network|arrayBuffer|Failed/i.test(detail);
      post({
        type: "synth-error",
        id: msg.id,
        message: isVoiceDownload
          ? `The British voice file “${msg.voice}” couldn’t be downloaded. No other voice was used instead. Check your connection and try again.`
          : `Speech generation failed: ${detail}`,
      });
    }
  }
};
