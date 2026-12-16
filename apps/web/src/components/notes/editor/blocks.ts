/**
 * The blocks live preview draws whole, worked out as plain data (no CodeMirror imports, tested in
 * `packages/agent-core/tests/notes-blocks.test.ts`): GFM tables, Obsidian's callouts and images.
 * `blocksField.ts` turns the result into CodeMirror's block decorations; `livePreview.ts` reads the
 * callouts for its line styles.
 *
 * The rules, following Obsidian's live preview:
 *
 * - **A table** is drawn as a table (header row, the delimiter row's alignment, the cells' inline
 *   Markdown) while no selection reaches into it, and is its raw lines, as typed, while one does.
 *   Entering it is the only thing that changes how it is laid out. Text columns keep a sensible
 *   width and figures stay on one line (`tableColumns`), so a wide table scrolls in its frame.
 * - **A callout** (`> [!note] Title`, `> [!faq]- Folded`) is a box in its type's colour, drawn line by
 *   line, so its body stays live preview: a line's `>` shows while the cursor is on that line, as in
 *   any quote, and `[!type]` while the cursor is on the first line. A `-` callout starts folded (its
 *   body hidden while no selection is in it), `+` starts open; the chevron after its title flips it
 *   for this editor.
 * - **An image** (`![alt](address)`, `![[picture.png]]`, `![[picture.png|200]]`) is drawn under its
 *   line. A line holding nothing but images becomes the images while the cursor is off it; on any
 *   other line the image's syntax hides while the cursor isn't at it, as inline elements do.
 *   An embed of another note (`![[Other note]]`) stays as written.
 * - **What a block sits in frames it** (`BlockFrame`): a table or picture in a callout is drawn inside
 *   its tint, in a quote beside its bar, in a list item under the item's text.
 * - **Without focus nothing is revealed**, and what a pressed mouse button would reveal waits until
 *   it comes up (the caller passes the selection it holds).
 */

import type { SyntaxNode, Tree } from "@lezer/common";
import { parseWikiLink } from "@rye/shared";
import type { DocLike, Span } from "./livePreview";
import { frontMatterRange, noteParser } from "./noteSyntax";

// ── Tables ───────────────────────────────────────────────────────────────

export type Align = "left" | "center" | "right" | null;

export interface TableCell {
  /** Where the cell's text starts and ends in the document, without the spaces round it (equal for an empty cell). */
  from: number;
  to: number;
  /** The cell as written, with `\|` read as a pipe (GFM: the escape belongs to the table, not to the cell's Markdown). */
  text: string;
}

export interface TableSpec {
  /** The first line's start and the last line's end. */
  from: number;
  to: number;
  align: Align[];
  header: TableCell[];
  rows: TableCell[][];
}

/** How many fixed-width columns a rendered task box stands for (livePreview.ts re-exports it). */
export const CHECKBOX_COLS = 2;
const TAB_COLS = 4;

/** `>` and the space after it, at the start of a quote's line (spaces before it allowed). */
const QUOTE_PREFIX = /^[ \t]*>[ \t]?/;

/** How much of a line is `depth` quotes' marks (`> > `): what comes before a quoted table's row. */
export function quotePrefixLength(text: string, depth: number): number {
  let at = 0;
  for (let i = 0; i < depth; i++) {
    const prefix = QUOTE_PREFIX.exec(text.slice(at));
    if (!prefix) break;
    at += prefix[0].length;
  }
  return at;
}

/** The positions (in `text`) of the pipes that split a row: every `|` not escaped with a backslash. */
function pipesOf(text: string): number[] {
  const pipes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") i++;
    else if (ch === "|") pipes.push(i);
  }
  return pipes;
}

/**
 * A row's cells as ranges of `text` (offsets from its start): the stretches between unescaped pipes,
 * without the empty ones a leading and a trailing pipe make.
 */
export function splitRow(text: string): Span[] {
  const pipes = pipesOf(text);
  const bounds = [-1, ...pipes, text.length];
  const segments: Span[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) segments.push({ from: bounds[i] + 1, to: bounds[i + 1] });
  if (pipes.length && text.slice(0, pipes[0]).trim() === "") segments.shift();
  if (pipes.length && text.slice(pipes[pipes.length - 1] + 1).trim() === "") segments.pop();
  return segments;
}

