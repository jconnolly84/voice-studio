/**
 * Bracket-cue parser and text chunker.
 *
 * Everything here runs in the browser; nothing is sent anywhere. Kokoro does
 * not understand stage directions, so cues are translated into the only
 * controls we really have: silence, speaking speed and loudness.
 */

export type StyleName =
  | "normal"
  | "slow"
  | "very-slow"
  | "quick"
  | "whisper"
  | "shout"
  | "angry-shout"
  | "angry"
  | "sad"
  | "excited";

export interface DeliveryStyle {
  name: StyleName;
  /** Friendly label shown in the cue summary. */
  label: string;
  /** Multiplied with the student's speed setting. */
  speed: number;
  /** Linear gain applied to the generated audio. */
  gain: number;
  /** True when the cue is only a rough stand-in for the real thing. */
  approximate: boolean;
  /** One-line honest description of what actually happens. */
  effect: string;
}

export const STYLES: Record<StyleName, DeliveryStyle> = {
  normal: { name: "normal", label: "Normal", speed: 1, gain: 1, approximate: false, effect: "Back to your normal speed and volume." },
  slow: { name: "slow", label: "Slowly", speed: 0.82, gain: 1, approximate: false, effect: "Speaks about 18% slower." },
  "very-slow": { name: "very-slow", label: "Very slowly", speed: 0.68, gain: 1, approximate: false, effect: "Speaks about a third slower." },
  quick: { name: "quick", label: "Quickly", speed: 1.18, gain: 1, approximate: false, effect: "Speaks about 18% faster." },
  whisper: { name: "whisper", label: "Whisper", speed: 0.9, gain: 0.42, approximate: true, effect: "Quieter and a little slower. Not a real whisper." },
  shout: { name: "shout", label: "Shout", speed: 1.04, gain: 1.7, approximate: true, effect: "Louder (with clipping protection). Not a real shout." },
  "angry-shout": { name: "angry-shout", label: "Angry shout", speed: 1.1, gain: 1.8, approximate: true, effect: "Louder and a little faster. Not real anger." },
  angry: { name: "angry", label: "Angry", speed: 1.08, gain: 1.3, approximate: true, effect: "A little faster and louder. Not real anger." },
  sad: { name: "sad", label: "Sad", speed: 0.86, gain: 0.78, approximate: true, effect: "Slower and softer. Not real sadness." },
  excited: { name: "excited", label: "Excited", speed: 1.14, gain: 1.18, approximate: true, effect: "Faster and slightly louder. Not real excitement." },
};

/** Recognised style cue words (after normalisation). */
const STYLE_CUES: Record<string, StyleName> = {
  normal: "normal",
  "normal voice": "normal",
  "normally": "normal",
  slowly: "slow",
  slow: "slow",
  "very slowly": "very-slow",
  "very slow": "very-slow",
  quickly: "quick",
  quick: "quick",
  fast: "quick",
  whisper: "whisper",
  whispers: "whisper",
  whispering: "whisper",
  shout: "shout",
  shouts: "shout",
  shouting: "shout",
  "shouts in an angry voice": "angry-shout",
  "shout in an angry voice": "angry-shout",
  "shouts angrily": "angry-shout",
  angry: "angry",
  angrily: "angry",
  sad: "sad",
  sadly: "sad",
  excited: "excited",
  excitedly: "excited",
};

export const DEFAULT_PAUSE_SECONDS = 0.8;
export const MAX_PAUSE_SECONDS = 10;

const PAUSE_RE =
  /^pause(?:\s+for)?(?:\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?)?)?$/;

export type ScriptItem =
  | { type: "speech"; text: string; style: StyleName }
  | { type: "pause"; seconds: number }
  | { type: "paragraph" }
  | { type: "line" };

export interface CueRecord {
  raw: string;
  line: number;
  kind: "pause" | "style";
  style?: StyleName;
  seconds?: number;
}

export interface CueWarning {
  line: number;
  message: string;
}

export interface ParsedScript {
  items: ScriptItem[];
  cues: CueRecord[];
  warnings: CueWarning[];
  /** Characters that will actually be spoken. */
  spokenChars: number;
}

