import "@fontsource-variable/bricolage-grotesque/wdth.css";
import "@fontsource/atkinson-hyperlegible/latin-400.css";
import "@fontsource/atkinson-hyperlegible/latin-700.css";
import "@fontsource/atkinson-hyperlegible/latin-400-italic.css";
import "./styles.css";

import {
  APPROX_MODEL_MB,
  CACHE_NAMES,
  DEFAULT_VOICE,
  EXPORT_SAMPLE_RATE,
  MAX_SCRIPT_CHARS,
  MODEL_FILE_URL,
  MODEL_SAMPLE_RATE,
  MP3_KBPS,
  SPEED_HARD_MAX,
  SPEED_HARD_MIN,
  SPEED_MAX,
  SPEED_MIN,
  VOICES,
  voiceById,
  type VoiceId,
} from "./config";
import { EXAMPLE_SCRIPT, STYLES, buildPlan, formatSeconds, parseScript, type ParsedScript } from "./cues";
import {
  applyFades,
  applyGain,
  concat,
  encodeWav,
  envelope,
  formatBytes,
  formatDuration,
  limit,
  resample,
  silence,
  toInt16,
  trimSilence,
} from "./audio";
import type { FromMp3Worker, FromWorker, ToWorker, WebGPUVerdict } from "./messages";
import { SoundMeter, Waveform } from "./visuals";

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const el = {
  script: $<HTMLTextAreaElement>("script"),
  projectName: $<HTMLInputElement>("project-name"),
  filenamePreview: $("filename-preview"),
  charCount: $("char-count"),
  cueCheck: $("cue-check"),
  cueGuide: $<HTMLDetailsElement>("cue-guide"),
  useExample: $<HTMLButtonElement>("use-example"),
  clearScript: $<HTMLButtonElement>("clear-script"),
  voiceList: $("voice-list"),
  speed: $<HTMLInputElement>("speed"),
  speedValue: $<HTMLOutputElement>("speed-value"),
  speedReset: $<HTMLButtonElement>("speed-reset"),
  modelStatus: $("model-status"),
  modelStatusText: $("model-status-text"),
  loadModel: $<HTMLButtonElement>("load-model"),
  generate: $<HTMLButtonElement>("generate"),
  generateLabel: $("generate-label"),
  validation: $("validation"),
  progress: $("progress"),
  bar: $("bar"),
  barFill: $("bar-fill"),
  progressLabel: $("progress-label"),
  cancel: $<HTMLButtonElement>("cancel"),
  notice: $("notice"),
  error: $("error"),
  take: $("take"),
  takeMeta: $("take-meta"),
  stale: $("stale"),
  waveform: $<HTMLCanvasElement>("waveform"),
  player: $<HTMLAudioElement>("player"),
  downloadWav: $<HTMLAnchorElement>("download-wav"),
  downloadMp3: $<HTMLAnchorElement>("download-mp3"),
  enginePill: $("engine-pill"),
  enginePillText: $("engine-pill-text"),
  meter: $<HTMLCanvasElement>("meter"),
  announcer: $("announcer"),
  compatMode: $<HTMLInputElement>("compat-mode"),
  clearCache: $<HTMLButtonElement>("clear-cache"),
  storageLine: $("storage-line"),
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
const store = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(`voice-studio:${key}`);
    } catch {
      return null;
    }
  },
  set(key: string, value: string) {
    try {
      localStorage.setItem(`voice-studio:${key}`, value);
    } catch {
      /* storage unavailable (private mode etc.) — the app still works */
    }
  },
};

let lastAnnouncement = "";
function announce(text: string) {
  if (text === lastAnnouncement) return;
  lastAnnouncement = text;
  el.announcer.textContent = "";
  // A tick later so screen readers notice the change.
  setTimeout(() => (el.announcer.textContent = text), 50);
}

function show(node: HTMLElement, visible: boolean) {
  node.hidden = !visible;
}

function slugify(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9 _-]+/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase()
    .slice(0, 60);
  return slug || "my-narration";
}

function setError(message: string | null) {
  el.error.textContent = message ?? "";
  show(el.error, !!message);
}

function setNotice(message: string | null) {
  el.notice.textContent = message ?? "";
  show(el.notice, !!message);
}

