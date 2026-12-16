// The notes editor's live-preview rules (apps/web/src/components/notes/editor/). They are plain
// functions over a document and its syntax tree, tested here without a browser or CodeMirror.
//
// The rules are Obsidian's: what shows its raw marks is the element the cursor is at, not the whole
// line; a heading's #, a quote's > and a rule follow the cursor's line; a list's marker and a task's
// box stay drawn while the item's text is edited.
import { describe, expect, test } from "bun:test";
import {
  atomicSpans,
  livePreview,
  rawBlocks,
  replacement,
  stringDoc,
  toggleTask,
  type Deco,
  type PreviewOptions,
  type Span,
} from "../../../apps/web/src/components/notes/editor/livePreview";
import { frontMatterRange, noteParser } from "../../../apps/web/src/components/notes/editor/noteSyntax";

const SAMPLE = [
  "---", //                                              1
  "title: Returns",
  "tags: [policy]",
  "---",
  "# Returns policy", //                                 5
  "",
  "Some **bold**, *soft*, ~~gone~~, ==lit== and `code` with a [link](https://example.com \"t\").",
  "See [[Pricing]] and [[Ideas/Roadmap#Q1|the roadmap]] or [[Missing]]. #ops #ops/returns",
  "",
  "- first item", //                                     10
  "  continued here",
  "  - [ ] nested task",
  "  - [x] done task",
  "1. numbered",
  "", //                                                 15
  "> quoted line",
  "> > deeper",
  "",
  "```ts",
  "const a = **not bold**;", //                          20
  "```",
  "",
  "---",
  "",
  "| a | b |", //                                        25
  "| - | - |",
  "| **1** | 2 |",
  "",
  "Last line \\*escaped\\* <https://rye.example>",
].join("\n");

const doc = stringDoc(SAMPLE);
const tree = noteParser.parse(SAMPLE);
const lineStart = (n: number) => doc.line(n).from;
const cursor = (pos: number): Span[] => [{ from: pos, to: pos }];
const at = (n: number, offset = 0): Span[] => cursor(lineStart(n) + offset);
/** The position of `needle` on line `n`, plus `offset`. */
const pos = (n: number, needle: string, offset = 0) => {
  const found = doc.line(n).text.indexOf(needle);
  if (found < 0) throw new Error(`no ${needle} on line ${n}`);
  return lineStart(n) + found + offset;
};
const preview = (selections: Span[], options: PreviewOptions = {}) => livePreview(doc, tree, selections, options);
const text = (span: { from: number; to: number }) => SAMPLE.slice(span.from, span.to);
const onLine = (decos: Deco[], n: number) => decos.filter((d) => d.from >= doc.line(n).from && d.from <= doc.line(n).to);
const hidden = (decos: Deco[], n: number) => onLine(decos, n).filter((d) => d.type === "hide").map(text);
/** The marks shown muted (revealed syntax) on a line. */
const shown = (decos: Deco[], n: number) => onLine(decos, n).filter((d) => d.type === "mark" && d.class === "cm-md-mark").map(text);
const widgets = (decos: Deco[], n: number) => onLine(decos, n).flatMap((d) => (d.type === "widget" ? [[text(d), d.widget.kind]] : []));
const lineDeco = (decos: Deco[], n: number) => decos.find((d) => d.type === "line" && d.from === lineStart(n)) as Extract<Deco, { type: "line" }> | undefined;
const linesOf = (spans: Span[]) => spans.map((s) => [doc.lineAt(s.from).number, doc.lineAt(s.to).number]);
/** The preview of a one-off document, with the cursor at `pos` (or without focus when it is left out). */
const previewOf = (source: string, cursorAt?: number) =>
  livePreview(stringDoc(source), noteParser.parse(source), cursorAt === undefined ? [] : cursor(cursorAt), { focused: cursorAt !== undefined }).map((d) =>
    "to" in d ? { ...d, text: source.slice(d.from, d.to) } : d,
  );

const AWAY = at(6);
const LINE_7_MARKS = ["**", "**", "*", "*", "~~", "~~", "==", "==", "`", "`", "[", '](https://example.com "t")'];
/** The inline elements of line 7, as written. */
const LINE_7_ELEMENTS = ["**bold**", "*soft*", "~~gone~~", "==lit==", "`code`", '[link](https://example.com "t")'];

