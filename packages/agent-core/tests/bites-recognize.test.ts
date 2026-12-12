import { describe, expect, test } from "bun:test";
import {
  BITE_LIMITS,
  biteMatchesWhole,
  compileBites,
  findBites,
  hasNestedQuantifier,
  inferShape,
  ipLookupUrl,
  looksLikeIdentifier,
  ordinaryMatches,
  parseBiteDraft,
  recognizerProblem,
  recognizes,
  shapeLabel,
  shapeSource,
  type BiteRecognizer,
} from "@rye/shared";

const ORDER: BiteRecognizer = { kind: "shape", prefixes: ["ORD-"], parts: [{ chars: "upper", min: 2, max: 2 }, { chars: "digit", min: 6, max: 6 }] };
const ORDER_ANY_CASE: BiteRecognizer = { ...ORDER, ignoreCase: true } as BiteRecognizer;
const one = (recognizer: BiteRecognizer, id = 1, name = "Order number") => compileBites([{ id, name, recognizer }]);
const values = (text: string, recognizer: BiteRecognizer = ORDER) => findBites(text, one(recognizer)).map((m) => m.value);

describe("what a shape takes", () => {
  test("must match: prose, sentence end, brackets, a table cell, the whole of a code span", () => {
    expect(values("Order ORD-AB123456 shipped")).toEqual(["ORD-AB123456"]);
    expect(values("It was ORD-AB123456.")).toEqual(["ORD-AB123456"]);
    expect(values("(ORD-AB123456), [ORD-CD000001]")).toEqual(["ORD-AB123456", "ORD-CD000001"]);
    expect(values("| ORD-AB123456 | shipped |")).toEqual(["ORD-AB123456"]);
    // Inline code reaches the plugin as its value alone.
    expect(values("ORD-AB123456")).toEqual(["ORD-AB123456"]);
    expect(values('"ORD-AB123456"; ORD-AB123456,')).toEqual(["ORD-AB123456", "ORD-AB123456"]);
  });

  test("lower case only with ignoreCase", () => {
    expect(values("ord-ab123456")).toEqual([]);
    expect(values("ord-ab123456", ORDER_ANY_CASE)).toEqual(["ord-ab123456"]);
  });

  test("must not match: longer or shorter values, a value inside a word", () => {
    expect(values("XORD-AB123456")).toEqual([]);
    expect(values("ORD-AB1234567")).toEqual([]);
    expect(values("ORD-AB12345")).toEqual([]);
    expect(values("ORD-AB123456x")).toEqual([]);
    expect(values("9ORD-AB123456")).toEqual([]);
    // A part of a code span (`ORD-AB123456789`) is not the whole of it, and isn't a match either.
    expect(values("ORD-AB123456789")).toEqual([]);
  });

  test("the shape's regular expression escapes its prefix", () => {
    expect(shapeSource({ kind: "shape", prefixes: ["A.B", "C+"], parts: [{ chars: "digit", min: 2, max: 3 }] })).toBe("(?:A\\.B|C\\+)[0-9]{2,3}");
    expect(values("AxB12", { kind: "shape", prefixes: ["A.B"], parts: [{ chars: "digit", min: 2, max: 2 }] })).toEqual([]);
  });
});

