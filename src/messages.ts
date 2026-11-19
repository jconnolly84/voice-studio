/** Messages exchanged between the page and the workers. */

/** Result of the one-off WebGPU check, remembered per GPU in localStorage. */
export type WebGPUVerdict = "accepted" | "rejected";

export type ToWorker =
  | { type: "load"; engine: "auto" | "wasm"; verdicts: Record<string, WebGPUVerdict> }
  | { type: "synth"; id: number; text: string; voice: VoiceSpec; speed: number };

/** One voice, or a blend of two British voices (`weight` = share of voice A). */
export type VoiceSpec = { kind: "single"; id: string } | { kind: "mix"; a: string; b: string; weight: number };

export type FromWorker =
  | { type: "load-progress"; loaded: number; total: number; file: string }
  | { type: "load-stage"; stage: string }
  | { type: "notice"; message: string }
  | { type: "ready"; device: "webgpu" | "wasm"; gpuKey: string | null; verdict: WebGPUVerdict | null }
  | { type: "load-error"; message: string; detail: string }
  | { type: "synth-result"; id: number; samples: Float32Array; sampleRate: number }
  | { type: "synth-error"; id: number; message: string };

export type ToMp3Worker = { type: "encode"; samples: Int16Array; sampleRate: number; kbps: number };

export type FromMp3Worker =
  | { type: "progress"; fraction: number }
  | { type: "done"; data: Uint8Array }
  | { type: "error"; message: string };