describe("blocks that are raw as a whole", () => {
  test("a code block, while the cursor is anywhere in it, and not from the line after", () => {
    for (const line of [19, 20, 21]) expect(linesOf(rawBlocks(doc, tree, at(line)))).toEqual([[19, 21]]);
    expect(rawBlocks(doc, tree, at(22))).toEqual([]);
    expect(rawBlocks(doc, tree, at(18))).toEqual([]);
    // A selection that reaches into it takes all of it.
    expect(linesOf(rawBlocks(doc, tree, [{ from: lineStart(17), to: lineStart(20) + 2 }]))).toEqual([[19, 21]]);
    expect(linesOf(rawBlocks(doc, tree, [{ from: lineStart(20) + 2, to: lineStart(17) }]))).toEqual([[19, 21]]);
  });

  test("a table and the front matter; nothing else is a block", () => {
    for (const line of [25, 26, 27]) expect(linesOf(rawBlocks(doc, tree, at(line)))).toEqual([[25, 27]]);
    for (const line of [1, 2, 3, 4]) expect(linesOf(rawBlocks(doc, tree, at(line)))).toEqual([[1, 4]]);
    for (const line of [5, 7, 10, 12, 16, 23]) expect(rawBlocks(doc, tree, at(line, 1))).toEqual([]);
    expect(linesOf(rawBlocks(doc, tree, [...at(2), ...at(20), ...at(7)]))).toEqual([[1, 4], [19, 21]]);
  });

  test("an editor without focus has none", () => {
    expect(rawBlocks(doc, tree, at(20), false)).toEqual([]);
  });

  test("its fences give way to the language away from it, and nothing inside is Markdown", () => {
    const away = preview(AWAY);
    expect(onLine(away, 19).filter((d) => d.type === "widget")).toEqual([{ type: "widget", from: lineStart(19), to: doc.line(19).to, widget: { kind: "codeinfo", lang: "ts" } }]);
    expect(hidden(away, 21)).toEqual(["```"]);
    expect(onLine(away, 20).filter((d) => d.type !== "line")).toEqual([]);
    expect([19, 20, 21].map((n) => lineDeco(away, n)?.class)).toEqual(["cm-md-codeblock is-first is-fence", "cm-md-codeblock", "cm-md-codeblock is-last is-fence"]);
    // With the cursor inside, both fences are back.
    const inside = preview(at(20, 3));
    expect([19, 20, 21].flatMap((n) => onLine(inside, n).filter((d) => d.type === "hide" || d.type === "widget"))).toEqual([]);
    expect(shown(inside, 19)).toEqual(["```ts"]);
  });

  test("front matter and tables stay as typed", () => {
    const away = preview(AWAY);
    for (const line of [1, 2, 3, 4, 25, 26, 27]) expect(onLine(away, line).filter((d) => d.type !== "line")).toEqual([]);
    expect([1, 2, 4].map((n) => lineDeco(away, n)?.class)).toEqual(["cm-md-frontmatter is-first", "cm-md-frontmatter", "cm-md-frontmatter is-last"]);
    expect(lineDeco(away, 27)?.class).toBe("cm-md-table");
  });
});

