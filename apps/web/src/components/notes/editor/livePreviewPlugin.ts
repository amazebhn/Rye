/**
 * Live preview in CodeMirror: `livePreview.ts` decides what hides and what is styled; this turns
 * that into decorations, keeps it current, and handles the clicks (docs/design/notes.md §5.2).
 *
 * What needs care, and how it is handled:
 *
 * - **Only the visible ranges are decorated**, so a long note costs what is on screen.
 * - **Hidden and replaced ranges are atomic** (`EditorView.atomicRanges`): the cursor steps over an
 *   invisible `**` in one keypress instead of stopping inside it.
 * - **Nothing changes under a pressed mouse button.** A click puts the cursor on a rendered line,
 *   which then turns raw and shifts its text; if that happened before the button came up, the few
 *   pixels a hand moves during a click would select the characters that slid under the pointer. The
 *   raw lines are those of the selection as it was when the button went down, until it comes up.
 * - **A composing range is never redecorated.** While an IME composition is open the decorations
 *   are only moved along with the text, and rebuilt when it ends.
 * - **Line heights never depend on the cursor** (a rule of `livePreview.ts`), so moving through a
 *   note never scrolls it.
 */

import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { Facet, StateEffect, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { CHECKBOX_COLS, livePreview, rawSpans, toggleTask, type Deco, type Span, type WidgetSpec } from "./livePreview";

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

function widgetFor(spec: WidgetSpec): WidgetType {
  switch (spec.kind) {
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

function toRanges(decos: readonly Deco[]): { all: Range<Decoration>[]; atomic: Range<Decoration>[] } {
  const all: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  for (const deco of decos) {
    if (deco.type === "hide") {
      const range = hidden.range(deco.from, deco.to);
      all.push(range);
      atomic.push(range);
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
  /** The selection the raw lines are taken from while a mouse button is down. */
  private held: { selections: Span[]; focused: boolean } | null = null;
  private rawKey = "";
  private composed = false;
  private readonly release: () => void;
  private readonly remeasure: () => void;
  private destroyed = false;

  constructor(private readonly view: EditorView) {
    this.build(view);
    this.release = () => {
      if (!this.held || this.destroyed) return;
      this.held = null;
      // The button is up: the lines the selection ended on may now turn raw.
      view.dispatch({ effects: refresh.of(null) });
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

  /** Called on mousedown in the editor: freeze the raw lines as they are now. */
  hold() {
    const state = this.view.state;
    this.held = { selections: state.selection.ranges.map((range) => ({ from: range.from, to: range.to })), focused: this.view.hasFocus };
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

  private build(view: EditorView) {
    const state = view.state;
    const to = view.visibleRanges.length ? view.visibleRanges[view.visibleRanges.length - 1].to : 0;
    // The tree up to the end of what is on screen; a long note is parsed further in the background.
    const tree = ensureSyntaxTree(state, to, 40) ?? syntaxTree(state);
    const { selections, focused } = this.selections(view);
    const exists = state.facet(linkExistsFacet);
    const decos = livePreview(state.doc, tree, selections, { focused, viewport: view.visibleRanges, ...(exists ? { linkExists: exists } : {}) });
    const { all, atomic } = toRanges(decos);
    this.decorations = Decoration.set(all, true);
    this.atomic = Decoration.set(atomic, true);
    this.rawKey = rawSpans(state.doc, tree, selections, focused).map((span) => `${span.from}-${span.to}`).join(",");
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
      update.transactions.some((tr) => tr.effects.some((effect) => effect.is(refresh)));
    this.composed = false;
    if (changed) {
      this.build(update.view);
      return;
    }
    if (update.selectionSet || update.focusChanged) {
      // The cursor moved: only a different set of raw lines is worth a rebuild.
      const state = update.state;
      const { selections, focused } = this.selections(update.view);
      const key = rawSpans(state.doc, syntaxTree(state), selections, focused).map((span) => `${span.from}-${span.to}`).join(",");
      if (key !== this.rawKey) this.build(update.view);
    }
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
  // On a rendered line a click follows the link; on the line being edited it takes Cmd/Ctrl.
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

/** Live preview: the decorations, atomic hidden ranges, and clicks on links and checkboxes. */
export function livePreviewExtension(): Extension {
  return [plugin, EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomic ?? Decoration.none), linkClicks];
}