function setValidation(message: string | null) {
  el.validation.textContent = message ?? "";
  show(el.validation, !!message);
  el.script.setAttribute("aria-invalid", message ? "true" : "false");
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
type EngineState = "idle" | "loading" | "ready" | "error";

const state = {
  voice: (voiceById(store.get("voice") ?? "")?.id ?? DEFAULT_VOICE) as VoiceId,
  speed: clampSpeed(parseFloat(store.get("speed") ?? "1")),
  engine: "idle" as EngineState,
  device: null as "webgpu" | "wasm" | null,
  modelCached: false,
  busy: false,
  cancelRequested: false,
  take: null as null | { signature: string; wavUrl: string; mp3Url: string | null; duration: number },
};

function clampSpeed(v: number) {
  if (!Number.isFinite(v)) return 1;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, v));
}

// ---------------------------------------------------------------------------
// Visuals
// ---------------------------------------------------------------------------
const meter = new SoundMeter(el.meter);
const waveform = new Waveform(el.waveform, (fraction) => {
  if (Number.isFinite(el.player.duration)) el.player.currentTime = fraction * el.player.duration;
});

let audioCtx: AudioContext | null = null;
function connectAnalyser() {
  if (audioCtx) {
    void audioCtx.resume();
    return;
  }
  try {
    audioCtx = new AudioContext();
    const src = audioCtx.createMediaElementSource(el.player);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.7;
    src.connect(analyser);
    analyser.connect(audioCtx.destination);
    meter.setAnalyser(analyser);
  } catch {
    // The meter is decorative; playback still works without it.
  }
}

el.player.addEventListener("play", () => {
  connectAnalyser();
  meter.playing(true);
});
el.player.addEventListener("pause", () => meter.playing(false));
el.player.addEventListener("ended", () => meter.playing(false));
el.player.addEventListener("timeupdate", () => {
  if (el.player.duration) waveform.setProgress(el.player.currentTime / el.player.duration);
});

// ---------------------------------------------------------------------------
// Engine (Web Worker)
// ---------------------------------------------------------------------------
let worker: Worker | null = null;
let loadPromise: Promise<void> | null = null;
let synthId = 0;
const pending = new Map<number, { resolve: (v: { samples: Float32Array; sampleRate: number }) => void; reject: (e: Error) => void }>();
let loadListener: ((msg: FromWorker) => void) | null = null;

function engineMode(): "auto" | "wasm" {
  return el.compatMode.checked ? "wasm" : "auto";
}

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL("./tts.worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (ev: MessageEvent<FromWorker>) => {
    const msg = ev.data;
    if (msg.type === "synth-result") {
      pending.get(msg.id)?.resolve({ samples: msg.samples, sampleRate: msg.sampleRate });
      pending.delete(msg.id);
    } else if (msg.type === "synth-error") {
      pending.get(msg.id)?.reject(new Error(msg.message));
      pending.delete(msg.id);
    } else if (msg.type === "notice") {
      setNotice(msg.message);
    } else {
      loadListener?.(msg);
    }
  };
  worker.onerror = (ev) => {
    ev.preventDefault();
    const err = new Error("The speech engine stopped unexpectedly. This can happen if the device runs low on memory. Close other tabs and try again.");
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    loadListener?.({ type: "load-error", message: err.message, detail: ev.message });
    resetEngine();
    setError(err.message);
  };
  return worker;
}

function resetEngine() {
  worker?.terminate();
  worker = null;
  loadPromise = null;
  state.engine = "idle";
  state.device = null;
  updateEngineUI();
}

/** Loads the model, reporting progress through `onProgress`. */
function ensureEngine(onProgress: (fraction: number | null, label: string) => void): Promise<void> {
  if (state.engine === "ready" && worker) return Promise.resolve();
  if (loadPromise) {
    // Already loading — keep listening for progress.
    const previous = loadListener;
    const prevProgress = onProgress;
    loadListener = (msg) => {
      previous?.(msg);
      handleLoadProgress(msg, prevProgress);
    };
    return loadPromise;
  }
  state.engine = "loading";
  updateEngineUI();
  const w = getWorker();
  loadPromise = new Promise<void>((resolve, reject) => {
    loadListener = (msg) => {
      handleLoadProgress(msg, onProgress);
      if (msg.type === "ready") {
        state.engine = "ready";
        state.device = msg.device;
        state.modelCached = true;
        if (msg.gpuKey && msg.verdict) saveVerdict(msg.gpuKey, msg.verdict);
        loadListener = null;
        updateEngineUI();
        void updateStorageLine();
        resolve();
      } else if (msg.type === "load-error") {
        state.engine = "error";
        loadListener = null;
        loadPromise = null;
        worker?.terminate();
        worker = null;
        updateEngineUI();
        reject(new Error(msg.message));
      }
    };
  });
  w.postMessage({ type: "load", engine: engineMode(), warmupVoice: state.voice, verdicts: loadVerdicts() } satisfies ToWorker);
  return loadPromise;
}

