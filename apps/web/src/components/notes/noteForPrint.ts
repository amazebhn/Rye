/**
 * What a note prints as (NotePrint.tsx): its Markdown rendered as a document, the way Obsidian prints its reading
 * view, not the editor. CodeMirror draws only the lines on screen, and the whole note only for the 500 ms after the
 * page turns to print media, which depends on its internals and on the browser's timing; a rendered copy doesn't, and
 * it reads as a document, with no cursor, marks or editor padding. Plain functions, tested in
 * packages/agent-core/tests/note-print.test.ts.
 */
import { parseWikiLink } from "@rye/shared";
import { calloutDefaultTitle, calloutStyle, imageRef } from "./editor/blocks";
import { frontMatterRange } from "./editor/noteSyntax";

/** The note's text without its front matter (properties are for Rye and Obsidian, not for the page). */
export function printableNote(text: string): string {
  const range = frontMatterRange({ length: text.length, sliceString: (from, to) => text.slice(from, to) });
  return range ? text.slice(range.to).replace(/^\r?\n/, "") : text;
}

/** A Markdown syntax-tree node, as far as this plugin touches one. */
export interface MdNode {
  type: string;
  value?: string;
  url?: string;
  alt?: string;
  children?: MdNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

/** `[[Note#Heading|shown]]`, `![[embed]]` and `==highlight==` inside a run of text. */
const NOTE_INLINE = /(!?)\[\[([^\]\n]+)\]\]|==([^=\n]+)==/g;

/** What a wikilink reads as on paper: its shown text, else the note (and heading) it names. */
export function wikiLinkText(inner: string): string {
  const parts = parseWikiLink(inner);
  return parts.display ?? [parts.target, parts.heading].filter(Boolean).join(" › ");
}

/** One run of text, with its wikilinks and highlights made into nodes that render as `<span>` and `<mark>`. */
export function splitNoteInline(text: string): MdNode[] {
  const nodes: MdNode[] = [];
  let last = 0;
  for (const m of text.matchAll(NOTE_INLINE)) {
    const at = m.index ?? 0;
    if (at > last) nodes.push({ type: "text", value: text.slice(last, at) });
    const picture = m[1] && m[2] !== undefined ? imageRef(m[0], 0) : null;
    if (picture) {
      // A picture embedded (`![[a.png|200]]`) prints as the picture: an image node, whose address the page resolves
      // in the vault (NotePrint's urlTransform), like a Markdown image's.
      nodes.push({ type: "image", url: picture.target, alt: picture.alt, ...(picture.width ? { data: { hProperties: { width: picture.width } } } : {}) });
    } else if (m[2] !== undefined) {
      nodes.push({
        type: "noteLink",
        data: { hName: "span", hProperties: { className: [m[1] ? "note-print-embed" : "note-print-link"] } },
        children: [{ type: "text", value: wikiLinkText(m[2]) }],
      });
    } else {
      nodes.push({ type: "noteHighlight", data: { hName: "mark" }, children: [{ type: "text", value: m[3] }] });
    }
    last = at + m[0].length;
  }
  if (last === 0) return [{ type: "text", value: text }];
  if (last < text.length) nodes.push({ type: "text", value: text.slice(last) });
  return nodes;
}

/** Never inside these: code is shown as written, and a link's text is already a link. */
const LEAVE_ALONE = new Set(["code", "inlineCode", "link", "linkReference", "html"]);

const CALLOUT_HEAD = /^\[!([^\]\s]+)\]([+-]?)[ \t]*/;

/**
 * A quote that is an Obsidian callout (`> [!warning] Title`) prints as a box in its type's colour headed by its title
 * (its type when it has none), folded or not. Anything else is left a quote.
 */
export function calloutForPrint(node: MdNode): void {
  const first = node.children?.[0];
  const lead = first?.type === "paragraph" ? first.children?.[0] : undefined;
  const head = lead?.type === "text" ? CALLOUT_HEAD.exec(lead.value ?? "") : null;
  if (!first || !lead || !head) return;
  lead.value = (lead.value ?? "").slice(head[0].length);
  // The title is the first line of the first paragraph; what follows its line break is the body's first paragraph.
  const title: MdNode[] = [];
  const body: MdNode[] = [];
  for (const child of first.children ?? []) {
    if (body.length || (title.length && child.type === "break")) {
      if (child.type !== "break" || body.length) body.push(child);
      continue;
    }
    const at = child.type === "text" ? (child.value ?? "").indexOf("\n") : -1;
    if (at < 0) {
      title.push(child);
      continue;
    }
    if (at > 0) title.push({ type: "text", value: (child.value ?? "").slice(0, at) });
    body.push({ type: "text", value: (child.value ?? "").slice(at + 1) });
  }
  const titled = title.some((child) => child.type !== "text" || (child.value ?? "").trim() !== "");
  const style = calloutStyle(head[1]);
  node.data = { hName: "div", hProperties: { className: ["note-print-callout", `is-${style.color}`] } };
  node.children = [
    {
      type: "paragraph",
      data: { hName: "p", hProperties: { className: ["note-print-callout-title"] } },
      children: titled ? title : [{ type: "text", value: calloutDefaultTitle(head[1].toLowerCase()) }],
    },
    ...(body.some((child) => child.type !== "text" || (child.value ?? "").trim() !== "") ? [{ type: "paragraph", children: body }] : []),
    ...(node.children ?? []).slice(1),
  ];
}

function walk(node: MdNode): void {
  if (node.type === "blockquote") calloutForPrint(node);
  if (!node.children || LEAVE_ALONE.has(node.type)) return;
  const out: MdNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && child.value) out.push(...splitNoteInline(child.value));
    else {
      walk(child);
      out.push(child);
    }
  }
  node.children = out;
}

/** A remark plugin: Obsidian's wikilinks and highlights, which CommonMark reads as plain text. */
export function remarkNoteSyntax() {
  return (tree: MdNode) => walk(tree);
}