/** Lower-cases, trims and tidies a cue so "[ Pause 2 Seconds. ]" matches. */
export function normaliseCue(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[“”"'‘’]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[\s.,!:;-]+|[\s.,!:;-]+$/g, "")
    .trim();
}

export type CueInterpretation =
  | { kind: "pause"; seconds: number; clamped: boolean }
  | { kind: "style"; style: StyleName }
  | { kind: "unknown" };

export function interpretCue(raw: string): CueInterpretation {
  const cue = normaliseCue(raw);
  const style = STYLE_CUES[cue];
  if (style) return { kind: "style", style };

  // Allow "pause 2,5 seconds" (comma decimal) too.
  const m = PAUSE_RE.exec(cue.replace(/(\d),(\d)/, "$1.$2"));
  if (m) {
    let seconds = DEFAULT_PAUSE_SECONDS;
    if (m[1]) {
      const n = parseFloat(m[1]);
      const unit = m[2] ?? "s";
      seconds = unit.startsWith("m") ? n / 1000 : n;
    }
    let clamped = false;
    if (seconds > MAX_PAUSE_SECONDS) {
      seconds = MAX_PAUSE_SECONDS;
      clamped = true;
    }
    if (seconds < 0.05) {
      seconds = 0.05;
      clamped = true;
    }
    return { kind: "pause", seconds, clamped };
  }
  return { kind: "unknown" };
}

/** Tidies speech text and returns "" if nothing speakable is left. */
function cleanSpeech(text: string): string {
  let t = text.replace(/\s+/g, " ").trim();
  // Leading punctuation left behind by a cue ("[pause], and then" → "and then").
  t = t.replace(/^[,;:.!?)\]}…–—-]+\s*/, "");
  if (!/[\p{L}\p{N}]/u.test(t)) return "";
  return t;
}

/**
 * Parses a script into speech, pause and paragraph items.
 * Style cues apply to everything after them until the next style cue.
 */
export function parseScript(input: string): ParsedScript {
  const items: ScriptItem[] = [];
  const cues: CueRecord[] = [];
  const warnings: CueWarning[] = [];
  let style: StyleName = "normal";
  let buffer = "";
  let line = 1;
  let spokenChars = 0;

  const text = input.replace(/\r\n?/g, "\n");

  const flush = () => {
    const t = cleanSpeech(buffer);
    buffer = "";
    if (t) {
      items.push({ type: "speech", text: t, style });
      spokenChars += t.length;
    }
  };

  const pushBreak = (kind: "paragraph" | "line") => {
    flush();
    const last = items[items.length - 1];
    if (!last) return; // nothing before it — ignore leading blank lines
    if (last.type === "paragraph") return;
    if (last.type === "line") {
      if (kind === "paragraph") items[items.length - 1] = { type: "paragraph" };
      return;
    }
    items.push({ type: kind });
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    if (ch === "\n") {
      // Look ahead: is the next line blank (paragraph break)?
      let j = i + 1;
      let newlines = 1;
      let lines = 1;
      while (j < text.length && /\s/.test(text[j])) {
        if (text[j] === "\n") {
          newlines++;
          lines++;
        }
        j++;
      }
      pushBreak(newlines >= 2 ? "paragraph" : "line");
      line += lines;
      i = j;
      continue;
    }

    if (ch === "[") {
      const close = text.indexOf("]", i + 1);
      const nextOpen = text.indexOf("[", i + 1);
      const nextNl = text.indexOf("\n", i + 1);
      const valid =
        close !== -1 && (nextOpen === -1 || close < nextOpen) && (nextNl === -1 || close < nextNl);
      if (!valid) {
        warnings.push({
          line,
          message: "An opening “[” has no matching “]” on the same line. The bracket was removed and the words after it are spoken normally.",
        });
        i++;
        continue;
      }
      const raw = text.slice(i + 1, close);
      i = close + 1;
      if (!raw.trim()) {
        warnings.push({ line, message: "Empty brackets “[]” were ignored." });
        continue;
      }
      const cue = interpretCue(raw);
      if (cue.kind === "unknown") {
        warnings.push({
          line,
          message: `“[${raw.trim()}]” isn’t a cue Voice Studio knows, so it was skipped (not spoken and not applied).`,
        });
        continue;
      }
      flush();
      if (cue.kind === "pause") {
        cues.push({ raw: raw.trim(), line, kind: "pause", seconds: cue.seconds });
        if (cue.clamped) {
          warnings.push({
            line,
            message: `“[${raw.trim()}]” was adjusted to ${formatSeconds(cue.seconds)} (pauses can be 0.05 to ${MAX_PAUSE_SECONDS} seconds).`,
          });
        }
        // Merge back-to-back pauses.
        const last = items[items.length - 1];
        if (last && last.type === "pause") last.seconds = Math.min(MAX_PAUSE_SECONDS * 3, last.seconds + cue.seconds);
        else items.push({ type: "pause", seconds: cue.seconds });
      } else {
        cues.push({ raw: raw.trim(), line, kind: "style", style: cue.style });
        style = cue.style;
      }
      continue;
    }

    if (ch === "]") {
      warnings.push({ line, message: "A closing “]” without an opening “[” was removed." });
      i++;
      continue;
    }

    buffer += ch;
    i++;
  }
  flush();

  // Trailing line/paragraph markers are meaningless.
  while (items.length && (items[items.length - 1].type === "paragraph" || items[items.length - 1].type === "line")) {
    items.pop();
  }

  return { items, cues, warnings, spokenChars };
}