function loadVerdicts(): Record<string, WebGPUVerdict> {
  try {
    return JSON.parse(store.get("webgpu-check") ?? "{}") as Record<string, WebGPUVerdict>;
  } catch {
    return {};
  }
}

function saveVerdict(gpuKey: string, verdict: WebGPUVerdict) {
  store.set("webgpu-check", JSON.stringify({ ...loadVerdicts(), [gpuKey]: verdict }));
}

let lastLoadPct = -1;
function handleLoadProgress(msg: FromWorker, onProgress: (fraction: number | null, label: string) => void) {
  if (msg.type === "load-progress") {
    if (msg.total > 0) {
      const fraction = Math.min(1, msg.loaded / msg.total);
      const mb = (n: number) => (n / (1024 * 1024)).toFixed(0);
      const label = state.modelCached
        ? `Loading the saved voice model… ${Math.round(fraction * 100)}%`
        : `Downloading the voice model… ${mb(msg.loaded)} of ${mb(msg.total)} MB`;
      onProgress(fraction, label);
      const pct = Math.floor(fraction * 4) * 25;
      if (pct !== lastLoadPct) {
        lastLoadPct = pct;
        announce(`Voice model ${pct}% loaded`);
      }
    } else {
      onProgress(null, "Preparing the voice model…");
    }
  } else if (msg.type === "load-stage") {
    onProgress(null, msg.stage);
    announce(msg.stage);
  }
}

function synth(text: string, voice: VoiceId, speed: number): Promise<{ samples: Float32Array; sampleRate: number }> {
  const id = ++synthId;
  const w = getWorker();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    w.postMessage({ type: "synth", id, text, voice, speed } satisfies ToWorker);
  });
}

function updateEngineUI() {
  const pill = el.enginePill;
  const deviceName = state.device === "webgpu" ? "WebGPU (graphics chip)" : "WebAssembly (processor)";
  let pillText = "Voice engine not loaded";
  let pillState = "idle";
  if (state.engine === "loading") {
    pillText = "Loading voice engine…";
    pillState = "loading";
  } else if (state.engine === "ready") {
    pillText = `Ready on ${state.device === "webgpu" ? "WebGPU" : "WebAssembly"}`;
    pillState = "ready";
  } else if (state.engine === "error") {
    pillText = "Voice engine problem";
    pillState = "error";
  }
  pill.dataset.state = state.busy ? "busy" : pillState;
  el.enginePillText.textContent = state.busy ? "Recording…" : pillText;

  if (state.engine === "ready") {
    el.modelStatusText.textContent = `Voice model ready, running on ${deviceName}. It’s saved in this browser for next time.`;
    show(el.loadModel, false);
  } else if (state.engine === "loading") {
    el.modelStatusText.textContent = state.modelCached
      ? "Loading the voice model saved in this browser…"
      : `Downloading the voice model (about ${APPROX_MODEL_MB} MB). This only happens the first time.`;
    show(el.loadModel, false);
  } else {
    el.modelStatusText.textContent = state.modelCached
      ? "The voice model is saved in this browser, so it won’t need downloading again."
      : `The voice model (about ${APPROX_MODEL_MB} MB) downloads the first time you use it, then it’s saved in this browser. If you clear your browser data it will download again.`;
    el.loadModel.textContent = state.modelCached ? "Load voice model" : "Download voice model";
    show(el.loadModel, !state.busy);
  }
  el.modelStatus.dataset.state = state.engine;
}

async function checkModelCached(): Promise<boolean> {
  try {
    if (!("caches" in window)) return false;
    const cache = await caches.open("transformers-cache");
    return !!(await cache.match(MODEL_FILE_URL));
  } catch {
    return false;
  }
}

