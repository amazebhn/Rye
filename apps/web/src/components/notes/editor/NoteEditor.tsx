import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { commonmarkLanguage, markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { getSearchQuery, openSearchPanel, search, searchKeymap, searchPanelOpen, setSearchQuery } from "@codemirror/search";
import { Annotation, Compartment, EditorSelection, EditorState, Transaction, type StateCommand } from "@codemirror/state";
import { EditorView, highlightSpecialChars, keymap, placeholder, type Panel } from "@codemirror/view";
import NoteFind, { nextQuery, selectMatchFrom } from "./NoteFind";
import { completionDataFacet, noteCompletions, type CompletionData } from "./completions";
import { lineBreakOf, replacement, toggleTask } from "./livePreview";
import { imageResolverFacet, linkClickFacet, linkExistsFacet, livePreviewExtension, type LinkClick } from "./livePreviewPlugin";
import { frontMatterRange, NOTE_MARKDOWN } from "./noteSyntax";

export interface OutlineEntry {
  level: number;
  text: string;
  /** 1-based. */
  line: number;
}

export interface NoteEditorHandle {
  /** The text exactly as it would be written to disk (the file's own line endings). */
  getDoc(): string;
  /**
   * Take a version from disk without it counting as an edit: only what differs is replaced, so the
   * cursor stays where it was, and it isn't an undo step. False when the editor can't take it in
   * place (its line endings changed), and has to be opened again.
   */
  setDoc(text: string): boolean;
  focus(): void;
  goToLine(line: number): void;
  /**
   * Open the find bar on `query` (as plain text, any case) at its first match on `line` or after it (a search hit),
   * every match highlighted. Without a match it goes to the line, with the bar saying "No results".
   */
  findAt(query: string, line: number): void;
}

interface Props {
  initialDoc: string;
  readOnly?: boolean;
  autoFocus?: boolean;
  /** For screen readers: the note's name. */
  label: string;
  completion: CompletionData;
  linkExists: (target: string) => boolean;
  /** The user changed the text (not a version taken from disk). */
  onChange: () => void;
  onBlur: () => void;
  onLink: (link: LinkClick) => void;
  /** The note's headings, as they are in the editor now. */
  onOutline: (outline: OutlineEntry[]) => void;
  /** What an empty editor says. The Notes page's default; another host (a task's notes) passes its own. */
  placeholder?: string;
  /**
   * Where a picture in the vault that the note names (`![[a.png]]`, `![](pics/a.png)`) is loaded from,
   * or null. Without it only pictures at an address are drawn.
   */
  resolveImage?: (target: string) => string | null;
}

/** A change that came from disk, not from the user. */
const fromDisk = Annotation.define<boolean>();

/** Wrap the selection in a mark (`**`), or take it off when it is already there. */
const wrapWith = (mark: string): StateCommand => ({ state, dispatch }) => {
  if (state.readOnly) return false;
  const changes = state.changeByRange((range) => {
    const before = state.sliceDoc(range.from - mark.length, range.from);
    const after = state.sliceDoc(range.to, range.to + mark.length);
    if (before === mark && after === mark) {
      return {
        changes: [{ from: range.from - mark.length, to: range.from }, { from: range.to, to: range.to + mark.length }],
        range: EditorSelection.range(range.from - mark.length, range.to - mark.length),
      };
    }
    return {
      changes: [{ from: range.from, insert: mark }, { from: range.to, insert: mark }],
      range: EditorSelection.range(range.from + mark.length, range.to + mark.length),
    };
  });
  dispatch(state.update(changes, { scrollIntoView: true, userEvent: "input" }));
  return true;
};

/** Cmd/Ctrl+Enter: tick or untick the task on the cursor's line (or make the line a task). */
const toggleTaskHere: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false;
  const lines = new Set(state.selection.ranges.map((range) => state.doc.lineAt(range.head).from));
  dispatch(state.update({ changes: [...lines].map((from) => toggleTask(state.doc.lineAt(from))), userEvent: "input.toggle" }));
  return true;
};

