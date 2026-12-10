import { useCallback, useEffect, useState } from "react";
import { flushSync } from "react-dom";
import ReactMarkdown, { defaultUrlTransform, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { imageSource } from "./editor/blocks";
import { printableNote, remarkNoteSyntax } from "./noteForPrint";

const REMARK_PLUGINS = [remarkGfm, remarkNoteSyntax];

/**
 * The note as it prints: its text, read at the moment printing starts (`getText`: what is in the editor, saved or
 * not), rendered as a Markdown document (noteForPrint.ts says why not the editor). Nothing is drawn until the first
 * print; each beforeprint draws it again before the browser lays the page out for paper (flushSync: it doesn't wait
 * for React). It is then left in place: Chrome fires afterprint before it has painted the sheets, and taking the copy
 * out there printed blank pages. print.css shows it only on paper, in the editor's place.
 *
 * Pictures (`![[a.png]]`, `![](pics/a.png)`) load from the vault through `resolveImage`, as in the editor.
 */
export default function NotePrint({ getText, resolveImage }: { getText: () => string | null; resolveImage?: (target: string) => string | null }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    const before = () => {
      const current = getText();
      if (current !== null) flushSync(() => setText(printableNote(current)));
    };
    window.addEventListener("beforeprint", before);
    return () => window.removeEventListener("beforeprint", before);
  }, [getText]);
  const urlTransform = useCallback<UrlTransform>(
    (url, key, node) => {
      if (key !== "src" || node.tagName !== "img") return defaultUrlTransform(url);
      let target = url;
      // A path in the vault is written URL-encoded in a Markdown image (`a%20b.png`); an address stays as it is.
      if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) {
        try {
          target = decodeURIComponent(url);
        } catch {
          // Taken as written.
        }
      }
      return imageSource({ target, markdown: true }, resolveImage) ?? "";
    },
    [resolveImage],
  );
  if (text === null) return null;
  return (
    <div className="notes-print md-body">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} urlTransform={urlTransform}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