describe("inline elements reveal one at a time", () => {
  test("away from the line, every mark is hidden", () => {
    const away = preview(AWAY);
    expect(hidden(away, 7)).toEqual(LINE_7_MARKS);
    expect(shown(away, 7)).toEqual([]);
  });

  test("the cursor on the line, in plain text, still reveals nothing", () => {
    for (const offset of [0, 2, pos(7, " and ", 2) - lineStart(7), doc.line(7).text.length]) {
      expect(hidden(preview(at(7, offset)), 7)).toEqual(LINE_7_MARKS);
    }
  });

  test("inside one element, only that element's marks show", () => {
    const inBold = preview(cursor(pos(7, "bold", 2)));
    expect(shown(inBold, 7)).toEqual(["**", "**"]);
    expect(hidden(inBold, 7)).toEqual(LINE_7_MARKS.slice(2));

    const inCode = preview(cursor(pos(7, "code", 1)));
    expect(shown(inCode, 7)).toEqual(["`", "`"]);
    expect(hidden(inCode, 7)).toEqual(LINE_7_MARKS.filter((mark) => mark !== "`"));
  });

  test("right at its edge too, and not one character further", () => {
    const from = pos(7, "**bold**");
    const to = from + "**bold**".length;
    expect(shown(preview(cursor(from)), 7)).toEqual(["**", "**"]);
    expect(shown(preview(cursor(to)), 7)).toEqual(["**", "**"]);
    expect(shown(preview(cursor(from - 1)), 7)).toEqual([]);
    expect(shown(preview(cursor(to + 1)), 7)).toEqual([]);
  });

  test("walking along the line reveals each element as the cursor reaches it, and only it", () => {
    const line = doc.line(7);
    const spans = LINE_7_ELEMENTS.map((element) => ({ element, from: pos(7, element), to: pos(7, element) + element.length }));
    let revealedSomewhere = 0;
    for (let p = line.from; p <= line.to; p++) {
      const decos = preview(cursor(p));
      for (const span of spans) {
        const touched = p >= span.from && p <= span.to;
        const inside = (d: Deco) => "to" in d && d.from >= span.from && d.to <= span.to;
        const hides = decos.filter((d) => d.type === "hide" && inside(d)).length;
        const marks = decos.filter((d) => d.type === "mark" && d.class === "cm-md-mark" && inside(d)).length;
        if (touched ? hides !== 0 || marks < 2 : hides < 2 || marks !== 0) {
          throw new Error(`cursor at column ${p - line.from}: ${span.element} is ${touched ? "not revealed" : "revealed"} (${hides} hidden, ${marks} shown)`);
        }
        if (touched) revealedSomewhere++;
      }
    }
    expect(revealedSomewhere).toBe(LINE_7_ELEMENTS.reduce((sum, element) => sum + element.length + 1, 0));
  });

  test("a selection reveals every element it reaches into", () => {
    const selection = [{ from: pos(7, "bold", 1), to: pos(7, "gone", 2) }];
    expect(shown(preview(selection), 7)).toEqual(["**", "**", "*", "*", "~~", "~~"]);
    // Dragged the other way, the same.
    expect(shown(preview([{ from: selection[0].to, to: selection[0].from }]), 7)).toEqual(["**", "**", "*", "*", "~~", "~~"]);
  });

  test("a revealed element keeps its formatting: the marks only appear beside it", () => {
    const styled = (decos: Deco[]) => onLine(decos, 7).flatMap((d) => (d.type === "mark" && /cm-md-(strong|em|strike|highlight|code)\b/.test(d.class) ? [`${text(d)}:${d.class}`] : []));
    const away = styled(preview(AWAY));
    expect(away).toEqual(["**bold**:cm-md-strong", "*soft*:cm-md-em", "~~gone~~:cm-md-strike", "==lit==:cm-md-highlight", "`code`:cm-md-code"]);
    for (const element of LINE_7_ELEMENTS) expect(styled(preview(cursor(pos(7, element, 2))))).toEqual(away);
    // The marks sit inside the styled range, so they take its style (bold ** beside bold text).
    const inBold = preview(cursor(pos(7, "bold", 2)));
    const strong = onLine(inBold, 7).find((d) => d.type === "mark" && d.class === "cm-md-strong") as Span;
    for (const mark of onLine(inBold, 7).filter((d) => d.type === "mark" && d.class === "cm-md-mark") as Span[]) {
      expect(mark.from >= strong.from && mark.to <= strong.to).toBe(true);
    }
  });

  test("a link: its text is a link either way; brackets and address show only with the cursor in it", () => {
    const linkMark = (decos: Deco[]) => onLine(decos, 7).find((d) => d.type === "mark" && d.class.includes("cm-md-link")) as Extract<Deco, { type: "mark" }>;
    const away = linkMark(preview(AWAY));
    expect(text(away)).toBe("link");
    // Rendered, a click follows it.
    expect(away.class).toBe("cm-md-link cm-md-live");
    expect(away.attrs).toEqual({ "data-href": "https://example.com" });

    for (const needle of ["[link]", "link", "example.com", '"t")']) {
      const inside = preview(cursor(pos(7, needle, 1)));
      const link = linkMark(inside);
      expect(text(link)).toBe("link");
      expect(link.class).toBe("cm-md-link");
      expect(link.attrs).toEqual({ "data-href": "https://example.com" });
      expect(shown(inside, 7)).toEqual(["[", '](https://example.com "t")']);
      expect(hidden(inside, 7)).toEqual(LINE_7_MARKS.slice(0, 10));
    }
  });

  test("wikilinks: only the one the cursor is in shows its brackets and target", () => {
    const away = preview(AWAY);
    expect(hidden(away, 8)).toEqual(["[[", "]]", "[[Ideas/Roadmap#Q1|", "]]", "[[", "]]"]);
    const links = (decos: Deco[]) => onLine(decos, 8).filter((d) => d.type === "mark" && d.class.includes("cm-md-wikilink")) as Extract<Deco, { type: "mark" }>[];
    expect(links(away).map(text)).toEqual(["Pricing", "the roadmap", "Missing"]);
    expect(links(away).map((l) => l.attrs?.["data-wikilink"])).toEqual(["Pricing", "Ideas/Roadmap#Q1", "Missing"]);
    expect(links(away).every((l) => l.class.includes("cm-md-live"))).toBe(true);

    const inRoadmap = preview(cursor(pos(8, "the roadmap", 4)));
    expect(hidden(inRoadmap, 8)).toEqual(["[[", "]]", "[[", "]]"]);
    expect(shown(inRoadmap, 8)).toEqual(["[[", "]]"]);
    // All of it shows, target included, and it is still styled as the link it is.
    expect(links(inRoadmap).map(text)).toEqual(["Pricing", "Ideas/Roadmap#Q1|the roadmap", "Missing"]);
    expect(links(inRoadmap).map((l) => l.class.includes("cm-md-live"))).toEqual([true, false, true]);
  });

  test("a link that leads nowhere is marked, when the editor can tell", () => {
    const known = preview(AWAY, { linkExists: (target) => target !== "Missing" });
    const links = onLine(known, 8).filter((d) => d.type === "mark" && d.class.includes("cm-md-wikilink")) as Extract<Deco, { type: "mark" }>[];
    expect(links.map((l) => l.class.includes("is-unresolved"))).toEqual([false, false, true]);
  });

  test("an escape's backslash and an autolink's brackets", () => {
    expect(hidden(preview(AWAY), 29)).toEqual(["\\", "\\", "<", ">"]);
    const atFirst = preview(cursor(pos(29, "\\*escaped", 1)));
    expect(shown(atFirst, 29)).toEqual(["\\"]);
    expect(hidden(atFirst, 29)).toEqual(["\\", "<", ">"]);
    const inAddress = preview(cursor(pos(29, "rye.example", 3)));
    expect(shown(inAddress, 29)).toEqual(["<", ">"]);
    expect(hidden(inAddress, 29)).toEqual(["\\", "\\"]);
    // The end of the line is the autolink's edge.
    expect(shown(preview(cursor(doc.line(29).to)), 29)).toEqual(["<", ">"]);
  });

  test("tags are styled wherever the cursor is", () => {
    for (const selection of [AWAY, at(8, 3), cursor(pos(8, "#ops", 2))]) {
      const tags = onLine(preview(selection), 8).filter((d) => d.type === "mark" && d.class === "cm-md-tag") as Extract<Deco, { type: "mark" }>[];
      expect(tags.map((t) => [text(t), t.attrs?.["data-tag"]])).toEqual([["#ops", "ops"], ["#ops/returns", "ops/returns"]]);
    }
  });

  test("an editor without focus reveals nothing, wherever its cursor was left", () => {
    const unfocused = preview(cursor(pos(7, "bold", 2)), { focused: false });
    expect(hidden(unfocused, 7)).toEqual(LINE_7_MARKS);
    expect(hidden(preview(at(5, 4), { focused: false }), 5)).toEqual(["# "]);
    expect(widgets(preview(at(12), { focused: false }), 12)).toEqual([["[ ]", "checkbox"]]);
  });
});

