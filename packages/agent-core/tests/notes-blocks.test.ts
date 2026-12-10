// The blocks the notes editor's live preview draws whole (apps/web/src/components/notes/editor/blocks.ts): GFM tables,
// Obsidian's callouts and images. Plain functions over a document and its syntax tree, tested without a browser.
//
// The rules: a table is drawn while no selection reaches into it and is its raw lines while one does; a callout is a
// box drawn line by line (its `>` and `[!type]` follow the cursor's line, a `-` one is folded while the cursor is out
// of its body); an image is drawn under its line, and a line of nothing but images becomes them away from the cursor.
import { describe, expect, test } from "bun:test";
import {
  blockLayout,
  calloutAt,
  calloutDefaultTitle,
  calloutFoldAction,
  calloutStyle,
  CHECKBOX_COLS,
  findBlocks,
  imageRef,
  imagesBelow,
  imageSource,
  inlineNodes,
  isImagePath,
  isNumericCell,
  listTextCols,
  parseTable,
  plainOf,
  quotePrefixLength,
  scrollEdges,
  splitRow,
  tableAlignments,
  tableColumns,
  touchesAny,
  type ImageRef,
} from "../../../apps/web/src/components/notes/editor/blocks";
import { atomicSpans, livePreview, stringDoc, type Deco, type Span } from "../../../apps/web/src/components/notes/editor/livePreview";
import { noteParser } from "../../../apps/web/src/components/notes/editor/noteSyntax";

const SAMPLE = [
  "# Blocks", //                                         1
  "",
  "| Name | Qty | Note |",
  "|:-----|:---:|-----:|",
  "| **Bolt** | `a\\|b` | [[Parts\\|parts]] |", //       5
  "| Nut | | |",
  "| Washer |",
  "",
  "> [!warning]- Watch **out**",
  "> body line", //                                      10
  "> - item",
  "",
  "> [!tip]",
  "> Just a tip.",
  "", //                                                 15
  "> plain quote",
  "> | not | drawn |",
  "> |---|---|",
  "",
  "![[pic.png]]", //                                     20
  "Text ![alt|120](shots/a%20b.png) more",
  "![[Other note]]",
  "",
  "```",
  "![[pic.png]]", //                                     25
  "| x | y |",
  "|---|---|",
  "```",
].join("\n");

const doc = stringDoc(SAMPLE);
const tree = noteParser.parse(SAMPLE);
const lineStart = (n: number) => doc.line(n).from;
const cursor = (pos: number): Span[] => [{ from: pos, to: pos }];
const at = (n: number, offset = 0) => cursor(lineStart(n) + offset);
const found = findBlocks(doc, tree);
const vault = (target: string) => (isImagePath(target) && target !== "missing.png" ? `/notes/attachment?path=${encodeURIComponent(target)}` : null);
const source = (ref: ImageRef) => imageSource(ref, vault);
const layout = (selections: Span[], focused = true, flipped: number[] = []) =>
  blockLayout(doc, found, selections, { focused, source, isOpen: (c) => (c.fold !== "-") !== flipped.includes(c.from) });
const lineOf = (pos: number) => doc.lineAt(pos).number;