describe("built-in types", () => {
  test("UUID in either case, and inside braces", () => {
    const uuid: BiteRecognizer = { kind: "builtin", type: "uuid" };
    expect(values("id 3f2504e0-4f89-11d3-9a0c-0305e82c3301 and 3F2504E0-4F89-11D3-9A0C-0305E82C3301", uuid)).toHaveLength(2);
    expect(values("{3F2504E0-4F89-11D3-9A0C-0305E82C3301}", uuid)).toEqual(["3F2504E0-4F89-11D3-9A0C-0305E82C3301"]);
    expect(values("3F2504E0-4F89-11D3-9A0C-0305E82C33011", uuid)).toEqual([]);
  });

  test("email at a sentence's end", () => {
    const email: BiteRecognizer = { kind: "builtin", type: "email" };
    expect(values("Write to jane.doe@acme.com.", email)).toEqual(["jane.doe@acme.com"]);
    expect(values("not@an", email)).toEqual([]);
  });

  test("cards: Luhn-valid only", () => {
    const card: BiteRecognizer = { kind: "builtin", type: "card" };
    expect(values("card 4111 1111 1111 1111 on file", card)).toEqual(["4111 1111 1111 1111"]);
    expect(values("card 4111 1111 1111 1112 on file", card)).toEqual([]);
  });

  test("IP addresses: real ones, not versions; never in a reply's prose", () => {
    const ip: BiteRecognizer = { kind: "builtin", type: "ip" };
    expect(values("from 10.2.3.4 and 2001:db8::1", ip)).toEqual(["10.2.3.4", "2001:db8::1"]);
    expect(values("999.1.1.1", ip)).toEqual([]);
    expect(values("v1.2.3.4.5", ip)).toEqual([]);
    expect(findBites("from 10.2.3.4", one(ip), { context: "prose" })).toEqual([]);
    expect(findBites("from 10.2.3.4", one(ip), { context: "table" })).toHaveLength(1);
  });

  test("IBAN by mod 97, phone numbers", () => {
    expect(values("pay GB82 WEST 1234 5698 7654 32 today", { kind: "builtin", type: "iban" })).toEqual(["GB82 WEST 1234 5698 7654 32"]);
    expect(values("pay GB83 WEST 1234 5698 7654 32 today", { kind: "builtin", type: "iban" })).toEqual([]);
    expect(values("call +44 20 7946 0958 or (415) 555-0143", { kind: "builtin", type: "phone" })).toEqual(["+44 20 7946 0958", "(415) 555-0143"]);
  });
});

describe("overlaps and limits", () => {
  test("the longer match wins, then the more specific bite, then the older one", () => {
    const compiled = compileBites([
      { id: 1, name: "Loose", recognizer: { kind: "regex", pattern: "ORD-[A-Z]{2}[0-9]{6}" } },
      { id: 2, name: "Order", recognizer: ORDER },
      { id: 3, name: "Long", recognizer: { kind: "shape", prefixes: ["ORD-"], parts: [{ chars: "alnum", min: 8, max: 12 }, { literal: "-" }, { chars: "digit", min: 1, max: 2 }] } },
    ]);
    // Same span: the prefixed shape beats the regex, though the regex is older.
    expect(findBites("see ORD-AB123456 now", compiled).map((m) => m.bite.name)).toEqual(["Order"]);
    // A longer match beats a more specific shorter one.
    expect(findBites("see ORD-AB123456-7 now", compiled).map((m) => [m.bite.name, m.value])).toEqual([["Long", "ORD-AB123456-7"]]);
    // Two bites of equal standing: the older.
    const twins = compileBites([
      { id: 9, name: "Newer", recognizer: ORDER },
      { id: 4, name: "Older", recognizer: ORDER },
    ]);
    expect(findBites("ORD-AB123456", twins).map((m) => m.bite.name)).toEqual(["Older"]);
  });

  test("the 40-mark cap and the 50,000-character cap", () => {
    const many = Array.from({ length: 60 }, (_, i) => `ORD-AB${String(i).padStart(6, "0")}`).join(" ");
    expect(findBites(many, one(ORDER), { max: BITE_LIMITS.marksPerReply })).toHaveLength(40);
    const far = `${"x ".repeat(25_000)}ORD-AB123456`;
    expect(far.length).toBeGreaterThan(BITE_LIMITS.scanChars);
    expect(findBites(far, one(ORDER))).toEqual([]);
    expect(findBites(far, one(ORDER), { maxChars: far.length })).toHaveLength(1);
  });

  test("cutting the scan at any point never gives a match that crosses the cut", () => {
    const text = "a ORD-AB123456 b jane@acme.com c ORD-CD000001.";
    const compiled = compileBites([
      { id: 1, name: "Order", recognizer: ORDER },
      { id: 2, name: "Email", recognizer: { kind: "builtin", type: "email" } },
    ]);
    const whole = findBites(text, compiled).map((m) => `${m.start}:${m.value}`);
    for (let cut = 0; cut <= text.length; cut++) {
      for (const m of findBites(text, compiled, { maxChars: cut })) {
        expect(m.end).toBeLessThanOrEqual(cut);
        expect(whole).toContain(`${m.start}:${m.value}`);
      }
    }
  });

  test("disabled bites and broken recognizers are left out of the compiled set", () => {
    const compiled = compileBites([
      { id: 1, name: "Off", recognizer: ORDER, enabled: false },
      { id: 2, name: "Broken", recognizer: { kind: "regex", pattern: "(a+)+" } },
      { id: 3, name: "On", recognizer: ORDER },
    ]);
    expect(compiled.bites.map((b) => b.name)).toEqual(["On"]);
  });

  test("biteMatchesWhole: the server's check of a value", () => {
    const [bite] = one(ORDER).bites;
    expect(biteMatchesWhole(bite, "ORD-AB123456")).toBe(true);
    expect(biteMatchesWhole(bite, " ORD-AB123456")).toBe(false);
    expect(biteMatchesWhole(bite, "ORD-AB123456 x")).toBe(false);
    expect(biteMatchesWhole(bite, "ORD-AB123456'; DROP TABLE x;--")).toBe(false);
  });
});