describe("headings, quotes and rules follow the cursor's line", () => {
  test("a heading's mark hides with its space, and shows with the cursor anywhere on the line", () => {
    expect(hidden(preview(AWAY), 5)).toEqual(["# "]);
    for (const offset of [0, 1, 2, 9, doc.line(5).text.length]) {
      const on = preview(at(5, offset));
      expect(hidden(on, 5)).toEqual([]);
      expect(shown(on, 5)).toEqual(["#"]);
    }
  });

  test("the line is the same heading either way: its mark takes the heading's size, not the other way round", () => {
    expect(lineDeco(preview(AWAY), 5)).toEqual({ type: "line", from: lineStart(5), class: "cm-md-h cm-md-h1" });
    expect(lineDeco(preview(at(5, 4)), 5)).toEqual({ type: "line", from: lineStart(5), class: "cm-md-h cm-md-h1" });
  });

  test("bold inside a heading reveals by itself: the ### showing doesn't show the **", () => {
    const source = "### A **bold** heading ###";
    const marks = (cursorAt?: number) => previewOf(source, cursorAt).flatMap((d) => (d.type === "hide" || (d.type === "mark" && d.class === "cm-md-mark") ? [`${d.type}:${(d as { text: string }).text}`] : []));
    expect(marks()).toEqual(["hide:### ", "hide:**", "hide:**", "hide: ###"]);
    // On the line, in its plain text: the heading's marks, not the bold's.
    expect(marks(source.indexOf("heading") + 3)).toEqual(["mark:###", "hide:**", "hide:**", "mark:###"]);
    // In the bold word: both.
    expect(marks(source.indexOf("bold") + 2)).toEqual(["mark:###", "mark:**", "mark:**", "mark:###"]);
    // And the line class is the heading's throughout.
    for (const cursorAt of [undefined, 3, source.indexOf("bold") + 2]) {
      expect(previewOf(source, cursorAt).find((d) => d.type === "line")).toMatchObject({ class: "cm-md-h cm-md-h3" });
    }
  });

  test("a quote's marks", () => {
    const away = preview(AWAY);
    expect(hidden(away, 16)).toEqual(["> "]);
    expect(hidden(away, 17)).toEqual(["> ", "> "]);
    expect(lineDeco(away, 16)?.class).toBe("cm-md-quote");
    expect(lineDeco(away, 17)?.class).toBe("cm-md-quote cm-md-quote-2");
    const on = preview(at(17, 6));
    expect(hidden(on, 17)).toEqual([]);
    expect(shown(on, 17)).toEqual([">", ">"]);
    // The quote line above is not the cursor's.
    expect(hidden(on, 16)).toEqual(["> "]);
    expect(lineDeco(on, 17)?.class).toBe("cm-md-quote cm-md-quote-2");
  });

  test("a rule", () => {
    expect(onLine(preview(AWAY), 23).filter((d) => d.type === "widget")).toEqual([{ type: "widget", from: lineStart(23), to: lineStart(23) + 3, widget: { kind: "rule" } }]);
    expect(widgets(preview(at(23, 1)), 23)).toEqual([]);
    expect(shown(preview(at(23, 1)), 23)).toEqual(["---"]);
  });
});