describe("table rows", () => {
  test("cells are the stretches between unescaped pipes, without the outer pipes", () => {
    const cells = (text: string) => splitRow(text).map((s) => text.slice(s.from, s.to));
    expect(cells("| a | b |")).toEqual([" a ", " b "]);
    expect(cells("a | b")).toEqual(["a ", " b"]);
    expect(cells("| a \\| b | c |")).toEqual([" a \\| b ", " c "]);
    expect(cells("|  | x |")).toEqual(["  ", " x "]);
    expect(cells("| `a|b` |")).toEqual([" `a", "b` "]); // GFM: a pipe in code still splits unless escaped
  });

  test("alignment comes from the delimiter row's colons", () => {
    expect(tableAlignments("|:---|:--:|---:|---|")).toEqual(["left", "center", "right", null]);
    expect(tableAlignments(":-: | -")).toEqual(["center", null]);
  });

  test("a table's cells point at their text in the document, short rows are filled out", () => {
    const table = parseTable(doc, lineStart(3), lineStart(7))!;
    expect(table.from).toBe(lineStart(3));
    expect(table.to).toBe(doc.line(7).to);
    expect(table.align).toEqual(["left", "center", "right"]);
    expect(table.header.map((c) => c.text)).toEqual(["Name", "Qty", "Note"]);
    expect(table.header.map((c) => SAMPLE.slice(c.from, c.to))).toEqual(["Name", "Qty", "Note"]);
    // `\|` reads as a pipe in a cell, for code and a wikilink's shown text alike.
    expect(table.rows[0].map((c) => c.text)).toEqual(["**Bolt**", "`a|b`", "[[Parts|parts]]"]);
    expect(table.rows[0].map((c) => SAMPLE.slice(c.from, c.to))).toEqual(["**Bolt**", "`a\\|b`", "[[Parts\\|parts]]"]);
    // An empty cell's place is after the space that follows its pipe.
    const nut = table.rows[1];
    expect(nut.map((c) => c.text)).toEqual(["Nut", "", ""]);
    expect(SAMPLE.slice(nut[1].from - 2, nut[1].from)).toBe("| ");
    // A short row gets empty cells at the end of its line.
    expect(table.rows[2].map((c) => c.text)).toEqual(["Washer", "", ""]);
    expect(table.rows[2][2].from).toBe(doc.line(7).to);
  });
});

describe("callouts", () => {
  test("a quote whose first line starts with [!type]", () => {
    const callout = calloutAt(doc, lineStart(9), doc.line(11).to)!;
    expect(callout).toMatchObject({ type: "warning", title: "Watch **out**", fold: "-", from: lineStart(9), to: doc.line(11).to, headerTo: doc.line(9).to });
    expect(SAMPLE.slice(callout.markerFrom, callout.markerTo)).toBe("[!warning]- ");
    expect(callout.style).toEqual({ kind: "warning", color: "warning", icon: "triangle-alert" });
    expect(calloutAt(doc, lineStart(16), doc.line(18).to)).toBeNull();
  });

  test("types, their aliases, and an unknown type drawn as a note", () => {
    expect(calloutStyle("FAQ").kind).toBe("question");
    expect(calloutStyle("tldr").kind).toBe("abstract");
    expect(calloutStyle("caution").kind).toBe("warning");
    expect(calloutStyle("error").kind).toBe("danger");
    expect(calloutStyle("cite").color).toBe("grey");
    expect(calloutStyle("whatever")).toEqual(calloutStyle("note"));
    for (const type of ["note", "info", "tip", "success", "question", "warning", "failure", "danger", "bug", "example", "quote", "abstract", "todo"]) {
      expect(calloutStyle(type).kind).toBe(type);
    }
  });

  test("without a title it is headed by its type", () => {
    const tip = calloutAt(doc, lineStart(13), doc.line(14).to)!;
    expect(tip.title).toBe("");
    expect(tip.fold).toBe("");
    expect(calloutDefaultTitle(tip.type)).toBe("Tip");
    expect(SAMPLE.slice(tip.markerFrom, tip.markerTo)).toBe("[!tip]");
  });

  test("the fold sign and the space are optional; a bracket that isn't [!type] is a quote", () => {
    const one = (line: string) => calloutAt(stringDoc(line), 0, line.length);
    expect(one(">[!NOTE]+Title")).toMatchObject({ type: "note", fold: "+", title: "Title" });
    expect(one("> [!info]")).toMatchObject({ type: "info", title: "" });
    expect(one("> [note] no")).toBeNull();
    expect(one("> [! note]")).toBeNull();
    expect(one("text")).toBeNull();
  });
});

