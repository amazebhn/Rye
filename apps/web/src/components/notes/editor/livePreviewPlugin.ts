/**
 * Live preview in CodeMirror: `livePreview.ts` decides what hides and what is styled; this turns
 * that into decorations, keeps it current, and handles the clicks (docs/design/notes.md §5.2).
 *
 * What needs care, and how it is handled:
 *
 * - **Only the visible ranges are decorated**, so a long note costs what is on screen.
 * - **Hidden and replaced ranges are atomic** (`EditorView.atomicRanges`): the cursor steps over an
 *   invisible `**` in one keypress instead of stopping inside it.
 * - **Nothing reveals under a pressed mouse button.** A click puts the cursor in a rendered element,
 *   whose marks then show and shift its text; if that happened before the button came up, the few
 *   pixels a hand moves during a click would select the characters that slid under the pointer.
 *   What is revealed is decided from the selection as it was when the button went down, until it
 *   comes up.
 * - **The cursor moving is cheap.** What reveals follows the cursor element by element, so every
 *   move works the preview out again (for the visible lines only), but the decorations are replaced
 *   only when the result differs: walking through plain text changes nothing.
 * - **A composing range is never redecorated.** While an IME composition is open the decorations
 *   are only moved along with the text, and rebuilt when it ends.
 * - **Line heights never depend on the cursor** (a rule of `livePreview.ts`), so moving through a
 *   note never scrolls it.
 * - **Tables, images and folded callouts** are drawn whole by `blocksField.ts`: CodeMirror takes
 *   decorations that replace whole lines only from a state field. The plugin tells it what a pressed
 *   button holds, and reads back which images and callouts it drew, for the lines it styles.
 */

import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { StateEffect, type Extension, type Range, type Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { blocksExtension, blocksField, holdEffect, linkClickFacet, linkExistsFacet, toggleFoldEffect, type LinkClick } from "./blocksField";
import { iconSvg } from "./calloutIcons";
import { CHECKBOX_COLS, livePreview, toggleTask, type Deco, type Span, type WidgetSpec } from "./livePreview";

export { imageResolverFacet, linkClickFacet, linkExistsFacet, type LinkClick } from "./blocksField";

const refresh = StateEffect.define<null>();

class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  eq(other: CheckboxWidget) {
    return other.checked === this.checked;
  }
  toDOM(view: EditorView) {
    // Drawn by the stylesheet from the app's tokens (a native box follows the system's look, not the theme's).
    const box = document.createElement("span");
    box.className = `cm-md-checkbox${this.checked ? " is-checked" : ""}`;
    box.setAttribute("role", "checkbox");
    box.setAttribute("aria-checked", String(this.checked));
    box.setAttribute("aria-label", this.checked ? "Done" : "To do");
    const tick = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    tick.setAttribute("viewBox", "0 0 12 12");
    tick.setAttribute("aria-hidden", "true");
    const stroke = document.createElementNS("http://www.w3.org/2000/svg", "path");
    stroke.setAttribute("d", "M2.6 6.3l2.3 2.3 4.5-5");
    tick.appendChild(stroke);
    box.appendChild(tick);
    // The click edits the text ("[ ]" ↔ "[x]"); the box is then redrawn from it. The press itself must
    // not move the cursor or take focus, or the line would turn raw under the pointer.
    box.addEventListener("mousedown", (event) => event.preventDefault());
    box.addEventListener("click", (event) => {
      event.preventDefault();
      if (view.state.readOnly) return;
      const line = view.state.doc.lineAt(view.posAtDOM(box));
      view.dispatch({ changes: toggleTask(line), userEvent: "input.toggle" });
    });
    return box;
  }
  ignoreEvent() {
    return true;
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const dot = document.createElement("span");
    dot.className = "cm-md-bullet";
    dot.textContent = "•";
    dot.setAttribute("aria-hidden", "true");
    return dot;
  }
  ignoreEvent() {
    return false;
  }
}

class RuleWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const rule = document.createElement("span");
    rule.className = "cm-md-rule";
    rule.setAttribute("role", "separator");
    return rule;
  }
  ignoreEvent() {
    return false;
  }
}

class CodeInfoWidget extends WidgetType {
  constructor(readonly lang: string) {
    super();
  }
  eq(other: CodeInfoWidget) {
    return other.lang === this.lang;
  }
  toDOM() {
    const label = document.createElement("span");
    label.className = "cm-md-codeinfo";
    // An empty label still holds the line open at its usual height.
    label.textContent = this.lang || "​";
    return label;
  }
  ignoreEvent() {
    return false;
  }
}

