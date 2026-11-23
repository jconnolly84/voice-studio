/// <reference lib="webworker" />
/**
 * Runs Kokoro in a Web Worker so the page stays responsive while the model
 * downloads and while speech is generated. All synthesis happens here, on the
 * student's own device.
 */
import { env as hfEnv, RawAudio, Tensor } from "@huggingface/transformers";
import { KokoroTTS } from "kokoro-js";
import { DEFAULT_VOICE, MODEL_DTYPE, MODEL_ID, MODELS_BASE_URL, voiceById, voiceFileUrl } from "./config";
import type { FromWorker, ToWorker, VoiceSpec, WebGPUVerdict } from "./messages";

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

// ---------------------------------------------------------------------------
// Voices
//
// Each Kokoro voice is a "style" table of 510 × 256 numbers. kokoro-js loads
// these itself, but it doesn't check for failed downloads and can't blend
// voices, so Voice Studio loads them here (sharing kokoro-js' cache) and
// supplies the style to the model directly.
// ---------------------------------------------------------------------------

const STYLE_DIM = 256;
const STYLE_ROWS = 510;
const VOICE_BYTES = STYLE_ROWS * STYLE_DIM * 4;
const VOICE_CACHE = "kokoro-voices";

class VoiceDownloadError extends Error {}

const voiceData = new Map<string, Float32Array>();

function voiceName(id: string) {
  return voiceById(id)?.name ?? id;
}

async function loadVoice(id: string): Promise<Float32Array> {
  const known = voiceData.get(id);
  if (known) return known;
  if (!voiceById(id)) throw new VoiceDownloadError(`“${id}” isn’t one of Voice Studio’s voices.`);
  const url = voiceFileUrl(id);
  let cache: Cache | null = null;
  let buffer: ArrayBuffer | null = null;
  try {
    cache = await caches.open(VOICE_CACHE);
    const hit = await cache.match(url);
    if (hit) {
      const b = await hit.arrayBuffer();
      if (b.byteLength === VOICE_BYTES) buffer = b;
      else await cache.delete(url); // a bad copy from an earlier failed download
    }
  } catch {
    /* Cache API unavailable: just download */
  }
  if (!buffer) {
    let res: Response;
    try {
      res = await fetch(url);
    } catch {
      throw new VoiceDownloadError(`The voice file for ${voiceName(id)} couldn’t be downloaded. Check your connection and try again.`);
    }
    if (!res.ok) throw new VoiceDownloadError(`The voice file for ${voiceName(id)} couldn’t be downloaded (error ${res.status}). Try again later.`);
    buffer = await res.arrayBuffer();
    if (buffer.byteLength !== VOICE_BYTES) throw new VoiceDownloadError(`The voice file for ${voiceName(id)} was incomplete. Try again.`);
    try {
      await cache?.put(url, new Response(buffer.slice(0), { headers: { "Content-Type": "application/octet-stream" } }));
    } catch {
      /* storage full: still usable this session */
    }
  }
  const data = new Float32Array(buffer);
  voiceData.set(id, data);
  return data;
}

/** Returns the style table for a single voice or a weighted blend of two. */
async function styleFor(spec: VoiceSpec): Promise<Float32Array> {
  if (spec.kind === "single") return loadVoice(spec.id);
  const w = Math.min(1, Math.max(0, spec.weight));
  const [a, b] = await Promise.all([loadVoice(spec.a), loadVoice(spec.b)]);
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] * w + b[i] * (1 - w);
  return out;
}

/** The voice that sets the accent (Kokoro picks British/American phonemes from the voice ID). */
function accentVoice(spec: VoiceSpec): string {
  return spec.kind === "single" ? spec.id : spec.a;
}

let activeStyle: Float32Array | null = null;

/**
 * Replaces kokoro-js' generate_from_ids on this engine so the style comes from
 * `activeStyle`. The body mirrors kokoro-js 1.2.1 exactly, apart from where
 * the style table comes from.
 */
