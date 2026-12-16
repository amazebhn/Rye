import React, { forwardRef, useCallback, useImperativeHandle, useRef } from "react";
import NoteEditor, { type NoteEditorHandle } from "../notes/editor/NoteEditor";
import type { CompletionData } from "../notes/editor/completions";
import type { LinkClick } from "../notes/editor/livePreviewPlugin";
import { notePagePath, openAppPath } from "../../utils/routes";
// The editor's look (marks, headings, lists, checkboxes, code) is the Notes page's stylesheet.
import "../../styles/notes.css";

/*
 * The Notes page's live-preview editor (CodeMirror: marks hide until the cursor is at them, `- [ ]` is a box to
 * tick, headings and code are drawn as they will read) for Markdown that isn't a note in the vault: a task's notes.
 *
 * It is the same `NoteEditor`, not a copy, with the vault left out: nothing to complete `[[` or `#` from, every
 * link drawn as a link, a `[[wikilink]]` opening that note on the Notes page. Unlike a note it has no page of its
 * own to fill, so it grows with its text inside whatever holds it (`.live-md`, styles/tasks.css) instead of
 * scrolling.
 *
 * **Load it lazily** (`React.lazy(() => import(".../LiveMarkdownEditor"))`): CodeMirror is a large chunk, shared
 * with the Notes page, and a page that only sometimes shows an editor shouldn't carry it.
 */

export interface LiveMarkdownEditorHandle {
  /** Take text that changed elsewhere (another tab, an agent) without it counting as an edit or an undo step. */
  setValue(text: string): void;
  getValue(): string;
  focus(): void;
}

interface Props {
  /** The text when the editor mounts. Later changes from outside go through `setValue`. */
  initialValue: string;
  /** The user changed the text. */
  onChange: (value: string) => void;
  onBlur?: () => void;
  /** For screen readers. */
  label: string;
  placeholder?: string;
  className?: string;
}

const NO_VAULT: CompletionData = { path: "", notes: [], tags: [], outline: async () => [] };
const everyLink = () => true;
const noOutline = () => {};

function followLink(link: LinkClick) {
  if (link.kind === "url") {
    if (/^(https?:|mailto:)/i.test(link.target)) window.open(link.target, "_blank", "noopener,noreferrer");
    return;
  }
  // A wikilink names a note: the Notes page opens it (or offers to create it).
  const target = link.target.split("#")[0].split("|")[0].trim();
  if (target) openAppPath(notePagePath(`${target.replace(/\.md$/i, "")}.md`));
}

const LiveMarkdownEditor = forwardRef<LiveMarkdownEditorHandle, Props>(function LiveMarkdownEditor(
  { initialValue, onChange, onBlur, label, placeholder, className = "" },
  ref,
) {
  const editorRef = useRef<NoteEditorHandle>(null);
  const callbacks = useRef({ onChange, onBlur });
  callbacks.current = { onChange, onBlur };
  const changed = useCallback(() => {
    const text = editorRef.current?.getDoc();
    if (text !== undefined) callbacks.current.onChange(text);
  }, []);
  const blurred = useCallback(() => callbacks.current.onBlur?.(), []);

  useImperativeHandle(ref, () => ({
    setValue: (text) => {
      editorRef.current?.setDoc(text);
    },
    getValue: () => editorRef.current?.getDoc() ?? initialValue,
    focus: () => editorRef.current?.focus(),
  }), [initialValue]);

  return (
    <div className={`live-md ${className}`}>
      <NoteEditor
        ref={editorRef}
        initialDoc={initialValue}
        label={label}
        placeholder={placeholder}
        completion={NO_VAULT}
        linkExists={everyLink}
        onChange={changed}
        onBlur={blurred}
        onLink={followLink}
        onOutline={noOutline}
      />
    </div>
  );
});

export default LiveMarkdownEditor;