export function formatSeconds(s: number): string {
  const rounded = Math.round(s * 100) / 100;
  return `${rounded} second${rounded === 1 ? "" : "s"}`;
}

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

/**
 * Kokoro accepts at most 510 phoneme tokens per call and kokoro-js silently
 * truncates anything longer. Phonemes are roughly one token per character,
 * but numbers expand a lot when spoken ("1987" → "nineteen eighty-seven"), so
 * digits are weighted heavily. A budget of 220 keeps us far below the limit.
 */
export const CHUNK_BUDGET = 220;

export function chunkCost(text: string): number {
  let cost = 0;
  for (const c of text) {
    if (c >= "0" && c <= "9") cost += 6;
    else if (c === "%" || c === "£" || c === "$" || c === "€" || c === "&") cost += 8;
    else cost += 1;
  }
  return cost;
}

const ABBREVIATIONS = /\b(?:mr|mrs|ms|dr|prof|st|sr|jr|vs|etc|e\.g|i\.e|no|approx|fig|mt)\.$/i;

/** Splits text into sentences, keeping closing quotes/brackets with their sentence. */
export function splitSentences(text: string): string[] {
  const raw = text.match(/[^.!?…]+(?:[.!?…]+["'”’)\]]*|$)\s*/g) ?? [text];
  const out: string[] = [];
  for (const piece of raw) {
    const p = piece.trim();
    if (!p) continue;
    const prev = out[out.length - 1];
    // Don't split after "Mr." or after a decimal like "2." followed by digits.
    if (prev && (ABBREVIATIONS.test(prev) || (/\d\.$/.test(prev) && /^\d/.test(p)))) {
      out[out.length - 1] = prev + (/\d\.$/.test(prev) && /^\d/.test(p) ? "" : " ") + p;
    } else {
      out.push(p);
    }
  }
  return out;
}

function splitLong(sentence: string, budget: number): string[] {
  if (chunkCost(sentence) <= budget) return [sentence];
  // First try clause boundaries, then fall back to word boundaries.
  const clauses = sentence.split(/(?<=[,;:–—])\s+/);
  const out: string[] = [];
  let cur = "";
  const pushWords = (part: string) => {
    for (const word of part.split(/\s+/)) {
      if (!word) continue;
      const candidate = cur ? `${cur} ${word}` : word;
      if (chunkCost(candidate) > budget && cur) {
        out.push(cur);
        cur = word;
      } else {
        cur = candidate;
      }
    }
  };
  for (const clause of clauses) {
    const candidate = cur ? `${cur} ${clause}` : clause;
    if (chunkCost(candidate) <= budget) {
      cur = candidate;
    } else if (chunkCost(clause) <= budget) {
      if (cur) out.push(cur);
      cur = clause;
    } else {
      pushWords(clause);
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Groups sentences into chunks that fit the model's input budget. */
export function chunkText(text: string, budget = CHUNK_BUDGET): string[] {
  const chunks: string[] = [];
  let cur = "";
  for (const sentence of splitSentences(text)) {
    for (const part of splitLong(sentence, budget)) {
      const candidate = cur ? `${cur} ${part}` : part;
      if (chunkCost(candidate) <= budget) cur = candidate;
      else {
        if (cur) chunks.push(cur);
        cur = part;
      }
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

// ---------------------------------------------------------------------------
// Render plan
// ---------------------------------------------------------------------------

export type PlanStep =
  | { type: "speech"; text: string; style: StyleName }
  | { type: "silence"; seconds: number; reason: "pause" | "gap" | "paragraph" | "line" };

/** Small natural gaps between chunks (Kokoro's own edge silence is trimmed). */
export const GAP_SENTENCE = 0.12;
export const GAP_LINE = 0.3;
export const GAP_PARAGRAPH = 0.6;

export function buildPlan(parsed: ParsedScript, budget = CHUNK_BUDGET): PlanStep[] {
  const steps: PlanStep[] = [];
  const lastIsSpeech = () => steps.length > 0 && steps[steps.length - 1].type === "speech";
  for (const item of parsed.items) {
    if (item.type === "speech") {
      for (const chunk of chunkText(item.text, budget)) {
        if (lastIsSpeech()) steps.push({ type: "silence", seconds: GAP_SENTENCE, reason: "gap" });
        steps.push({ type: "speech", text: chunk, style: item.style });
      }
    } else if (item.type === "pause") {
      steps.push({ type: "silence", seconds: item.seconds, reason: "pause" });
    } else if (steps.length) {
      steps.push({
        type: "silence",
        seconds: item.type === "paragraph" ? GAP_PARAGRAPH : GAP_LINE,
        reason: item.type,
      });
    }
  }
  // Remove leading/trailing non-pause gaps; keep deliberate pauses.
  while (steps.length && steps[0].type === "silence" && steps[0].reason !== "pause") steps.shift();
  while (steps.length && steps[steps.length - 1].type === "silence" && (steps[steps.length - 1] as { reason: string }).reason !== "pause") steps.pop();
  return steps;
}

export const EXAMPLE_SCRIPT = `Welcome to our project on the water cycle. [pause]

Every day, the Sun warms oceans, rivers and lakes. Water slowly rises into the air as invisible vapour. [pause 1 second]

[slowly] High in the sky, the vapour cools and forms clouds.
[normal] When the droplets grow heavy enough, they fall as rain, snow or hail.

[whispers] Listen closely… can you hear the rain on the roof? [pause 1.5 seconds]

[excited] And then the whole journey begins again!
[normal] Thanks for listening.`;

// ---------------------------------------------------------------------------
// Pronunciation fixes
// ---------------------------------------------------------------------------

export interface PronunciationRule {
  /** The word or phrase as written in the script. */
  word: string;
  /** How to spell it so the voice says it correctly. */
  sayAs: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replaces whole words/phrases (case-insensitive) with a respelling, so names
 * like "Siobhan" can be said as "shi-vawn". Longer phrases are matched first.
 * Applied only to spoken text, after cues are removed.
 */
export function applyPronunciations(text: string, rules: PronunciationRule[]): string {
  const usable = rules
    .map((r) => ({ word: r.word.trim(), sayAs: r.sayAs.trim().replace(/[[\]]/g, "") }))
    .filter((r) => r.word && r.sayAs)
    .sort((a, b) => b.word.length - a.word.length);
  if (!usable.length) return text;
  const map = new Map(usable.map((r) => [r.word.toLowerCase(), r.sayAs]));
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${usable.map((r) => escapeRegExp(r.word).replace(/\s+/g, "\\s+")).join("|")})(?![\\p{L}\\p{N}])`,
    "giu",
  );
  return text.replace(pattern, (m) => map.get(m.toLowerCase().replace(/\s+/g, " ")) ?? m);
}

/** Returns a copy of the parsed script with pronunciation fixes applied to the speech. */
export function withPronunciations(parsed: ParsedScript, rules: PronunciationRule[]): ParsedScript {
  if (!rules.some((r) => r.word.trim() && r.sayAs.trim())) return parsed;
  return {
    ...parsed,
    items: parsed.items.map((item) => (item.type === "speech" ? { ...item, text: applyPronunciations(item.text, rules) } : item)),
  };
}