/** The alignment each column of a delimiter row (`|:---|:--:|--:|`) asks for. */
export function tableAlignments(text: string): Align[] {
  return splitRow(text).map(({ from, to }) => {
    const cell = text.slice(from, to).trim();
    const left = cell.startsWith(":");
    const right = cell.endsWith(":") && cell.length > 1;
    return left && right ? "center" : right ? "right" : left ? "left" : null;
  });
}

function cellsOf(doc: DocLike, lineNumber: number, columns: number, depth: number): TableCell[] {
  const line = doc.line(lineNumber);
  // In a quote, the row starts after its `>`s.
  const start = quotePrefixLength(line.text, depth);
  const text = line.text.slice(start);
  const cells = splitRow(text).map(({ from, to }) => {
    const raw = text.slice(from, to);
    const lead = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    // An empty cell's place is after the space following its pipe, where typing would put its text.
    const at = start + (trimmed ? from + lead : Math.min(to, from + (raw.startsWith(" ") ? 1 : 0)));
    return { from: line.from + at, to: line.from + at + trimmed.length, text: trimmed.replace(/\\\|/g, "|") };
  });
  // GFM: a short row is filled out with empty cells, a long one loses what doesn't fit.
  while (cells.length < columns) cells.push({ from: line.to, to: line.to, text: "" });
  return cells.slice(0, columns);
}

/**
 * A table read from its lines: `from` is anywhere on its header line, `to` anywhere on its last line.
 * `depth`: how many quotes it is in (each line's `>`s are not part of its rows).
 */
export function parseTable(doc: DocLike, from: number, to: number, depth = 0): TableSpec | null {
  const first = doc.lineAt(from);
  const last = doc.lineAt(to);
  if (last.number < first.number + 1) return null;
  const header = splitRow(first.text.slice(quotePrefixLength(first.text, depth)));
  const columns = header.length;
  if (!columns) return null;
  const delimiter = doc.line(first.number + 1).text;
  const align = tableAlignments(delimiter.slice(quotePrefixLength(delimiter, depth))).slice(0, columns);
  while (align.length < columns) align.push(null);
  const rows: TableCell[][] = [];
  for (let n = first.number + 2; n <= last.number; n++) rows.push(cellsOf(doc, n, columns, depth));
  return { from: first.from, to: last.to, align, header: cellsOf(doc, first.number, columns, depth), rows };
}

/**
 * What a column holds, which decides how it may be squeezed when the table is wider than the note:
 * - `number`: every filled cell is a figure, a date or a time ("1,240,000", "$0.40", "+12.4%",
 *   "2026-11-30"): kept on one line, in figures of one width.
 * - `short`: every cell is a few words at most ("Jane Doe", "On track"): kept on one line.
 * - `text`: anything longer; it wraps between words, but never narrower than a sensible measure, so a
 *   wide table scrolls sideways in its frame rather than standing one word on each line.
 */
export type ColumnKind = "number" | "short" | "text";

export interface ColumnInfo {
  kind: ColumnKind;
  /** The heading is short enough to stay on one line. */
  headerNowrap: boolean;
}

/** Characters up to which a cell counts as short, and a heading stays on one line. */
export const SHORT_CELL = 16;
export const SHORT_HEADER = 24;

