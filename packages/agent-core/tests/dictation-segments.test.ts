import { describe, expect, test } from "bun:test";
import {
  applyResult,
  beginSpan,
  dictationContext,
  dropRepeat,
  joinDictation,
  noteEdit,
  placeSpoken,
  type DictationSpan,
} from "../../../apps/web/src/utils/dictationSegments";
import { chunksFrom, peakFrom, quietCut } from "../../../apps/web/src/utils/audioCapture";

/** Writes a pass's words, failing the test when it is refused. */
function land(span: DictationSpan, text: string, heardTo: number, segment = span.segment): DictationSpan {
  const r = applyResult(span, { segment, text, heardTo });
  if (!r) throw new Error(`refused: ${text}`);
  expect(r.span.text).toBe(r.text);
  return r.span;
}

describe("dictation segments", () => {
  test("words are added after what was typed, and each pass rewrites only the current segment", () => {
    let span = beginSpan("Check");
    span = land(span, "the sequel", 16_000);
    expect(span.text).toBe("Check the sequel");
    span = land(span, "the sequel query please", 32_000);
    expect(span.text).toBe("Check the sequel query please");
    expect(span.heardTo).toBe(32_000);
    expect(joinDictation("a\n", "b")).toBe("a\nb");
  });

  test("an edit inside the dictated words freezes them as the user left them", () => {
    let span = land(beginSpan("Check"), "the sequel query", 24_000);
    const edited = "Check the SQL query";
    const { span: frozen, froze } = noteEdit(span, edited, () => 20_000);
    expect(froze).toBe(true);
    expect(frozen.frozen).toBe(" the SQL query");
    expect(frozen.text).toBe(edited);
    expect(frozen.segment).toBe(1);
    // The new segment's audio starts at the cut (a pause just before the words last heard).
    expect(frozen.from).toBe(20_000);
    expect(frozen.heardTo).toBe(20_000);

    // Later passes write only after the frozen words.
    span = land(frozen, "and run it", 40_000);
    expect(span.text).toBe("Check the SQL query and run it");
    span = land(span, "and run it now.", 48_000);
    expect(span.text).toBe("Check the SQL query and run it now.");
  });

  test("selecting and replacing, deleting, pasting at the edge: all freeze", () => {
    const base = land(beginSpan(""), "hello wurld", 16_000);
    // Replace a selection inside.
    expect(noteEdit(base, "hello world", () => 0)).toMatchObject({ froze: true, span: { frozen: "hello world" } });
    // Delete everything dictated.
    expect(noteEdit(base, "", () => 0)).toMatchObject({ froze: true, span: { frozen: "", text: "" } });
    // Typed right after it (a full stop): touching, so it freezes too.
    expect(noteEdit(base, "hello wurld.", () => 0)).toMatchObject({ froze: true, span: { frozen: "hello wurld." } });
    // Paste at its start.
    expect(noteEdit(base, "Well hello wurld", () => 0)).toMatchObject({ froze: true, span: { frozen: "Well hello wurld", pre: 0 } });
  });

  test("a pass for the older segment is dropped after an edit", () => {
    let span = land(beginSpan(""), "the sequel", 16_000);
    const inFlight = span.segment;
    span = noteEdit(span, "the SQL", () => 16_000).span;
    // The partial sent before the edit (whole recording so far) comes back: thrown away.
    expect(applyResult(span, { segment: inFlight, text: "the sequel query", heardTo: 24_000 })).toBeNull();
    expect(span.text).toBe("the SQL");
    // So is the final pass for that audio.
    expect(applyResult(span, { segment: inFlight, text: "the sequel query is slow", heardTo: 40_000 })).toBeNull();
    // A pass with no words writes nothing.
    expect(applyResult(span, { segment: span.segment, text: "  ", heardTo: 40_000 })).toBeNull();
  });

  test("the final pass covers only the new segment and leaves the frozen words exactly as edited", () => {
    let span = land(beginSpan("Note:"), "use kubernetes", 20_000);
    span = noteEdit(span, "Note: use Kubernetes,", (at) => at).span;
    expect(span.from).toBe(20_000);
    // The final transcribes chunks from `from` on (here: the last second of three).
    const chunks = [new Float32Array(16_000).fill(0.1), new Float32Array(16_000).fill(0.2), new Float32Array(16_000).fill(0.3)];
    const ends = [16_000, 32_000, 48_000];
    const sent = chunksFrom(chunks, ends, span.from);
    expect(sent.reduce((n, c) => n + c.length, 0)).toBe(28_000);
    expect(sent[0][0]).toBeCloseTo(0.2);
    expect(chunksFrom(chunks, ends, 0)).toBe(chunks);
    span = land(span, "not docker", 48_000);
    expect(span.text).toBe("Note: use Kubernetes, not docker");
    expect(span.text.startsWith("Note: use Kubernetes,")).toBe(true);
  });

  test("text typed before or after the dictated words is left alone", () => {
    let span = land(beginSpan("Hi"), "there", 16_000);
    // Typed before (at the very start): the words move along, nothing freezes.
    let r = noteEdit(span, "Oh, Hi there", () => 0);
    expect(r.froze).toBe(false);
    expect(r.span.pre).toBe(6);
    span = land(r.span, "there friend", 24_000);
    expect(span.text).toBe("Oh, Hi there friend");

    // Something after the words (say a reference added below), then text typed into it.
    span = { ...span, text: `${span.text}\nT-12`, post: 5 };
    r = noteEdit(span, "Oh, Hi there friend\nT-123", () => 0);
    expect(r.froze).toBe(false);
    expect(r.span.post).toBe(6);
    span = land(r.span, "there friend, how are you", 32_000);
    expect(span.text).toBe("Oh, Hi there friend, how are you\nT-123");

    // Deleting a character of the text before (right up to the words) doesn't freeze either.
    r = noteEdit(beginSpan("Hi!"), "Hi", () => 0);
    expect(r.froze).toBe(false);
  });

  test("typed before anything was dictated: the user's text, before the words to come", () => {
    const span = beginSpan("Draft");
    const r = noteEdit(span, "Draft v2", () => 0);
    expect(r.froze).toBe(false);
    expect(r.span.segment).toBe(0);
    expect(placeSpoken(r.span, "hello")).toBe("Draft v2 hello");
  });

  test("the cut never goes before the segment's start or past what was heard", () => {
    let span = land(beginSpan(""), "one", 16_000);
    span = noteEdit(span, "One", () => 99_999).span;
    expect(span.from).toBe(16_000);
    // Typing on (nothing new heard): the cut stays where it was.
    span = noteEdit(span, "One.", () => 0).span;
    expect(span.from).toBe(16_000);
    expect(span.segment).toBe(2);
  });

  test("words heard on both sides of the cut are written once", () => {
    expect(dropRepeat("the SQL query", "query runs slowly")).toBe("runs slowly");
    expect(dropRepeat("the SQL query", "SQL query, runs")).toBe("runs");
    expect(dropRepeat("the SQL query", "Query. Runs")).toBe("Runs");
    expect(dropRepeat("the SQL query", "and then")).toBe("and then");
    expect(dropRepeat("", "query")).toBe("query");
    let span = land(beginSpan(""), "the sequel query", 16_000);
    span = noteEdit(span, "the SQL query", () => 12_000).span;
    expect(land(span, "query is slow", 24_000).text).toBe("the SQL query is slow");
  });

  test("the corrected words go with the next segment as context", () => {
    const span = noteEdit(land(beginSpan("Hi"), "the sequel", 1), "Hi the SQL", () => 0).span;
    expect(dictationContext(span)).toBe("the SQL");
    expect(dictationContext(beginSpan("typed"))).toBe("");
    const long = { ...span, frozen: `${"word ".repeat(100)}end` };
    const ctx = dictationContext(long, 50);
    expect(ctx.length).toBeLessThanOrEqual(50);
    expect(ctx.endsWith("end")).toBe(true);
    expect(ctx.startsWith("word")).toBe(true);
  });
});

describe("dictation audio", () => {
  test("the loudest moment of a segment counts only its own chunks", () => {
    const levels = [0.5, 0.001, 0.002];
    const ends = [100, 200, 300];
    expect(peakFrom(levels, ends, 0)).toBe(0.5);
    expect(peakFrom(levels, ends, 100)).toBe(0.002);
    expect(peakFrom(levels, ends, 300)).toBe(0);
  });

  test("a segment starts at the last pause before the cut, within reach", () => {
    // Speech, a pause ending at 200, speech up to 400.
    const levels = [0.1, 0.001, 0.1, 0.1];
    const ends = [100, 200, 300, 400];
    expect(quietCut(levels, ends, 400, 250)).toBe(200);
    // Too far back: the cut stays.
    expect(quietCut(levels, ends, 400, 150)).toBe(400);
    // Already in a pause.
    expect(quietCut([0.1, 0.001], [100, 200], 200, 300)).toBe(200);
  });
});