describe("images", () => {
  test("an embed of a picture, with Obsidian's size", () => {
    expect(imageRef("![[pic.png]]", 4)).toEqual({ from: 4, to: 16, target: "pic.png", markdown: false, alt: "" });
    expect(imageRef("![[a/pic.JPG|200]]", 0)).toMatchObject({ target: "a/pic.JPG", width: 200 });
    expect(imageRef("![[pic.png|200x100]]", 0)).toMatchObject({ width: 200, height: 100 });
    expect(imageRef("![[pic.png\\|300]]", 0)).toMatchObject({ target: "pic.png", width: 300 });
    expect(imageRef("![[pic.png|a caption]]", 0)).toMatchObject({ alt: "a caption" });
    // A note embedded is not a picture.
    expect(imageRef("![[Other note]]", 0)).toBeNull();
    expect(imageRef("![[doc.pdf]]", 0)).toBeNull();
  });

  test("a Markdown image, its address read as written", () => {
    expect(imageRef("![alt](pic.png)", 0)).toEqual({ from: 0, to: 15, target: "pic.png", markdown: true, alt: "alt" });
    expect(imageRef('![a](https://x.test/i.png "Title")', 0)).toMatchObject({ target: "https://x.test/i.png", alt: "a" });
    expect(imageRef("![a](<my pic.png>)", 0)).toMatchObject({ target: "my pic.png" });
    expect(imageRef("![a|120](shots/a%20b.png)", 0)).toMatchObject({ target: "shots/a b.png", alt: "a", width: 120 });
    expect(imageRef("![a]()", 0)).toBeNull();
  });

  test("where a picture is loaded from", () => {
    expect(imageSource({ target: "https://x.test/a.png", markdown: true })).toBe("https://x.test/a.png");
    expect(imageSource({ target: "data:image/png;base64,AAAA", markdown: true })).toBe("data:image/png;base64,AAAA");
    expect(imageSource({ target: "javascript:alert(1)", markdown: true }, vault)).toBeNull();
    expect(imageSource({ target: "file:///etc/passwd", markdown: true }, vault)).toBeNull();
    expect(imageSource({ target: "//evil.test/a.png", markdown: true }, vault)).toBeNull();
    expect(imageSource({ target: "pic.png", markdown: false })).toBeNull(); // no vault to look in
    expect(imageSource({ target: "pic.png", markdown: false }, vault)).toBe("/notes/attachment?path=pic.png");
    expect(imageSource({ target: "pic.png#frag", markdown: true }, vault)).toBe("/notes/attachment?path=pic.png");
  });
});

describe("a cell's inline Markdown", () => {
  test("is drawn like the rest of the preview, marks left out", () => {
    expect(inlineNodes("**Bolt** and *soft*")).toEqual([
      { kind: "strong", children: [{ kind: "text", text: "Bolt" }] },
      { kind: "text", text: " and " },
      { kind: "em", children: [{ kind: "text", text: "soft" }] },
    ]);
    expect(inlineNodes("`a|b`")).toEqual([{ kind: "code", text: "a|b" }]);
    expect(inlineNodes("[[Parts|parts]]")).toEqual([{ kind: "wikilink", target: "Parts", text: "parts" }]);
    expect(inlineNodes("[[Parts#Bolts]]")).toEqual([{ kind: "wikilink", target: "Parts#Bolts", text: "Parts › Bolts" }]);
    expect(inlineNodes("[site](https://x.test) #ops")).toEqual([
      { kind: "link", href: "https://x.test", children: [{ kind: "text", text: "site" }] },
      { kind: "text", text: " " },
      { kind: "tag", tag: "ops" },
    ]);
    expect(inlineNodes("~~old~~ ==new== \\*star")).toEqual([
      { kind: "strike", children: [{ kind: "text", text: "old" }] },
      { kind: "text", text: " " },
      { kind: "highlight", children: [{ kind: "text", text: "new" }] },
      { kind: "text", text: " *star" },
    ]);
    expect(inlineNodes("![[pic.png|40]]")[0]).toMatchObject({ kind: "image", ref: { target: "pic.png", width: 40 } });
    expect(inlineNodes("![[Note]]")).toEqual([{ kind: "embed", text: "![[Note]]" }]);
    expect(inlineNodes("")).toEqual([]);
    expect(plainOf(inlineNodes("**Bolt** `x` [[A|b]]"))).toBe("Bolt x b");
  });
});

