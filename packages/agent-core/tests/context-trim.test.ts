import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { shrinkOldToolResults } from "../src/agent/trim.js";
import { REDUCED_RESULT_CHARS } from "../src/agent/tool-output.js";

const assistant = (id: string): AssistantMessage =>
  ({
    role: "assistant",
    content: [{ type: "toolCall", id, name: "mysql_query_tool", arguments: {} }],
    stopReason: "toolUse",
    timestamp: 0,
  }) as unknown as AssistantMessage;

const result = (id: string, text: string): ToolResultMessage => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "mysql_query_tool",
  content: [{ type: "text", text }],
  isError: false,
  timestamp: 0,
});

const textOf = (m: Message) => (m as ToolResultMessage).content.map((c) => (c.type === "text" ? c.text : "")).join("");
const lines = (count: number, tag: string) => Array.from({ length: count }, (_, i) => `${tag} line ${i + 1}`).join("\n");

/** `rounds` tool rounds of `size`-character results, then the assistant message that is about to read the last. */
function conversation(rounds: number, size: number): Message[] {
  const messages: Message[] = [{ role: "user", content: "hi", timestamp: 0 }];
  for (let i = 0; i < rounds; i++) messages.push(assistant(`c${i}`), result(`c${i}`, `${i}:${"x".repeat(size)}`));
  return messages;
}

describe("shrinkOldToolResults", () => {
  test("earlier results stay whole while they fit the budget", () => {
    // The old rule cut every earlier result to 1,200 characters at the next step, whatever room there was.
    const big = lines(600, "a");
    const messages: Message[] = [{ role: "user", content: "hi", timestamp: 0 }, assistant("a"), result("a", big), assistant("b"), result("b", big), assistant("c")];
    const out = shrinkOldToolResults(messages, 100_000);
    expect(out[2]).toBe(messages[2]);
    expect(out[4]).toBe(messages[4]);
  });

  test("past the budget the oldest are reduced first, and the newest round is never touched", () => {
    const messages = conversation(6, 10_000);
    const out = shrinkOldToolResults(messages, 30_000);
    const sizes = out.filter((m) => m.role === "toolResult").map((m) => textOf(m).length);
    // Oldest reduced, later ones whole; the last result comes after the latest assistant message.
    expect(sizes[0]).toBeLessThan(REDUCED_RESULT_CHARS + 400);
    expect(sizes.at(-1)).toBe(10_002);
    expect(sizes.at(-2)).toBe(10_002);
    const firstWhole = sizes.findIndex((s) => s > 5_000);
    expect(sizes.slice(firstWhole).every((s) => s > 5_000)).toBe(true);
    expect(out).toHaveLength(messages.length);
    expect((out[2] as ToolResultMessage).toolCallId).toBe("c0");
    // What stays whole, before the newest round, fits the budget.
    expect(sizes.slice(0, -1).filter((s) => s > 5_000).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(30_000);
  });

  test("a reduced result keeps its beginning and end and says what happened", () => {
    const text = lines(2_000, "log");
    const out = shrinkOldToolResults([assistant("a"), result("a", text), assistant("b"), result("b", "x".repeat(50_000)), assistant("c")], 10_000);
    const reduced = textOf(out[1]);
    expect(reduced.startsWith("log line 1\n")).toBe(true);
    expect(reduced.endsWith("log line 2000")).toBe(true);
    expect(reduced).toContain("dropped to make room for newer ones");
    expect(reduced).toContain("Run the tool again");
  });

  test("the same results stay reduced as the conversation grows a little, so the cached prefix holds", () => {
    // Room is made a step at a time (three tenths of the budget), not a little on every call. Here the
    // earlier results total about 131k, then 141k once another round has aged: both are within the second
    // 30k step past a 100k budget, so the very same results are reduced and the prefix is unchanged.
    const base = conversation(14, 10_098);
    const before = shrinkOldToolResults(base, 100_000);
    const grown = [...base, assistant("extra"), result("extra", "y".repeat(800))];
    const after = shrinkOldToolResults(grown, 100_000);
    const results = (list: Message[]) => list.slice(0, base.length - 2).filter((m) => m.role === "toolResult").map(textOf);
    expect(results(after)).toEqual(results(before));
    // And some of them really are reduced, so this is about a stable set, not about nothing happening.
    expect(results(before).some((t) => t.includes("dropped to make room"))).toBe(true);
  });

  test("does not mutate the input", () => {
    const messages = conversation(4, 20_000);
    const copy = messages.map((m) => (m.role === "toolResult" ? textOf(m) : ""));
    shrinkOldToolResults(messages, 10_000);
    expect(messages.map((m) => (m.role === "toolResult" ? textOf(m) : ""))).toEqual(copy);
  });

  test("leaves small results alone even when room is being made", () => {
    const messages: Message[] = [assistant("a"), result("a", "small"), assistant("b"), result("b", "x".repeat(60_000)), assistant("c"), result("c", "z"), assistant("d")];
    const out = shrinkOldToolResults(messages, 5_000);
    expect(out[1]).toBe(messages[1]);
    expect(textOf(out[3]).length).toBeLessThan(3_000);
  });

  test("keeps a stored-result id that falls in the dropped part", () => {
    const text = `${"z".repeat(3_000)}\nstored as result \`res_a1b2c3d4\`.\n${"q".repeat(3_000)}`;
    const out = shrinkOldToolResults([assistant("a"), result("a", text), assistant("b"), result("b", "x".repeat(40_000)), assistant("c")], 4_000);
    expect(textOf(out[1])).toContain("res_a1b2c3d4");
    expect(textOf(out[1])).toContain("result_query_tool");
  });
});