/**
 * A callout's head in place of its `[!type]`: the type's icon, and its name when the callout has no
 * title of its own. The rest of the line is the title, in live preview like any text.
 */
class CalloutWidget extends WidgetType {
  constructor(readonly spec: Extract<WidgetSpec, { kind: "callout" }>) {
    super();
  }
  eq(other: CalloutWidget) {
    return JSON.stringify(other.spec) === JSON.stringify(this.spec);
  }
  toDOM() {
    const head = document.createElement("span");
    head.className = "cm-md-callout-head";
    head.appendChild(iconSvg(this.spec.icon, "cm-md-callout-icon"));
    if (this.spec.title !== null) {
      const title = document.createElement("span");
      title.className = "cm-md-callout-title";
      title.textContent = this.spec.title;
      head.appendChild(title);
    }
    return head;
  }
  ignoreEvent() {
    return false;
  }
}

/**
 * After a folding callout's title, as in Obsidian: the chevron that opens or closes its body
 * (blocksField.ts keeps which; the file doesn't change). The fold keys do the same from the keyboard
 * (`foldCallout` there), since Tab indents in the editor and never reaches a button.
 */
class CalloutFoldWidget extends WidgetType {
  constructor(readonly open: boolean) {
    super();
  }
  eq(other: CalloutFoldWidget) {
    return other.open === this.open;
  }
  toDOM(view: EditorView) {
    const fold = document.createElement("button");
    fold.type = "button";
    fold.tabIndex = -1;
    fold.className = `cm-md-callout-fold${this.open ? " is-open" : ""}`;
    fold.setAttribute("aria-label", this.open ? "Fold" : "Unfold");
    fold.setAttribute("aria-expanded", String(this.open));
    fold.setAttribute("aria-keyshortcuts", /Mac|iPhone|iPad/.test(navigator.platform) ? (this.open ? "Meta+Alt+[" : "Meta+Alt+]") : this.open ? "Control+Shift+[" : "Control+Shift+]");
    fold.appendChild(iconSvg("chevron-right", "cm-md-callout-chevron"));
    // Like a task's box: the press moves no cursor and takes no focus, the click flips the fold.
    fold.addEventListener("mousedown", (event) => event.preventDefault());
    fold.addEventListener("click", (event) => {
      event.preventDefault();
      view.dispatch({ effects: toggleFoldEffect.of(view.state.doc.lineAt(view.posAtDOM(fold)).from) });
    });
    return fold;
  }
  ignoreEvent() {
    return true;
  }
}

function widgetFor(spec: WidgetSpec): WidgetType {
  switch (spec.kind) {
    case "callout":
      return new CalloutWidget(spec);
    case "calloutFold":
      return new CalloutFoldWidget(spec.open);
    case "checkbox":
      return new CheckboxWidget(spec.checked);
    case "bullet":
      return new BulletWidget();
    case "rule":
      return new RuleWidget();
    case "codeinfo":
      return new CodeInfoWidget(spec.lang);
  }
}

const hidden = Decoration.replace({});

/**
 * Keeps what follows a hidden mark on the line of the word before it. CodeMirror draws a hidden
 * range as an empty box with a zero-width image on each side, and a browser may wrap a line at an
 * image: the full stop after "[a link](address)." or the comma after "**bold**," could end up alone
 * at the start of the next line, which no reader would write. A `cm-md-glue` mark (`white-space:
 * nowrap`, notes.css) covers the word before the mark, the mark, and the few characters after it
 * up to the next space. It ends later than the element's own mark, so CodeMirror nests that one
 * inside it and the whole stretch is one box. Long runs are left alone: they must be able to wrap.
 */
const glue = Decoration.mark({ class: "cm-md-glue" });
const GLUE_WORD = 40;
const GLUE_TAIL = 12;

function glueRange(deco: { from: number; to: number }, doc: Text): Range<Decoration> | null {
  const line = doc.lineAt(deco.from);
  if (deco.to >= line.to) return null;
  const tail = /^\S+/.exec(doc.sliceString(deco.to, Math.min(line.to, deco.to + GLUE_TAIL + 1)))?.[0];
  if (!tail || tail.length > GLUE_TAIL) return null;
  const head = /\S+$/.exec(doc.sliceString(Math.max(line.from, deco.from - GLUE_WORD - 1), deco.from))?.[0];
  if (!head || head.length > GLUE_WORD) return null;
  return glue.range(deco.from - head.length, deco.to + tail.length);
}