describe("list markers stay drawn while the item is edited", () => {
  test("a bullet: drawn with the cursor in the item's text, raw only with the cursor on the marker", () => {
    // "- first item": the text starts at column 2.
    for (const offset of [2, 3, 7, doc.line(10).text.length]) {
      const editing = preview(at(10, offset));
      expect(widgets(editing, 10)).toEqual([["-", "bullet"]]);
      expect(onLine(editing, 10).some((d) => d.type === "mark" && d.class === "cm-md-list-mark")).toBe(false);
    }
    for (const offset of [0, 1]) {
      const onMarker = preview(at(10, offset));
      expect(widgets(onMarker, 10)).toEqual([]);
      expect(onLine(onMarker, 10).filter((d) => d.type === "mark" && d.class === "cm-md-list-mark").map(text)).toEqual(["-"]);
    }
    // The text doesn't move either way: a bullet is as wide as the dash it stands for.
    expect(lineDeco(preview(at(10, 5)), 10)).toEqual({ type: "line", from: lineStart(10), class: "cm-md-li", cols: 2 });
    expect(lineDeco(preview(at(10, 0)), 10)).toEqual({ type: "line", from: lineStart(10), class: "cm-md-li", cols: 2 });
  });

  test("a task: at every position on its line, the box is drawn unless the cursor is in the `- [ ] ` prefix", () => {
    // "  - [ ] nested task": the text starts at column 8.
    const line = doc.line(12);
    const textStart = line.text.indexOf("nested");
    expect(textStart).toBe(8);
    for (let offset = 0; offset <= line.text.length; offset++) {
      const decos = preview(at(12, offset));
      const drawn = widgets(decos, 12);
      if (offset >= textStart) {
        expect(drawn).toEqual([["[ ]", "checkbox"]]);
        expect(hidden(decos, 12)).toEqual(["- "]);
        expect(lineDeco(decos, 12)).toEqual({ type: "line", from: line.from, class: "cm-md-li cm-md-task", cols: 5 });
      } else {
        expect(drawn).toEqual([]);
        expect(hidden(decos, 12)).toEqual([]);
        expect(onLine(decos, 12).filter((d) => d.type === "mark" && d.class === "cm-md-list-mark").map(text)).toEqual(["-", "[ ]"]);
        // Raw, the prefix is all eight of its characters wide.
        expect(lineDeco(decos, 12)).toEqual({ type: "line", from: line.from, class: "cm-md-li cm-md-task", cols: 8 });
      }
    }
  });

  test("a done task stays struck through, box drawn, while its text is edited", () => {
    const editing = preview(cursor(pos(13, "done task", 4)));
    expect(widgets(editing, 13)).toEqual([["[x]", "checkbox"]]);
    expect((onLine(editing, 13).find((d) => d.type === "widget") as Extract<Deco, { type: "widget" }>).widget).toEqual({ kind: "checkbox", checked: true });
    expect(lineDeco(editing, 13)?.class).toBe("cm-md-li cm-md-task is-done");
    expect(onLine(editing, 13).find((d) => d.type === "mark" && d.class === "cm-md-task-done")).toMatchObject({ from: lineStart(13) + 8, to: doc.line(13).to });
  });

  test("a selection that covers the prefix shows it; one within the text doesn't", () => {
    expect(widgets(preview([{ from: lineStart(11) + 4, to: pos(12, "nested", 3) }]), 12)).toEqual([]);
    expect(widgets(preview([{ from: pos(12, "nested", 1), to: pos(12, "task", 2) }]), 12)).toEqual([["[ ]", "checkbox"]]);
  });

  test("a number stays a number; other lines of the list are untouched by the cursor", () => {
    const away = preview(AWAY);
    expect(widgets(away, 14)).toEqual([]);
    expect(onLine(away, 14).filter((d) => d.type === "mark" && d.class === "cm-md-list-mark").map(text)).toEqual(["1."]);
    expect(lineDeco(away, 14)).toEqual({ type: "line", from: lineStart(14), class: "cm-md-li", cols: 3 });
    // With the cursor on the nested task's marker, its neighbours keep theirs drawn.
    const onMarker = preview(at(12, 3));
    expect(widgets(onMarker, 10)).toEqual([["-", "bullet"]]);
    expect(widgets(onMarker, 13)).toEqual([["[x]", "checkbox"]]);
  });

  test("a list line's prefix is measured in columns, for its hanging indent", () => {
    const away = preview(AWAY);
    // A continuation line hangs from where the item's text starts.
    expect(lineDeco(away, 11)).toEqual({ type: "line", from: lineStart(11), class: "cm-md-li-cont", cols: 2 });
    // Two spaces, a checkbox (two columns), a space.
    expect(lineDeco(away, 12)).toEqual({ type: "line", from: lineStart(12), class: "cm-md-li cm-md-task", cols: 5 });
    const prefix = onLine(away, 12).find((d) => d.type === "mark" && d.class === "cm-md-prefix");
    expect(text(prefix as Span)).toBe("  - [ ] ");
  });
});