function outlineOf(state: EditorState): OutlineEntry[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
  const front = frontMatterRange(state.doc);
  const outline: OutlineEntry[] = [];
  tree.iterate({
    enter(node) {
      if (node.name === "Document") return;
      if (front && node.from < front.to) return false;
      const heading = /^(?:ATX|Setext)Heading(\d)$/.exec(node.name);
      if (heading) {
        const line = state.doc.lineAt(node.from);
        const text = line.text.replace(/^[ \t>]*#{1,6}[ \t]+/, "").replace(/[ \t]+#+[ \t]*$/, "").trim();
        if (text) outline.push({ level: Number(heading[1]), text, line: line.number });
        return false;
      }
      // Headings are block level: nothing inline needs looking into.
      return !/^(Paragraph|FencedCode|CodeBlock|Table|HTMLBlock)$/.test(node.name);
    },
  });
  return outline;
}

/**
 * The note editor: CodeMirror 6 with live preview (docs/design/notes.md §5). The document is the
 * file's text, unchanged: what it writes back is `getDoc()`, with the file's own line endings.
 * Mount one per note (`key` it by path); the undo history lives and dies with it.
 */
const NoteEditor = forwardRef<NoteEditorHandle, Props>(function NoteEditor(
  { initialDoc, readOnly = false, autoFocus = false, label, completion, linkExists, onChange, onBlur, onLink, onOutline, placeholder: emptyText = "Start writing…", resolveImage },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compartments = useRef({ completion: new Compartment(), links: new Compartment(), images: new Compartment(), readOnly: new Compartment() });
  // The newest callbacks, without rebuilding the editor when the page re-renders.
  const callbacks = useRef({ onChange, onBlur, onLink, onOutline });
  useEffect(() => {
    callbacks.current = { onChange, onBlur, onLink, onOutline };
  });
  // The find bar (NoteFind) is drawn into the panel CodeMirror opens for search, through a portal: `find` is that
  // panel while it is open, `findTick` moves whenever what it shows may have changed.
  const [find, setFind] = useState<{ host: HTMLElement; view: EditorView } | null>(null);
  const [findTick, setFindTick] = useState(0);
  const focusFindRef = useRef<(() => void) | null>(null);
  const registerFocus = useCallback((focus: (() => void) | null) => {
    focusFindRef.current = focus;
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const lineBreak = lineBreakOf(initialDoc);
    const parts = compartments.current;
    let outlineTimer: number | undefined;
    const sendOutline = (state: EditorState) => {
      window.clearTimeout(outlineTimer);
      outlineTimer = window.setTimeout(() => callbacks.current.onOutline(outlineOf(state)), 150);
    };
    // Rye's find bar in place of CodeMirror's search panel: a host CodeMirror places at the top (styles/find-bar.css
    // floats it, so the text never moves), filled by NoteFind through a portal below.
    const findPanel = (panelView: EditorView): Panel => {
      const dom = document.createElement("div");
      dom.className = "note-find-host";
      return {
        dom,
        top: true,
        mount: () => setFind({ host: dom, view: panelView }),
        update: (update) => {
          if (update.docChanged || update.selectionSet || update.transactions.some((tr) => tr.effects.some((e) => e.is(setSearchQuery)))) setFindTick((n) => n + 1);
        },
        destroy: () => setFind((current) => (current?.host === dom ? null : current)),
      };
    };
    // ⌘F with the bar already open: back to its field (CodeMirror's own command looks for its own panel's field).
    const openFind = (target: EditorView) => {
      if (searchPanelOpen(target.state) && focusFindRef.current) {
        focusFindRef.current();
        return true;
      }
      return openSearchPanel(target);
    };
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: initialDoc,
        extensions: [
          // Set even for "\n": left to its default, CodeMirror would also split on a lone "\r" and lose it.
          EditorState.lineSeparator.of(lineBreak),
          EditorView.clipboardInputFilter.of((text) => text.replace(/\r\n?|\n/g, lineBreak)),
          history(),
          EditorView.lineWrapping,
          highlightSpecialChars(),
          markdown({ base: commonmarkLanguage, extensions: NOTE_MARKDOWN, completeHTMLTags: false, pasteURLAsLink: true }),
          // Brackets and backticks pair up; quotes don't (an apostrophe is not a quotation).
          EditorState.languageData.of(() => [{ closeBrackets: { brackets: ["(", "[", "{", "`"] } }]),
          closeBrackets(),
          livePreviewExtension(),
          noteCompletions(),
          search({ top: true, literal: true, createPanel: findPanel, scrollToMatch: (range) => EditorView.scrollIntoView(range, { y: "center" }) }),
          placeholder(emptyText),
          keymap.of([
            { key: "Mod-b", run: wrapWith("**") },
            { key: "Mod-i", run: wrapWith("*") },
            { key: "Mod-Enter", run: toggleTaskHere },
            { key: "Mod-f", run: openFind, scope: "editor search-panel" },
            ...closeBracketsKeymap,
            ...searchKeymap,
            ...historyKeymap,
            indentWithTab,
            ...defaultKeymap,
          ]),
          parts.completion.of(completionDataFacet.of(completion)),
          parts.links.of(linkExistsFacet.of(linkExists)),
          parts.images.of(resolveImage ? imageResolverFacet.of(resolveImage) : []),
          parts.readOnly.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
          linkClickFacet.of((link) => callbacks.current.onLink(link)),
          EditorView.contentAttributes.of({ "aria-label": label, spellcheck: "true", autocapitalize: "sentences", autocorrect: "on" }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !update.transactions.every((tr) => tr.annotation(fromDisk))) callbacks.current.onChange();
            if (update.docChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) sendOutline(update.state);
          }),
          EditorView.domEventHandlers({
            blur: () => {
              callbacks.current.onBlur();
            },
          }),
        ],
      }),
    });
    viewRef.current = view;
    sendOutline(view.state);
    if (autoFocus) view.focus();
    return () => {
      window.clearTimeout(outlineTimer);
      viewRef.current = null;
      view.destroy();
    };
    // One editor per mount: the page remounts it (by key) for another note.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: compartments.current.completion.reconfigure(completionDataFacet.of(completion)) });
  }, [completion]);
  useEffect(() => {
    viewRef.current?.dispatch({ effects: compartments.current.links.reconfigure(linkExistsFacet.of(linkExists)) });
  }, [linkExists]);
  useEffect(() => {
    viewRef.current?.dispatch({ effects: compartments.current.images.reconfigure(resolveImage ? imageResolverFacet.of(resolveImage) : []) });
  }, [resolveImage]);
  useEffect(() => {
    viewRef.current?.dispatch({ effects: compartments.current.readOnly.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]) });
  }, [readOnly]);

  useImperativeHandle(ref, () => ({
    getDoc: () => viewRef.current?.state.sliceDoc() ?? initialDoc,
    setDoc(text) {
      const view = viewRef.current;
      if (!view) return false;
      const lineBreak = view.state.lineBreak;
      if (lineBreakOf(text) !== lineBreak) return false;
      // Positions are counted with one character per line break, whatever the file uses.
      const flat = lineBreak === "\n" ? text : text.split(lineBreak).join("\n");
      const change = replacement(view.state.doc.toString(), flat);
      if (!change) return true;
      view.dispatch({
        changes: { ...change, insert: lineBreak === "\n" ? change.insert : change.insert.split("\n").join(lineBreak) },
        annotations: [fromDisk.of(true), Transaction.addToHistory.of(false)],
      });
      return true;
    },
    focus: () => viewRef.current?.focus(),
    goToLine(line) {
      const view = viewRef.current;
      if (!view) return;
      const at = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, Math.round(line)))).from;
      view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "start", yMargin: 72 }) });
      view.focus();
    },
    findAt(text, line) {
      const view = viewRef.current;
      if (!view) return;
      const at = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, Math.round(line)))).from;
      const wasOpen = searchPanelOpen(view.state);
      if (!wasOpen) openSearchPanel(view);
      // Plain text, any case: what search matched, not a regular expression left on from before.
      const query = nextQuery(getSearchQuery(view.state), { search: text, caseSensitive: false, wholeWord: false, regexp: false });
      view.dispatch({ effects: setSearchQuery.of(query) });
      if (!selectMatchFrom(view, query, at)) {
        view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "center" }) });
      }
      // A bar opening now focuses its field as it mounts; one already open is asked to.
      if (wasOpen) focusFindRef.current?.();
    },
  }), [initialDoc]);

  // A press in the page's margins, beside or below the text, still lands in the note.
  const onMarginPress = (event: React.MouseEvent) => {
    const view = viewRef.current;
    if (!view || event.button !== 0 || view.contentDOM.contains(event.target as Node)) return;
    if (!(event.target instanceof Element) || !event.target.closest(".cm-scroller") || event.target.closest(".cm-panels")) return;
    event.preventDefault();
    const below = event.clientY > view.contentDOM.getBoundingClientRect().bottom - 1;
    const at = below ? view.state.doc.length : view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
    view.dispatch({ selection: { anchor: at }, scrollIntoView: true });
    view.focus();
  };

  return (
    <>
      <div className="notes-editor" ref={hostRef} onMouseDown={onMarginPress} />
      {find && createPortal(<NoteFind view={find.view} tick={findTick} readOnly={readOnly} registerFocus={registerFocus} />, find.host)}
    </>
  );
});

export default NoteEditor;