async function updateStorageLine() {
  try {
    const est = await navigator.storage?.estimate?.();
    if (est?.usage != null && est.quota) {
      el.storageLine.textContent = `This site is using ${formatBytes(est.usage)} of browser storage.`;
      return;
    }
  } catch {
    /* ignore */
  }
  el.storageLine.textContent = "";
}

// ---------------------------------------------------------------------------
// Progress UI
// ---------------------------------------------------------------------------
type Stage = "load" | "speech" | "export";
const STAGE_ORDER: Stage[] = ["load", "speech", "export"];

function setStage(stage: Stage | null) {
  const idx = stage ? STAGE_ORDER.indexOf(stage) : -1;
  el.progress.querySelectorAll<HTMLLIElement>(".stages li").forEach((li, i) => {
    li.dataset.status = i < idx ? "done" : i === idx ? "active" : "todo";
    if (i === idx) li.setAttribute("aria-current", "step");
    else li.removeAttribute("aria-current");
  });
}

function setProgress(fraction: number | null, label: string) {
  el.progressLabel.textContent = label;
  if (fraction == null) {
    el.bar.dataset.indeterminate = "true";
    el.bar.removeAttribute("aria-valuenow");
    el.bar.setAttribute("aria-valuetext", label);
    el.barFill.style.removeProperty("--fill");
  } else {
    const pct = Math.round(fraction * 100);
    delete el.bar.dataset.indeterminate;
    el.bar.setAttribute("aria-valuenow", String(pct));
    el.bar.setAttribute("aria-valuetext", label);
    el.barFill.style.setProperty("--fill", `${fraction}`);
  }
}

function setBusy(busy: boolean, what: "generate" | "load" | "preview" = "generate") {
  state.busy = busy;
  el.generate.disabled = busy;
  el.generate.setAttribute("aria-busy", busy ? "true" : "false");
  el.generateLabel.textContent = busy && what === "generate" ? "Generating…" : "Generate narration";
  el.voiceList.querySelectorAll<HTMLButtonElement>(".voice-preview").forEach((b) => (b.disabled = busy));
  el.compatMode.disabled = busy;
  el.clearCache.disabled = busy;
  show(el.cancel, busy && what === "generate");
  updateEngineUI();
}

// ---------------------------------------------------------------------------
// Voices
// ---------------------------------------------------------------------------
const previewPlayer = new Audio();
const previewCache = new Map<string, string>();
let previewingVoice: VoiceId | null = null;

function renderVoices() {
  el.voiceList.innerHTML = "";
  for (const v of VOICES) {
    const tile = document.createElement("div");
    tile.className = "voice";
    tile.dataset.voice = v.id;
    tile.innerHTML = `
      <input type="radio" name="voice" id="voice-${v.id}" value="${v.id}" />
      <label for="voice-${v.id}">
        <span class="voice-initial" aria-hidden="true">${v.name[0]}</span>
        <span class="voice-text">
          <span class="voice-name">${v.name}</span>
          <span class="voice-desc">${v.gender}, British English. ${v.description}</span>
        </span>
      </label>
      <button type="button" class="voice-preview" aria-label="Preview ${v.name}" data-voice="${v.id}">
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>
      </button>`;
    const radio = tile.querySelector("input")!;
    radio.checked = v.id === state.voice;
    radio.addEventListener("change", () => {
      if (radio.checked) {
        state.voice = v.id;
        store.set("voice", v.id);
        markStale();
      }
    });
    tile.querySelector<HTMLButtonElement>(".voice-preview")!.addEventListener("click", () => void previewVoice(v.id));
    el.voiceList.appendChild(tile);
  }
}

