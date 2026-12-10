/**
 * Live preview, worked out as plain data: given a note's text, its syntax tree and where the
 * selection is, which marks hide, what is styled, and what shows its raw Markdown
 * (docs/design/notes.md §5.2). `livePreviewPlugin.ts` turns the result into CodeMirror decorations;
 * nothing here imports CodeMirror, so it is tested on sample documents without a browser
 * (`packages/agent-core/tests/notes-editor.test.ts`).
 *
 * The rules, as Obsidian has them (the user asked for this after trying a first version that
 * revealed a whole line at a time: "the ** would normally have the actual ** formatting … but ###
 * would inherit that if on the same line. Or the todo/list only needs to show when cursor is on
 * the -"):
 *
 * - **What reveals is the construct the selection touches, not its line.** An inline element
 *   (`**bold**`, `*soft*`, `` `code` ``, `~~gone~~`, `==lit==`, a link, a wikilink, an escape)
 *   shows its marks while the cursor is inside it or right at its edge; the rest of the line stays
 *   rendered. Moving along a line reveals each element as the cursor reaches it.
 * - **A heading's `#`, a quote's `>` and a rule show while the cursor is on their line.**
 * - **A list's marker and a task's box stay drawn while the item's text is edited.** The raw
 *   `- [ ] ` shows only while the cursor is in that prefix (before the item's text starts).
 * - **A block that only makes sense whole** (a fenced code block, a table, front matter) is raw as
 *   a whole while the selection is anywhere in it.
 * - **An editor without focus reveals nothing**: a note just opened reads as a document.
 * - **Hidden marks hide or become a widget** (a bullet, a checkbox, a rule, a code block's
 *   language). Every hidden or replaced range is one span, which the editor treats as atomic: the
 *   cursor steps over it in one keypress. No such range ever contains the cursor.
 * - **Styles don't depend on what is revealed.** Bold stays bold with its `**` showing, a link
 *   stays a link, a heading stays heading-sized; the marks only appear, muted, in the style of
 *   what they belong to. Line heights therefore never change as the cursor moves, which is what
 *   keeps the view from jumping.
 */

import type { SyntaxNode, SyntaxNodeRef, Tree } from "@lezer/common";
import { parseWikiLink } from "@rye/shared";
import { calloutAt, calloutDefaultTitle, CHECKBOX_COLS, type CalloutSpec } from "./blocks";
import { frontMatterRange } from "./noteSyntax";

export interface TextLine {
  from: number;
  to: number;
  number: number;
  text: string;
}

/** The part of CodeMirror's `Text` this needs; `stringDoc` is the same over a plain string. */
export interface DocLike {
  readonly length: number;
  readonly lines: number;
  lineAt(pos: number): TextLine;
  line(n: number): TextLine;
  sliceString(from: number, to?: number): string;
}

export interface Span {
  from: number;
  to: number;
}

export type WidgetSpec =
  | { kind: "checkbox"; checked: boolean }
  | { kind: "bullet" }
  | { kind: "rule" }
  /** In place of a code block's opening fence: its language, or nothing. */
  | { kind: "codeinfo"; lang: string }
  /**
   * In place of a callout's `[!type]` (and its fold sign): its icon, then its type as the title when it
   * has none of its own (`title`).
   */
  | { kind: "callout"; icon: string; title: string | null }
  /** After a folding callout's title, as in Obsidian: the chevron that opens or closes its body (`open`: it shows). */
  | { kind: "calloutFold"; open: boolean };

export type Deco =
  /** Not drawn at all. Atomic. */
  | { type: "hide"; from: number; to: number }
  /** Drawn as a widget instead (atomic); where `from` is `to`, a widget inserted there, replacing nothing. */
  | { type: "widget"; from: number; to: number; widget: WidgetSpec }
  | { type: "mark"; from: number; to: number; class: string; attrs?: Record<string, string> }
  /** A class on the whole line; `cols` is how many fixed-width columns its prefix takes (a list's hanging indent). */
  | { type: "line"; from: number; class: string; cols?: number };

