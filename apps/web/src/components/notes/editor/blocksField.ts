/**
 * The blocks live preview draws whole: tables, images and folded callouts' bodies (`blocks.ts` decides
 * which, and when). CodeMirror only takes decorations that replace whole lines, or stand between them,
 * from a state field, not from a view plugin, so these live here and `livePreviewPlugin.ts` keeps the
 * rest.
 *
 * A field sees transactions, not the view, so what else decides a reveal reaches it as effects: focus
 * (`EditorView.focusChangeEffect`), and the selection a pressed mouse button holds (`holdEffect`,
 * dispatched by the plugin on mousedown and mouseup). A callout's fold flipped by its chevron is kept
 * here too, for as long as the editor lives; the file never changes for it.
 *
 * Rendered blocks take their own clicks: a click on a table's cell puts the cursor in that cell's text
 * (which turns the table raw), a click on a link in it follows the link, and a click on an image puts
 * the cursor after its syntax. The press itself moves nothing, so nothing reveals under the button.
 */

import { syntaxTree } from "@codemirror/language";
import { Facet, Prec, StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, keymap, WidgetType, type DecorationSet } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import { parseWikiLink } from "@rye/shared";
import {
  blockLayout,
  calloutFoldAction,
  findBlocks,
  imageSource,
  imagesBelow,
  inlineNodes,
  plainOf,
  scrollEdges,
  tableColumns,
  type Align,
  type BlockFrame,
  type BlockLayout,
  type CalloutSpec,
  type ColumnInfo,
  type DrawnTable,
  type FoundBlocks,
  type ImageLine,
  type ImageRef,
  type InlineNode,
} from "./blocks";
import type { Span } from "./livePreview";

/** Whether a wikilink's target exists, from the page's list of notes. Changing it redraws the links. */
export const linkExistsFacet = Facet.define<(target: string) => boolean, ((target: string) => boolean) | null>({
  combine: (values) => values[0] ?? null,
});

export interface LinkClick {
  /** A wikilink's target (`Note#Heading`), or an address. */
  kind: "wikilink" | "url";
  target: string;
}

/** What a click on a link does; the page decides (open the note, create it, open a tab). */
export const linkClickFacet = Facet.define<(link: LinkClick) => void, ((link: LinkClick) => void) | null>({
  combine: (values) => values[0] ?? null,
});

/**
 * Where a picture in the vault is loaded from (`![[picture.png]]`, `![](pictures/a.png)`), given what
 * the note names; null when it names nothing that can be shown. Without it only addresses show.
 */
export const imageResolverFacet = Facet.define<(target: string) => string | null, ((target: string) => string | null) | null>({
  combine: (values) => values[0] ?? null,
});

const mapSpans = (spans: Span[], map: (pos: number) => number) => spans.map((s) => ({ from: map(s.from), to: map(s.to) }));

/** The editor gained (true) or lost focus. */
const focusEffect = StateEffect.define<boolean>();
/** A mouse button went down (the selection it holds) or came up (null). */
export const holdEffect = StateEffect.define<Span[] | null>({ map: (value, changes) => value && mapSpans(value, (pos) => changes.mapPos(pos)) });
/** Flip a callout's fold, by where the callout starts. */
export const toggleFoldEffect = StateEffect.define<number>({ map: (value, changes) => changes.mapPos(value) });

export interface BlocksState {
  focused: boolean;
  held: Span[] | null;
  /** Callouts (by start) whose fold has been flipped from what their sign says. */
  flipped: readonly number[];
  tree: Tree;
  resolver: ((target: string) => string | null) | null;
  links: ((target: string) => boolean) | null;
  found: FoundBlocks;
  layout: BlockLayout;
  /** What the layout amounts to, to tell a change that redraws nothing. */
  key: string;
  /** Images drawn under their line, by where their syntax starts (for the plugin). */
  imageAt: Map<number, { only: boolean }>;
  /** Lines with a block of pictures drawn under them, by start (for the plugin: a callout's last such line doesn't close its box). */
  below: Set<number>;
  /** Folded callouts, by start (for the plugin). */
  collapsed: Set<number>;
  decorations: DecorationSet;
}