async function previewVoice(voice: VoiceId) {
  if (state.busy) return;
  const info = voiceById(voice)!;
  // Previewing a voice also selects it.
  const radio = document.getElementById(`voice-${voice}`) as HTMLInputElement;
  if (!radio.checked) {
    radio.checked = true;
    radio.dispatchEvent(new Event("change"));
  }
  if (previewingVoice === voice && !previewPlayer.paused) {
    previewPlayer.pause();
    return;
  }
  const key = `${voice}@${state.speed}`;
  const button = el.voiceList.querySelector<HTMLButtonElement>(`.voice-preview[data-voice="${voice}"]`)!;
  setError(null);
  try {
    let url = previewCache.get(key);
    if (!url) {
      setBusy(true, "preview");
      button.dataset.loading = "true";
      announce(`Preparing a preview of ${info.name}`);
      if (state.engine !== "ready") {
        show(el.progress, true);
        setStage("load");
        await ensureEngine(setProgress);
        show(el.progress, false);
      }
      const { samples, sampleRate } = await synth(
        `Hello, I'm ${info.name}. This is how your narration will sound with my voice.`,
        voice,
        state.speed,
      );
      limit(samples);
      url = URL.createObjectURL(encodeWav(toInt16(samples), sampleRate));
      previewCache.set(key, url);
    }
    previewingVoice = voice;
    previewPlayer.src = url;
    await previewPlayer.play();
    announce(`Playing a preview of ${info.name}`);
  } catch (err) {
    show(el.progress, false);
    setError(err instanceof Error ? err.message : String(err));
  } finally {
    delete button.dataset.loading;
    if (state.busy) setBusy(false);
  }
}

// ---------------------------------------------------------------------------
// Script editor
// ---------------------------------------------------------------------------
let parsed: ParsedScript = parseScript("");

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function updateEditor() {
  const text = el.script.value;
  const len = text.length;
  el.charCount.textContent = `${len.toLocaleString("en-GB")} / ${MAX_SCRIPT_CHARS.toLocaleString("en-GB")} characters`;
  el.charCount.dataset.state = len > MAX_SCRIPT_CHARS ? "over" : len > MAX_SCRIPT_CHARS * 0.9 ? "near" : "ok";
  parsed = parseScript(text);
  renderCueCheck();
  if (!el.validation.hidden) validate(false);
}

function renderCueCheck() {
  const { cues, warnings } = parsed;
  if (!cues.length && !warnings.length) {
    el.cueCheck.innerHTML = "";
    show(el.cueCheck, false);
    return;
  }
  show(el.cueCheck, true);
  const counts = new Map<string, { label: string; count: number; approximate: boolean; title: string }>();
  let pauseTotal = 0;
  for (const c of cues) {
    if (c.kind === "pause") {
      pauseTotal += c.seconds ?? 0;
      const e = counts.get("pause") ?? { label: "Pause", count: 0, approximate: false, title: "Silence" };
      e.count++;
      counts.set("pause", e);
    } else if (c.style) {
      const s = STYLES[c.style];
      const e = counts.get(c.style) ?? { label: s.label, count: 0, approximate: s.approximate, title: s.effect };
      e.count++;
      counts.set(c.style, e);
    }
  }
  const chips = [...counts.values()]
    .map(
      (c) =>
        `<li class="chip${c.approximate ? " chip-approx" : ""}" title="${escapeHtml(c.title)}">${escapeHtml(c.label)}${c.count > 1 ? ` <span class="chip-count">×${c.count}</span>` : ""}${c.approximate ? ' <span class="chip-tag">approximate</span>' : ""}</li>`,
    )
    .join("");
  const warn = warnings
    .slice(0, 6)
    .map((w) => `<li><span class="warn-line">Line ${w.line}</span> ${escapeHtml(w.message)}</li>`)
    .join("");
  const more = warnings.length > 6 ? `<li>…and ${warnings.length - 6} more.</li>` : "";
  el.cueCheck.innerHTML = `
    ${cues.length ? `<p class="cue-check-title">Cues found${pauseTotal ? `, with ${formatSeconds(pauseTotal)} of pauses` : ""}</p><ul class="chips">${chips}</ul>` : ""}
    ${warnings.length ? `<p class="cue-check-title cue-check-warn">${warnings.length === 1 ? "1 thing to check" : `${warnings.length} things to check`}</p><ul class="warnings">${warn}${more}</ul>` : ""}`;
}

function validate(focus: boolean): boolean {
  const text = el.script.value;
  let message: string | null = null;
  if (!text.trim()) message = "Your script is empty. Type or paste some narration first, or use the example.";
  else if (text.length > MAX_SCRIPT_CHARS)
    message = `Your script is ${(text.length - MAX_SCRIPT_CHARS).toLocaleString("en-GB")} characters over the ${MAX_SCRIPT_CHARS.toLocaleString("en-GB")} limit. Split it into two parts and generate each one separately.`;
  else if (parsed.spokenChars === 0) message = "There’s nothing to say yet: your script only contains cues. Add some words outside the brackets.";
  setValidation(message);
  if (message && focus) el.script.focus();
  return !message;
}

