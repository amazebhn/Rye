import React, { useEffect, useRef, useState } from "react";
import { closeSearchPanel, findNext, findPrevious, getSearchQuery, replaceAll, replaceNext, SearchQuery, setSearchQuery } from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import FindBar, { readReplaceExpanded, storeReplaceExpanded, type FindOptions } from "../../shared/FindBar";
import { findCountLabel, FIND_MAX_MATCHES } from "../../shared/findText";

/*
 * A note's find (and replace) bar: Rye's FindBar in place of CodeMirror's own search panel (NoteEditor gives
 * `search({createPanel})` a panel this is drawn into). CodeMirror's search state and commands do the work
 * (`SearchQuery`, `setSearchQuery`, `findNext`, `replaceNext`, `replaceAll`) and its match marks are the highlights
 * (`.cm-searchMatch`, styled in styles/find-bar.css). The replace row is closed by default and remembered per
 * browser; a read-only note has none.
 */

type QueryFields = Pick<SearchQuery, "search" | "replace" | "caseSensitive" | "wholeWord" | "regexp">;

/** The query with some fields changed. Literal: what is typed is looked for as typed (no `\n` escapes). */
export function nextQuery(spec: QueryFields, patch: Partial<QueryFields>): SearchQuery {
  const { search, replace, caseSensitive, wholeWord, regexp } = { ...spec, ...patch };
  return new SearchQuery({ search, replace, caseSensitive, wholeWord, regexp, literal: true });
}

/** Select the first match at or after `from` (wrapping to the top), centred; false when there is none. */
export function selectMatchFrom(view: EditorView, query: SearchQuery, from: number): boolean {
  if (!query.valid) return false;
  const first = (start: number) => {
    const step = query.getCursor(view.state, start).next();
    return step.done ? null : step.value;
  };
  const match = first(from) ?? first(0);
  if (!match) return false;
  view.dispatch({
    selection: { anchor: match.from, head: match.to },
    effects: EditorView.scrollIntoView(match.from, { y: "center" }),
    userEvent: "select.search",
  });
  return true;
}

/** How many matches there are (up to FIND_MAX_MATCHES) and which one is selected. */
function countMatches(view: EditorView, query: SearchQuery): { count: number; current: number | null; capped: boolean } {
  if (!query.valid) return { count: 0, current: null, capped: false };
  const { from, to } = view.state.selection.main;
  const cursor = query.getCursor(view.state);
  let count = 0;
  let current: number | null = null;
  for (let step = cursor.next(); !step.done; step = cursor.next()) {
    if (count >= FIND_MAX_MATCHES) return { count, current, capped: true };
    if (step.value.from === from && step.value.to === to) current = count;
    count++;
  }
  return { count, current, capped: false };
}

interface Props {
  view: EditorView;
  /** Changes whenever the document, the selection or the query does: read everything again. */
  tick: number;
  readOnly: boolean;
  /** Lets ⌘F, pressed again in the editor, put focus back in the field. */
  registerFocus: (focus: (() => void) | null) => void;
}

export default function NoteFind({ view, tick, readOnly, registerFocus }: Props) {
  const spec = getSearchQuery(view.state);
  const [expanded, setExpanded] = useState(readReplaceExpanded);
  // Typing searches from where the cursor was when the bar opened (or the match it was opened on), as a browser does.
  const origin = useRef(view.state.selection.main.from);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    registerFocus(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => registerFocus(null);
  }, [registerFocus]);

  const set = (patch: Partial<QueryFields>, seek: boolean) => {
    const query = nextQuery(spec, patch);
    view.dispatch({ effects: setSearchQuery.of(query) });
    if (seek) selectMatchFrom(view, query, origin.current);
  };
  const { count, current, capped } = countMatches(view, spec);
  void tick;
  const options: FindOptions = { caseSensitive: spec.caseSensitive, wholeWord: spec.wholeWord, regexp: spec.regexp };

  return (
    <FindBar
      className="note-find"
      inputRef={inputRef}
      label="Find in note"
      query={spec.search}
      onQuery={(search) => set({ search }, true)}
      countLabel={spec.search && !spec.valid ? "Invalid" : findCountLabel(spec.search, count, current, capped)}
      invalid={Boolean(spec.search) && !spec.valid}
      hasMatches={count > 0}
      onNext={() => findNext(view)}
      onPrev={() => findPrevious(view)}
      onClose={() => closeSearchPanel(view)}
      replace={readOnly ? undefined : {
        value: spec.replace,
        onChange: (replace) => set({ replace }, false),
        // Each is one transaction, so one undo step.
        onReplace: () => replaceNext(view),
        onReplaceAll: () => replaceAll(view),
        options,
        onOption: (name, on) => set({ [name]: on }, true),
        expanded,
        onToggle: () => {
          storeReplaceExpanded(!expanded);
          setExpanded(!expanded);
        },
      }}
    />
  );
}