// ── Drawing inline Markdown (a table's cells) ───────────────────────────

const INLINE_CLASS = { strong: "cm-md-strong", em: "cm-md-em", strike: "cm-md-strike", highlight: "cm-md-highlight" } as const;

function imageElement(ref: ImageRef, src: string | null, view: EditorView, className: string): HTMLElement {
  if (!src) {
    const text = document.createElement("span");
    text.className = "cm-md-embed";
    text.textContent = ref.alt || ref.target;
    return text;
  }
  const img = document.createElement("img");
  img.className = className;
  img.src = src;
  img.alt = ref.alt;
  img.loading = "lazy";
  img.decoding = "async";
  img.draggable = false;
  if (ref.width) img.width = ref.width;
  if (ref.height) img.height = ref.height;
  // A picture changes its line's height when it arrives; the editor measures again.
  img.addEventListener("load", () => view.requestMeasure());
  img.addEventListener("error", () => {
    const broken = document.createElement("span");
    broken.className = "cm-md-image-broken";
    broken.textContent = `Couldn't load ${ref.alt || ref.target}`;
    img.replaceWith(broken);
    view.requestMeasure();
  });
  return img;
}

function drawInline(nodes: readonly InlineNode[], parent: HTMLElement, view: EditorView) {
  const exists = view.state.facet(linkExistsFacet);
  const resolver = view.state.facet(imageResolverFacet);
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
        parent.appendChild(document.createTextNode(node.text));
        break;
      case "strong":
      case "em":
      case "strike":
      case "highlight": {
        const span = document.createElement("span");
        span.className = INLINE_CLASS[node.kind];
        drawInline(node.children, span, view);
        parent.appendChild(span);
        break;
      }
      case "code": {
        const code = document.createElement("code");
        code.className = "cm-md-code";
        code.textContent = node.text;
        parent.appendChild(code);
        break;
      }
      case "link": {
        const link = document.createElement("span");
        link.className = "cm-md-link cm-md-live";
        link.setAttribute("data-href", node.href);
        drawInline(node.children, link, view);
        parent.appendChild(link);
        break;
      }
      case "wikilink": {
        const link = document.createElement("span");
        const target = parseWikiLink(node.target).target;
        const missing = !!exists && target !== "" && !exists(target);
        link.className = `cm-md-wikilink cm-md-live${missing ? " is-unresolved" : ""}`;
        link.setAttribute("data-wikilink", node.target);
        link.textContent = node.text;
        parent.appendChild(link);
        break;
      }
      case "image":
        parent.appendChild(imageElement(node.ref, imageSource(node.ref, resolver ?? undefined), view, "cm-md-cell-image"));
        break;
      case "embed": {
        const span = document.createElement("span");
        span.className = "cm-md-embed";
        span.textContent = node.text;
        parent.appendChild(span);
        break;
      }
      case "tag": {
        const tag = document.createElement("span");
        tag.className = "cm-md-tag";
        tag.textContent = `#${node.tag}`;
        parent.appendChild(tag);
        break;
      }
    }
  }
}

/** The link under a click inside a drawn block, followed without a modifier (it is rendered). */
function linkUnder(target: EventTarget | null): LinkClick | null {
  const element = target instanceof Element ? target.closest<HTMLElement>("[data-wikilink], [data-href]") : null;
  if (!element) return null;
  const wikilink = element.getAttribute("data-wikilink");
  if (wikilink !== null) return { kind: "wikilink", target: wikilink };
  return { kind: "url", target: element.getAttribute("data-href") ?? "" };
}