function signature(): string {
  return JSON.stringify([el.script.value, state.voice, state.speed]);
}

function markStale() {
  if (state.take) show(el.stale, state.take.signature !== signature());
}

let saveTimer = 0;
el.script.addEventListener("input", () => {
  updateEditor();
  markStale();
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => store.set("script", el.script.value), 400);
});

el.useExample.addEventListener("click", () => {
  if (el.script.value.trim() && el.script.value !== EXAMPLE_SCRIPT) {
    // Keep the student's work: put it after the example is NOT what they want; replace but allow undo via the browser.
    el.script.select();
    document.execCommand?.("insertText", false, EXAMPLE_SCRIPT);
    if (el.script.value !== EXAMPLE_SCRIPT) el.script.value = EXAMPLE_SCRIPT;
  } else {
    el.script.value = EXAMPLE_SCRIPT;
  }
  el.script.dispatchEvent(new Event("input"));
  el.script.focus();
  announce("Example script added. Press Control Z to undo.");
});

el.clearScript.addEventListener("click", () => {
  el.script.select();
  document.execCommand?.("delete");
  if (el.script.value) el.script.value = "";
  el.script.dispatchEvent(new Event("input"));
  el.script.focus();
  announce("Script cleared. Press Control Z to undo.");
});

function updateFilenamePreview() {
  el.filenamePreview.textContent = `${slugify(el.projectName.value)}.wav`;
}
el.projectName.addEventListener("input", () => {
  updateFilenamePreview();
  store.set("project", el.projectName.value);
  updateDownloadNames();
});

// Speed
function renderSpeed() {
  el.speed.value = String(state.speed);
  el.speedValue.textContent = `${state.speed.toFixed(2)}×`;
  el.speed.setAttribute("aria-valuetext", `${state.speed.toFixed(2)} times normal speed`);
}
el.speed.addEventListener("input", () => {
  state.speed = clampSpeed(parseFloat(el.speed.value));
  store.set("speed", String(state.speed));
  renderSpeed();
  markStale();
});
el.speedReset.addEventListener("click", () => {
  state.speed = 1;
  store.set("speed", "1");
  renderSpeed();
  markStale();
});

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------
class Cancelled extends Error {}