describe("what holds wherever the cursor is", () => {
  const everyPosition = Array.from({ length: SAMPLE.length + 1 }, (_, p) => p);

  test("no hidden or replaced range touches the cursor: it is never inside one, nor beside one", () => {
    for (const p of everyPosition) {
      for (const span of atomicSpans(preview(cursor(p)))) {
        if (span.from <= p && span.to >= p) throw new Error(`cursor at ${p} (line ${doc.lineAt(p).number}): ${JSON.stringify(text(span))} is hidden at the cursor`);
      }
    }
  });

  test("hidden and replaced ranges never overlap, and never cross a line", () => {
    for (const p of everyPosition) {
      const spans = atomicSpans(preview(cursor(p))).sort((a, b) => a.from - b.from);
      for (let i = 0; i < spans.length; i++) {
        expect(text(spans[i])).not.toContain("\n");
        if (i > 0 && spans[i].from < spans[i - 1].to) throw new Error(`cursor at ${p}: ${JSON.stringify(spans[i - 1])} overlaps ${JSON.stringify(spans[i])}`);
      }
    }
  });

  test("the classes that set a line's height never depend on it, so nothing jumps", () => {
    const sized = (decos: Deco[]) =>
      decos
        .flatMap((d) => (d.type === "line" ? [`${d.from}:${d.class.split(" ").filter((c) => /^(cm-md-h\d?|cm-md-codeblock|cm-md-frontmatter|cm-md-quote(-\d)?|cm-md-table|is-first|is-last|is-fence)$/.test(c)).join(" ")}`] : []))
        .filter((entry) => !entry.endsWith(":"));
    const rendered = sized(preview([], { focused: false }));
    for (const p of everyPosition) {
      if (JSON.stringify(sized(preview(cursor(p)))) !== JSON.stringify(rendered)) throw new Error(`cursor at ${p}: a line's size changed`);
    }
  });

  test("nor do the styles of inline text", () => {
    const styled = (decos: Deco[]) => decos.flatMap((d) => (d.type === "mark" && /cm-md-(strong|em|strike|highlight|code|tag)\b/.test(d.class) ? [`${d.from}-${d.to}:${d.class}`] : []));
    const rendered = JSON.stringify(styled(preview([], { focused: false })));
    for (const p of everyPosition) {
      if (JSON.stringify(styled(preview(cursor(p)))) !== rendered) throw new Error(`cursor at ${p}: an inline style changed`);
    }
  });

  test("a cursor in plain text changes nothing at all: the same decorations as without focus", () => {
    const unfocused = JSON.stringify(preview([], { focused: false }));
    for (const p of [lineStart(6), pos(7, "Some", 2), pos(7, " and ", 3), pos(8, "See", 1), pos(11, "continued", 3), pos(14, "numbered", 3)]) {
      expect(JSON.stringify(preview(cursor(p)))).toBe(unfocused);
    }
    // Editing an item's text is the same as not being there, too.
    expect(JSON.stringify(preview(cursor(pos(10, "first", 2))))).toBe(unfocused);
    expect(JSON.stringify(preview(cursor(pos(12, "nested", 2))))).toBe(unfocused);
  });

  test("only the visible ranges are decorated", () => {
    const viewport = [{ from: lineStart(10), to: doc.line(14).to }];
    const decos = preview(at(1), { viewport });
    expect(decos.length).toBeGreaterThan(5);
    for (const deco of decos) {
      expect(deco.from).toBeGreaterThanOrEqual(lineStart(10));
      expect(deco.from).toBeLessThanOrEqual(doc.line(14).to);
    }
    // And they are the same ones the whole document gets for those lines.
    const whole = preview(at(1)).filter((d) => d.from >= lineStart(10) && d.from <= doc.line(14).to);
    expect(decos).toEqual(whole);
  });
});

