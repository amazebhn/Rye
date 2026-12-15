import { describe, expect, test } from "bun:test";
import {
  CARD_SIZES,
  LAYOUT_GUTTER,
  anchorSide,
  answersOf,
  anyOverlap,
  boardMarkdown,
  chartSource,
  chartSpecFor,
  linkSides,
  linkSummary,
  needsSource,
  outlineOrder,
  parseCardRef,
  placeCard,
  readCardKind,
  readLinkKind,
  readSections,
  settleCards,
  sourcesOf,
  type BoardCard,
  type BoardLink,
  type LayoutRect,
} from "@rye/shared";

const rect = (id: number, x: number, y: number, pinned = false, w = 280, h = 160): LayoutRect => ({ id, x, y, w, h, pinned });

function apply(rects: LayoutRect[], moved: Map<number, { x: number; y: number }>): LayoutRect[] {
  return rects.map((r) => (moved.has(r.id) ? { ...r, ...moved.get(r.id)! } : r));
}

/** A small seeded generator, so the random boards are the same every run. */
function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 2 ** 32;
    return s / 2 ** 32;
  };
}

describe("placing a new card", () => {
  test("the first card goes at the origin", () => {
    expect(placeCard([], CARD_SIZES.note, [])).toEqual({ x: 0, y: 0 });
  });

  test("a source goes right of the note citing it, an answer right of its question, a chart under its result", () => {
    const finding = rect(1, 0, 0);
    expect(anchorSide("source", false)).toBe("right");
    expect(anchorSide("source", true)).toBe("left");
    const right = placeCard([finding], CARD_SIZES.result, [{ id: 1, side: anchorSide("source", false) }]);
    expect(right.x).toBeGreaterThan(finding.x + finding.w);
    expect(Math.abs(right.y - finding.y)).toBeLessThanOrEqual(20);
    const answering = placeCard([finding], CARD_SIZES.note, [{ id: 1, side: anchorSide("answers", true) }]);
    expect(answering.x).toBeGreaterThan(finding.x + finding.w);
    const chart = placeCard([rect(2, 0, 0, false, 460, 300)], CARD_SIZES.chart, [{ id: 2, side: anchorSide("from", true) }]);
    expect(chart.y).toBeGreaterThan(300);
  });

  test("with several anchors it lands between them", () => {
    const at = placeCard([rect(1, 0, 0), rect(2, 0, 400)], CARD_SIZES.note, [
      { id: 1, side: "right" },
      { id: 2, side: "right" },
    ]);
    expect(at.y).toBe(200);
  });

  test("an unlinked card takes a free slot", () => {
    const rects = [rect(1, 0, 0), rect(2, 340, 0)];
    const at = placeCard(rects, CARD_SIZES.note, []);
    expect(anyOverlap([...rects, { id: 3, ...at, ...CARD_SIZES.note, pinned: false }], LAYOUT_GUTTER - 1)).toBe(false);
  });
});

describe("settling", () => {
  test("nothing overlapping: nothing moves", () => {
    expect(settleCards([rect(1, 0, 0), rect(2, 400, 0), rect(3, 0, 400)]).size).toBe(0);
  });

  test("a pinned card never moves; the other gives way", () => {
    const rects = [rect(1, 0, 0, true), rect(2, 50, 30)];
    const moved = settleCards(rects);
    expect(moved.has(1)).toBe(false);
    expect(moved.has(2)).toBe(true);
    expect(anyOverlap(apply(rects, moved))).toBe(false);
  });

  test("a held card (the one just added) keeps its place; others move round it", () => {
    const rects = [rect(1, 0, 0), rect(2, 100, 50)];
    const moved = settleCards(rects, { hold: new Set([2]) });
    expect(moved.has(2)).toBe(false);
    expect(anyOverlap(apply(rects, moved))).toBe(false);
  });

  test("two pinned cards may overlap: the user put them there", () => {
    const rects = [rect(1, 0, 0, true), rect(2, 10, 10, true)];
    expect(settleCards(rects).size).toBe(0);
  });

  test("random crowded boards end with no overlap, pinned cards untouched, and the same answer every time", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const rand = rng(seed);
      const rects: LayoutRect[] = [];
      const n = 5 + Math.floor(rand() * 30);
      for (let i = 1; i <= n; i++) {
        const big = rand() < 0.3;
        rects.push(rect(i, Math.round(rand() * 900), Math.round(rand() * 600), rand() < 0.2, big ? 460 : 280, big ? 300 : 120 + Math.round(rand() * 60)));
      }
      // Pinned cards apart from each other, as a user's drags would leave them (pinned on pinned is allowed anyway).
      const moved = settleCards(rects);
      const after = apply(rects, moved);
      for (const r of rects) if (r.pinned) expect(moved.has(r.id)).toBe(false);
      expect(anyOverlap(after)).toBe(false);
      expect(settleCards(rects)).toEqual(moved);
      // Settling a settled board changes nothing.
      expect(settleCards(after).size).toBe(0);
    }
  });

  test("a new card added on top of a cluster pushes only what it touches", () => {
    const rects = [rect(1, 0, 0), rect(2, 0, 400), rect(3, 1200, 0), rect(4, 100, 80)];
    const moved = settleCards(rects, { hold: new Set([4]) });
    expect(moved.has(3)).toBe(false);
    expect(moved.has(4)).toBe(false);
    expect(anyOverlap(apply(rects, moved))).toBe(false);
  });
});

