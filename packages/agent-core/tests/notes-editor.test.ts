// The notes editor's live-preview rules (apps/web/src/components/notes/editor/). They are plain
// functions over a document and its syntax tree, tested here without a browser or CodeMirror.
import { describe, expect, test } from "bun:test";
import {
  atomicSpans,
  livePreview,
  rawSpans,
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
const at = (n: number, offset = 0): Span[] => [{ from: lineStart(n) + offset, to: lineStart(n) + offset }];
const preview = (selections: Span[], options: PreviewOptions = {}) => livePreview(doc, tree, selections, options);
const text = (span: { from: number; to: number }) => SAMPLE.slice(span.from, span.to);
const onLine = (decos: Deco[], n: number) => decos.filter((d) => d.from >= doc.line(n).from && d.from <= doc.line(n).to);
const hidden = (decos: Deco[], n: number) => onLine(decos, n).filter((d) => d.type === "hide").map(text);
const lineDeco = (decos: Deco[], n: number) => decos.find((d) => d.type === "line" && d.from === lineStart(n)) as Extract<Deco, { type: "line" }> | undefined;
const linesOf = (spans: Span[]) => spans.map((s) => [doc.lineAt(s.from).number, doc.lineAt(s.to).number]);

describe("which lines are raw", () => {
  test("the line the cursor is on, and only that line", () => {
    expect(linesOf(rawSpans(doc, tree, at(7, 5)))).toEqual([[7, 7]]);
    expect(linesOf(rawSpans(doc, tree, at(7)))).toEqual([[7, 7]]);
    expect(linesOf(rawSpans(doc, tree, [{ from: doc.line(7).to, to: doc.line(7).to }]))).toEqual([[7, 7]]);
    const [span] = rawSpans(doc, tree, at(7, 5));
    expect(span).toEqual({ from: doc.line(7).from, to: doc.line(7).to });
  });

  test("every line a selection touches, whichever way it was dragged", () => {
    expect(linesOf(rawSpans(doc, tree, [{ from: lineStart(7) + 3, to: lineStart(10) + 2 }]))).toEqual([[7, 10]]);
    expect(linesOf(rawSpans(doc, tree, [{ from: lineStart(10) + 2, to: lineStart(7) + 3 }]))).toEqual([[7, 10]]);
  });

  test("several selections, merged where they meet", () => {
    expect(linesOf(rawSpans(doc, tree, [...at(5), ...at(14), ...at(6), ...at(16, 3)]))).toEqual([[5, 6], [14, 14], [16, 16]]);
  });

  test("a code block is raw as a whole while the cursor is anywhere in it, and not from the line after", () => {
    for (const line of [19, 20, 21]) expect(linesOf(rawSpans(doc, tree, at(line)))).toEqual([[19, 21]]);
    expect(linesOf(rawSpans(doc, tree, at(22)))).toEqual([[22, 22]]);
    expect(linesOf(rawSpans(doc, tree, at(18)))).toEqual([[18, 18]]);
    // A selection that reaches into it takes all of it.
    expect(linesOf(rawSpans(doc, tree, [{ from: lineStart(17), to: lineStart(20) + 2 }]))).toEqual([[17, 21]]);
  });

  test("so are a table and the front matter", () => {
    for (const line of [25, 26, 27]) expect(linesOf(rawSpans(doc, tree, at(line)))).toEqual([[25, 27]]);
    for (const line of [1, 2, 3, 4]) expect(linesOf(rawSpans(doc, tree, at(line)))).toEqual([[1, 4]]);
    expect(linesOf(rawSpans(doc, tree, at(5)))).toEqual([[5, 5]]);
  });

  test("an editor without focus has none", () => {
    expect(rawSpans(doc, tree, at(7), false)).toEqual([]);
    expect(preview(at(5), { focused: false }).some((d) => d.type === "hide" && d.from === lineStart(5))).toBe(true);
  });
});

describe("what hides", () => {
  const away = preview(at(6));

  test("a heading's mark, with its space; shown again when the cursor comes to the line", () => {
    expect(hidden(away, 5)).toEqual(["# "]);
    expect(hidden(preview(at(5, 4)), 5)).toEqual([]);
    expect(onLine(preview(at(5, 4)), 5).find((d) => d.type === "mark" && d.class === "cm-md-mark")).toMatchObject({ from: lineStart(5), to: lineStart(5) + 1 });
  });

  test("emphasis, strikethrough, highlight and code marks; the link's brackets and address", () => {
    expect(hidden(away, 7)).toEqual(["**", "**", "*", "*", "~~", "~~", "==", "==", "`", "`", "[", '](https://example.com "t")']);
    const link = onLine(away, 7).find((d) => d.type === "mark" && d.class.includes("cm-md-link")) as Extract<Deco, { type: "mark" }>;
    expect(text(link)).toBe("link");
    expect(link.class).toBe("cm-md-link cm-md-live");
    expect(link.attrs).toEqual({ "data-href": "https://example.com" });
  });

  test("wikilink brackets, and the target when other text is shown", () => {
    expect(hidden(away, 8)).toEqual(["[[", "]]", "[[Ideas/Roadmap#Q1|", "]]", "[[", "]]"]);
    const links = onLine(away, 8).filter((d) => d.type === "mark" && d.class.includes("cm-md-wikilink")) as Extract<Deco, { type: "mark" }>[];
    expect(links.map(text)).toEqual(["Pricing", "the roadmap", "Missing"]);
    expect(links.map((l) => l.attrs?.["data-wikilink"])).toEqual(["Pricing", "Ideas/Roadmap#Q1", "Missing"]);
  });

  test("a link that leads nowhere is marked, when the editor can tell", () => {
    const known = preview(at(6), { linkExists: (target) => target !== "Missing" });
    const links = onLine(known, 8).filter((d) => d.type === "mark" && d.class.includes("cm-md-wikilink")) as Extract<Deco, { type: "mark" }>[];
    expect(links.map((l) => l.class.includes("is-unresolved"))).toEqual([false, false, true]);
  });

  test("on the active line nothing hides: every mark is there, muted", () => {
    const active = preview(at(7, 10));
    expect(onLine(active, 7).filter((d) => d.type === "hide" || d.type === "widget")).toEqual([]);
    const muted = onLine(active, 7).filter((d) => d.type === "mark" && d.class === "cm-md-mark").map(text);
    expect(muted).toEqual(["**", "**", "*", "*", "~~", "~~", "==", "==", "`", "`", "[", '](https://example.com "t")']);
    // The line below is untouched by that.
    expect(hidden(active, 8).length).toBe(6);
  });

  test("list marks become bullets and checkboxes; a number stays", () => {
    const widgets = (n: number) => onLine(away, n).flatMap((d) => (d.type === "widget" ? [[text(d), d.widget.kind, "checked" in d.widget ? d.widget.checked : null]] : []));
    expect(widgets(10)).toEqual([["-", "bullet", null]]);
    expect(widgets(12)).toEqual([["[ ]", "checkbox", false]]);
    expect(widgets(13)).toEqual([["[x]", "checkbox", true]]);
    expect(hidden(away, 12)).toEqual(["- "]);
    expect(widgets(14)).toEqual([]);
    expect(onLine(away, 13).find((d) => d.type === "mark" && d.class === "cm-md-task-done")).toMatchObject({ from: lineStart(13) + 8, to: doc.line(13).to });
  });

  test("a list line's prefix is measured in columns, for its hanging indent", () => {
    expect(lineDeco(away, 10)).toEqual({ type: "line", from: lineStart(10), class: "cm-md-li", cols: 2 });
    // A continuation line hangs from where the item's text starts.
    expect(lineDeco(away, 11)).toEqual({ type: "line", from: lineStart(11), class: "cm-md-li-cont", cols: 2 });
    // Two spaces, a checkbox (two columns), a space.
    expect(lineDeco(away, 12)).toEqual({ type: "line", from: lineStart(12), class: "cm-md-li cm-md-task", cols: 5 });
    expect(lineDeco(away, 13)?.class).toBe("cm-md-li cm-md-task is-done");
    expect(lineDeco(away, 14)).toEqual({ type: "line", from: lineStart(14), class: "cm-md-li", cols: 3 });
    // Raw, the task shows all six of its characters after the indent.
    expect(lineDeco(preview(at(12)), 12)?.cols).toBe(8);
    const prefix = onLine(away, 12).find((d) => d.type === "mark" && d.class === "cm-md-prefix");
    expect(text(prefix as Span)).toBe("  - [ ] ");
  });

  test("quote marks, a rule, an escape's backslash and an autolink's brackets", () => {
    expect(hidden(away, 16)).toEqual(["> "]);
    expect(hidden(away, 17)).toEqual(["> ", "> "]);
    expect(lineDeco(away, 16)?.class).toBe("cm-md-quote");
    expect(lineDeco(away, 17)?.class).toBe("cm-md-quote cm-md-quote-2");
    expect(onLine(away, 23).filter((d) => d.type === "widget")).toEqual([{ type: "widget", from: lineStart(23), to: lineStart(23) + 3, widget: { kind: "rule" } }]);
    expect(onLine(preview(at(23)), 23).filter((d) => d.type === "widget")).toEqual([]);
    expect(hidden(away, 29)).toEqual(["\\", "\\", "<", ">"]);
  });

  test("a code block: its fences give way to the language, and nothing inside is Markdown", () => {
    expect(onLine(away, 19).filter((d) => d.type === "widget")).toEqual([{ type: "widget", from: lineStart(19), to: doc.line(19).to, widget: { kind: "codeinfo", lang: "ts" } }]);
    expect(hidden(away, 21)).toEqual(["```"]);
    expect(onLine(away, 20).filter((d) => d.type !== "line")).toEqual([]);
    expect([19, 20, 21].map((n) => lineDeco(away, n)?.class)).toEqual(["cm-md-codeblock is-first is-fence", "cm-md-codeblock", "cm-md-codeblock is-last is-fence"]);
    // With the cursor inside, both fences are back.
    const inside = preview(at(20, 3));
    expect([19, 20, 21].flatMap((n) => onLine(inside, n).filter((d) => d.type === "hide" || d.type === "widget"))).toEqual([]);
  });

  test("front matter and tables stay as typed", () => {
    for (const line of [1, 2, 3, 4, 25, 26, 27]) expect(onLine(away, line).filter((d) => d.type !== "line")).toEqual([]);
    expect([1, 2, 4].map((n) => lineDeco(away, n)?.class)).toEqual(["cm-md-frontmatter is-first", "cm-md-frontmatter", "cm-md-frontmatter is-last"]);
    expect(lineDeco(away, 27)?.class).toBe("cm-md-table");
  });

  test("tags are styled wherever the cursor is", () => {
    for (const selection of [at(6), at(8, 3)]) {
      const tags = onLine(preview(selection), 8).filter((d) => d.type === "mark" && d.class === "cm-md-tag") as Extract<Deco, { type: "mark" }>[];
      expect(tags.map((t) => [text(t), t.attrs?.["data-tag"]])).toEqual([["#ops", "ops"], ["#ops/returns", "ops/returns"]]);
    }
  });
});

describe("what holds wherever the cursor is", () => {
  const everyPosition = Array.from({ length: SAMPLE.length + 1 }, (_, pos) => pos);

  test("nothing is hidden or replaced on a raw line", () => {
    for (const pos of everyPosition) {
      const selection = [{ from: pos, to: pos }];
      const raw = rawSpans(doc, tree, selection);
      for (const span of atomicSpans(preview(selection))) {
        const touchesRaw = raw.some((r) => r.from <= span.to && r.to >= span.from);
        if (touchesRaw) throw new Error(`cursor at ${pos}: ${JSON.stringify(text(span))} is hidden on a raw line`);
      }
    }
  });

  test("hidden and replaced ranges never overlap, and never cross a line", () => {
    for (const pos of everyPosition) {
      const spans = atomicSpans(preview([{ from: pos, to: pos }])).sort((a, b) => a.from - b.from);
      for (let i = 0; i < spans.length; i++) {
        expect(text(spans[i])).not.toContain("\n");
        if (i > 0 && spans[i].from < spans[i - 1].to) throw new Error(`cursor at ${pos}: ${JSON.stringify(spans[i - 1])} overlaps ${JSON.stringify(spans[i])}`);
      }
    }
  });

  test("the classes that set a line's height are the same raw or not, so nothing jumps", () => {
    const sized = (decos: Deco[]) =>
      decos
        .flatMap((d) => (d.type === "line" ? [`${d.from}:${d.class.split(" ").filter((c) => /^(cm-md-h\d?|cm-md-codeblock|cm-md-frontmatter|cm-md-quote(-\d)?|cm-md-table|is-first|is-last|is-fence)$/.test(c)).join(" ")}`] : []))
        .filter((entry) => !entry.endsWith(":"));
    const rendered = sized(preview([], { focused: false }));
    for (let n = 1; n <= doc.lines; n++) expect(sized(preview(at(n)))).toEqual(rendered);
  });

  test("the styles of inline text are the same raw or not", () => {
    const styled = (decos: Deco[]) => decos.flatMap((d) => (d.type === "mark" && /cm-md-(strong|em|strike|highlight|code|tag)\b/.test(d.class) ? [`${d.from}-${d.to}:${d.class}`] : []));
    expect(styled(preview(at(7, 4)))).toEqual(styled(preview(at(1))));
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