describe("syntax", () => {
  const names = (source: string) => {
    const found: string[] = [];
    noteParser.parse(source).iterate({ enter: (n) => void (/^(Wikilink|Embed|Hashtag|Highlight|Link|Image|InlineCode|ATXHeading\d)$/.test(n.name) && found.push(`${n.name}:${source.slice(n.from, n.to)}`)) });
    return found;
  };

  test("wikilinks and embeds, ahead of ordinary links", () => {
    expect(names("[[A]] ![[img.png]] [[B|c]] [x](y) [[unclosed")).toEqual(["Wikilink:[[A]]", "Embed:![[img.png]]", "Wikilink:[[B|c]]", "Link:[x](y)"]);
    expect(names("[[ ]] [[a\nb]]").filter((name) => name.startsWith("Wikilink"))).toEqual([]);
    expect(names("`[[in code]]`")).toEqual(["InlineCode:`[[in code]]`"]);
  });

  test("tags, and what only looks like one", () => {
    expect(names("#a #b/c #Übung x#no #123 #1a C# a&#x; (#paren)")).toEqual(["Hashtag:#a", "Hashtag:#b/c", "Hashtag:#Übung", "Hashtag:#1a", "Hashtag:#paren"]);
    expect(names("#tag at the start")).toEqual(["Hashtag:#tag"]);
    expect(names("# Heading #tag")).toEqual(["ATXHeading1:# Heading #tag", "Hashtag:#tag"]);
    expect(names("[t](https://a.b/#frag) https://a.b/#frag")).toEqual(["Link:[t](https://a.b/#frag)"]);
  });

  test("highlights", () => {
    expect(names("==lit== a == b == c ===")).toEqual(["Highlight:==lit=="]);
  });

  test("front matter: only at the very start, only when closed", () => {
    expect(frontMatterRange(stringDoc("---\na: 1\n---\nbody"))).toEqual({ from: 0, to: 12 });
    expect(frontMatterRange(stringDoc("---\na: 1\n...\n"))).toEqual({ from: 0, to: 12 });
    expect(frontMatterRange(stringDoc("---\n---"))).toEqual({ from: 0, to: 7 });
    expect(frontMatterRange(stringDoc("---\na: 1\nnever closed"))).toBeNull();
    expect(frontMatterRange(stringDoc("\n---\na: 1\n---\n"))).toBeNull();
    expect(frontMatterRange(stringDoc("text\n---\n"))).toBeNull();
    expect(frontMatterRange(stringDoc("---\na: 1\n ---\nb\n---\n"))).toEqual({ from: 0, to: 19 });
  });
});

