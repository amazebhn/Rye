import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capToolResult, clipMiddle, DEFAULT_RESULT_CHARS, historyResultBudget, resultCharLimit } from "../src/agent/tool-output.js";
import { formatReference, queryResult } from "../src/results/query.js";
import { saveResult, saveTextResult, setResultsRoot } from "../src/results/store.js";

const numbered = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}: ${"x".repeat(40)}`).join("\n");

describe("limits follow the model's context window", () => {
  test("one result gets about a tenth of the window, within sane bounds", () => {
    expect(resultCharLimit(128_000)).toBe(51_200);
    expect(resultCharLimit(1_000_000)).toBe(60_000);
    expect(resultCharLimit(32_000)).toBe(12_800);
    expect(resultCharLimit(4_096)).toBe(4_000);
    expect(resultCharLimit(undefined)).toBe(DEFAULT_RESULT_CHARS);
    expect(resultCharLimit(0)).toBe(DEFAULT_RESULT_CHARS);
  });

  test("earlier results together get four tenths of it", () => {
    expect(historyResultBudget(128_000)).toBe(204_800);
    expect(historyResultBudget(8_192)).toBe(13_107);
    // Always room for several whole results.
    for (const window of [8_192, 32_000, 128_000, 200_000, 1_000_000]) {
      expect(historyResultBudget(window)).toBeGreaterThanOrEqual(resultCharLimit(window) * 3);
    }
  });
});

describe("clipMiddle", () => {
  test("null when the text fits", () => {
    expect(clipMiddle("short", 100)).toBeNull();
  });

  test("keeps whole lines from both ends and says which are missing", () => {
    const text = numbered(1_000);
    const clipped = clipMiddle(text, 5_000)!;
    expect(clipped.head.startsWith("line 1: ")).toBe(true);
    expect(clipped.tail.endsWith(`line 1000: ${"x".repeat(40)}`)).toBe(true);
    expect(clipped.head.length + clipped.tail.length).toBeLessThanOrEqual(5_000);
    // No line is cut in half.
    expect(clipped.head.split("\n").every((l) => /^line \d+: x{40}$/.test(l))).toBe(true);
    expect(clipped.tail.split("\n").every((l) => /^line \d+: x{40}$/.test(l))).toBe(true);
    const { first, last, total } = clipped.lines!;
    expect(total).toBe(1_000);
    expect(first).toBe(clipped.head.split("\n").length + 1);
    expect(last).toBe(1_000 - clipped.tail.split("\n").length);
    // More of the beginning than of the end.
    expect(clipped.head.length).toBeGreaterThan(clipped.tail.length * 2);
  });

  test("text that is one enormous line is cut by characters", () => {
    const clipped = clipMiddle(`{"data":"${"y".repeat(50_000)}"}`, 4_000)!;
    expect(clipped.lines).toBeUndefined();
    expect(clipped.head.length + clipped.tail.length).toBe(4_000);
    expect(clipped.omittedChars).toBe(50_011 - 4_000);
  });
});

describe("capToolResult", () => {
  test("a result that fits is returned as it is, and nothing is stored", () => {
    let stored = 0;
    const text = numbered(100);
    expect(capToolResult(text, 24_000, () => { stored++; return "res_00000000"; })).toBe(text);
    expect(stored).toBe(0);
  });

  test("a long one keeps both ends around a note naming the missing lines and where the whole is", () => {
    const text = numbered(2_000);
    let kept = "";
    const out = capToolResult(text, 10_000, (whole) => { kept = whole; return "res_ab12cd34"; });
    expect(kept).toBe(text);
    expect(out.length).toBeLessThan(11_500);
    expect(out.startsWith("line 1: ")).toBe(true);
    expect(out.trimEnd().endsWith(`line 2000: ${"x".repeat(40)}`)).toBe(true);
    const note = /\[… lines ([\d,]+)–([\d,]+) of 2,000 \(([\d,]+) characters\) left out here/.exec(out)!;
    expect(note).not.toBeNull();
    const first = Number(note[1].replace(/,/g, ""));
    const last = Number(note[2].replace(/,/g, ""));
    // The lines around the note are exactly the neighbours of the missing range.
    expect(out).toContain(`line ${first - 1}: `);
    expect(out).not.toContain(`line ${first}: `);
    expect(out).not.toContain(`line ${last}: `);
    expect(out).toContain(`line ${last + 1}: `);
    expect(out).toContain(`result_id="res_ab12cd34", offset=${first - 1}`);
    expect(out).toContain("[rye:result:res_ab12cd34]");
    expect(out).toContain("read it rather than guessing");
  });

  test("with nowhere to keep the whole output, the note says to narrow the call", () => {
    const out = capToolResult(numbered(2_000), 10_000);
    expect(out).toContain("left out here");
    expect(out).toContain("narrow the original call");
    expect(out).not.toContain("res_");
    expect(out).not.toContain("[rye:result:");
  });
});

describe("reading a stored text result back", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "rye-tool-output-test-"));
    setResultsRoot(dir);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("the offset in the note reads on from the first missing line", () => {
    const text = numbered(2_000);
    let id = "";
    const out = capToolResult(text, 10_000, (whole) => (id = saveTextResult("code_search_tool", "{}", whole, "s1").id));
    const offset = Number(/offset=(\d+)/.exec(out)![1]);
    const page = queryResult({ result_id: id, offset, limit: 3 }, "s1");
    expect(page).toContain(`Lines ${offset + 1}–${offset + 3} of 2,000`);
    expect(page).toContain(`line ${offset + 1}: `);
    expect(out).not.toContain(`line ${offset + 1}: `);
  });

  test("a read returns up to 400 lines, and found lines carry their numbers", () => {
    const id = saveTextResult("git_log_tool", "{}", numbered(1_000), "s1").id;
    const read = queryResult({ result_id: id, limit: 5_000 }, "s1");
    expect(read.split("\n").filter((l) => l.startsWith("line ")).length).toBe(400);
    expect(read).toContain("call again with offset=400");
    const found = queryResult({ result_id: id, filters: [{ column: "line", op: "contains", value: "line 73" }] }, "s1");
    // "line 73", "line 730"…"line 739": each with its number in the stored output.
    expect(found).toContain("11 line(s) matched");
    expect(found).toContain("\n73: line 73: ");
    expect(found).toContain("\n735: line 735: ");
  });

  test("a stored table's reference shows as many first rows as fit, not five", () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, region: `region-${i + 1}`, orders: 100 + i }));
    const small = formatReference(saveResult({ sessionId: "s1", source: "sql_query_tool", label: "q", kind: "table", columns: ["id", "region", "orders"], rows }));
    expect(small).toContain("All 30 rows:");
    expect(small).toContain("| 30 | region-30 | 129 |");
    expect(small).not.toContain("First ");

    const many = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, note: "n".repeat(100) }));
    const big = formatReference(saveResult({ sessionId: "s1", source: "sql_query_tool", label: "q", kind: "table", columns: ["id", "note"], rows: many }));
    const shown = Number(/First (\d+) of 500:/.exec(big)![1]);
    expect(shown).toBeGreaterThan(5);
    expect(shown).toBeLessThanOrEqual(50);
    expect(big).toContain("only its first rows are in your context");
    expect(big).toContain("result_query_tool");
  });
});