function installStyleHook(engine: KokoroTTS) {
  type ModelCall = (inputs: Record<string, Tensor>) => Promise<{ waveform: Tensor }>;
  (engine as unknown as { generate_from_ids: unknown }).generate_from_ids = async (input_ids: Tensor, { speed = 1 }: { speed?: number } = {}) => {
    if (!activeStyle) throw new Error("No voice selected.");
    const tokens = input_ids.dims[input_ids.dims.length - 1];
    const row = Math.min(Math.max(tokens - 2, 0), STYLE_ROWS - 1);
    const style = activeStyle.slice(row * STYLE_DIM, row * STYLE_DIM + STYLE_DIM);
    const { waveform } = await (engine.model as unknown as ModelCall)({
      input_ids,
      style: new Tensor("float32", style, [1, STYLE_DIM]),
      speed: new Tensor("float32", [speed], [1]),
    });
    return new RawAudio(waveform.data as Float32Array, 24000);
  };
}

async function speak(engine: KokoroTTS, text: string, spec: VoiceSpec, speed: number) {
  activeStyle = await styleFor(spec);
  return engine.generate(text, { voice: accentVoice(spec) as never, speed });
}

const CALIBRATION_VOICE: VoiceSpec = { kind: "single", id: DEFAULT_VOICE };

function configureEnvironment() {
  // Load the model from this site's models/ folder only, never from huggingface.co.
  hfEnv.allowLocalModels = true;
  hfEnv.localModelPath = MODELS_BASE_URL;
  hfEnv.allowRemoteModels = false;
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

async function timedGenerate(engine: KokoroTTS) {
  await styleFor(CALIBRATION_VOICE); // make sure the voice download isn't timed
  const t0 = performance.now();
  const out = await speak(engine, CALIBRATION_TEXT, CALIBRATION_VOICE, 1);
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
async function load(engine: "auto" | "wasm", verdict: WebGPUVerdict | null): Promise<{ gpuKey: string | null; verdict: WebGPUVerdict | null }> {
  configureEnvironment();
  const progress_callback = makeProgressTracker();

  post({ type: "load-stage", stage: "Starting the speech engine…" });
  const reference = await KokoroTTS.from_pretrained(MODEL_ID, { dtype: MODEL_DTYPE, device: "wasm", progress_callback });
  installStyleHook(reference);
  tts = reference;
  device = "wasm";

  if (engine !== "auto") return { gpuKey: null, verdict: null };
  const gpuKey = await webGPUKey();
  if (!gpuKey || verdict === "rejected") return { gpuKey, verdict };

  let candidate: KokoroTTS | null = null;
  try {
    post({ type: "load-stage", stage: "Starting the WebGPU engine (uses your graphics chip)…" });
    candidate = await KokoroTTS.from_pretrained(MODEL_ID, { dtype: MODEL_DTYPE, device: "webgpu", progress_callback });
    installStyleHook(candidate);
    if (verdict !== "accepted") {
      post({ type: "load-stage", stage: "Checking WebGPU gives the same result on this device (only done once)…" });
      // First runs include one-off setup (shader compilation, voice download), so warm both up.
      await speak(candidate, "Ready.", CALIBRATION_VOICE, 1);
      await speak(reference, "Ready.", CALIBRATION_VOICE, 1);
      const gpu = await timedGenerate(candidate);
      const cpu = await timedGenerate(reference);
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
    return "The voice model couldn’t be downloaded. Check your internet connection and try again.";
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
        lastCheck = await load(msg.engine, key ? (msg.verdicts[key] ?? null) : null);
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
      const out = await speak(tts, msg.text, msg.voice, msg.speed);
      // Copy so the buffer can be transferred safely.
      const samples = new Float32Array(out.audio as Float32Array);
      post({ type: "synth-result", id: msg.id, samples, sampleRate: out.sampling_rate }, [samples.buffer]);
    } catch (err) {
      post({
        type: "synth-error",
        id: msg.id,
        message:
          err instanceof VoiceDownloadError
            ? `${err.message} No other voice was used instead.`
            : `Speech generation failed: ${errorText(err)}`,
      });
    }
  }
};
