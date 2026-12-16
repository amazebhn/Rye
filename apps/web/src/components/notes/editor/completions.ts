/**
 * What the editor suggests as you type (docs/design/notes.md §5.3): notes and headings after `[[`,
 * tags after `#`. Everything comes from the vault's index, which the page hands over through
 * `completionDataFacet`; nothing is suggested inside code or front matter.
 */

import { autocompletion, pickedCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { Facet, type EditorState, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { linkCatalog, noteFolder, noteName, resolveNoteLink, type LinkCatalog, type NoteHeading, type NoteSummary } from "@rye/shared";
import { frontMatterRange } from "./noteSyntax";

export interface CompletionData {
  /** The note being edited. */
  path: string;
  notes: readonly NoteSummary[];
  tags: readonly { tag: string; count: number }[];
  /** Another note's headings, for `[[Note#`. */
  outline: (path: string) => Promise<NoteHeading[]>;
}

export const completionDataFacet = Facet.define<CompletionData, CompletionData | null>({ combine: (values) => values[0] ?? null });

const NOT_PROSE = new Set(["FencedCode", "CodeBlock", "CodeText", "InlineCode", "URL", "HTMLBlock", "HTMLTag", "Comment", "CommentBlock"]);

function inProse(state: EditorState, pos: number): boolean {
  const front = frontMatterRange(state.doc);
  if (front && pos <= front.to) return false;
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); node; node = node.parent) {
    if (NOT_PROSE.has(node.name)) return false;
  }
  return true;
}

/** Puts the chosen text in and leaves the cursor after the closing `]]`, adding it unless it is already there. */
const applyLink = (text: string) => (view: EditorView, completion: Completion, from: number, to: number) => {
  const closed = view.state.sliceDoc(to, to + 2) === "]]";
  view.dispatch({
    changes: { from, to, insert: `${text}${closed ? "" : "]]"}` },
    selection: { anchor: from + text.length + 2 },
    annotations: pickedCompletion.of(completion),
    userEvent: "input.complete",
  });
};

/** How a link to each note is written: its name when no other note shares it, else its path. */
function linkTexts(notes: readonly NoteSummary[]): Map<string, string> {
  const byName = new Map<string, number>();
  for (const note of notes) {
    const key = noteName(note.path).toLowerCase();
    byName.set(key, (byName.get(key) ?? 0) + 1);
  }
  return new Map(notes.map((note) => [note.path, (byName.get(noteName(note.path).toLowerCase()) ?? 0) > 1 ? note.path.replace(/\.md$/i, "") : noteName(note.path)]));
}

let cached: { notes: readonly NoteSummary[]; options: Completion[]; catalog: LinkCatalog } | null = null;

function noteOptions(data: CompletionData): { options: Completion[]; catalog: LinkCatalog } {
  if (cached?.notes === data.notes) return cached;
  const texts = linkTexts(data.notes);
  const newest = [...data.notes].sort((a, b) => b.mtime - a.mtime);
  const rank = new Map(newest.map((note, index) => [note.path, index]));
  const options: Completion[] = [];
  for (const note of data.notes) {
    const text = texts.get(note.path) ?? noteName(note.path);
    // Recently changed notes first among equal matches.
    const boost = Math.max(-40, 20 - (rank.get(note.path) ?? 0));
    const folder = noteFolder(note.path);
    options.push({ label: text, detail: folder || undefined, type: "note", boost, apply: applyLink(text) });
    for (const alias of note.aliases ?? []) {
      options.push({ label: alias, detail: `→ ${noteName(note.path)}`, type: "alias", boost: boost - 5, apply: applyLink(`${text}|${alias}`) });
    }
  }
  cached = { notes: data.notes, options, catalog: linkCatalog(data.notes) };
  return cached;
}

function headingsHere(state: EditorState): string[] {
  const headings: string[] = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (!/^(ATX|Setext)Heading\d$/.test(node.name)) return;
      const text = state.sliceDoc(node.from, node.to).split("\n")[0].replace(/^#{1,6}[ \t]+/, "").replace(/[ \t]+#+[ \t]*$/, "").trim();
      if (text) headings.push(text);
      return false;
    },
  });
  return headings;
}

async function wikilinks(context: CompletionContext): Promise<CompletionResult | null> {
  const data = context.state.facet(completionDataFacet);
  if (!data) return null;
  const line = context.state.doc.lineAt(context.pos);
  const before = line.text.slice(0, context.pos - line.from);
  const open = before.lastIndexOf("[[");
  if (open < 0) return null;
  const typed = before.slice(open + 2);
  // Past the `|` it is the shown text being typed, which is the writer's own.
  if (/[[\]|]/.test(typed) || !inProse(context.state, context.pos)) return null;
  const start = line.from + open + 2;
  const hash = typed.indexOf("#");
  const { options, catalog } = noteOptions(data);
  if (hash < 0) return { from: start, options, validFor: /^[^[\]|#]*$/ };

  const target = typed.slice(0, hash).trim();
  let headings: string[];
  if (!target) headings = headingsHere(context.state);
  else {
    const path = resolveNoteLink(catalog, target, data.path);
    if (!path) return null;
    headings = path === data.path ? headingsHere(context.state) : (await data.outline(path).catch(() => [])).map((heading) => heading.text);
    if (context.aborted) return null;
  }
  if (headings.length === 0) return null;
  return {
    from: start + hash + 1,
    options: [...new Set(headings)].map((heading, index) => ({ label: heading, type: "heading", boost: -index, apply: applyLink(heading) })),
    validFor: /^[^[\]|]*$/,
  };
}

const TAG_TYPED = /(^|[^\p{L}\p{N}_/#&])#([\p{L}\p{N}_/-]*)$/u;

function tags(context: CompletionContext): CompletionResult | null {
  const data = context.state.facet(completionDataFacet);
  if (!data || data.tags.length === 0) return null;
  const line = context.state.doc.lineAt(context.pos);
  const before = line.text.slice(0, context.pos - line.from);
  const typed = TAG_TYPED.exec(before);
  if (!typed) return null;
  // A lone `#` at the start of a line is far more often a heading on its way.
  if (typed[2] === "" && before.trim() === "#" && !context.explicit) return null;
  if (!inProse(context.state, context.pos)) return null;
  return {
    from: context.pos - typed[2].length,
    options: data.tags.map((tag) => ({ label: tag.tag, detail: String(tag.count), type: "tag", boost: Math.min(tag.count, 20) })),
    validFor: /^[\p{L}\p{N}_/-]*$/u,
  };
}

export function noteCompletions(): Extension {
  return autocompletion({ override: [wikilinks, tags], icons: false, closeOnBlur: true, maxRenderedOptions: 60 });
}