function toRanges(decos: readonly Deco[], doc: Text): { all: Range<Decoration>[]; atomic: Range<Decoration>[] } {
  const all: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  for (const deco of decos) {
    if (deco.type === "hide") {
      const range = hidden.range(deco.from, deco.to);
      all.push(range);
      atomic.push(range);
      const glued = glueRange(deco, doc);
      if (glued) all.push(glued);
    } else if (deco.type === "widget" && deco.from === deco.to) {
      // Inserted, replacing nothing (a callout's chevron after its title): nothing for the cursor to step over.
      all.push(Decoration.widget({ widget: widgetFor(deco.widget), side: 1 }).range(deco.from));
    } else if (deco.type === "widget") {
      const range = Decoration.replace({ widget: widgetFor(deco.widget) }).range(deco.from, deco.to);
      all.push(range);
      atomic.push(range);
    } else if (deco.type === "mark") {
      all.push(Decoration.mark({ class: deco.class, ...(deco.attrs ? { attributes: deco.attrs } : {}) }).range(deco.from, deco.to));
    } else {
      const attributes = deco.cols ? { style: `--md-cols: ${deco.cols}` } : undefined;
      all.push(Decoration.line({ class: deco.class, ...(attributes ? { attributes } : {}) }).range(deco.from));
    }
  }
  return { all, atomic };
}

class LivePreview {
  decorations: DecorationSet = Decoration.none;
  atomic: DecorationSet = Decoration.none;
  /** The selection that decides what is revealed while a mouse button is down. */
  private held: { selections: Span[]; focused: boolean } | null = null;
  /** What the decorations in place were built from, to tell a move that changes nothing. */
  private drawn = "";
  private composed = false;
  private readonly release: () => void;
  private readonly remeasure: () => void;
  private destroyed = false;

  constructor(private readonly view: EditorView) {
    this.build(view);
    this.release = () => {
      if (!this.held || this.destroyed) return;
      this.held = null;
      // The button is up: what the selection ended in may now show its marks (and its tables turn raw).
      view.dispatch({ effects: [refresh.of(null), holdEffect.of(null)] });
    };
    this.remeasure = () => this.measure();
    window.addEventListener("mouseup", this.release);
    window.addEventListener("dragend", this.release);
    window.addEventListener("resize", this.remeasure);
    this.measure();
    void document.fonts?.ready.then(this.remeasure);
  }

  destroy() {
    this.destroyed = true;
    window.removeEventListener("mouseup", this.release);
    window.removeEventListener("dragend", this.release);
    window.removeEventListener("resize", this.remeasure);
  }

  /** A composition ended: what was left alone while it was open is redrawn. */
  composedEnd() {
    window.setTimeout(() => {
      if (!this.destroyed) this.view.dispatch({ effects: refresh.of(null) });
    }, 30);
  }

  /** Called on mousedown in the editor: what is revealed stays as it is now until the button is up. */
  hold() {
    const state = this.view.state;
    this.held = { selections: state.selection.ranges.map((range) => ({ from: range.from, to: range.to })), focused: this.view.hasFocus };
    // The blocks drawn whole hold too. A press in an unfocused editor holds no selection: nothing was revealed.
    this.view.dispatch({ effects: holdEffect.of(this.held.focused ? this.held.selections : []) });
  }

  /**
   * How wide one fixed-width column is here (`--md-ch`), which list prefixes and their hanging
   * indents are sized in. Measured, because no CSS unit means "a character of that other font".
   */
  private measure() {
    const view = this.view;
    if (this.destroyed) return;
    view.requestMeasure({
      key: "md-ch",
      read: () => {
        const probe = document.createElement("span");
        probe.className = "cm-md-prefix";
        probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre";
        probe.textContent = " ".repeat(40);
        view.contentDOM.parentElement?.appendChild(probe);
        const width = probe.getBoundingClientRect().width / 40;
        probe.remove();
        return width;
      },
      write: (width) => {
        if (width > 0) view.dom.style.setProperty("--md-ch", `${width.toFixed(3)}px`);
        view.dom.style.setProperty("--md-box-cols", String(CHECKBOX_COLS));
      },
    });
  }

  private selections(view: EditorView): { selections: Span[]; focused: boolean } {
    if (this.held) return this.held;
    return { selections: view.state.selection.ranges.map((range) => ({ from: range.from, to: range.to })), focused: view.hasFocus };
  }