describe("finding the blocks", () => {
  test("callouts at the top level; tables at the top level and in quotes; images anywhere but code", () => {
    expect(found.tables.map((t) => [lineOf(t.from), lineOf(t.to), t.container])).toEqual([
      [3, 7, null],
      [17, 18, { kind: "quote", depth: 1 }],
    ]);
    // The quoted table's rows start after the `>`.
    expect(found.tables[1].header.map((c) => SAMPLE.slice(c.from, c.to))).toEqual(["not", "drawn"]);
    expect(found.callouts.map((c) => [c.type, lineOf(c.from), lineOf(c.to)])).toEqual([
      ["warning", 9, 11],
      ["tip", 13, 14],
    ]);
    expect(found.images.map((i) => [lineOf(i.from), i.target])).toEqual([
      [20, "pic.png"],
      [21, "shots/a b.png"],
    ]);
  });

  test("nothing in the front matter", () => {
    const source = "---\ntitle: x\n---\n| a |\n|---|\n";
    const blocks = findBlocks(stringDoc(source), noteParser.parse(source));
    expect(blocks.tables.map((t) => source.slice(t.from, t.to))).toEqual(["| a |\n|---|"]);
  });
});

describe("what is drawn for a selection", () => {
  test("a table is drawn unless a selection reaches into it, at either edge", () => {
    const first = (selections: Span[], focused = true) => layout(selections, focused).tables.some((t) => t.from === lineStart(3));
    expect(first(at(1))).toBe(true);
    expect(first(cursor(doc.line(2).to))).toBe(true); // the line above
    expect(first(at(8))).toBe(true); // the line below
    for (const n of [3, 4, 5, 6, 7]) expect(first(at(n, 1))).toBe(false);
    expect(first(at(3))).toBe(false); // its first character
    expect(first(cursor(doc.line(7).to))).toBe(false); // its last
    // A selection running into it from outside.
    expect(first([{ from: lineStart(1), to: lineStart(4) }])).toBe(false);
    // Without focus everything is drawn.
    expect(first(at(5, 2), false)).toBe(true);
    // The quoted one is independent of it, and drawn beside its quote's bar.
    expect(layout(at(5, 2)).tables.map((t) => [lineOf(t.from), t.frame])).toEqual([[17, { kind: "quote", depth: 1 }]]);
  });

  test("images: a line of its own becomes the picture away from the cursor; beside text it is drawn under its line", () => {
    const away = layout(at(1));
    expect(away.imageLines.map((l) => [lineOf(l.from), l.only, l.revealed, l.images.map((i) => i.src)])).toEqual([
      [20, true, false, ["/notes/attachment?path=pic.png"]],
      [21, false, false, ["/notes/attachment?path=shots%2Fa%20b.png"]],
    ]);
    expect(layout(at(20, 3)).imageLines[0].revealed).toBe(true);
    expect(layout(at(20, 3), false).imageLines[0].revealed).toBe(false);
    // A picture that isn't in the vault stays as written.
    const missing = "![[missing.png]]";
    expect(blockLayout(stringDoc(missing), findBlocks(stringDoc(missing), noteParser.parse(missing)), [], { focused: false, source }).imageLines).toEqual([]);
  });

  test("a `-` callout is folded while no selection is in its body; its header doesn't count", () => {
    const warning = found.callouts[0];
    expect(layout(at(1)).collapsed).toEqual([warning]);
    expect(layout(at(9, 4)).collapsed).toEqual([warning]); // on the header line
    expect(layout(at(10, 2)).collapsed).toEqual([]);
    // Flipped by its chevron it opens; a `+` or plain one never folds by itself.
    expect(layout(at(1), true, [warning.from]).collapsed).toEqual([]);
    expect(layout(at(1), true, [found.callouts[1].from]).collapsed).toEqual([warning]); // no fold sign: never folds
  });

  test("touchesAny counts edges and reversed selections", () => {
    expect(touchesAny([{ from: 10, to: 5 }], 0, 5)).toBe(true);
    expect(touchesAny([{ from: 6, to: 6 }], 0, 5)).toBe(false);
  });
});