const NUMBER_CELL =
  /^\(?[-+−±~≈<>]?\s?[$€£¥₹]?\s?[-+−]?\d[\d,.'’ _]*(?:\s?(?:%|‰|[kKMBT]|bn|x|×|pp|bps?|ms|s|h|d|kg|g|km|m|cm|mm|GB|MB|KB))?\)?$/;
const DATE_CELL = /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/;
const TIME_CELL = /^\d{1,2}:\d{2}(?::\d{2})?(?:\s?[ap]\.?m\.?)?$/i;

/** Whether a cell's text (as it reads) is a figure, a date or a time. */
export function isNumericCell(text: string): boolean {
  const value = text.trim();
  return NUMBER_CELL.test(value) || DATE_CELL.test(value) || TIME_CELL.test(value);
}

/** Each column's kind (see `ColumnKind`) and whether its heading stays on one line. */
export function tableColumns(table: Pick<TableSpec, "header" | "rows">): ColumnInfo[] {
  const read = (cell: TableCell | undefined) => (cell ? plainOf(inlineNodes(cell.text)).trim() : "");
  return table.header.map((head, c) => {
    const cells = table.rows.map((row) => read(row[c])).filter(Boolean);
    const kind: ColumnKind =
      cells.length > 0 && cells.every(isNumericCell) ? "number" : cells.every((cell) => cell.length <= SHORT_CELL) ? "short" : "text";
    return { kind, headerNowrap: read(head).length <= SHORT_HEADER };
  });
}

/**
 * Which edges of a scrolled frame have more beyond them (a wide table's): what the quiet fades at its
 * sides show, since a scrollbar may be hidden until used. A pixel of slack, for fractional widths.
 */
export function scrollEdges(scrollLeft: number, clientWidth: number, scrollWidth: number): { start: boolean; end: boolean } {
  return { start: scrollLeft > 1, end: scrollLeft + clientWidth < scrollWidth - 1 };
}

// ── Callouts ─────────────────────────────────────────────────────────────

export type CalloutColor = "blue" | "teal" | "green" | "orange" | "warning" | "danger" | "purple" | "grey";

export interface CalloutStyle {
  /** The type Obsidian files this one under (`summary` is an `abstract`). */
  kind: string;
  color: CalloutColor;
  /** A name in `CALLOUT_ICONS` (calloutIcons.ts): Lucide's icons, as Obsidian uses. */
  icon: string;
}

const STYLES: Array<[string[], CalloutStyle]> = [
  [["note"], { kind: "note", color: "blue", icon: "pencil" }],
  [["abstract", "summary", "tldr"], { kind: "abstract", color: "teal", icon: "clipboard-list" }],
  [["info"], { kind: "info", color: "blue", icon: "info" }],
  [["todo"], { kind: "todo", color: "blue", icon: "circle-check" }],
  [["tip", "hint", "important"], { kind: "tip", color: "teal", icon: "flame" }],
  [["success", "check", "done"], { kind: "success", color: "green", icon: "check" }],
  [["question", "help", "faq"], { kind: "question", color: "orange", icon: "circle-help" }],
  [["warning", "caution", "attention"], { kind: "warning", color: "warning", icon: "triangle-alert" }],
  [["failure", "fail", "missing"], { kind: "failure", color: "danger", icon: "x" }],
  [["danger", "error"], { kind: "danger", color: "danger", icon: "zap" }],
  [["bug"], { kind: "bug", color: "danger", icon: "bug" }],
  [["example"], { kind: "example", color: "purple", icon: "list" }],
  [["quote", "cite"], { kind: "quote", color: "grey", icon: "quote" }],
];
const STYLE_OF = new Map(STYLES.flatMap(([names, style]) => names.map((name) => [name, style] as const)));

/** How a callout type is drawn. A type Obsidian doesn't know is drawn as a note, as it does. */
export function calloutStyle(type: string): CalloutStyle {
  return STYLE_OF.get(type.toLowerCase()) ?? STYLE_OF.get("note")!;
}

export interface CalloutSpec {
  /** The first line's start and the last line's end. */
  from: number;
  to: number;
  /** As written, lower case. */
  type: string;
  style: CalloutStyle;
  /** The title as written (Markdown), or "" when there is none. */
  title: string;
  fold: "" | "+" | "-";
  /** `[!type]` with its fold sign and the spaces after it. */
  markerFrom: number;
  markerTo: number;
  /** Where the title ends, spaces after it left out: where the fold chevron goes, as in Obsidian. */
  titleTo: number;
  /** The end of the first line. */
  headerTo: number;
}

/** `[!type]`, an optional fold sign, then the title. */
const CALLOUT_HEAD = /^\[!([^\]\s]+)\]([+-]?)([ \t]*)(.*)$/;

/**
 * The callout a quote is, when its first line (after the `>` at `quoteFrom`) starts with `[!type]`.
 * `to` is the quote's end.
 */
export function calloutAt(doc: DocLike, quoteFrom: number, to: number): CalloutSpec | null {
  const line = doc.lineAt(quoteFrom);
  const offset = quoteFrom - line.from;
  if (line.text[offset] !== ">") return null;
  const start = offset + 1 + (line.text[offset + 1] === " " ? 1 : 0);
  const head = CALLOUT_HEAD.exec(line.text.slice(start));
  if (!head) return null;
  const markerFrom = line.from + start;
  const markerTo = markerFrom + head[0].length - head[4].length;
  return {
    from: line.from,
    to: doc.lineAt(to).to,
    type: head[1].toLowerCase(),
    style: calloutStyle(head[1]),
    title: head[4].trim(),
    fold: head[2] as CalloutSpec["fold"],
    markerFrom,
    markerTo,
    titleTo: Math.max(markerTo, line.to - (head[4].length - head[4].trimEnd().length)),
    headerTo: line.to,
  };
}

/** What a callout without a title is headed: its type as written, capitalised (`[!tldr]` → "Tldr"). */
export function calloutDefaultTitle(type: string): string {
  return type ? type[0].toUpperCase() + type.slice(1) : "Note";
}

// ── Images ───────────────────────────────────────────────────────────────

export interface ImageRef {
  from: number;
  to: number;
  /** A vault path or name (`![[…]]`, a relative address) or an address. */
  target: string;
  /** `![alt](address)` rather than `![[embed]]`. */
  markdown: boolean;
  alt: string;
  width?: number;
  height?: number;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i;

/** Whether a vault path (or name) is a picture, by its extension. */
export function isImagePath(path: string): boolean {
  return IMAGE_EXT.test(path.split(/[?#]/)[0]);
}

/** `200` or `200x100`, Obsidian's size after the bar. */
function sizeOf(text: string): { width?: number; height?: number } | null {
  const size = /^\s*(\d{1,5})(?:\s*x\s*(\d{1,5}))?\s*$/.exec(text);
  if (!size) return null;
  return { width: Number(size[1]), ...(size[2] ? { height: Number(size[2]) } : {}) };
}

/**
 * The image an `Image` or `Embed` node's text (`source`, at `from`) names, or null when it isn't one
 * (an embed of a note, an address that isn't a picture's).
 */
export function imageRef(source: string, from: number): ImageRef | null {
  const to = from + source.length;
  if (source.startsWith("![[")) {
    // In a table the bar is written `\|`; anywhere else as itself.
    const inner = source.slice(3, -2).replace(/\\\|/g, "|");
    const bar = inner.indexOf("|");
    const target = parseWikiLink(bar < 0 ? inner : inner.slice(0, bar)).target;
    if (!target || !isImagePath(target)) return null;
    const rest = bar < 0 ? "" : inner.slice(bar + 1);
    const size = sizeOf(rest);
    return { from, to, target, markdown: false, alt: size ? "" : rest.trim(), ...(size ?? {}) };
  }
  const image = /^!\[((?:\\.|[^\]\\])*)\]\(\s*(<[^>\n]*>|[^\s)]*)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)$/.exec(source);
  if (!image) return null;
  let target = image[2].startsWith("<") ? image[2].slice(1, -1) : image[2];
  if (!target) return null;
  let alt = image[1].replace(/\\(.)/g, "$1");
  // `![alt|200](address)`: Obsidian's size for a Markdown image.
  const bar = alt.lastIndexOf("|");
  const size = bar < 0 ? null : sizeOf(alt.slice(bar + 1));
  if (size) alt = alt.slice(0, bar).trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    try {
      target = decodeURIComponent(target);
    } catch {
      // Taken as written.
    }
  }
  return { from, to, target, markdown: true, alt, ...(size ?? {}) };
}

/**
 * Where an image is loaded from: an `http(s)` address or a picture's `data:` address as it is, and
 * anything else, a file in the vault, through `vault` (null: there is nothing to show).
 */
export function imageSource(ref: Pick<ImageRef, "target" | "markdown">, vault?: (target: string) => string | null): string | null {
  if (/^https?:\/\//i.test(ref.target)) return ref.markdown ? ref.target : null;
  if (/^data:image\//i.test(ref.target)) return ref.markdown ? ref.target : null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref.target) || ref.target.startsWith("//")) return null;
  return vault ? vault(ref.target.split("#")[0]) : null;
}

// ── Inline Markdown, for what is drawn outside the editor's own lines (table cells) ──

export type InlineNode =
  | { kind: "text"; text: string }
  | { kind: "strong" | "em" | "strike" | "highlight"; children: InlineNode[] }
  | { kind: "code"; text: string }
  | { kind: "link"; href: string; children: InlineNode[] }
  | { kind: "wikilink"; target: string; text: string }
  | { kind: "image"; ref: ImageRef }
  | { kind: "embed"; text: string }
  | { kind: "tag"; tag: string };

interface Element {
  type: number;
  from: number;
  to: number;
  children: readonly Element[];
}

const nameOf = (element: Element) => noteParser.nodeSet.types[element.type].name;

/** The text between an element's marks: the stretch not covered by the children called `mark`. */
function between(text: string, element: Element, mark: string): InlineNode[] {
  const marks = element.children.filter((child) => nameOf(child) === mark);
  if (marks.length < 2) return [{ kind: "text", text: text.slice(element.from, element.to) }];
  const inner = element.children.filter((child) => child.from >= marks[0].to && child.to <= marks[marks.length - 1].from);
  return nodesOf(text, inner, marks[0].to, marks[marks.length - 1].from);
}

function nodeOf(text: string, element: Element): InlineNode[] {
  const source = text.slice(element.from, element.to);
  switch (nameOf(element)) {
    case "StrongEmphasis":
      return [{ kind: "strong", children: between(text, element, "EmphasisMark") }];
    case "Emphasis":
      return [{ kind: "em", children: between(text, element, "EmphasisMark") }];
    case "Strikethrough":
      return [{ kind: "strike", children: between(text, element, "StrikethroughMark") }];
    case "Highlight":
      return [{ kind: "highlight", children: between(text, element, "HighlightMark") }];
    case "InlineCode": {
      const marks = element.children.filter((child) => nameOf(child) === "CodeMark");
      if (marks.length < 2) return [{ kind: "text", text: source }];
      return [{ kind: "code", text: text.slice(marks[0].to, marks[marks.length - 1].from).replace(/^ (.*\S.*) $/, "$1") }];
    }
    case "Escape":
      return [{ kind: "text", text: source.slice(1) }];
    case "Link": {
      const marks = element.children.filter((child) => nameOf(child) === "LinkMark");
      const url = element.children.find((child) => nameOf(child) === "URL");
      if (!url || marks.length < 2) return [{ kind: "text", text: source }];
      const inner = element.children.filter((child) => child.from >= marks[0].to && child.to <= marks[1].from);
      return [{ kind: "link", href: text.slice(url.from, url.to), children: nodesOf(text, inner, marks[0].to, marks[1].from) }];
    }
    case "Autolink": {
      const url = element.children.find((child) => nameOf(child) === "URL");
      const address = url ? text.slice(url.from, url.to) : source.replace(/^<|>$/g, "");
      return [{ kind: "link", href: address.includes("@") && !address.includes(":") ? `mailto:${address}` : address, children: [{ kind: "text", text: address }] }];
    }
    case "URL": {
      const href = /^[a-z][a-z0-9+.-]*:/i.test(source) ? source : source.includes("@") && !source.includes("/") ? `mailto:${source}` : `https://${source}`;
      return [{ kind: "link", href, children: [{ kind: "text", text: source }] }];
    }
    case "Wikilink": {
      const parts = parseWikiLink(source.slice(2, -2).replace(/\\\|/g, "|"));
      const target = `${parts.target}${parts.heading ? `#${parts.heading}` : ""}`;
      return [{ kind: "wikilink", target, text: parts.display ?? (parts.heading ? `${parts.target} › ${parts.heading}`.trim() : parts.target) }];
    }
    case "Image":
    case "Embed": {
      const ref = imageRef(source, element.from);
      if (ref) return [{ kind: "image", ref }];
      return [{ kind: "embed", text: source }];
    }
    case "Hashtag":
      return [{ kind: "tag", tag: source.slice(1) }];
    default:
      return [{ kind: "text", text: source }];
  }
}

function nodesOf(text: string, elements: readonly Element[], from: number, to: number): InlineNode[] {
  const out: InlineNode[] = [];
  let at = from;
  const pushText = (value: string) => {
    if (!value) return;
    const last = out[out.length - 1];
    if (last?.kind === "text") last.text += value;
    else out.push({ kind: "text", text: value });
  };
  for (const element of [...elements].sort((a, b) => a.from - b.from)) {
    if (element.from < at) continue;
    pushText(text.slice(at, element.from));
    for (const node of nodeOf(text, element)) {
      if (node.kind === "text") pushText(node.text);
      else out.push(node);
    }
    at = element.to;
  }
  pushText(text.slice(at, to));
  return out;
}

/** A run of inline Markdown (a table cell) as the nodes it is drawn with. */
export function inlineNodes(text: string): InlineNode[] {
  return nodesOf(text, noteParser.parseInline(text, 0) as unknown as Element[], 0, text.length);
}

/** The text a run of nodes reads as. */
export function plainOf(nodes: readonly InlineNode[]): string {
  return nodes
    .map((node) => {
      switch (node.kind) {
        case "text":
        case "code":
          return node.text;
        case "wikilink":
        case "embed":
          return node.text;
        case "tag":
          return `#${node.tag}`;
        case "image":
          return node.ref.alt;
        default:
          return plainOf(node.children);
      }
    })
    .join("");
}

// ── Finding them, and what shows ─────────────────────────────────────────

/**
 * What a block drawn whole sits in, so it is drawn as part of it: a callout's tinted box, a quote's
 * bar, a list item's indent. Nothing at the top level.
 */
export type BlockContainer =
  /** In the top-level callout starting at `from` (anywhere inside it). */
  | { kind: "callout"; from: number }
  /** In a plain quote, `depth` levels deep. */
  | { kind: "quote"; depth: number }
  /** In a list item, its text starting `cols` fixed-width columns in (as the preview draws the line). */
  | { kind: "list"; cols: number };

export interface FoundTable extends TableSpec {
  container: BlockContainer | null;
}

export interface FoundImage extends ImageRef {
  container: BlockContainer | null;
}

export interface FoundBlocks {
  tables: FoundTable[];
  callouts: CalloutSpec[];
  images: FoundImage[];
}

/** Nodes whose insides hold no table, callout or image worth looking for. */
const SKIP = /^(FencedCode|CodeBlock|HTMLBlock|CommentBlock|ATXHeading\d|SetextHeading\d|HorizontalRule|LinkReference)$/;

/** The columns a line's leading spaces and tabs take. */
function indentCols(text: string): number {
  let cols = 0;
  for (const ch of text) {
    if (ch === " ") cols++;
    else if (ch === "\t") cols += TAB_COLS;
    else break;
  }
  return cols;
}

/**
 * Where a list item's text starts on its first line, in fixed-width columns, as the preview draws it
 * (livePreview.ts, `listItem`): the indent, then a bullet and its space, a number as written, or a
 * bullet task's box alone (`CHECKBOX_COLS`) and its space. Any other line: its indent.
 */
export function listTextCols(text: string): number {
  const item = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(?:\[[ xX]\]([ \t]|$))?/.exec(text);
  if (!item) return indentCols(text);
  const indent = indentCols(item[1]);
  const marker = item[2].length + indentCols(item[3]);
  if (item[4] === undefined) return indent + marker;
  const ordered = /\d/.test(item[2]);
  return indent + (ordered ? marker : 0) + CHECKBOX_COLS + item[4].length;
}

interface Chain {
  container: BlockContainer | null;
  /** A table here can be drawn: at the top level, directly in a callout, in plain quotes only, or in list items only. */
  tables: boolean;
  /** How many quotes deep (a table's rows start after that many `>`s). */
  quotes: number;
}

/** What a node sits in, from its ancestors. `at`: the line it is on (a list item's first line is indented by its marker). */
function chainOf(doc: DocLike, node: SyntaxNode, line: { from: number; text: string }): Chain {
  let quotes = 0;
  let item: SyntaxNode | null = null;
  let top: SyntaxNode | null = null;
  for (let up = node.parent; up && up.name !== "Document"; up = up.parent) {
    top = up;
    if (up.name === "Blockquote") quotes++;
    else if (up.name === "ListItem") item ??= up;
  }
  if (!top) return { container: null, tables: true, quotes: 0 };
  if (top.name === "Blockquote") {
    const callout = calloutAt(doc, top.from, top.to);
    if (callout) return { container: { kind: "callout", from: callout.from }, tables: quotes === 1 && !item, quotes };
    return { container: { kind: "quote", depth: quotes }, tables: !item, quotes };
  }
  if (item) {
    const first = doc.lineAt(item.from).from === line.from;
    return { container: { kind: "list", cols: first ? listTextCols(line.text) : indentCols(line.text) }, tables: quotes === 0, quotes };
  }
  return { container: null, tables: quotes === 0, quotes };
}

/**
 * Every table, callout and image in the document, from its syntax tree. Callouts at the top level;
 * tables at the top level, directly in a callout, in plain quotes and in list items (one inside a
 * mixture, a quote in a list or a callout's nested quote, stays as typed); images anywhere but in code
 * and tables. Each table and image knows what it sits in.
 */
export function findBlocks(doc: DocLike, tree: Tree): FoundBlocks {
  const front = frontMatterRange(doc);
  const found: FoundBlocks = { tables: [], callouts: [], images: [] };
  tree.iterate({
    enter(node) {
      const name = node.name;
      if (name === "Document") return;
      if (front && node.from < front.to) return false;
      if (SKIP.test(name)) return false;
      const topLevel = node.node.parent?.name === "Document";
      if (name === "Table") {
        const chain = chainOf(doc, node.node, doc.lineAt(node.from));
        if (chain.tables) {
          const table = parseTable(doc, node.from, node.to, chain.quotes);
          if (table) found.tables.push({ ...table, container: chain.container });
        }
        return false;
      }
      if (name === "Blockquote" && topLevel) {
        const callout = calloutAt(doc, node.from, node.to);
        if (callout) found.callouts.push(callout);
        return;
      }
      // A paragraph is looked into only when it could hold an image.
      if (name === "Paragraph") return doc.sliceString(node.from, node.to).includes("![");
      if (name === "Image" || name === "Embed") {
        const ref = imageRef(doc.sliceString(node.from, node.to), node.from);
        if (ref) found.images.push({ ...ref, container: chainOf(doc, node.node, doc.lineAt(node.from)).container });
        return false;
      }
    },
  });
  return found;
}

/**
 * What the fold keys do with the cursor in a folding callout (`fold`: close it, else open it): `null`
 * when the cursor isn't in one (the key goes on to whatever else it does); `flip: null` when it already
 * is so; else the callout to flip (by its start) and, when folding with the cursor in its body (which
 * would keep it open), where the cursor goes: the end of its title.
 */
export function calloutFoldAction(
  callouts: readonly CalloutSpec[],
  flipped: readonly number[],
  selections: readonly Span[],
  fold: boolean,
): { flip: number | null; cursor?: number } | null {
  const head = selections[0]?.to;
  if (head === undefined) return null;
  const callout = callouts.find((c) => c.fold !== "" && c.to > c.headerTo && head >= c.from && head <= c.to);
  if (!callout) return null;
  const open = (callout.fold !== "-") !== flipped.includes(callout.from);
  if (open !== fold) return { flip: null };
  const inBody = selections.some((s) => Math.max(s.from, s.to) > callout.headerTo);
  return { flip: callout.from, ...(fold && inBody ? { cursor: callout.titleTo } : {}) };
}

/** Whether a selection is inside the range or at one of its edges. */
export function touchesAny(selections: readonly Span[], from: number, to: number): boolean {
  return selections.some((s) => Math.min(s.from, s.to) <= to && Math.max(s.from, s.to) >= from);
}

/**
 * How a block drawn whole is framed so it reads as part of what it sits in: a callout's tint (and, as
 * the callout's last line, its rounded foot), a quote's bar, a list item's indent.
 */
export type BlockFrame =
  | { kind: "callout"; color: CalloutColor; last: boolean }
  | { kind: "quote"; depth: number }
  | { kind: "list"; cols: number };

export interface ImageLine {
  /** The line's start and end. */
  from: number;
  to: number;
  /** The images on it that can be shown, in order. */
  images: Array<ImageRef & { src: string }>;
  /** Nothing else on the line but spaces (and a quote's `>`s): away from the cursor the line is the images. */
  only: boolean;
  /** The cursor is on the line (only matters when `only`). */
  revealed: boolean;
  frame: BlockFrame | null;
}

export interface DrawnTable extends TableSpec {
  frame: BlockFrame | null;
}

export interface BlockLayout {
  /** Tables drawn as tables (the others are raw lines). */
  tables: DrawnTable[];
  imageLines: ImageLine[];
  /** Folded callouts whose body is hidden. */
  collapsed: CalloutSpec[];
}

/** Whether a block of images is drawn under the line rather than in its place (the line still shows). */
export const imagesBelow = (line: ImageLine) => !(line.only && !line.revealed);

export interface LayoutOptions {
  focused: boolean;
  /** Where an image is loaded from; null leaves it as written. */
  source: (ref: ImageRef) => string | null;
  /** Whether a callout's body is open (its fold sign, unless flipped). Default: open unless `-`. */
  isOpen?: (callout: CalloutSpec) => boolean;
}

/** What is drawn whole for a selection: the tables it isn't in, the images and their lines, the callouts folded. */
export function blockLayout(doc: DocLike, found: FoundBlocks, selections: readonly Span[], options: LayoutOptions): BlockLayout {
  const selected = options.focused ? selections : [];
  const isOpen = options.isOpen ?? ((callout: CalloutSpec) => callout.fold !== "-");
  const collapsed = found.callouts.filter(
    (callout) => callout.fold !== "" && callout.to > callout.headerTo && !isOpen(callout) && !touchesAny(selected, callout.headerTo + 1, callout.to),
  );
  // Nothing is drawn in a folded callout's hidden body.
  const hidden = (from: number) => collapsed.some((callout) => from > callout.headerTo && from <= callout.to);
  const callouts = new Map(found.callouts.map((callout) => [callout.from, callout]));
  /** The frame of a block whose last line ends at `end`. */
  const frameOf = (container: BlockContainer | null, end: number): BlockFrame | null => {
    if (!container) return null;
    if (container.kind !== "callout") return container;
    const callout = callouts.get(container.from);
    if (!callout) return null;
    const lastLine = collapsed.includes(callout) ? callout.headerTo : callout.to;
    return { kind: "callout", color: callout.style.color, last: end >= lastLine };
  };

  const tables = found.tables
    .filter((table) => !touchesAny(selected, table.from, table.to) && !hidden(table.from))
    .map(({ container, ...table }) => ({ ...table, frame: frameOf(container, table.to) }));

  const byLine = new Map<number, ImageLine>();
  const containers = new Map<number, BlockContainer | null>();
  for (const { container, ...ref } of found.images) {
    const src = options.source(ref);
    if (!src) continue;
    const line = doc.lineAt(ref.from);
    if (hidden(line.from)) continue;
    let entry = byLine.get(line.from);
    if (!entry) byLine.set(line.from, (entry = { from: line.from, to: line.to, images: [], only: false, revealed: false, frame: null }));
    if (!containers.has(line.from)) containers.set(line.from, container);
    entry.images.push({ ...ref, src });
  }
  const imageLines = [...byLine.values()];
  for (const entry of imageLines) {
    let rest = doc.sliceString(entry.from, entry.to);
    for (const image of [...entry.images].reverse()) rest = rest.slice(0, image.from - entry.from) + rest.slice(image.to - entry.from);
    // A quote's `>`s are drawn as its bar, so a quoted line of pictures is pictures only too.
    entry.only = rest.replace(/^(?:[ \t]*>)+/, "").trim() === "";
    entry.revealed = touchesAny(selected, entry.from, entry.to);
    entry.frame = frameOf(containers.get(entry.from) ?? null, entry.to);
  }
  return { tables, imageLines, collapsed };
}