describe("refused at save", () => {
  test("nested quantifiers and empty matches", () => {
    for (const p of ["(a+)+", "x(\\w*)*y", "(x{2,})+", "((ab)+c)*d", "(?:[a-z]+\\d)+"]) {
      expect(hasNestedQuantifier(p)).toBe(true);
      expect(recognizerProblem({ kind: "regex", pattern: p })).toMatch(/repeats something that itself repeats/);
    }
    for (const p of ["(ab)+", "a+b+", "(?:a|b)+", "[(a+)]+", "(a+)?", "ORD-\\d{6}"]) expect(hasNestedQuantifier(p)).toBe(false);
    expect(recognizerProblem({ kind: "regex", pattern: "a*" })).toMatch(/empty/i);
    expect(recognizerProblem({ kind: "regex", pattern: "(" })).toMatch(/Not a valid regular expression/);
  });

  test("generic shapes", () => {
    expect(recognizerProblem({ kind: "shape", prefixes: [], parts: [{ chars: "digit", min: 6, max: 6 }] })).toMatch(/Bare digits/);
    expect(recognizerProblem({ kind: "shape", prefixes: [], parts: [{ chars: "alpha", min: 6, max: 12 }] })).toMatch(/word/);
    expect(recognizerProblem({ kind: "shape", prefixes: [], parts: [{ chars: "alnum", min: 3, max: 3 }] })).toMatch(/too short/);
    // A check, or a prefix, makes them specific.
    expect(recognizerProblem({ kind: "shape", prefixes: [], parts: [{ chars: "digit", min: 6, max: 6 }], check: "luhn" })).toBeNull();
    expect(recognizerProblem({ kind: "shape", prefixes: ["#"], parts: [{ chars: "digit", min: 6, max: 6 }] })).toBeNull();
    // And a bare 6-digit number is never underlined for such a shape, since it can't be saved.
    expect(compileBites([{ id: 1, name: "x", recognizer: { kind: "shape", prefixes: [], parts: [{ chars: "digit", min: 6, max: 6 }] } }]).bites).toEqual([]);
  });

  test("a whole draft: the first reason, IP bites have no lookups", () => {
    expect(parseBiteDraft({ name: "", recognizer: ORDER })).toEqual({ error: expect.stringMatching(/name/) });
    expect(parseBiteDraft({ name: "IP", recognizer: { kind: "builtin", type: "ip" }, lookups: [{ connection: "a", sql: "SELECT 1 WHERE x = :value" }] })).toEqual({
      error: expect.stringMatching(/IP address/),
    });
    const ok = parseBiteDraft({ name: "  Order\nnumber ", recognizer: { ...ORDER, extra: 1 } });
    expect(ok).toMatchObject({ draft: { name: "Order number", enabled: true, surfaces: ["replies", "messages", "tables"], lookups: [] } });
    expect((ok as { draft: { recognizer: object } }).draft.recognizer).toEqual(ORDER);
    expect(parseBiteDraft({ name: "x", recognizer: ORDER, lookups: [{ connection: "shop", sql: "SELECT 1", timeoutMs: 60_000 }] })).toEqual({ error: expect.stringMatching(/timeout/) });
  });

  test("the ordinary-strings warning", () => {
    expect(ordinaryMatches(ORDER)).toEqual([]);
    expect(ordinaryMatches({ kind: "shape", prefixes: [], parts: [{ chars: "hex", min: 7, max: 40 }] })).toContain("a1b2c3d");
    expect(ordinaryMatches({ kind: "shape", prefixes: [], parts: [{ chars: "digit", min: 10, max: 10 }] })).toContain("1700000000");
  });
});

