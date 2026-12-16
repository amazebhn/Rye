import { describe, expect, test } from "bun:test";
import { SpeechStream } from "@rye/shared";

/** Feeds chunks, then ends the reply; returns every sentence that came out, in order. */
function speak(chunks: string[]): string[] {
  const s = new SpeechStream();
  const out: string[] = [];
  for (const c of chunks) out.push(...s.push(c).map((x) => x.text));
  out.push(...s.end().map((x) => x.text));
  return out;
}

/** The output must not depend on where the stream is cut. */
function expectChunkingIndependent(text: string) {
  const whole = speak([text]);
  for (let i = 1; i < text.length; i++) expect(speak([text.slice(0, i), text.slice(i)])).toEqual(whole);
  expect(speak([...text])).toEqual(whole);
  return whole;
}

describe("SpeechStream: starting at the first clause", () => {
  test("four words up to a comma go out on their own; three wait for more", () => {
    expect(speak(["The orders look fine, nothing stuck. Done."])).toEqual(["The orders look fine,", "nothing stuck.", "Done."]);
    expect(speak(["Orders look fine, nothing stuck. Done."])).toEqual(["Orders look fine, nothing stuck.", "Done."]);
  });

  test("a long first sentence starts at its first clause", () => {
    const s = new SpeechStream();
    expect(s.push("Last week's return rate was 4.2 percent, up from")).toEqual([
      { text: "Last week's return rate was 4.2 percent,", step: 1 },
    ]);
    // After that, whole sentences only.
    expect(s.push(" 3.1 percent the week before, mostly from")).toEqual([]);
    expect(s.push(" one store. Done.")).toEqual([{ text: "up from 3.1 percent the week before, mostly from one store.", step: 1 }]);
  });

  test("a short opening clause and commas inside numbers wait for more", () => {
    expect(speak(["Sure, the total was 1,000 orders today. Fine."])).toEqual(["Sure, the total was 1,000 orders today.", "Fine."]);
    expect(speak(["Yes. After that, the next batch of orders went out on time, mostly."])).toEqual([
      "Yes.",
      "After that, the next batch of orders went out on time, mostly.",
    ]);
  });

  test("each step after a tool call gets its own early start", () => {
    const s = new SpeechStream();
    s.toolCall();
    s.step();
    expect(s.push("I checked the orders table for you, and")).toEqual([{ text: "I checked the orders table for you,", step: 2 }]);
  });

  test("the early start doesn't depend on chunking", () => {
    expectChunkingIndependent("Last week's return rate was 4.2 percent, up from 3.1 percent. That's mostly one store; the rest held steady.\n");
  });
});