describe("live preview of callouts and images", () => {
  const imageAt = new Map(layout(at(1)).imageLines.flatMap((l) => l.images.map((i) => [i.from, { only: l.only }] as const)));
  const preview = (selections: Span[], focused = true) =>
    livePreview(doc, tree, selections, {
      focused,
      images: (from) => imageAt.get(from) ?? null,
    });
  const lineClass = (decos: Deco[], n: number) => (decos.find((d) => d.type === "line" && d.from === lineStart(n)) as { class: string } | undefined)?.class;
  const onLine = (decos: Deco[], n: number) => decos.filter((d) => d.from >= lineStart(n) && d.from <= doc.line(n).to);
  const text = (d: { from: number; to: number }) => SAMPLE.slice(d.from, d.to);

  test("a callout is a box of lines in its type's colour; a folded one ends at its header", () => {
    const away = preview(at(1));
    expect(lineClass(away, 9)).toBe("cm-md-callout cm-md-callout-warning is-first is-title is-last");
    expect(lineClass(away, 13)).toBe("cm-md-callout cm-md-callout-teal is-first is-title");
    expect(lineClass(away, 14)).toBe("cm-md-callout cm-md-callout-teal is-last");
    // In its body, it opens, and the last line closes the box.
    const inside = preview(at(10, 3));
    expect(lineClass(inside, 9)).toBe("cm-md-callout cm-md-callout-warning is-first is-title");
    expect(lineClass(inside, 11)).toContain("cm-md-callout cm-md-callout-warning is-last");
    // A plain quote is still a quote.
    expect(lineClass(away, 16)).toBe("cm-md-quote");
  });

  test("its [!type] is the icon away from the first line, and shows, muted, on it", () => {
    const away = preview(at(1));
    // The chevron is after the title (as in Obsidian), inserted where the title ends: it replaces nothing.
    const watchOut = doc.line(9).to;
    expect(onLine(away, 9).flatMap((d) => (d.type === "widget" ? [[text(d), d.from, d.widget]] : []))).toEqual([
      ["[!warning]- ", lineStart(9) + 2, { kind: "callout", icon: "triangle-alert", title: null }],
      ["", watchOut, { kind: "calloutFold", open: false }],
    ]);
    expect(atomicSpans(onLine(away, 9)).map(text)).not.toContain("");
    expect(onLine(away, 13).flatMap((d) => (d.type === "widget" ? [d.widget] : []))).toEqual([{ kind: "callout", icon: "flame", title: "Tip" }]);
    // Open (its body has the cursor), the chevron says so.
    expect(onLine(preview(at(10, 2)), 9).flatMap((d) => (d.type === "widget" ? [d.widget] : []))).toContainEqual({ kind: "calloutFold", open: true });
    const on = preview(at(9, 15));
    expect(onLine(on, 9).filter((d) => d.type === "widget")).toEqual([]);
    expect(onLine(on, 9).flatMap((d) => (d.type === "mark" && d.class === "cm-md-mark" ? [text(d)] : []))).toEqual([">", "[!warning]- "]);
    // The title's own Markdown is live preview as usual.
    expect(onLine(away, 9).some((d) => d.type === "mark" && d.class === "cm-md-strong" && text(d) === "**out**")).toBe(true);
  });

  test("an image beside text hides while the cursor isn't at it; on a line of its own it is left to the block", () => {
    const away = preview(at(1));
    expect(onLine(away, 21).flatMap((d) => (d.type === "hide" ? [text(d)] : []))).toEqual(["![alt|120](shots/a%20b.png)"]);
    expect(onLine(preview(cursor(lineStart(21) + 6)), 21).filter((d) => d.type === "hide")).toEqual([]);
    expect(onLine(away, 20).filter((d) => d.type === "hide")).toEqual([]);
    // A note's embed is untouched.
    expect(onLine(away, 22).filter((d) => d.type === "hide")).toEqual([]);
  });

  test("hidden and replaced ranges never overlap or cross a line, at every cursor position", () => {
    for (let p = 0; p <= SAMPLE.length; p++) {
      const spans = atomicSpans(preview(cursor(p))).sort((a, b) => a.from - b.from);
      for (let i = 0; i < spans.length; i++) {
        if (text(spans[i]).includes("\n")) throw new Error(`cursor at ${p}: ${JSON.stringify(spans[i])} crosses a line`);
        if (i > 0 && spans[i].from < spans[i - 1].to) throw new Error(`cursor at ${p}: overlap`);
        if (spans[i].from < p && spans[i].to > p) throw new Error(`cursor at ${p}: inside ${JSON.stringify(text(spans[i]))}`);
      }
    }
  });
});