/** How many characters of `cell`'s text come before the point clicked, or null when the browser can't say. */
function caretOffsetIn(cell: HTMLElement, event: MouseEvent): number | null {
  const doc = cell.ownerDocument as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let node: Node | null = null;
  let offset = 0;
  const position = doc.caretPositionFromPoint?.(event.clientX, event.clientY);
  if (position) {
    node = position.offsetNode;
    offset = position.offset;
  } else {
    const range = doc.caretRangeFromPoint?.(event.clientX, event.clientY);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  }
  if (!node || !cell.contains(node) || node.nodeType !== Node.TEXT_NODE) return null;
  let count = 0;
  const walker = doc.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (text === node) return count + offset;
    count += text.textContent?.length ?? 0;
  }
  return null;
}

/** A drawn block's own handling of a press: nothing moves until the click, which follows a link or calls `place`. */
function takeClicks(dom: HTMLElement, view: EditorView, place: (event: MouseEvent) => number | null) {
  dom.addEventListener("mousedown", (event) => {
    if (event.button !== 0) return;
    // A press on a wide table's scrollbar scrolls it; anywhere else, the click decides.
    const scroll = dom.querySelector<HTMLElement>(".cm-md-table-scroll");
    if (scroll && event.target === scroll && event.offsetY > scroll.clientHeight) return;
    event.preventDefault();
  });
  dom.addEventListener("click", (event) => {
    if (event.button !== 0) return;
    const link = linkUnder(event.target);
    if (link) {
      event.preventDefault();
      view.state.facet(linkClickFacet)?.(link);
      return;
    }
    const pos = place(event);
    if (pos === null) return;
    event.preventDefault();
    view.focus();
    view.dispatch({ selection: { anchor: Math.max(0, Math.min(view.state.doc.length, pos)) }, scrollIntoView: true, userEvent: "select.pointer" });
  });
}

/** Draws a block as part of what it sits in (notes.css): a callout's tint, a quote's bar, a list item's indent. */
function applyFrame(dom: HTMLElement, frame: BlockFrame | null) {
  if (!frame) return;
  if (frame.kind === "callout") dom.classList.add("in-callout", `cm-md-callout-${frame.color}`, ...(frame.last ? ["is-last"] : []));
  else if (frame.kind === "quote") dom.classList.add("in-quote", `is-depth-${Math.min(frame.depth, 3)}`);
  else {
    dom.classList.add("in-list");
    dom.style.setProperty("--md-block-cols", String(frame.cols));
  }
}

const frameKey = (frame: BlockFrame | null) => JSON.stringify(frame);

// ── Tables ───────────────────────────────────────────────────────────────

/** What a wide table's frame was watched with, to let go of when the widget goes. */
const watching = new WeakMap<HTMLElement, () => void>();

/**
 * A quiet fade at each side of a table's frame that has more beyond it, kept current as it is scrolled
 * and as it or the note changes size (a picture in a cell arriving, the window narrowing). Classes on
 * the frame and a CSS mask: nothing in the layout moves.
 */
function watchEdges(wrap: HTMLElement, scroll: HTMLElement, table: HTMLElement) {
  let frame = 0;
  const update = () => {
    frame = 0;
    const edges = scrollEdges(scroll.scrollLeft, scroll.clientWidth, scroll.scrollWidth);
    scroll.classList.toggle("is-fade-start", edges.start);
    scroll.classList.toggle("is-fade-end", edges.end);
    // The fades leave a scrollbar that shows (not an overlay one) alone.
    scroll.style.setProperty("--md-scrollbar", `${Math.max(0, scroll.offsetHeight - scroll.clientHeight)}px`);
  };
  const soon = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };
  scroll.addEventListener("scroll", soon, { passive: true });
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(soon);
  observer?.observe(scroll);
  observer?.observe(table);
  watching.set(wrap, () => {
    observer?.disconnect();
    scroll.removeEventListener("scroll", soon);
    if (frame) cancelAnimationFrame(frame);
  });
}

