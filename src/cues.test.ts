import { describe, expect, it } from "vitest";
import { applyPronunciations, withPronunciations, buildPlan, chunkCost, chunkText, interpretCue, parseScript, splitSentences, CHUNK_BUDGET, EXAMPLE_SCRIPT } from "./cues";

describe("interpretCue", () => {
  it("recognises pause variants", () => {
    expect(interpretCue("pause")).toMatchObject({ kind: "pause", seconds: 0.8 });
    expect(interpretCue("pause 1 second")).toMatchObject({ kind: "pause", seconds: 1 });
    expect(interpretCue("Pause 2.5 seconds")).toMatchObject({ kind: "pause", seconds: 2.5 });
    expect(interpretCue(" pause for 3 secs. ")).toMatchObject({ kind: "pause", seconds: 3 });
    expect(interpretCue("pause 500ms")).toMatchObject({ kind: "pause", seconds: 0.5 });
    expect(interpretCue("pause 60 seconds")).toMatchObject({ kind: "pause", seconds: 10, clamped: true });
  });
  it("recognises style cues", () => {
    expect(interpretCue("very slowly")).toEqual({ kind: "style", style: "very-slow" });
    expect(interpretCue("Whispers")).toEqual({ kind: "style", style: "whisper" });
    expect(interpretCue("shouts in an angry voice")).toEqual({ kind: "style", style: "angry-shout" });
    expect(interpretCue("excited!")).toEqual({ kind: "style", style: "excited" });
  });
  it("rejects unknown cues", () => {
    expect(interpretCue("laughs")).toEqual({ kind: "unknown" });
    expect(interpretCue("music plays")).toEqual({ kind: "unknown" });
  });
});

describe("parseScript", () => {
  it("never leaves bracketed text in the spoken output", () => {
    const p = parseScript("[angry] Hello [laughs] there [pause 2 seconds] friend. [sad]");
    const spoken = p.items.filter((i) => i.type === "speech").map((i) => (i as { text: string }).text).join(" ");
    expect(spoken).not.toMatch(/[[\]]/);
    expect(spoken).not.toMatch(/laughs|pause|angry|sad/);
    expect(p.warnings).toHaveLength(1);
    expect(p.warnings[0].message).toContain("laughs");
  });
  it("applies a style until the next style cue; pauses don't reset it", () => {
    const p = parseScript("One. [slowly] Two. [pause] Three. [quickly] Four.");
    const speech = p.items.filter((i) => i.type === "speech") as { text: string; style: string }[];
    expect(speech.map((s) => s.style)).toEqual(["normal", "slow", "slow", "quick"]);
    expect(p.items.some((i) => i.type === "pause")).toBe(true);
  });
  it("handles cues at start/end and leftover punctuation", () => {
    const p = parseScript("[pause] [whisper], hello.[pause 1 second].");
    expect(p.items[0]).toEqual({ type: "pause", seconds: 0.8 });
    expect(p.items[1]).toMatchObject({ type: "speech", text: "hello.", style: "whisper" });
    expect(p.items[2]).toEqual({ type: "pause", seconds: 1 });
    expect(p.items).toHaveLength(3);
  });
  it("handles blank lines and unclosed brackets", () => {
    const p = parseScript("\n\nFirst para.\n\n\nSecond [oops para.\nThird line");
    expect(p.items.map((i) => i.type)).toEqual(["speech", "paragraph", "speech", "line", "speech"]);
    expect(p.warnings[0].line).toBe(6);
  });
  it("parses the example script without warnings", () => {
    const p = parseScript(EXAMPLE_SCRIPT);
    expect(p.warnings).toEqual([]);
    expect(p.cues.length).toBeGreaterThan(5);
  });
});

describe("chunking", () => {
  it("keeps abbreviations together", () => {
    expect(splitSentences("Mr. Smith arrived. He sat down.")).toEqual(["Mr. Smith arrived.", "He sat down."]);
    expect(splitSentences("It costs 2.5 pounds. Cheap!")).toEqual(["It costs 2.5 pounds.", "Cheap!"]);
  });
  it("never exceeds the budget and never loses words", () => {
    const long = Array.from({ length: 120 }, (_, i) => `word${i % 10 === 0 ? "," : ""}`).join(" ") + ". Short one. " + "Another ".repeat(80);
    const chunks = chunkText(long);
    for (const c of chunks) expect(chunkCost(c)).toBeLessThanOrEqual(CHUNK_BUDGET);
    expect(chunks.join(" ").split(/\s+/).length).toBe(long.trim().split(/\s+/).length);
  });
  it("builds a plan with pauses and gaps", () => {
    const plan = buildPlan(parseScript("Hi. [pause 2 seconds] Bye.\n\nNew para."));
    expect(plan.map((s) => s.type)).toEqual(["speech", "silence", "speech", "silence", "speech"]);
    expect(plan[1]).toMatchObject({ seconds: 2, reason: "pause" });
    expect(plan[3]).toMatchObject({ reason: "paragraph" });
  });
});

describe("pronunciations", () => {
  it("replaces whole words case-insensitively, longest first", () => {
    const rules = [
      { word: "Siobhan", sayAs: "shi-vawn" },
      { word: "GIF", sayAs: "jif" },
      { word: "New York", sayAs: "Noo York" },
      { word: "", sayAs: "ignored" },
    ];
    expect(applyPronunciations("siobhan made a GIF in New  York, not GIFs.", rules)).toBe("shi-vawn made a jif in Noo York, not GIFs.");
  });
  it("does not match inside other words and strips brackets from respellings", () => {
    expect(applyPronunciations("Cat concatenate", [{ word: "cat", sayAs: "[kat]" }])).toBe("kat concatenate");
  });
  it("only changes speech, never cues", () => {
    const p = withPronunciations(parseScript("[pause] Pause here."), [{ word: "pause", sayAs: "paws" }]);
    expect(p.items[0]).toEqual({ type: "pause", seconds: 0.8 });
    expect(p.items[1]).toMatchObject({ text: "paws here." });
  });
});