describe("SpeechStream", () => {
  test("a sentence comes out as soon as it's complete; the last one when the reply ends", () => {
    const s = new SpeechStream();
    expect(s.push("Two plus two")).toEqual([]);
    expect(s.push(" is four. That's ")).toEqual([{ text: "Two plus two is four.", step: 1 }]);
    expect(s.push("all")).toEqual([]);
    expect(s.end()).toEqual([{ text: "That's all", step: 1 }]);
  });

  test("abbreviations, decimals and markup still open don't end a sentence", () => {
    expect(speak(["Use e.g. the replica. It took 3.5 s. See [the docs. Then](https://x.y/a.b) run it. **Note.** Done."])).toEqual([
      "Use e.g. the replica.",
      "It took 3.5 s.",
      "See the docs. Then run it.",
      "Note.",
      "Done.",
    ]);
  });

  test("headings, list items and quotes are sentences of their own", () => {
    expect(speak(["## Status\nAll good:\n- orders are up\n- payments lag\n\n> watch the queue\nThat's it."])).toEqual([
      "Status.",
      "All good:",
      "orders are up.",
      "payments lag.",
      "watch the queue",
      "That's it.",
    ]);
  });

  test("thinking is never spoken, even split across chunks", () => {
    expect(speak(["<thi", "nk>The user wants. Let me", " think.</th", "ink>Four. Anything else?"])).toEqual(["Four.", "Anything else?"]);
    expect(speak(["<thinking>a. b. c.</thinking>", "\n\nIt's four."])).toEqual(["It's four."]);
    // Unclosed: everything after the tag is held back and dropped.
    expect(speak(["Okay. <think>still going. and going"])).toEqual(["Okay."]);
  });

  test("a code block opening mid-stream is skipped, with one note at the end", () => {
    expect(speak(["Run this:\n`", "``sq", "l\nselect 1. from x;\n``", "`\nThen it works. Also:\n```\nmore.\n```\n"])).toEqual([
      "Run this:",
      "Then it works.",
      "Also:",
      "I've put the code in the chat.",
    ]);
  });

  test("tables are skipped with a note; charts and diagrams get theirs", () => {
    expect(speak(["Here.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nOne is down.\n```chart\n{}\n```\n"])).toEqual([
      "Here.",
      "One is down.",
      "I've put a table in the chat.",
      "I've put a chart in the chat.",
    ]);
  });

  test("a tool call written as text is never spoken", () => {
    expect(speak(['{"name": "get_time", "parameters": {"tz": "Asia/Tokyo"}}'])).toEqual(["I've put the code in the chat."]);
    expect(speak(["```json\n{\"name\": \"x\"}\n```\nignored too."])).toEqual(["I've put the code in the chat."]);
    expect(speak(['<|python_tag|>{"name": "x"}'])).toEqual(["I've put the code in the chat."]);
    // After prose, only the JSON paragraph is left out.
    expect(speak(['I have the answer.\n{"name": "remember_tool", "parameters": {}}\n\nIt is four.'])).toEqual([
      "I have the answer.",
      "It is four.",
      "I've put the code in the chat.",
    ]);
  });

  test("a tool call cancels the step: its queued sentences are dropped and nothing more is taken from it", () => {
    const s = new SpeechStream();
    const first = s.push("Let me check the clock. I'll look it");
    expect(first).toEqual([{ text: "Let me check the clock.", step: 1 }]);
    // The caller drops sentences of this step that haven't started playing.
    expect(s.toolCall()).toBe(1);
    expect(s.push(" up now. More narration.")).toEqual([]);
    s.step();
    expect(s.push("It's 3 pm in Tokyo. ")).toEqual([{ text: "It's 3 pm in Tokyo.", step: 2 }]);
    expect(s.end()).toEqual([]);
  });

  test("notes for things in a cancelled step aren't said", () => {
    const s = new SpeechStream();
    s.push("Checking:\n| a |\n|---|\n");
    s.toolCall();
    s.step();
    s.push("All fine.");
    expect(s.end().map((x) => x.text)).toEqual(["All fine."]);
  });

  test("the same sentences come out wherever the stream is cut", () => {
    const text =
      "<think>plan. steps.</think>## Summary\nThe **orders** service is fine; see [the dashboard](https://g.example/d/1) e.g. tomorrow. " +
      "It took 3.5 s.\n\n- first item. still first\n- second\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```sql\nselect 1.\n```\n" +
      "Finally, it's done! Right? `code. span` ok.";
    const whole = expectChunkingIndependent(text);
    expect(whole).toEqual([
      "Summary.",
      "The orders service is fine; see the dashboard e.g. tomorrow.",
      "It took 3.5 s.",
      "first item.",
      "still first",
      "second.",
      "Finally, it's done!",
      "Right?",
      "code. span ok.",
      "I've put a table in the chat.",
      "I've put the code in the chat.",
    ]);
  });

  test("chunking independence holds for thinking, fences and tool-call text too", () => {
    expectChunkingIndependent("Okay.<thinking>x. y.</thinking> Four. ~~~\nnot a fence. ~~~ still prose.");
    expectChunkingIndependent('Sure.\n{"name": "t"}\n\nAfter. <|python_tag|> inline stays.');
    expectChunkingIndependent("```json\n{}\n```\nnever.");
  });
});