interface RelCell {
  /** From the table's start. */
  from: number;
  to: number;
  text: string;
  /** Whether the cell is drawn exactly as its text reads (no marks), so a click's place in it is a place in the text. */
  plain: boolean;
}

class TableWidget extends WidgetType {
  private readonly key: string;
  private readonly rows: RelCell[][];
  private readonly align: Align[];
  private readonly columns: ColumnInfo[];
  private readonly frame: BlockFrame | null;

  constructor(
    table: DrawnTable,
    readonly exists: unknown,
    readonly resolver: unknown,
  ) {
    super();
    const rel = (cells: DrawnTable["header"]): RelCell[] => cells.map((cell) => ({ from: cell.from - table.from, to: cell.to - table.from, text: cell.text, plain: false }));
    this.rows = [rel(table.header), ...table.rows.map(rel)];
    this.align = table.align;
    this.columns = tableColumns(table);
    this.frame = table.frame;
    this.key = JSON.stringify([this.align, this.rows, this.frame]);
  }

  eq(other: TableWidget) {
    return other.key === this.key && other.exists === this.exists && other.resolver === this.resolver;
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = "cm-md-table-widget";
    applyFrame(wrap, this.frame);
    const scroll = document.createElement("div");
    scroll.className = "cm-md-table-scroll";
    const table = document.createElement("table");
    table.className = "cm-md-rtable";
    const head = document.createElement("thead");
    const body = document.createElement("tbody");
    this.rows.forEach((row, r) => {
      const tr = document.createElement("tr");
      row.forEach((cell, c) => {
        const td = document.createElement(r === 0 ? "th" : "td");
        const align = this.align[c];
        const column = this.columns[c];
        // How the column may be squeezed (blocks.ts, `tableColumns`); a short heading stays on one line.
        td.className = [align ? `is-${align}` : "", column ? `is-${column.kind}` : "", r === 0 && column?.headerNowrap ? "is-nowrap" : ""].filter(Boolean).join(" ");
        td.setAttribute("data-cell", `${r}:${c}`);
        const nodes = inlineNodes(cell.text);
        cell.plain = nodes.length <= 1 && (nodes.length === 0 || nodes[0].kind === "text") && plainOf(nodes) === cell.text && cell.to - cell.from === cell.text.length;
        drawInline(nodes, td, view);
        tr.appendChild(td);
      });
      (r === 0 ? head : body).appendChild(tr);
    });
    table.append(head, body);
    scroll.appendChild(table);
    wrap.appendChild(scroll);
    watchEdges(wrap, scroll, table);
    takeClicks(wrap, view, (event) => {
      const td = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-cell]") : null;
      const start = view.posAtDOM(wrap);
      if (!td) return start;
      const [r, c] = (td.getAttribute("data-cell") ?? "0:0").split(":").map(Number);
      const cell = this.rows[r]?.[c];
      if (!cell) return start;
      const offset = cell.plain ? caretOffsetIn(td, event) : null;
      return start + cell.from + (offset === null ? 0 : Math.min(offset, cell.to - cell.from));
    });
    return wrap;
  }

  destroy(dom: HTMLElement) {
    watching.get(dom)?.();
    watching.delete(dom);
  }

  ignoreEvent() {
    return true;
  }
}

// ── Images ───────────────────────────────────────────────────────────────

class ImagesWidget extends WidgetType {
  private readonly key: string;

  constructor(private readonly line: ImageLine) {
    super();
    this.key = JSON.stringify([line.images.map((image) => [image.src, image.alt, image.width, image.height, image.to - line.from]), frameKey(line.frame), line.only]);
  }

