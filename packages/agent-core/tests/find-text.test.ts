import { describe, expect, test } from "bun:test";
import {
  findableText,
  findBarKey,
  findCountLabel,
  findMatches,
  findPattern,
  firstMatchFrom,
  isFindShortcut,
  occurrences,
  stepMatch,
} from "../../../apps/web/src/components/shared/findText";

describe("find in a chat: matching messages as data", () => {
  const texts = ["The invoice for March", null, "No match here", "INVOICE one, Invoice two, invoice three", "", "invoiceinvoice"];

  test("every occurrence, in reading order, with the message, which one in it, and where", () => {
    const { matches, capped } = findMatches(texts, "invoice");
    expect(capped).toBe(false);
    expect(matches.map((m) => [m.index, m.occurrence])).toEqual([[0, 0], [3, 0], [3, 1], [3, 2], [5, 0], [5, 1]]);
    expect(matches[0]).toEqual({ index: 0, occurrence: 0, start: 4, end: 11 });
    // Case-insensitive, offsets into the text as written.
    expect(texts[3]!.slice(matches[2].start, matches[2].end)).toBe("Invoice");
    // Back to back, not overlapping.
    expect(matches.slice(4).map((m) => m.start)).toEqual([0, 7]);
  });

  test("the query is literal: regular expression characters are text", () => {
    expect(findMatches(["a.b axb (x) [y] $5 a+b"], "a.b").matches).toHaveLength(1);
    expect(findMatches(["(x)"], "(x)").matches).toHaveLength(1);
    expect(findMatches(["$5 costs $5"], "$5").matches).toHaveLength(2);
    expect(findMatches(["1+1=2"], "1+1").matches).toHaveLength(1);
  });

  test("an empty or blank query finds nothing; messages without text are skipped", () => {
    expect(findMatches(texts, "").matches).toEqual([]);
    expect(findMatches(texts, "   ").matches).toEqual([]);
    expect(findPattern(" ")).toBeNull();
    expect(findMatches([null, undefined, ""], "a").matches).toEqual([]);
  });

  test("bounded: at most `limit` matches, and it says some were left out", () => {
    const many = Array.from({ length: 50 }, () => "x x x x x");
    const { matches, capped } = findMatches(many, "x", 120);
    expect(matches).toHaveLength(120);
    expect(capped).toBe(true);
    expect(findMatches(["x x"], "x", 2).capped).toBe(false);
  });

  test("occurrences never loops on an empty match and restarts its pattern", () => {
    const pattern = findPattern("ab")!;
    expect(occurrences("ab ab", pattern)).toEqual([[0, 2], [3, 5]]);
    expect(occurrences("ab ab", pattern)).toEqual([[0, 2], [3, 5]]);
    expect(occurrences("ab ab ab", pattern, 2)).toHaveLength(2);
  });

  test("findableText reads Markdown as it is drawn", () => {
    // A link's address isn't drawn; its text is.
    expect(findableText("See [the invoice](https://x.test/invoice?id=1) now")).toBe("See [the invoice] now");
    expect(findableText("![chart](pics/invoice.png)")).toBe("![chart]");
    // A note or chat link is its label.
    expect(findableText("Look at [[note:Finance/Invoices.md|Invoices]] again")).toBe("Look at Invoices again");
    // Blocks drawn as pictures are left out; code blocks stay.
    expect(findableText("Before\n```chart\n{\"title\": \"invoice\"}\n```\nAfter")).toBe("Before\nAfter");
    expect(findableText("```sql\nselect invoice\n```")).toContain("select invoice");
    expect(findableText("```ui\n{}\n")).toBe("");
  });

  test("where to start: the first match at or after a message, else the last before it", () => {
    const { matches } = findMatches(texts, "invoice");
    expect(firstMatchFrom(matches, 0)).toBe(0);
    expect(firstMatchFrom(matches, 1)).toBe(1);
    expect(firstMatchFrom(matches, 4)).toBe(4);
    expect(firstMatchFrom(matches, 9)).toBe(matches.length - 1);
    expect(firstMatchFrom([], 0)).toBe(-1);
  });

  test("next and previous wrap round; with none chosen they start at an end", () => {
    expect(stepMatch(3, 0, 1)).toBe(1);
    expect(stepMatch(3, 2, 1)).toBe(0);
    expect(stepMatch(3, 0, -1)).toBe(2);
    expect(stepMatch(3, null, 1)).toBe(0);
    expect(stepMatch(3, null, -1)).toBe(2);
    expect(stepMatch(3, 7, 1)).toBe(0);
    expect(stepMatch(0, null, 1)).toBe(-1);
  });

  test("the count", () => {
    expect(findCountLabel("", 0, null)).toBe("");
    expect(findCountLabel("x", 0, null)).toBe("No results");
    expect(findCountLabel("x", 12, 2)).toBe("3 of 12");
    expect(findCountLabel("x", 12, null)).toBe("12 found");
    expect(findCountLabel("x", 999, 0, true)).toBe("1 of 999+");
  });
});

describe("find bar keys", () => {
  test("Enter and ⌘G go on, Shift goes back, Escape closes", () => {
    expect(findBarKey({ key: "Enter" }, true)).toBe("next");
    expect(findBarKey({ key: "Enter", shiftKey: true }, true)).toBe("prev");
    expect(findBarKey({ key: "g", metaKey: true }, true)).toBe("next");
    expect(findBarKey({ key: "G", metaKey: true, shiftKey: true }, true)).toBe("prev");
    expect(findBarKey({ key: "g", ctrlKey: true }, false)).toBe("next");
    expect(findBarKey({ key: "Escape" }, true)).toBe("close");
  });

  test("the rest is the field's", () => {
    // Ctrl+G on a Mac, ⌘G elsewhere, ⌥ with either, ⌘Enter, a composition, ordinary keys.
    expect(findBarKey({ key: "g", ctrlKey: true }, true)).toBeNull();
    expect(findBarKey({ key: "g", metaKey: true }, false)).toBeNull();
    expect(findBarKey({ key: "g", metaKey: true, altKey: true }, true)).toBeNull();
    expect(findBarKey({ key: "Enter", metaKey: true }, true)).toBeNull();
    expect(findBarKey({ key: "Enter", isComposing: true }, true)).toBeNull();
    expect(findBarKey({ key: "g" }, true)).toBeNull();
    expect(findBarKey({ key: "a" }, true)).toBeNull();
  });

  test("⌘F on a Mac, Ctrl+F elsewhere, with no other modifier", () => {
    expect(isFindShortcut({ key: "f", metaKey: true }, true)).toBe(true);
    expect(isFindShortcut({ key: "F", metaKey: true }, true)).toBe(true);
    expect(isFindShortcut({ key: "f", ctrlKey: true }, false)).toBe(true);
    expect(isFindShortcut({ key: "f", ctrlKey: true }, true)).toBe(false);
    expect(isFindShortcut({ key: "f", metaKey: true }, false)).toBe(false);
    expect(isFindShortcut({ key: "f", metaKey: true, shiftKey: true }, true)).toBe(false);
    expect(isFindShortcut({ key: "f", metaKey: true, altKey: true }, true)).toBe(false);
    expect(isFindShortcut({ key: "f" }, true)).toBe(false);
    expect(isFindShortcut({ key: "g", metaKey: true }, true)).toBe(false);
  });
});