  /** `onlyIfDifferent`: the text and the view are as they were (the cursor moved), so the same result needs no redraw. */
  private build(view: EditorView, onlyIfDifferent = false) {
    const state = view.state;
    const to = view.visibleRanges.length ? view.visibleRanges[view.visibleRanges.length - 1].to : 0;
    // The tree up to the end of what is on screen; a long note is parsed further in the background.
    const tree = ensureSyntaxTree(state, to, 40) ?? syntaxTree(state);
    const { selections, focused } = this.selections(view);
    const exists = state.facet(linkExistsFacet);
    const blocks = state.field(blocksField);
    const decos = livePreview(state.doc, tree, selections, {
      focused,
      viewport: view.visibleRanges,
      ...(exists ? { linkExists: exists } : {}),
      images: (from) => blocks.imageAt.get(from) ?? null,
      calloutCollapsed: (callout) => blocks.collapsed.has(callout.from),
      blockBelow: (lineFrom) => blocks.below.has(lineFrom),
    });
    const drawn = JSON.stringify(decos);
    if (onlyIfDifferent && drawn === this.drawn) return;
    this.drawn = drawn;
    const { all, atomic } = toRanges(decos, state.doc);
    this.decorations = Decoration.set(all, true);
    this.atomic = Decoration.set(atomic, true);
  }

  update(update: ViewUpdate) {
    // Focus left with the button still down (a drag out of the window): nothing is held any more.
    if (update.focusChanged && !update.view.hasFocus) this.held = null;
    // Mid-composition: move what is there along with the text and leave the rest for when it ends.
    if (update.view.composing) {
      if (update.docChanged) {
        this.decorations = this.decorations.map(update.changes);
        this.atomic = this.atomic.map(update.changes);
        if (this.held) this.held = { ...this.held, selections: this.held.selections.map((s) => ({ from: update.changes.mapPos(s.from), to: update.changes.mapPos(s.to) })) };
      }
      this.composed = true;
      return;
    }
    if (this.held && update.docChanged) {
      const changes = update.changes;
      this.held = { ...this.held, selections: this.held.selections.map((s) => ({ from: changes.mapPos(s.from), to: changes.mapPos(s.to) })) };
    }
    const changed =
      this.composed ||
      update.docChanged ||
      update.viewportChanged ||
      syntaxTree(update.startState) !== syntaxTree(update.state) ||
      update.startState.facet(linkExistsFacet) !== update.state.facet(linkExistsFacet) ||
      update.startState.field(blocksField).key !== update.state.field(blocksField).key ||
      update.transactions.some((tr) => tr.effects.some((effect) => effect.is(refresh)));
    this.composed = false;
    if (changed) {
      this.build(update.view);
      return;
    }
    // The cursor moved, or focus came or went: what it touches may differ.
    if (update.selectionSet || update.focusChanged) this.build(update.view, true);
  }
}

const plugin = ViewPlugin.fromClass(LivePreview, {
  decorations: (value) => value.decorations,
  eventHandlers: {
    mousedown(event) {
      if (event.button === 0) this.hold();
    },
    compositionend() {
      this.composedEnd();
    },
  },
});

/** The link element under a mouse event, when the click should follow it rather than place the cursor. */
function followedLink(event: MouseEvent): LinkClick | null {
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-wikilink], [data-href]") : null;
  if (!target || event.button !== 0) return null;
  // A click follows a rendered link; one whose brackets are showing (the cursor is in it) takes Cmd/Ctrl.
  const live = target.classList.contains("cm-md-live");
  if (!live && !(event.metaKey || event.ctrlKey)) return null;
  if (event.shiftKey || event.altKey) return null;
  const wikilink = target.getAttribute("data-wikilink");
  if (wikilink !== null) return { kind: "wikilink", target: wikilink };
  return { kind: "url", target: target.getAttribute("data-href") ?? "" };
}

const linkClicks = EditorView.domEventHandlers({
  mousedown(event) {
    // Taken here so the press doesn't move the cursor into the link; the click below follows it.
    if (!followedLink(event)) return false;
    event.preventDefault();
    return true;
  },
  click(event, view) {
    const link = followedLink(event);
    if (!link) return false;
    event.preventDefault();
    view.state.facet(linkClickFacet)?.(link);
    return true;
  },
});

/** Live preview: the decorations, atomic hidden ranges, clicks on links and checkboxes, and the blocks drawn whole. */
export function livePreviewExtension(): Extension {
  return [blocksExtension(), plugin, EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomic ?? Decoration.none), linkClicks];
}