describe("a wide table's columns", () => {
  const table = (rows: string[][]) => ({
    header: rows[0].map((text) => ({ from: 0, to: 0, text })),
    rows: rows.slice(1).map((row) => row.map((text) => ({ from: 0, to: 0, text }))),
  });

  test("figures, dates and times are numbers; ordinary words and codes are not", () => {
    for (const value of ["1,240,000", "$0.40", "+12.4%", "−3", "(1,200)", "4.1 %", "12k", "3.5x", "2026-11-30", "30/11/2026", "14:05", "3:30 pm", "1 240 000", "€ 12"]) {
      expect([value, isNumericCell(value)]).toEqual([value, true]);
    }
    for (const value of ["Jane Doe", "M6", "Q1 revenue", "On track", "v1.2 beta", "12 items", "", "-", "N/A"]) {
      expect([value, isNumericCell(value)]).toEqual([value, false]);
    }
  });

  test("a column is numbers, short or text by what all of its cells hold; a short heading stays on one line", () => {
    const columns = tableColumns(
      table([
        ["Region", "Q1 revenue", "Growth vs last year", "Owner", "A heading that runs on longer than most"],
        ["North America (east and west coast)", "1,240,000", "+12.4%", "Jane Doe", "**ok**"],
        ["Europe", "980,000", "", "John Smith", "`x`"],
      ]),
    );
    expect(columns.map((c) => c.kind)).toEqual(["text", "number", "number", "short", "short"]);
    expect(columns.map((c) => c.headerNowrap)).toEqual([true, true, true, true, false]);
    // Cells are read as they show: marks don't count toward a cell's length.
    expect(tableColumns(table([["A"], ["**sixteen chars!!**"]]))[0].kind).toBe("short");
    expect(tableColumns(table([["A"], ["seventeen chars!!"]]))[0].kind).toBe("text");
    // An empty column is short, not numbers.
    expect(tableColumns(table([["A"], [""]]))[0].kind).toBe("short");
  });

  test("the fades show on the sides with more beyond them", () => {
    expect(scrollEdges(0, 300, 300)).toEqual({ start: false, end: false });
    expect(scrollEdges(0, 300, 900)).toEqual({ start: false, end: true });
    expect(scrollEdges(250, 300, 900)).toEqual({ start: true, end: true });
    expect(scrollEdges(600, 300, 900)).toEqual({ start: true, end: false });
    // Fractional widths leave a pixel of slack at each end.
    expect(scrollEdges(0.5, 300, 300.8)).toEqual({ start: false, end: false });
  });
});