async function generate() {
  if (state.busy) return;
  setError(null);
  updateEditor();
  if (!validate(true)) {
    announce(el.validation.textContent ?? "");
    return;
  }

  const plan = buildPlan(parsed);
  const speechSteps = plan.filter((s) => s.type === "speech").length;
  const voice = state.voice;
  const baseSpeed = state.speed;
  const sig = signature();

  state.cancelRequested = false;
  setBusy(true, "generate");
  show(el.progress, true);
  try {
    // 1. Model
    setStage("load");
    if (state.engine !== "ready") {
      setProgress(null, "Starting the voice engine…");
      announce("Loading the voice model");
      await ensureEngine(setProgress);
    }
    if (state.cancelRequested) throw new Cancelled();

    // 2. Speech
    setStage("speech");
    announce(`Generating speech in ${speechSteps} part${speechSteps === 1 ? "" : "s"}`);
    const parts: Float32Array[] = [];
    let done = 0;
    let sr = MODEL_SAMPLE_RATE;
    setProgress(0, `Generating speech: part 1 of ${speechSteps}${done === 0 ? " (the first part also fetches the voice)" : ""}`);
    for (const step of plan) {
      if (state.cancelRequested) throw new Cancelled();
      if (step.type === "silence") {
        parts.push(silence(step.seconds, sr));
        continue;
      }
      const style = STYLES[step.style];
      const speed = Math.min(SPEED_HARD_MAX, Math.max(SPEED_HARD_MIN, baseSpeed * style.speed));
      const out = await synth(step.text, voice, speed);
      sr = out.sampleRate;
      const trimmed = trimSilence(out.samples, sr);
      applyGain(trimmed, style.gain);
      applyFades(trimmed, sr);
      parts.push(trimmed);
      meter.pulse(envelope(trimmed, 64), trimmed.length / sr);
      done++;
      const label =
        done < speechSteps ? `Generating speech: part ${done + 1} of ${speechSteps}` : `Generated all ${speechSteps} part${speechSteps === 1 ? "" : "s"}`;
      setProgress(done / speechSteps, label);
      if (done === Math.ceil(speechSteps / 2) && speechSteps > 3) announce("Halfway through generating speech");
    }
    meter.generating(false);

    // 3. Export
    setStage("export");
    setProgress(null, "Joining the parts and balancing the volume…");
    announce("Preparing your audio files");
    await nextFrame();
    // Pauses are trimmed at the very start/end only if they weren't requested; add a short lead-in/out.
    const joined = concat([silence(0.15, sr), ...parts, silence(0.25, sr)]);
    limit(joined);
    const duration = joined.length / sr;
    setProgress(null, "Converting to 44.1 kHz for Audacity and Canva…");
    const resampled = await resample(joined, sr, EXPORT_SAMPLE_RATE);
    const pcm = toInt16(resampled);
    setProgress(0.1, "Making the WAV file…");
    const wav = encodeWav(pcm, EXPORT_SAMPLE_RATE);

    // Replace any previous take.
    if (state.take) {
      URL.revokeObjectURL(state.take.wavUrl);
      if (state.take.mp3Url) URL.revokeObjectURL(state.take.mp3Url);
    }
    const wavUrl = URL.createObjectURL(wav);
    state.take = { signature: sig, wavUrl, mp3Url: null, duration };
    el.player.src = wavUrl;
    waveform.set(envelope(joined, 800));
    el.downloadWav.href = wavUrl;
    el.downloadWav.dataset.size = formatBytes(wav.size);
    el.downloadMp3.removeAttribute("href");
    el.downloadMp3.setAttribute("aria-disabled", "true");
    el.downloadMp3.textContent = "Preparing MP3…";
    updateDownloadNames();
    const voiceName = voiceById(voice)!.name;
    el.takeMeta.textContent = `${formatDuration(duration)} long, voice: ${voiceName}, speed ${baseSpeed.toFixed(2)}×`;
    show(el.take, true);
    show(el.stale, false);

    setProgress(0.15, "Encoding MP3 on this device…");
    const mp3 = await encodeMp3(pcm, (f) => setProgress(0.15 + f * 0.85, `Encoding MP3 on this device… ${Math.round(f * 100)}%`));
    const mp3Url = URL.createObjectURL(mp3);
    state.take.mp3Url = mp3Url;
    el.downloadMp3.href = mp3Url;
    el.downloadMp3.dataset.size = formatBytes(mp3.size);
    el.downloadMp3.removeAttribute("aria-disabled");
    updateDownloadNames();

    setProgress(1, "Done. Press play to listen, then download.");
    setStage(null);
    el.progress.querySelectorAll<HTMLLIElement>(".stages li").forEach((li) => (li.dataset.status = "done"));
    announce(`Your narration is ready. It is ${formatDuration(duration)} long. Use the player to listen, then download WAV or MP3.`);
    el.take.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "nearest" });
  } catch (err) {
    meter.generating(false);
    if (err instanceof Cancelled) {
      setProgress(null, "Stopped. Nothing was changed.");
      announce("Generation stopped");
    } else {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      setProgress(null, "Something went wrong — see the message below.");
      announce(`Problem: ${message}`);
    }
  } finally {
    setBusy(false);
  }
}

function nextFrame() {
  return new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));
}

function encodeMp3(pcm: Int16Array, onProgress: (fraction: number) => void): Promise<Blob> {
  return new Promise((resolve, reject) => {
    let w: Worker;
    try {
      w = new Worker(new URL("./mp3.worker.ts", import.meta.url), { type: "module" });
    } catch (err) {
      reject(new Error("MP3 export isn’t available in this browser. The WAV download still works."));
      return;
    }
    w.onmessage = (ev: MessageEvent<FromMp3Worker>) => {
      const msg = ev.data;
      if (msg.type === "progress") onProgress(msg.fraction);
      else if (msg.type === "done") {
        w.terminate();
        resolve(new Blob([msg.data as Uint8Array<ArrayBuffer>], { type: "audio/mpeg" }));
      } else {
        w.terminate();
        reject(new Error(`MP3 export failed (${msg.message}). The WAV download still works.`));
      }
    };
    w.onerror = () => {
      w.terminate();
      reject(new Error("MP3 export failed. The WAV download still works."));
    };
    const copy = pcm.slice();
    w.postMessage({ type: "encode", samples: copy, sampleRate: EXPORT_SAMPLE_RATE, kbps: MP3_KBPS }, [copy.buffer]);
  });
}