describe("refs and outline order", () => {
  test("card refs", () => {
    expect(parseCardRef("c7")).toBe(7);
    expect(parseCardRef("C12")).toBe(12);
    expect(parseCardRef("#c3")).toBe(3);
    expect(parseCardRef(4)).toBe(4);
    expect(parseCardRef("card 3")).toBeNull();
    expect(parseCardRef(0)).toBeNull();
  });

  const card = (id: number, kind: BoardCard["kind"], title: string): BoardCard => ({
    id,
    number: id,
    kind,
    title,
    body: "",
    mark: "",
    status: "",
    color: "",
    stack: "",
    stackOrder: 0,
    data: {},
    source: { via: "agent" },
    x: 0,
    y: 0,
    w: 280,
    h: 160,
    pinned: false,
    rev: 1,
    createdBy: "rye",
    updatedBy: "rye",
    createdAt: 0,
    updatedAt: 0,
  });

  const note = (id: number, title: string, mark: BoardCard["mark"] = "", over: Partial<BoardCard> = {}): BoardCard => ({ ...card(id, "note", title), mark, ...over });
  const link = (id: number, from: number, to: number, kind: BoardLink["kind"], label = ""): BoardLink => ({ id, from, to, kind, label, createdBy: "rye" });

  test("old rows read as notes: a question marked question (or answered), a finding a claim (or ruled out); a stored mark wins", () => {
    expect(readCardKind("question", "open", null)).toEqual({ kind: "note", mark: "question" });
    expect(readCardKind("question", "answered", null)).toEqual({ kind: "note", mark: "answered" });
    expect(readCardKind("finding", "unsupported", null)).toEqual({ kind: "note", mark: "claim" });
    expect(readCardKind("finding", "supported", undefined)).toEqual({ kind: "note", mark: "claim" });
    expect(readCardKind("finding", "refuted", null)).toEqual({ kind: "note", mark: "ruled-out" });
    expect(readCardKind("question", "open", "answered")).toEqual({ kind: "note", mark: "answered" });
    expect(readCardKind("note", "", null)).toEqual({ kind: "note", mark: "" });
    expect(readCardKind("result", "", "claim")).toEqual({ kind: "result", mark: "" });
    expect(readCardKind("hologram", "", null)).toEqual({ kind: "note", mark: "" });
    // Old link kinds: evidence is a source, answers and relates are plain arrows.
    expect(["evidence", "answers", "relates", "from", "source", "arrow", "nope"].map(readLinkKind)).toEqual(["source", "arrow", "arrow", "from", "source", "arrow", null]);
  });

  test('"No source yet": only a claim that cites nothing', () => {
    const links = [link(1, 2, 9, "source")];
    expect(needsSource(note(1, "a", "claim"), links)).toBe(true);
    expect(needsSource(note(2, "b", "claim"), links)).toBe(false);
    for (const mark of ["", "question", "answered", "ruled-out"] as const) expect(needsSource(note(3, "c", mark), links)).toBe(false);
    expect(needsSource(card(4, "result", "r"), [])).toBe(false);
  });

  test("read top to bottom: questions with their answers, then notes and labels, data, files and links; stacks kept together", () => {
    const cards = [
      note(1, "aside"),
      note(2, "F", "claim"),
      card(3, "result", "R"),
      note(4, "Q", "question"),
      card(5, "chart", "C"),
      card(6, "text", "Heading"),
      note(7, "the cover", "", { stack: "s1", stackOrder: 2 }),
      card(8, "link", "L"),
      note(9, "under it", "", { stack: "s1", stackOrder: 1 }),
      note(10, "also answers", "ruled-out"),
    ];
    const links = [link(1, 2, 3, "source"), link(2, 2, 4, "arrow"), link(3, 4, 10, "arrow", "rules out"), link(4, 5, 3, "from")];
    const s = readSections(cards, links);
    expect(s.questions.map((q) => [q.card.title, q.answers.map((a) => a.title)])).toEqual([["Q", ["F", "also answers"]]]);
    // A stack's cards together, in the stack's order: its cover (the highest stack order) first.
    expect(s.notes.map((c) => c.title)).toEqual(["aside", "Heading", "the cover", "under it"]);
    expect(s.data.map((c) => c.title)).toEqual(["R", "C"]);
    expect(s.files.map((c) => c.title)).toEqual(["L"]);
    expect(sourcesOf(cards[1], cards, links).map((c) => c.title)).toEqual(["R"]);
    expect(answersOf(cards[3], cards, links).map((c) => c.number)).toEqual([2, 10]);
    expect(chartSource(cards[4], cards, links)?.number).toBe(3);
    const order = outlineOrder(cards, links).map((o) => `${o.depth}${o.card.title}`);
    expect(order).toEqual(["0Q", "1F", "1also answers", "0aside", "0Heading", "0the cover", "0under it", "0R", "0C", "0L"]);
    expect(linkSummary(cards[1], cards, links)).toBe("source c3 · answers c4");
    expect(linkSummary(cards[3], cards, links)).toBe("");
    expect(linkSummary(cards[4], cards, links)).toBe("from c3");
    expect(linkSummary(note(11, "x", "claim"), cards, [link(9, 11, 1, "arrow", "because")])).toBe('→ c1 "because" · no source yet');
    const md = boardMarkdown({ title: "B", cards, links });
    expect(md).toContain("## Questions\n\n- **c4 question (open)** Q\n  - **c2 note** F (source c3 · answers c4)\n  - **c10 note (ruled out)** also answers (answers c4)");
    expect(md.indexOf("## Notes")).toBeLessThan(md.indexOf("## Data"));
    expect(md.indexOf("## Data")).toBeLessThan(md.indexOf("## Files and links"));
  });

  test("a chart without rows plots the result card it draws; one with its own is drawn as written", () => {
    const result = { ...card(1, "result", "R"), data: { result: { label: "R", columns: ["m", "v"], rows: [{ m: "Jan", v: 1 }, { m: "Feb", v: 2 }], totalRows: 2, takenAt: 0 } } };
    const chart = { ...card(2, "chart", "C"), data: { chart: JSON.stringify({ type: "bar", x: "m", y: ["v"] }) } };
    const from = [{ id: 1, from: 2, to: 1, kind: "from" as const, label: "", createdBy: "rye" }];
    expect(JSON.parse(chartSpecFor(chart, [result, chart], from)!).data).toEqual(result.data.result.rows);
    expect(chartSpecFor(chart, [result, chart], [])).toBe(chart.data.chart);
    const own = { ...chart, data: { chart: JSON.stringify({ type: "bar", x: "m", y: ["v"], data: [{ m: "x", v: 9 }] }) } };
    expect(chartSpecFor(own, [result, own], from)).toBe(own.data.chart);
    expect(chartSpecFor(card(3, "note", "n"), [], [])).toBeUndefined();
  });
});

describe("links between cards", () => {
  test("leave and enter by the sides that face each other", () => {
    const a = { x: 0, y: 0, w: 280, h: 160 };
    expect(linkSides(a, { x: 400, y: 20, w: 280, h: 160 })).toEqual({ source: "right", target: "left" });
    expect(linkSides(a, { x: -400, y: 0, w: 280, h: 160 })).toEqual({ source: "left", target: "right" });
    expect(linkSides(a, { x: 40, y: 220, w: 280, h: 160 })).toEqual({ source: "bottom", target: "top" });
    expect(linkSides(a, { x: 0, y: -240, w: 280, h: 160 })).toEqual({ source: "top", target: "bottom" });
  });
});