describe("inferShape", () => {
  test("one value with a prefix", () => {
    const inferred = inferShape(["ORD-AB123456"])!;
    expect(inferred.recognizer).toEqual(ORDER);
    expect(shapeLabel(inferred.recognizer)).toBe("ORD- + 2 capital letters + 6 digits");
    expect(inferred.specific).toBe(true);
    expect(inferred.suggestable).toBe(false);
  });

  test("a shared prefix and mixed lengths", () => {
    expect(inferShape(["INV0001", "INV0420", "INV12345"])!.recognizer).toEqual({ kind: "shape", prefixes: ["INV"], parts: [{ chars: "digit", min: 4, max: 5 }] });
  });

  test("94% in shape is no suggestion, 96% is", () => {
    const inShape = (n: number) => Array.from({ length: n }, (_, i) => `ORD-${String.fromCharCode(65 + (i % 26))}B${String(100000 + i)}`);
    const odd = (n: number) => Array.from({ length: n }, (_, i) => `misc-${i}x`);
    const low = inferShape([...inShape(47), ...odd(3)])!;
    expect(low.recognizer).toEqual(ORDER);
    expect([low.matching, low.distinct, low.suggestable]).toEqual([47, 50, false]);
    const high = inferShape([...inShape(48), ...odd(2)])!;
    expect([high.matching, high.distinct, high.suggestable]).toEqual([48, 50, true]);
  });

  test("all digits, UUIDs, emails", () => {
    const digits = inferShape(["123456", "654321"])!;
    expect(digits.recognizer).toEqual({ kind: "shape", prefixes: [], parts: [{ chars: "digit", min: 6, max: 6 }] });
    expect(digits.specific).toBe(false);
    expect(inferShape(["3F2504E0-4F89-11D3-9A0C-0305E82C3301"])!.recognizer).toEqual({ kind: "builtin", type: "uuid" });
    expect(inferShape(["jane@acme.com", "bob@example.org"])!.recognizer).toEqual({ kind: "builtin", type: "email" });
  });

  test("whether a selection is worth offering", () => {
    expect(looksLikeIdentifier("ORD-AB123456")).toBe(true);
    expect(looksLikeIdentifier("hello world")).toBe(false);
    expect(looksLikeIdentifier("hello")).toBe(false);
    expect(recognizes(ORDER, "ORD-AB123456")).toBe(true);
  });
});

describe("ipLookupUrl (an IP's card links out, opened only on click)", () => {
  test("whatismyipaddress.com/ip/<ip>, encoded", () => {
    expect(ipLookupUrl("10.2.3.4")).toBe("https://whatismyipaddress.com/ip/10.2.3.4");
    expect(ipLookupUrl("2001:db8::1")).toBe("https://whatismyipaddress.com/ip/2001%3Adb8%3A%3A1");
    expect(ipLookupUrl("1.2.3.4/../x?y")).toBe("https://whatismyipaddress.com/ip/1.2.3.4%2F..%2Fx%3Fy");
  });
});