describe("edits", () => {
  const apply = (source: string, change: { from: number; to: number; insert: string }) => source.slice(0, change.from) + change.insert + source.slice(change.to);
  const toggled = (source: string) => apply(source, toggleTask(stringDoc(source).line(1)));

  test("ticking a task changes the one character between the brackets", () => {
    expect(toggleTask(stringDoc("- [ ] buy milk").line(1))).toEqual({ from: 3, to: 4, insert: "x" });
    expect(toggled("- [ ] buy milk")).toBe("- [x] buy milk");
    expect(toggled("- [x] buy milk")).toBe("- [ ] buy milk");
    expect(toggled("  * [X] nested")).toBe("  * [ ] nested");
    expect(toggled("> 1. [ ] quoted, numbered")).toBe("> 1. [x] quoted, numbered");
    expect(toggled("\t- [ ] tabbed  ")).toBe("\t- [x] tabbed  ");
  });

  test("a line that isn't a task becomes one", () => {
    expect(toggled("- plain item")).toBe("- [ ] plain item");
    expect(toggled("just text")).toBe("- [ ] just text");
    expect(toggled("> quoted")).toBe("> - [ ] quoted");
  });

  test("taking a new version of a note replaces only what differs", () => {
    expect(replacement("same", "same")).toBeNull();
    expect(replacement("one two three", "one 2 three")).toEqual({ from: 4, to: 7, insert: "2" });
    expect(replacement("abc", "abcdef")).toEqual({ from: 3, to: 3, insert: "def" });
    expect(replacement("abcdef", "abc")).toEqual({ from: 3, to: 6, insert: "" });
    expect(replacement("aaa", "aa")).toEqual({ from: 2, to: 3, insert: "" });
    for (const [before, after] of [["", "x"], ["x", ""], ["line\nline\n", "line\nnew\nline\n"], ["abab", "ab"]]) {
      expect(apply(before, replacement(before, after)!)).toBe(after);
    }
  });
});
