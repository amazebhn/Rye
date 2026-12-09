import React from "react";
import { plainInline, type NoteLinks, type NoteMention } from "@rye/shared";
import type { OutlineEntry } from "./editor/NoteEditor";

interface Props {
  outline: OutlineEntry[];
  /** Null while they are being read. */
  links: NoteLinks | null;
  onGoToLine: (line: number) => void;
  onOpen: (path: string, line?: number) => void;
}

function Mentions({ label, mentions, onOpen }: { label: string; mentions: NoteMention[]; onOpen: Props["onOpen"] }) {
  return (
    <section className="notes-side-section" aria-label={label}>
      <h3 className="notes-side-title">
        {label}
        <span className="notes-side-count">{mentions.length}</span>
      </h3>
      <ul className="notes-side-list">
        {mentions.map((mention, index) => (
          <li key={`${mention.path}:${mention.line}:${index}`}>
            <button type="button" className="notes-mention" onClick={() => onOpen(mention.path, mention.line)} title={mention.path}>
              <span className="notes-mention-title">{mention.title}</span>
              <span className="notes-mention-text">{mention.text}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What is around a note: its headings, the notes that link to it, and the ones that name it without a link. */
export default function NoteSide({ outline, links, onGoToLine, onOpen }: Props) {
  const top = outline.reduce((min, heading) => Math.min(min, heading.level), 6);
  return (
    <>
      <section className="notes-side-section" aria-label="Outline">
        <h3 className="notes-side-title">Outline</h3>
        {outline.length === 0 ? (
          <p className="notes-side-empty">No headings yet.</p>
        ) : (
          <ul className="notes-side-list">
            {outline.map((heading) => (
              <li key={`${heading.line}:${heading.text}`}>
                <button type="button" className="notes-outline-row" style={{ "--depth": heading.level - top } as React.CSSProperties} onClick={() => onGoToLine(heading.line)}>
                  {/* As the heading reads, without its Markdown marks ("**Plan**" is "Plan"). */}
                  {plainInline(heading.text) || heading.text}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {links === null ? (
        <section className="notes-side-section" aria-label="Backlinks">
          <h3 className="notes-side-title">Backlinks</h3>
        </section>
      ) : (
        <>
          <Mentions label="Backlinks" mentions={links.backlinks} onOpen={onOpen} />
          {links.unlinked.length > 0 && <Mentions label="Unlinked mentions" mentions={links.unlinked} onOpen={onOpen} />}
        </>
      )}
    </>
  );
}