export interface PreviewOptions {
  /** Whether the editor has focus (default true). Without it nothing is revealed. */
  focused?: boolean;
  /** Only decorate these ranges (the visible ones). Default: the whole document. */
  viewport?: readonly Span[];
  /** Whether a wikilink's target exists; when given, links that lead nowhere are marked `is-unresolved`. */
  linkExists?: (target: string) => boolean;
  /**
   * The images drawn under their line (blocks.ts, `blockLayout`), by where their syntax starts; `only`:
   * the line holds nothing else. Others stay as written. Default: none.
   */
  images?: (from: number) => { only: boolean } | null;
  /** Whether a folded callout's body is hidden, by the callout's start. Default: its fold sign is `-` and no selection is in its body. */
  calloutCollapsed?: (callout: CalloutSpec) => boolean;
  /**
   * Whether a block of pictures is drawn under the line starting at `lineFrom` (blocks.ts, `imagesBelow`).
   * A callout's last line with one under it doesn't close the box: the pictures, drawn in its tint, do.
   */
  blockBelow?: (lineFrom: number) => boolean;
}

/** How wide a rendered checkbox is, in the fixed-width columns list prefixes are measured in (kept in blocks.ts, which needs it too). */
export { CHECKBOX_COLS };
const TAB_COLS = 4;

/** Blocks that are raw as a whole while the selection is anywhere inside them. */
const WHOLE_BLOCKS = new Set(["FencedCode", "CodeBlock", "Table", "HTMLBlock", "CommentBlock"]);

/** A `DocLike` over a string, for tests and anything else without an editor. */
export function stringDoc(text: string): DocLike {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  const line = (n: number): TextLine => {
    const from = starts[n - 1];
    const to = n < starts.length ? starts[n] - 1 : text.length;
    return { from, to, number: n, text: text.slice(from, to) };
  };
  return {
    length: text.length,
    lines: starts.length,
    line,
    lineAt(pos) {
      let low = 0;
      let high = starts.length - 1;
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (starts[mid] <= pos) low = mid;
        else high = mid - 1;
      }
      return line(low + 1);
    },
    sliceString: (from, to) => text.slice(from, to),
  };
}

function mergeSpans(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.from - b.from);
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    // Adjacent lines stay separate spans only when a line break lies between them and nothing else.
    if (last && span.from <= last.to + 1) last.to = Math.max(last.to, span.to);
    else merged.push({ ...span });
  }
  return merged;
}

/**
 * The blocks that show raw as a whole: every fenced code block, table, HTML block and the front
 * matter that a selection reaches into (any of its lines). Each span runs from the block's first
 * line's start to its last line's end. Nothing while the editor has no focus.
 */
export function rawBlocks(doc: DocLike, tree: Tree, selections: readonly Span[], focused = true): Span[] {
  if (!focused) return [];
  const front = frontMatterRange(doc);
  const spans: Span[] = [];
  for (const selection of selections) {
    const from = doc.lineAt(Math.min(selection.from, selection.to)).from;
    const to = doc.lineAt(Math.max(selection.from, selection.to)).to;
    if (front && from < front.to) spans.push({ from: 0, to: doc.lineAt(front.to).to });
    tree.iterate({
      from,
      to,
      enter(node) {
        if (!WHOLE_BLOCKS.has(node.name)) return;
        if (front && node.from < front.to) return false;
        spans.push({ from: doc.lineAt(node.from).from, to: doc.lineAt(node.to).to });
        return false;
      },
    });
  }
  return mergeSpans(spans);
}

interface LineInfo {
  classes: Set<string>;
  /** The innermost list item decides these (it is visited last). */
  cols?: number;
  prefixEnd?: number;
}

/**
 * Everything live preview does to the document for a selection. Sorted by position; hidden and
 * replaced ranges never overlap each other.
 */