  eq(other: ImagesWidget) {
    return other.key === this.key;
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = `cm-md-images${this.line.only ? " is-only" : ""}`;
    applyFrame(wrap, this.line.frame);
    const ends: number[] = [];
    for (const image of this.line.images) {
      const figure = document.createElement("span");
      figure.className = "cm-md-image-frame";
      figure.setAttribute("data-image", String(ends.length));
      figure.appendChild(imageElement(image, image.src, view, "cm-md-image"));
      wrap.appendChild(figure);
      ends.push(image.to - this.line.from);
    }
    takeClicks(wrap, view, (event) => {
      const frame = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-image]") : null;
      const line = view.state.doc.lineAt(view.posAtDOM(wrap));
      const end = ends[Number(frame?.getAttribute("data-image") ?? ends.length - 1)] ?? ends[ends.length - 1];
      return line.from + end;
    });
    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

// ── The field ────────────────────────────────────────────────────────────

const hiddenBody = Decoration.replace({});

function layoutKey(layout: BlockLayout): string {
  return JSON.stringify([
    layout.tables.map((table) => [table.from, frameKey(table.frame)]),
    layout.imageLines.map((line) => [line.from, line.only, line.revealed, frameKey(line.frame), line.images.map((image) => [image.from, image.src])]),
    layout.collapsed.map((callout) => callout.from),
  ]);
}

function decorationsOf(layout: BlockLayout, state: EditorState): DecorationSet {
  const exists = state.facet(linkExistsFacet);
  const resolver = state.facet(imageResolverFacet);
  const ranges: Range<Decoration>[] = [];
  for (const table of layout.tables) {
    ranges.push(Decoration.replace({ widget: new TableWidget(table, exists, resolver), block: true }).range(table.from, table.to));
  }
  for (const line of layout.imageLines) {
    const widget = new ImagesWidget(line);
    if (!imagesBelow(line)) ranges.push(Decoration.replace({ widget, block: true }).range(line.from, line.to));
    else ranges.push(Decoration.widget({ widget, block: true, side: 1 }).range(line.to));
  }
  for (const callout of layout.collapsed) ranges.push(hiddenBody.range(callout.headerTo, callout.to));
  return Decoration.set(ranges, true);
}

type Inputs = Pick<BlocksState, "focused" | "held" | "flipped">;

function compute(state: EditorState, input: Inputs, prev: BlocksState | null, docChanged: boolean): BlocksState {
  const tree = syntaxTree(state);
  const resolver = state.facet(imageResolverFacet);
  const found = prev && !docChanged && prev.tree === tree ? prev.found : findBlocks(state.doc, tree);
  const selections = input.held ?? state.selection.ranges.map((range) => ({ from: range.from, to: range.to }));
  const isOpen = (callout: CalloutSpec) => (callout.fold !== "-") !== input.flipped.includes(callout.from);
  const layout = blockLayout(state.doc, found, selections, {
    focused: input.focused,
    source: (ref) => imageSource(ref, resolver ?? undefined),
    isOpen,
  });
  const key = layoutKey(layout);
  const links = state.facet(linkExistsFacet);
  // Nothing drawn differs (the cursor moved within plain text): the decorations in place stay.
  if (prev && !docChanged && prev.found === found && prev.key === key && prev.resolver === resolver && prev.links === links) return { ...prev, ...input, tree, layout };
  const imageAt = new Map<number, { only: boolean }>();
  for (const line of layout.imageLines) for (const image of line.images) imageAt.set(image.from, { only: line.only });
  return {
    ...input,
    tree,
    resolver,
    links,
    found,
    layout,
    key,
    imageAt,
    below: new Set(layout.imageLines.filter(imagesBelow).map((line) => line.from)),
    collapsed: new Set(layout.collapsed.map((callout) => callout.from)),
    decorations: decorationsOf(layout, state),
  };
}

export const blocksField = StateField.define<BlocksState>({
  create: (state) => compute(state, { focused: false, held: null, flipped: [] }, null, true),
  update(value, tr) {
    let { focused, held, flipped } = value;
    if (tr.docChanged) {
      if (held) held = mapSpans(held, (pos) => tr.changes.mapPos(pos));
      flipped = flipped.map((pos) => tr.changes.mapPos(pos));
    }
    for (const effect of tr.effects) {
      if (effect.is(focusEffect)) {
        focused = effect.value;
        if (!focused) held = null;
      } else if (effect.is(holdEffect)) held = effect.value;
      else if (effect.is(toggleFoldEffect)) flipped = flipped.includes(effect.value) ? flipped.filter((pos) => pos !== effect.value) : [...flipped, effect.value];
    }
    return compute(tr.state, { focused, held, flipped }, value, tr.docChanged);
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

/** The ranges drawn whole in place of their lines: tables, and lines that are only pictures. */
function replacedBlocks(value: BlocksState): Span[] {
  return [...value.layout.tables, ...value.layout.imageLines.filter((line) => !imagesBelow(line))];
}

/**
 * Folds (`fold`: true) or opens the folding callout the cursor is in, from the keyboard: the chevron is
 * a button the mouse uses, but Tab indents in the editor, so a key reaches it this way (CodeMirror's
 * fold keys: Ctrl+Shift+[ and ], ⌘⌥[ and ] on a Mac). Folding from the body puts the cursor at the
 * end of the title, since a body with the cursor in it stays open.
 */
const foldCallout = (fold: boolean) => (view: EditorView) => {
  const { state } = view;
  const value = state.field(blocksField);
  // The main selection first, as anchor → head (its head is where the cursor is).
  const main = state.selection.main;
  const ranges = [main, ...state.selection.ranges.filter((range) => range !== main)].map((range) => ({ from: range.anchor, to: range.head }));
  const action = calloutFoldAction(value.found.callouts, value.flipped, ranges, fold);
  if (!action) return false;
  if (action.flip === null) return true;
  view.dispatch({
    effects: toggleFoldEffect.of(action.flip),
    ...(action.cursor !== undefined ? { selection: { anchor: action.cursor }, scrollIntoView: true } : {}),
    userEvent: "select",
  });
  return true;
};

/**
 * The arrow keys step into a block drawn whole, as into any line: CodeMirror's own motion jumps over a
 * replaced block, which would leave a table impossible to reach without the mouse. Down from the line
 * above lands on its first line, up from the line below on its last; right and left at the edges the same.
 */
const intoBlock = (direction: "down" | "up" | "right" | "left") => (view: EditorView) => {
  const { state } = view;
  const main = state.selection.main;
  if (state.selection.ranges.length > 1 || !main.empty) return false;
  const line = state.doc.lineAt(main.head);
  if ((direction === "right" && main.head !== line.to) || (direction === "left" && main.head !== line.from)) return false;
  const forward = direction === "down" || direction === "right";
  const edge = forward ? line.to + 1 : line.from - 1;
  const block = replacedBlocks(state.field(blocksField)).find((span) => (forward ? span.from === edge : span.to === edge));
  if (!block) return false;
  const anchor = forward ? block.from : direction === "up" ? state.doc.lineAt(block.to).from : block.to;
  view.dispatch({ selection: { anchor }, scrollIntoView: true, userEvent: "select" });
  return true;
};

/** Tables, images and folded callouts drawn whole, what they need to know about focus, and the keys into them. */
export function blocksExtension(): Extension {
  return [
    blocksField,
    EditorView.focusChangeEffect.of((_state, focusing) => focusEffect.of(focusing)),
    Prec.high(
      keymap.of([
        { key: "ArrowDown", run: intoBlock("down") },
        { key: "ArrowUp", run: intoBlock("up") },
        { key: "ArrowRight", run: intoBlock("right") },
        { key: "ArrowLeft", run: intoBlock("left") },
        { key: "Ctrl-Shift-[", mac: "Cmd-Alt-[", run: foldCallout(true) },
        { key: "Ctrl-Shift-]", mac: "Cmd-Alt-]", run: foldCallout(false) },
      ]),
    ),
  ];
}
