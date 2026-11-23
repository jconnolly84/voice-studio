/**
 * Central configuration for Voice Studio.
 *
 * MODEL CHOICE — see README "Model" section.
 * The brief named `onnx-community/Kokoro-82M-ONNX`. That repository is the
 * original (v0.19) ONNX export and is marked on Hugging Face as superseded by
 * `onnx-community/Kokoro-82M-v1.0-ONNX`. The current kokoro-js library
 * (1.1 and later) always downloads its voice files from the v1.0 repository,
 * so pairing it with the v0.19 weights would mix incompatible voice styles.
 * We therefore use the v1.0 export, which has the same four British voices and
 * the same ~92 MB Q8 (`model_quantized.onnx`) file.
 */
export const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
export const MODEL_DTYPE = "q8" as const;
/**
 * The model files are served from this site (public/models/, filled by
 * scripts/fetch-model.mjs at build time), not from huggingface.co, which some
 * school networks block. config.ts is bundled into files in assets/ (and lives
 * in src/ during development), so "../models/" is the site's models folder.
 */
export const MODELS_BASE_URL = new URL("../models/", import.meta.url).href;
export const MODEL_FILE_URL = `${MODELS_BASE_URL}${MODEL_ID}/onnx/model_quantized.onnx`;
export const APPROX_MODEL_MB = 92;

/** Kokoro generates 24 kHz mono audio. */
export const MODEL_SAMPLE_RATE = 24000;
/** Exported files use 44.1 kHz, which Audacity, Canva and every media player accept. */
export const EXPORT_SAMPLE_RATE = 44100;
export const MP3_KBPS = 128;

export const MAX_SCRIPT_CHARS = 5000;

/** Overall speaking-speed slider (Kokoro's `speed` parameter). */
export const SPEED_MIN = 0.7;
export const SPEED_MAX = 1.3;
/** Final speed after cue adjustments is kept inside this range. */
export const SPEED_HARD_MIN = 0.5;
export const SPEED_HARD_MAX = 1.6;

/** Cache names used by the libraries (for "saved on this device" checks and clearing). */
export const CACHE_NAMES = ["transformers-cache", "kokoro-voices"];

export type VoiceId =
  | "bf_emma"
  | "bf_isabella"
  | "bm_george"
  | "bm_lewis"
  | "bf_alice"
  | "bf_lily"
  | "bm_daniel"
  | "bm_fable"
  | "af_heart"
  | "af_bella";

/** "main" = the four recommended British voices; "more" = extra British voices; "american" = clearly labelled US voices. */
export type VoiceGroup = "main" | "more" | "american";

export interface VoiceInfo {
  id: VoiceId;
  name: string;
  description: string;
  gender: "Female" | "Male";
  accent: "British English" | "American English";
  group: VoiceGroup;
  /** Kokoro's own overall quality grade for the voice (from the model card). */
  grade: string;
}

export const VOICES: VoiceInfo[] = [
  { id: "bf_emma", name: "Emma", gender: "Female", accent: "British English", group: "main", grade: "B-", description: "Trained on the most audio, so usually the clearest. The default voice." },
  { id: "bf_isabella", name: "Isabella", gender: "Female", accent: "British English", group: "main", grade: "C", description: "A second female voice with a different tone." },
  { id: "bm_george", name: "George", gender: "Male", accent: "British English", group: "main", grade: "C", description: "Often the clearer of the two male voices." },
  { id: "bm_lewis", name: "Lewis", gender: "Male", accent: "British English", group: "main", grade: "D+", description: "A second male voice with a different tone." },
  { id: "bm_fable", name: "Fable", gender: "Male", accent: "British English", group: "more", grade: "C", description: "Trained on less audio, so it may sound less natural." },
  { id: "bm_daniel", name: "Daniel", gender: "Male", accent: "British English", group: "more", grade: "D", description: "Trained on less audio, so it may sound less natural." },
  { id: "bf_alice", name: "Alice", gender: "Female", accent: "British English", group: "more", grade: "D", description: "Trained on less audio, so it may sound less natural." },
  { id: "bf_lily", name: "Lily", gender: "Female", accent: "British English", group: "more", grade: "D", description: "Trained on less audio, so it may sound less natural." },
  { id: "af_heart", name: "Heart", gender: "Female", accent: "American English", group: "american", grade: "A", description: "Kokoro’s highest-rated voice, with American pronunciation." },
  { id: "af_bella", name: "Bella", gender: "Female", accent: "American English", group: "american", grade: "A-", description: "A clear voice with American pronunciation." },
];

export const BRITISH_VOICES = VOICES.filter((v) => v.accent === "British English");

export const DEFAULT_VOICE: VoiceId = "bf_emma";

export function voiceById(id: string): VoiceInfo | undefined {
  return VOICES.find((v) => v.id === id);
}

/** A blend of two British voices. `weight` is the share of voice A (0–1). */
export interface VoiceMix {
  a: VoiceId;
  b: VoiceId;
  weight: number;
}

export const DEFAULT_MIX: VoiceMix = { a: "bm_george", b: "bm_lewis", weight: 0.6 };

export function mixLabel(mix: VoiceMix): string {
  const a = voiceById(mix.a)?.name ?? mix.a;
  const b = voiceById(mix.b)?.name ?? mix.b;
  const pa = Math.round(mix.weight * 100);
  return `${pa}% ${a} + ${100 - pa}% ${b}`;
}

export function voiceFileUrl(id: string): string {
  return `${MODELS_BASE_URL}${MODEL_ID}/voices/${id}.bin`;
}