export function livePreview(doc: DocLike, tree: Tree, selections: readonly Span[], options: PreviewOptions = {}): Deco[] {
  const focused = options.focused ?? true;
  const selected = focused ? selections.map((s) => ({ from: Math.min(s.from, s.to), to: Math.max(s.from, s.to) })) : [];
  /** Whether a selection is inside the range or right at one of its edges. */
  const touches = (from: number, to: number) => selected.some((s) => s.from <= to && s.to >= from);
  const lineTouched = (line: TextLine) => touches(line.from, line.to);
  const blocks = rawBlocks(doc, tree, selections, focused);
  const inRawBlock = (from: number, to: number) => blocks.some((span) => span.from <= to && span.to >= from);
  const front = frontMatterRange(doc);
  const out: Deco[] = [];
  const seen = new Set<string>();
  const lines = new Map<number, LineInfo>();

  const push = (deco: Deco) => {
    const key = `${deco.type}:${deco.from}:${"to" in deco ? deco.to : ""}:${"class" in deco ? deco.class : ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(deco);
  };
  const hide = (from: number, to: number) => {
    if (to > from) push({ type: "hide", from, to });
  };
  const mark = (from: number, to: number, cls: string, attrs?: Record<string, string>) => {
    if (to > from) push({ type: "mark", from, to, class: cls, ...(attrs ? { attrs } : {}) });
  };
  const widget = (from: number, to: number, spec: WidgetSpec) => push({ type: "widget", from, to, widget: spec });
  const lineInfo = (from: number): LineInfo => {
    let info = lines.get(from);
    if (!info) lines.set(from, (info = { classes: new Set() }));
    return info;
  };
  const lineClass = (from: number, cls: string) => {
    for (const name of cls.split(" ")) if (name) lineInfo(from).classes.add(name);
  };

  const viewport = options.viewport ?? [{ from: 0, to: doc.length }];

  /** A mark that is syntax only: shown, muted, while the selection touches its construct; hidden otherwise. */
  const syntaxMark = (node: SyntaxNodeRef, construct: Span) => {
    if (touches(construct.from, construct.to)) mark(node.from, node.to, "cm-md-mark");
    else hide(node.from, node.to);
  };

  /**
   * A quote's `>` shows while the cursor is on its line, and on every line of a block that is raw as a
   * whole (a quoted table or code block with the cursor in it), so its columns line up as typed.
   */
  const quoteMark = (node: SyntaxNodeRef) => {
    const line = doc.lineAt(node.from);
    if (lineTouched(line) || inRawBlock(line.from, line.to)) mark(node.from, node.to, "cm-md-mark");
    else hide(node.from, node.to + (line.text[node.to - line.from] === " " ? 1 : 0));
  };

  /**
   * How many fixed-width columns `line`'s text takes up to `end`, as it is drawn: a quote's `> ` counts
   * only where it shows, a tab is four.
   */
  const columns = (line: TextLine, end: number, shown: boolean): number => {
    let cols = 0;
    for (let i = 0; i < end - line.from; i++) {
      const ch = line.text[i];
      if (ch === ">") {
        if (shown) cols += 1;
        if (line.text[i + 1] === " ") {
          if (shown) cols += 1;
          i++;
        }
      } else cols += ch === "\t" ? TAB_COLS : 1;
    }
    return cols;
  };

  const eachLine = (span: Span, within: Span, fn: (line: TextLine) => void) => {
    const end = Math.min(span.to, within.to, doc.length);
    const start = Math.max(span.from, within.from);
    if (start > end) return;
    let line = doc.lineAt(start);
    for (;;) {
      if (line.from > end) break;
      fn(line);
      if (line.number >= doc.lines) break;
      line = doc.line(line.number + 1);
    }
  };

  const listItem = (item: SyntaxNode, within: Span) => {
    const listMark = item.getChild("ListMark");
    if (!listMark) return;
    const ordered = item.parent?.name === "OrderedList";
    const first = doc.lineAt(listMark.from);
    const box = item.getChild("Task")?.getChild("TaskMarker") ?? null;
    const checked = box ? /[xX]/.test(doc.sliceString(box.from, box.to)) : false;
    const at = (pos: number) => first.text[pos - first.from];
    const skipSpace = (pos: number) => {
      while (pos < first.to && (at(pos) === " " || at(pos) === "\t")) pos++;
      return pos;
    };
    // Where the item's own text starts: after the marker and its space, and a task's box and its space.
    const afterBox = box ? (at(box.to) === " " ? box.to + 1 : box.to) : 0;
    const contentStart = box ? afterBox : skipSpace(listMark.to);
    // The marker shows raw only while the cursor is in the prefix itself. At the start of the text, and
    // anywhere in it, the bullet or the box stays drawn: editing an item doesn't take its marker apart.
    const rawPrefix = selected.some((s) => s.from < contentStart && s.to >= first.from);
    const quoteShown = lineTouched(first);
    // A bullet's task is drawn as the checkbox alone; a numbered one keeps its number.
    const boxOnly = !!box && !ordered && !rawPrefix;

    let cols = columns(first, listMark.from, quoteShown);
    if (box) {
      if (!boxOnly) cols += listMark.to - listMark.from + columns(first, box.from, true) - columns(first, listMark.to, true);
      cols += (rawPrefix ? box.to - box.from : CHECKBOX_COLS) + (afterBox - box.to);
    } else {
      cols += listMark.to - listMark.from + columns(first, contentStart, true) - columns(first, listMark.to, true);
    }

    if (first.from >= within.from && first.from <= within.to) {
      const info = lineInfo(first.from);
      info.cols = cols;
      info.prefixEnd = contentStart;
      info.classes.delete("cm-md-li-cont");
      lineClass(first.from, `cm-md-li${box ? ` cm-md-task${checked ? " is-done" : ""}` : ""}`);
      if (boxOnly) {
        hide(listMark.from, box!.from);
        widget(box!.from, box!.to, { kind: "checkbox", checked });
      } else {
        if (!ordered && !rawPrefix) widget(listMark.from, listMark.to, { kind: "bullet" });
        else mark(listMark.from, listMark.to, "cm-md-list-mark");
        if (box && rawPrefix) mark(box.from, box.to, "cm-md-list-mark");
        else if (box) widget(box.from, box.to, { kind: "checkbox", checked });
      }
    }
    const task = item.getChild("Task");
    if (checked && task) mark(contentStart, task.to, "cm-md-task-done");

    // The item's other lines hang from where its text starts.
    eachLine({ from: first.to + 1, to: item.to }, within, (line) => {
      if (line.from <= first.from || !line.text.trim()) return;
      // A quote's `>` takes columns where it shows (quoteMark).
      const shown = lineTouched(line) || inRawBlock(line.from, line.to);
      let end = line.from;
      while (end < line.to && /[ \t>]/.test(line.text[end - line.from])) end++;
      const info = lineInfo(line.from);
      info.cols = columns(line, end, shown);
      info.prefixEnd = end;
      info.classes.delete("cm-md-li");
      info.classes.delete("cm-md-task");
      info.classes.delete("is-done");
      info.classes.add("cm-md-li-cont");
    });
  };

  const collapsed =
    options.calloutCollapsed ??
    ((callout: CalloutSpec) => callout.fold === "-" && callout.to > callout.headerTo && !touches(callout.headerTo + 1, callout.to));

  /**
   * A callout: a box in its type's colour, drawn line by line (so its body stays live preview; each
   * line's `>` follows the cursor like a quote's), headed by its icon. `[!type]` shows, muted, while
   * the cursor is on the first line. A folded one's body is hidden by blocksField.ts; its first line
   * then closes the box.
   */
  const calloutLines = (callout: CalloutSpec, within: Span) => {
    const shut = collapsed(callout);
    const header = doc.lineAt(callout.from);
    const last = shut ? header : doc.lineAt(callout.to);
    eachLine(callout, within, (line) => {
      const first = line.from === header.from;
      const closes = line.from === last.from && !options.blockBelow?.(line.from);
      lineClass(line.from, `cm-md-callout cm-md-callout-${callout.style.color}${first ? " is-first is-title" : ""}${closes ? " is-last" : ""}`);
    });
    if (header.from < within.from || header.from > within.to) return;
    if (lineTouched(header)) mark(callout.markerFrom, callout.markerTo, "cm-md-mark");
    else {
      widget(callout.markerFrom, callout.markerTo, { kind: "callout", icon: callout.style.icon, title: callout.title ? null : calloutDefaultTitle(callout.type) });
      if (callout.fold) widget(callout.titleTo, callout.titleTo, { kind: "calloutFold", open: !shut });
    }
  };

  const visit = (node: SyntaxNodeRef, within: Span): boolean | void => {
    const name = node.name;
    if (name === "Document") return;
    // Whatever the parser made of the front matter's lines (a rule, a heading) is not there.
    if (front && node.from < front.to) return false;

    if (name.startsWith("ATXHeading")) {
      lineClass(doc.lineAt(node.from).from, `cm-md-h cm-md-h${name.slice(-1)}`);
      return;
    }
    if (name.startsWith("SetextHeading")) {
      const underline = doc.lineAt(node.to);
      eachLine(node, within, (line) => {
        if (line.from !== underline.from) lineClass(line.from, `cm-md-h cm-md-h${name.slice(-1)}`);
      });
      return;
    }

    switch (name) {
      case "HeaderMark": {
        const heading = node.node.parent;
        if (!heading) return;
        const line = doc.lineAt(node.from);
        // With the cursor anywhere on the heading's line its `#` shows, in the heading's own size and weight.
        if (heading.name.startsWith("Setext") || lineTouched(line)) {
          mark(node.from, node.to, "cm-md-mark");
          return;
        }
        if (node.from === heading.from) {
          let end = node.to;
          while (end < line.to && /[ \t]/.test(line.text[end - line.from])) end++;
          // A heading with no text yet keeps its mark: hiding it would leave an empty line.
          if (end >= heading.to) mark(node.from, node.to, "cm-md-mark");
          else hide(node.from, end);
        } else {
          let start = node.from;
          while (start > heading.from && /[ \t]/.test(line.text[start - 1 - line.from])) start--;
          hide(start, node.to);
        }
        return;
      }

      case "Emphasis":
        mark(node.from, node.to, "cm-md-em");
        return;
      case "StrongEmphasis":
        mark(node.from, node.to, "cm-md-strong");
        return;
      case "Strikethrough":
        mark(node.from, node.to, "cm-md-strike");
        return;
      case "Highlight":
        mark(node.from, node.to, "cm-md-highlight");
        return;
      case "InlineCode":
        mark(node.from, node.to, "cm-md-code");
        return;
      case "EmphasisMark":
      case "StrikethroughMark":
      case "HighlightMark":
      case "CodeMark": {
        const construct = node.node.parent;
        if (construct) syntaxMark(node, construct);
        return;
      }
      case "Escape":
        if (touches(node.from, node.to)) mark(node.from, node.from + 1, "cm-md-mark");
        else hide(node.from, node.from + 1);
        return;

      case "Link": {
        const marks = node.node.getChildren("LinkMark");
        const url = node.node.getChild("URL");
        // A reference link or a bare [bracket]: nothing to hide it behind.
        if (!url || marks.length < 2 || marks[1].from <= marks[0].to) return;
        const [open, close] = marks;
        const attrs = { "data-href": doc.sliceString(url.from, url.to) };
        // Revealed, the text is still a link; its brackets and address show muted around it.
        if (touches(node.from, node.to)) {
          mark(open.from, open.to, "cm-md-mark");
          mark(open.to, close.from, "cm-md-link", attrs);
          mark(close.from, node.to, "cm-md-mark");
        } else {
          hide(node.from, open.to);
          mark(open.to, close.from, "cm-md-link cm-md-live", attrs);
          hide(close.from, node.to);
        }
        return;
      }
      case "Autolink": {
        for (const bracket of node.node.getChildren("LinkMark")) syntaxMark(bracket, node);
        return;
      }
      case "URL": {
        const parent = node.node.parent?.name;
        if (parent === "Link" || parent === "Image") return;
        const address = doc.sliceString(node.from, node.to);
        const href = /^[a-z][a-z0-9+.-]*:/i.test(address) ? address : address.includes("@") && !address.includes("/") ? `mailto:${address}` : `https://${address}`;
        mark(node.from, node.to, `cm-md-link${touches(node.from, node.to) ? "" : " cm-md-live"}`, { "data-href": href });
        return;
      }
      case "Image":
        // Drawn under its line (blocksField.ts). On a line of its own the line becomes the image away
        // from the cursor; beside other text its syntax hides like any inline element's.
        if (options.images?.(node.from)?.only === false && !touches(node.from, node.to)) hide(node.from, node.to);
        else mark(node.from, node.to, "cm-md-embed");
        return false;

      case "Wikilink":
      case "Embed": {
        const embed = name === "Embed";
        if (embed && options.images?.(node.from)?.only === false && !touches(node.from, node.to)) {
          hide(node.from, node.to);
          return false;
        }
        const innerFrom = node.from + (embed ? 3 : 2);
        const innerTo = node.to - 2;
        const inner = doc.sliceString(innerFrom, innerTo);
        const parts = parseWikiLink(inner);
        const missing = !!options.linkExists && parts.target !== "" && !options.linkExists(parts.target);
        const cls = `cm-md-wikilink${embed ? " cm-md-embed" : ""}${missing ? " is-unresolved" : ""}`;
        const attrs = { "data-wikilink": `${parts.target}${parts.heading ? `#${parts.heading}` : ""}` };
        const revealed = touches(node.from, node.to);
        if (revealed || embed) {
          mark(node.from, innerFrom, "cm-md-mark");
          mark(innerFrom, innerTo, `${cls}${revealed ? "" : " cm-md-live"}`, attrs);
          mark(innerTo, node.to, "cm-md-mark");
        } else {
          // `[[Note|shown text]]` shows only the text.
          const textFrom = parts.display ? innerFrom + inner.indexOf("|") + 1 : innerFrom;
          hide(node.from, textFrom);
          mark(textFrom, innerTo, `${cls} cm-md-live`, attrs);
          hide(innerTo, node.to);
        }
        return false;
      }
      case "Hashtag":
        mark(node.from, node.to, "cm-md-tag", { "data-tag": doc.sliceString(node.from + 1, node.to) });
        return;

      case "Blockquote": {
        let depth = 1;
        let outermost: SyntaxNode = node.node;
        for (let up = node.node.parent; up; up = up.parent) {
          if (up.name !== "Blockquote") continue;
          depth++;
          outermost = up;
        }
        const callout = node.node.parent?.name === "Document" ? calloutAt(doc, node.from, node.to) : null;
        if (callout) {
          calloutLines(callout, within);
          return;
        }
        // A quote inside a callout is drawn inside its box: a bar at the box's text, in the box's colour.
        if (depth > 1 && outermost.parent?.name === "Document" && calloutAt(doc, outermost.from, outermost.to)) {
          eachLine(node, within, (line) => lineClass(line.from, `cm-md-callout-quote${depth > 2 ? " cm-md-callout-quote-2" : ""}`));
          return;
        }
        eachLine(node, within, (line) => lineClass(line.from, `cm-md-quote${depth > 1 ? ` cm-md-quote-${Math.min(depth, 3)}` : ""}`));
        return;
      }
      case "QuoteMark":
        quoteMark(node);
        return;

      case "ListItem":
        listItem(node.node, within);
        return;

      case "HorizontalRule": {
        const line = doc.lineAt(node.from);
        if (lineTouched(line)) mark(node.from, node.to, "cm-md-mark");
        else {
          widget(node.from, node.to, { kind: "rule" });
          lineClass(line.from, "cm-md-hr");
        }
        return;
      }

      case "FencedCode": {
        const marks = node.node.getChildren("CodeMark");
        const info = node.node.getChild("CodeInfo");
        const first = doc.lineAt(node.from);
        const last = doc.lineAt(node.to);
        const close = marks.length > 1 && marks[marks.length - 1].from > first.to ? marks[marks.length - 1] : null;
        const rawBlock = inRawBlock(first.from, last.to);
        eachLine(node, within, (line) => {
          const fence = line.from === first.from || (close !== null && line.from === last.from);
          lineClass(line.from, `cm-md-codeblock${line.from === first.from ? " is-first" : ""}${line.from === last.from ? " is-last" : ""}${fence ? " is-fence" : ""}`);
        });
        if (marks[0]) {
          if (rawBlock) mark(marks[0].from, first.to, "cm-md-mark");
          else widget(marks[0].from, first.to, { kind: "codeinfo", lang: info ? doc.sliceString(info.from, info.to).trim().split(/\s+/)[0] : "" });
        }
        if (close) {
          if (rawBlock) mark(close.from, close.to, "cm-md-mark");
          else hide(close.from, close.to);
        }
        // A code block inside a quote still has the quote's marks on its lines.
        for (let child = node.node.firstChild; child; child = child.nextSibling) if (child.name === "QuoteMark") quoteMark(child);
        return false;
      }
      case "CodeBlock": {
        const first = doc.lineAt(node.from);
        const last = doc.lineAt(node.to);
        eachLine(node, within, (line) => lineClass(line.from, `cm-md-codeblock${line.from === first.from ? " is-first" : ""}${line.from === last.from ? " is-last" : ""}`));
        return false;
      }
      case "Table":
        // What a table is while a selection is in it (or it isn't at the top level): its lines as typed, in
        // a fixed-width face so the columns line up. Otherwise blocksField.ts draws it over these lines.
        eachLine(node, within, (line) => lineClass(line.from, "cm-md-table"));
        // A table in a quote or a callout still has the quote's marks on its lines.
        for (let child = node.node.firstChild; child; child = child.nextSibling) if (child.name === "QuoteMark") quoteMark(child);
        return false;

      case "HTMLBlock":
      case "CommentBlock":
      case "HTMLTag":
      case "Comment":
      case "LinkReference":
        mark(node.from, node.to, "cm-md-html");
        return false;
    }
  };

  for (const range of viewport) {
    if (front && range.from < front.to) {
      const last = doc.lineAt(front.to);
      eachLine(front, range, (line) => lineClass(line.from, `cm-md-frontmatter${line.from === 0 ? " is-first" : ""}${line.from === last.from ? " is-last" : ""}`));
    }
    tree.iterate({ from: range.from, to: range.to, enter: (node) => visit(node, range) });
  }

  for (const [from, info] of lines) {
    if (info.prefixEnd !== undefined && info.prefixEnd > from) {
      mark(from, info.prefixEnd, "cm-md-prefix");
      const line = doc.lineAt(from);
      for (let pos = from; pos < info.prefixEnd; pos++) if (line.text[pos - from] === "\t") mark(pos, pos + 1, "cm-md-tab");
    }
    const cols = info.cols !== undefined && info.cols > 0 ? { cols: info.cols } : {};
    push({ type: "line", from, class: [...info.classes].join(" "), ...cols });
  }

  const order = { line: 0, mark: 1, hide: 2, widget: 2 } as const;
  return out.sort((a, b) => a.from - b.from || order[a.type] - order[b.type] || ("to" in a && "to" in b ? b.to - a.to : 0));
}