describe("blocks inside callouts, quotes and lists", () => {
  const FRAMED = [
    "> [!note] Parts", //                1
    "> | Part | Qty |",
    "> |---|---:|",
    "> | Bolt | 12 |",
    ">", //                              5
    "> ![[pic.png]]",
    "",
    "> [!faq]- Folded",
    "> ![[pic.png]]",
    ">", //                              10
    "> | a | b |",
    "> |---|---|",
    "",
    "- item",
    "  | a | b |", //                    15
    "  |---|---|",
    "- [ ] ![[pic.png]] done",
    "",
    "> quote",
    "> > ![[pic.png]]", //               20
    "",
    "> [!tip] Nested",
    "> > | x | y |",
    "> > |---|---|",
    "", //                               25
    "> - in a list in a quote",
    ">   | x | y |",
    ">   |---|---|",
    "",
    "> [!info] Picture last", //         30
    "> Text then ![[pic.png]]",
  ].join("\n");
  const fdoc = stringDoc(FRAMED);
  const ftree = noteParser.parse(FRAMED);
  const ffound = findBlocks(fdoc, ftree);
  const fline = (pos: number) => fdoc.lineAt(pos).number;
  const fstart = (n: number) => fdoc.line(n).from;
  const flayout = (selections: Span[], flipped: number[] = []) =>
    blockLayout(fdoc, ffound, selections, { focused: true, source, isOpen: (c) => (c.fold !== "-") !== flipped.includes(c.from) });

  test("a quote's marks are not part of a row", () => {
    expect(quotePrefixLength("> | a |", 1)).toBe(2);
    expect(quotePrefixLength("> > | a |", 2)).toBe(4);
    expect(quotePrefixLength(">| a |", 1)).toBe(1);
    expect(quotePrefixLength("| a |", 1)).toBe(0);
    const quoted = parseTable(fdoc, fstart(2), fstart(4), 1)!;
    expect(quoted.header.map((c) => FRAMED.slice(c.from, c.to))).toEqual(["Part", "Qty"]);
    expect(quoted.align).toEqual([null, "right"]);
    expect(quoted.rows[0].map((c) => FRAMED.slice(c.from, c.to))).toEqual(["Bolt", "12"]);
  });

  test("where a list item's text starts, as the preview draws its first line", () => {
    expect(listTextCols("- item")).toBe(2);
    expect(listTextCols("  - item")).toBe(4);
    expect(listTextCols("12. item")).toBe(4);
    expect(listTextCols("- [ ] task")).toBe(CHECKBOX_COLS + 1); // the box alone stands for the marker
    expect(listTextCols("1. [x] task")).toBe(3 + CHECKBOX_COLS + 1);
    expect(listTextCols("\tcontinued")).toBe(4);
    expect(listTextCols("plain")).toBe(0);
  });

  test("each table and picture knows what it sits in; a mixture stays as typed", () => {
    expect(ffound.tables.map((t) => [fline(t.from), fline(t.to), t.container])).toEqual([
      [2, 4, { kind: "callout", from: 0 }],
      [11, 12, { kind: "callout", from: fstart(8) }],
      [15, 16, { kind: "list", cols: 2 }],
      // Not the callout's nested quote (22–24) nor the list in a quote (26–28).
    ]);
    expect(ffound.images.map((i) => [fline(i.from), i.container])).toEqual([
      [6, { kind: "callout", from: 0 }],
      [9, { kind: "callout", from: fstart(8) }],
      [17, { kind: "list", cols: CHECKBOX_COLS + 1 }],
      [20, { kind: "quote", depth: 2 }],
      [31, { kind: "callout", from: fstart(30) }],
    ]);
  });

  test("a table or a picture in a callout is drawn in its tint, closing the box when it ends it", () => {
    const away = flayout(cursor(fstart(18)));
    expect(away.tables.map((t) => [fline(t.from), t.frame])).toEqual([
      [2, { kind: "callout", color: "blue", last: false }],
      [15, { kind: "list", cols: 2 }],
    ]);
    expect(away.imageLines.map((l) => [fline(l.from), l.only, imagesBelow(l), l.frame])).toEqual([
      [6, true, false, { kind: "callout", color: "blue", last: true }],
      [17, false, true, { kind: "list", cols: CHECKBOX_COLS + 1 }],
      // A quoted line of nothing but pictures is pictures only: its `>`s are the bar.
      [20, true, false, { kind: "quote", depth: 2 }],
      [31, false, true, { kind: "callout", color: "blue", last: true }],
    ]);
    // Nothing is drawn in a folded callout's hidden body; opened, it is, and its table ends the box.
    expect(away.collapsed.map((c) => fline(c.from))).toEqual([8]);
    const opened = flayout(cursor(fstart(18)), [fstart(8)]);
    expect(opened.tables.find((t) => fline(t.from) === 11)?.frame).toEqual({ kind: "callout", color: "orange", last: true });
    expect(opened.imageLines.find((l) => fline(l.from) === 9)?.frame).toEqual({ kind: "callout", color: "orange", last: false });
  });

  test("a callout's last line with pictures under it leaves the box to them", () => {
    const below = new Set(flayout(cursor(fstart(18))).imageLines.filter(imagesBelow).map((l) => l.from));
    const decos = livePreview(fdoc, ftree, cursor(fstart(18)), { blockBelow: (from) => below.has(from) });
    const classOf = (n: number) => (decos.find((d) => d.type === "line" && d.from === fstart(n)) as { class: string } | undefined)?.class ?? "";
    expect(classOf(31)).not.toContain("is-last");
    expect(classOf(4)).not.toContain("is-last");
    // Without pictures under it, the last line closes the box as before.
    expect(livePreview(fdoc, ftree, cursor(fstart(18))).some((d) => d.type === "line" && d.from === fstart(31) && d.class.includes("is-last"))).toBe(true);
  });

  test("a raw quoted table shows every line's quote mark, so its columns line up as typed", () => {
    const inside = livePreview(fdoc, ftree, cursor(fstart(3) + 4));
    for (const n of [2, 3, 4]) expect([n, inside.some((d) => d.type === "mark" && d.class === "cm-md-mark" && d.from === fstart(n))]).toEqual([n, true]);
    expect(inside.some((d) => d.type === "hide" && d.from >= fstart(2) && d.from <= fdoc.line(4).to)).toBe(false);
    // Off the table, a body line's `>` hides as any quote's does.
    expect(inside.some((d) => d.type === "hide" && d.from === fstart(6))).toBe(true);
  });

  test("a quote inside a callout is drawn inside its box", () => {
    const away = livePreview(fdoc, ftree, cursor(fstart(18)));
    const classOf = (n: number) => (away.find((d) => d.type === "line" && d.from === fstart(n)) as { class: string } | undefined)?.class ?? "";
    // (Its table, in a mixture of a callout and a quote, stays as typed.)
    expect(classOf(23)).toBe("cm-md-callout cm-md-callout-teal cm-md-callout-quote cm-md-table");
    expect(classOf(24)).toBe("cm-md-callout cm-md-callout-teal is-last cm-md-callout-quote cm-md-table");
    // A plain quote's nested quote keeps the quote's bars.
    expect(classOf(20)).toBe("cm-md-quote cm-md-quote-2");
  });

  test("the fold keys fold or open the callout the cursor is in", () => {
    const faq = ffound.callouts.find((c) => c.type === "faq")!;
    expect(faq.titleTo).toBe(fdoc.line(8).to);
    // On its title: opening flips it; folding a folded one does nothing but takes the key.
    expect(calloutFoldAction(ffound.callouts, [], cursor(fstart(8) + 3), false)).toEqual({ flip: faq.from });
    expect(calloutFoldAction(ffound.callouts, [], cursor(fstart(8) + 3), true)).toEqual({ flip: null });
    // Open, folded from its body: the cursor goes to the end of the title, or the body would stay open.
    expect(calloutFoldAction(ffound.callouts, [faq.from], cursor(fstart(9) + 2), true)).toEqual({ flip: faq.from, cursor: faq.titleTo });
    // A callout without a fold sign, or no callout: the key goes on to whatever else it does.
    expect(calloutFoldAction(ffound.callouts, [], cursor(fstart(2) + 2), true)).toBeNull();
    expect(calloutFoldAction(ffound.callouts, [], cursor(fstart(14)), true)).toBeNull();
  });

  test("a title's trailing spaces come before the chevron", () => {
    const one = calloutAt(stringDoc("> [!faq]- Title   "), 0, 18)!;
    expect(one.titleTo).toBe("> [!faq]- Title".length);
    const bare = calloutAt(stringDoc("> [!faq]-"), 0, 9)!;
    expect(bare.titleTo).toBe(bare.markerTo);
  });
});
