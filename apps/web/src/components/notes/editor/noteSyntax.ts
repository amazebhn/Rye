/**
 * The Markdown a note is parsed as: CommonMark, GFM's tables, task lists, strikethrough and bare
 * links, and what makes a vault a vault: `[[wikilinks]]`, `![[embeds]]`, `#tags` and `==highlights==`
 * (docs/design/notes.md §4). Used by the editor (as `@codemirror/lang-markdown` extensions) and by
 * the live-preview tests (with `@lezer/markdown`'s parser directly), so both see the same tree.
 *
 * No CodeMirror imports here: this file and `livePreview.ts` are plain functions over a syntax tree.
 *
 * Front matter is deliberately not a syntax node. A block that depends on a line far below it (the
 * closing `---`) goes stale under incremental parsing: typing the closing line wouldn't re-parse the
 * opening one. `frontMatterRange` reads it from the text instead, and the preview ignores whatever
 * the Markdown parser made of those lines.
 */

import { Autolink, parser, Strikethrough, Table, TaskList, type DelimiterType, type MarkdownConfig } from "@lezer/markdown";
import { isTagName, TAG_BODY } from "@rye/shared";

const BANG = 33;
const HASH = 35;
const EQUALS = 61;
const OPEN_BRACKET = 91;

/** `[[Note]]`, `[[Note#Heading|shown text]]` and, with a `!` in front, an embed. Never spans lines. */
const Wikilinks: MarkdownConfig = {
  defineNodes: [{ name: "Wikilink" }, { name: "Embed" }, { name: "WikilinkMark" }],
  parseInline: [
    {
      name: "Wikilink",
      // Ahead of the standard link and image parsers, which would take the brackets for themselves.
      before: "Link",
      parse(cx, next, pos) {
        const embed = next === BANG;
        const open = embed ? pos + 1 : pos;
        if (cx.char(open) !== OPEN_BRACKET || cx.char(open + 1) !== OPEN_BRACKET) return -1;
        const inner = /^[^[\]\n]+?(?=\]\])/.exec(cx.slice(open + 2, cx.end));
        if (!inner || !inner[0].trim()) return -1;
        const innerEnd = open + 2 + inner[0].length;
        return cx.addElement(
          cx.elt(embed ? "Embed" : "Wikilink", pos, innerEnd + 2, [cx.elt("WikilinkMark", pos, open + 2), cx.elt("WikilinkMark", innerEnd, innerEnd + 2)]),
        );
      },
    },
  ],
};

const TAG_AHEAD = new RegExp(`^#(${TAG_BODY})`, "u");
const BEFORE_TAG = /[\p{L}\p{N}_/#&]/u;

/** `#tag` and `#nested/tag`: after a space or at the start, and not a number (`#1` is an issue, not a tag). */
const Hashtags: MarkdownConfig = {
  defineNodes: [{ name: "Hashtag" }],
  parseInline: [
    {
      name: "Hashtag",
      parse(cx, next, pos) {
        if (next !== HASH) return -1;
        if (pos > cx.offset && BEFORE_TAG.test(cx.slice(pos - 1, pos))) return -1;
        const tag = TAG_AHEAD.exec(cx.slice(pos, Math.min(cx.end, pos + 200)));
        if (!tag || !isTagName(tag[1])) return -1;
        return cx.addElement(cx.elt("Hashtag", pos, pos + tag[0].length));
      },
    },
  ],
};

const HighlightDelim: DelimiterType = { resolve: "Highlight", mark: "HighlightMark" };
const PUNCTUATION = /[!-/:-@[-`{-~\xA1‐-‧]/;

/** `==highlighted==`, with the flanking rules strikethrough uses. */
const Highlights: MarkdownConfig = {
  defineNodes: [{ name: "Highlight" }, { name: "HighlightMark" }],
  parseInline: [
    {
      name: "Highlight",
      after: "Emphasis",
      parse(cx, next, pos) {
        if (next !== EQUALS || cx.char(pos + 1) !== EQUALS || cx.char(pos + 2) === EQUALS) return -1;
        const before = cx.slice(pos - 1, pos);
        const after = cx.slice(pos + 2, pos + 3);
        const spaceBefore = /\s|^$/.test(before);
        const spaceAfter = /\s|^$/.test(after);
        const punctBefore = PUNCTUATION.test(before);
        const punctAfter = PUNCTUATION.test(after);
        return cx.addDelimiter(HighlightDelim, pos, pos + 2, !spaceAfter && (!punctAfter || spaceBefore || punctBefore), !spaceBefore && (!punctBefore || spaceAfter || punctAfter));
      },
    },
  ],
};

/** Everything a note's parser is configured with, on top of CommonMark. */
export const NOTE_MARKDOWN: MarkdownConfig[] = [Table, TaskList, Strikethrough, Autolink, Wikilinks, Hashtags, Highlights];

/** The same grammar without an editor around it (tests, and anything that reads a note's structure). */
export const noteParser = parser.configure(NOTE_MARKDOWN);

const FRONT_MATTER_SCAN = 20_000;

/**
 * The front matter block: `---` on the very first line, closed by a line that is `---` or `...`.
 * Returns the block's extent (through the end of the closing line), or null when there is none
 * (an opening `---` that is never closed is a horizontal rule).
 */
export function frontMatterRange(doc: { length: number; sliceString(from: number, to?: number): string }): { from: number; to: number } | null {
  if (doc.length < 7) return null;
  const head = doc.sliceString(0, Math.min(doc.length, FRONT_MATTER_SCAN));
  const match = /^---[ \t]*\n(?:[^\n]*\n)*?(?:---|\.\.\.)[ \t]*(?=\n|$)/.exec(head);
  return match ? { from: 0, to: match[0].length } : null;
}