/** The hidden and replaced ranges: what the cursor steps over whole. */
export function atomicSpans(decos: readonly Deco[]): Span[] {
  return decos.flatMap((deco) => ((deco.type === "hide" || deco.type === "widget") && deco.to > deco.from ? [{ from: deco.from, to: deco.to }] : []));
}

// ── Edits ────────────────────────────────────────────────────────────────

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

const TASK_LINE = /^(\s*(?:>\s?)*\s*(?:[-*+]|\d+[.)])[ \t]+)\[([ xX])\]/;
const LIST_LINE = /^(\s*(?:>\s?)*\s*(?:[-*+]|\d+[.)])[ \t]+)/;
const QUOTE_LINE = /^(\s*(?:>\s?)*\s*)/;

/**
 * The edit that ticks or unticks the task on a line: only the character between the brackets
 * changes. A list item without a box gets one, and any other line becomes a task.
 */
export function toggleTask(line: TextLine): TextChange {
  const task = TASK_LINE.exec(line.text);
  if (task) {
    const at = line.from + task[1].length + 1;
    return { from: at, to: at + 1, insert: task[2] === " " ? "x" : " " };
  }
  const item = LIST_LINE.exec(line.text);
  if (item) return { from: line.from + item[1].length, to: line.from + item[1].length, insert: "[ ] " };
  const at = line.from + (QUOTE_LINE.exec(line.text)?.[1].length ?? 0);
  return { from: at, to: at, insert: "- [ ] " };
}

/**
 * The line ending a file is edited with. Only a file that is Windows-style throughout gets `\r\n`,
 * so new lines match the rest; any other file is split on `\n` alone, which leaves a stray `\r` in
 * the text where it is, to be written back as it was.
 */
export function lineBreakOf(text: string): "\n" | "\r\n" {
  let crlf = 0;
  let bare = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 13 && text.charCodeAt(i + 1) === 10) {
      crlf++;
      i++;
    } else if (code === 13 || code === 10) bare++;
  }
  return crlf > 0 && bare === 0 ? "\r\n" : "\n";
}

/** The smallest single replacement that turns `before` into `after` (what they share at each end is kept). */
export function replacement(before: string, after: string): TextChange | null {
  if (before === after) return null;
  const max = Math.min(before.length, after.length);
  let start = 0;
  while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  let end = 0;
  while (end < max - start && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++;
  return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) };
}