function updateDownloadNames() {
  const base = slugify(el.projectName.value);
  el.downloadWav.download = `${base}.wav`;
  el.downloadMp3.download = `${base}.mp3`;
  el.downloadWav.textContent = `Download WAV${el.downloadWav.dataset.size ? ` (${el.downloadWav.dataset.size})` : ""}`;
  if (el.downloadMp3.getAttribute("aria-disabled") !== "true") {
    el.downloadMp3.textContent = `Download MP3${el.downloadMp3.dataset.size ? ` (${el.downloadMp3.dataset.size})` : ""}`;
  }
  el.downloadWav.setAttribute("aria-label", `Download WAV file, ${base}.wav`);
}

el.downloadMp3.addEventListener("click", (e) => {
  if (el.downloadMp3.getAttribute("aria-disabled") === "true") e.preventDefault();
});

el.generate.addEventListener("click", () => void generate());
el.script.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    void generate();
  }
});
el.cancel.addEventListener("click", () => {
  state.cancelRequested = true;
  setProgress(null, "Stopping after the current part…");
  announce("Stopping");
});

el.loadModel.addEventListener("click", async () => {
  if (state.busy) return;
  setError(null);
  setBusy(true, "load");
  show(el.progress, true);
  setStage("load");
  try {
    await ensureEngine(setProgress);
    setProgress(1, "Voice model ready.");
    announce("Voice model ready");
  } catch (err) {
    setError(err instanceof Error ? err.message : String(err));
    setProgress(null, "The voice model didn’t load.");
  } finally {
    setBusy(false);
  }
});

// Engine settings
el.compatMode.checked = store.get("compat") === "1";
el.compatMode.addEventListener("change", () => {
  store.set("compat", el.compatMode.checked ? "1" : "0");
  previewCache.clear();
  resetEngine();
  setNotice(null);
  announce(el.compatMode.checked ? "Compatibility mode on" : "Compatibility mode off");
});

let clearArmed = false;
el.clearCache.addEventListener("click", async () => {
  if (!clearArmed) {
    clearArmed = true;
    el.clearCache.textContent = "Select again to remove it";
    setTimeout(() => {
      clearArmed = false;
      el.clearCache.textContent = "Remove saved voice model";
    }, 5000);
    return;
  }
  clearArmed = false;
  resetEngine();
  try {
    for (const name of CACHE_NAMES) await caches.delete(name);
    store.set("webgpu-check", "{}");
    state.modelCached = false;
    el.clearCache.textContent = "Saved voice model removed";
    announce("Saved voice model removed. It will download again next time.");
  } catch {
    el.clearCache.textContent = "Couldn’t remove it. Use your browser’s settings instead.";
  }
  updateEngineUI();
  void updateStorageLine();
});

// ---------------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------------
function compatibilityCheck(): string | null {
  if (typeof WebAssembly !== "object") return "This browser can’t run WebAssembly, which Voice Studio needs. Please use an up-to-date Chrome, Edge, Firefox or Safari.";
  if (typeof Worker === "undefined") return "This browser doesn’t support Web Workers, which Voice Studio needs. Please update your browser.";
  if (!window.isSecureContext) return "Voice Studio must be opened over https:// (or localhost) so the browser can save the voice model.";
  if (!("caches" in window)) return "This browser can’t save the voice model, so it will download it each time you open Voice Studio.";
  return null;
}

async function init() {
  renderVoices();
  renderSpeed();
  const savedScript = store.get("script");
  el.script.value = savedScript ?? EXAMPLE_SCRIPT;
  el.projectName.value = store.get("project") ?? "";
  updateFilenamePreview();
  updateEditor();
  // Open the cue guide by default on larger screens.
  if (window.matchMedia("(min-width: 900px)").matches && store.get("guide-closed") !== "1") el.cueGuide.open = true;
  el.cueGuide.addEventListener("toggle", () => store.set("guide-closed", el.cueGuide.open ? "0" : "1"));

  const problem = compatibilityCheck();
  if (problem) setError(problem);

  state.modelCached = await checkModelCached();
  updateEngineUI();
  void updateStorageLine();

  // If the model is already saved on this device, warm it up quietly. No download happens.
  if (state.modelCached && !problem) {
    ensureEngine(() => undefined).catch((err: Error) => {
      setError(err.message);
    });
  }
}

void init();
