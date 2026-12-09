import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { printableNote, remarkNoteSyntax } from "./noteForPrint";

const REMARK_PLUGINS = [remarkGfm, remarkNoteSyntax];

/**
 * The note as it prints: its text, read at the moment printing starts (`getText`: what is in the editor, saved or
 * not), rendered as a Markdown document (noteForPrint.ts says why not the editor). Nothing is drawn until the first
 * print; each beforeprint draws it again before the browser lays the page out for paper (flushSync: it doesn't wait
 * for React). It is then left in place: Chrome fires afterprint before it has painted the sheets, and taking the copy
 * out there printed blank pages. print.css shows it only on paper, in the editor's place.
 */
export default function NotePrint({ getText }: { getText: () => string | null }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    const before = () => {
      const current = getText();
      if (current !== null) flushSync(() => setText(printableNote(current)));
    };
    window.addEventListener("beforeprint", before);
    return () => window.removeEventListener("beforeprint", before);
  }, [getText]);
  if (text === null) return null;
  return (
    <div className="notes-print md-body">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS}>{text}</ReactMarkdown>
    </div>
  );
}
