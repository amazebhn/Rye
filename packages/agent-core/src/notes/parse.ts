/**
 * What the index keeps about one note, read from its text: front matter, title, headings, links and
 * tags (docs/design/notes.md §3.3, §4). A reader, not a Markdown parser: it knows front matter,
 * fenced code and inline code well enough not to find links and tags inside them, and leaves
 * everything else to the editor. Plugin syntax it doesn't know is just text.
 */

import { parse as parseYaml } from "yaml";
import { isTagName, noteName, parseWikiLink, TAG_BODY, type NoteHeading, type NoteLinkKind } from "@rye/shared";

export interface ParsedLink {
  /** As written, without brackets: `Returns#Policy|the policy`, or a Markdown link's address. */
  raw: string;
  /** The note or file part, which is what gets resolved. */
  target: string;
  heading?: string;
  line: number;
  kind: NoteLinkKind;
  /** The line it is on, trimmed, for backlink lists. */
  context: string;
}

export interface ParsedNote {
  title: string;
  frontmatter: Record<string, unknown> | null;
  aliases: string[];
  createdBy: string | null;
  headings: NoteHeading[];
  links: ParsedLink[];
  /** Without `#`, as written (first spelling wins), from the text and from front matter. */
  tags: string[];
  /** The text without its front matter, for the search index. */
  body: string;
}

const CONTEXT_CHARS = 240;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const WIKILINK = /(!?)\[\[([^[\]\n]+?)\]\]/g;
const MD_LINK = /(!?)\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
const TAG = new RegExp(`(^|[^\\p{L}\\p{N}_/#&])#(${TAG_BODY})`, "gu");
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

const blank = (text: string, from: number, to: number) => text.slice(0, from) + " ".repeat(to - from) + text.slice(to);

/**
 * A line as it reads, for lists of search hits and backlinks: without its list, quote or heading
 * marker, with links as the text they show and emphasis marks gone. Tags stay (they are words).
 */
export function plainLine(line: string): string {
  return line
    .replace(/^[ \t]*(?:>[ \t]?)*[ \t]*(?:#{1,6}[ \t]+|(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?/, "")
    .replace(/!?\[\[([^[\]|]*\|)?([^[\]]+?)\]\]/g, "$2")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~|==|`)/g, "")
    .replace(/(^|[^\\*\w])[*_]([^*_\s][^*_]*)[*_](?![\w*])/g, "$1$2")
    .trim();
}

/** Inline code replaced by spaces, so nothing inside it reads as a link or a tag and columns stay put. */
function withoutInlineCode(line: string): string {
  let out = line;
  const run = /`+/g;
  let open: RegExpExecArray | null;
  while ((open = run.exec(out))) {
    const ticks = open[0];
    const close = out.indexOf(ticks, open.index + ticks.length);
    // The closing run must be exactly as long as the opening one.
    if (close < 0 || out[close + ticks.length] === "`") continue;
    out = blank(out, open.index, close + ticks.length);
    run.lastIndex = close + ticks.length;
  }
  return out;
}

function stringList(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return items.flatMap((item) => (typeof item === "string" || typeof item === "number" ? [String(item).trim()] : [])).filter(Boolean);
}

/** `tags: [a, b]`, `tags: a, b` and `tags: "#a #b"` all mean the same two tags. */
function frontmatterTags(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,\s]+/) : [];
  return items.flatMap((item) => (typeof item === "string" || typeof item === "number" ? [String(item).trim().replace(/^#/, "")] : [])).filter(isTagName);
}

/** The front matter block at the very start of a note: how many lines it takes, and what it says. */
export function readFrontmatter(lines: string[]): { lines: number; data: Record<string, unknown> | null } {
  if (lines.length < 2 || lines[0].trimEnd() !== "---") return { lines: 0, data: null };
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    if (line !== "---" && line !== "...") continue;
    let data: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = parseYaml(lines.slice(1, i).join("\n"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
    } catch {
      // Front matter that isn't valid YAML is still front matter: skipped as text, and it says nothing.
    }
    return { lines: i + 1, data };
  }
  return { lines: 0, data: null };
}

export function parseNote(path: string, text: string): ParsedNote {
  const lines = text.split(/\r?\n/);
  const front = readFrontmatter(lines);
  const headings: NoteHeading[] = [];
  const links: ParsedLink[] = [];
  const tags = new Map<string, string>();
  const addTag = (tag: string) => {
    const key = tag.toLowerCase();
    if (!tags.has(key)) tags.set(key, tag);
  };

  let fence: { char: string; length: number } | null = null;
  for (let i = front.lines; i < lines.length; i++) {
    const raw = lines[i];
    const fenced = FENCE.exec(raw);
    if (fence) {
      if (fenced && fenced[1][0] === fence.char && fenced[1].length >= fence.length && fenced[2].trim() === "") fence = null;
      continue;
    }
    if (fenced && !(fenced[1][0] === "`" && fenced[2].includes("`"))) {
      fence = { char: fenced[1][0], length: fenced[1].length };
      continue;
    }
    const lineNo = i + 1;
    const context = plainLine(raw).slice(0, CONTEXT_CHARS);
    let line = withoutInlineCode(raw);

    const atx = ATX.exec(raw);
    if (atx) headings.push({ level: atx[1].length, text: atx[2].trim(), line: lineNo });

    // Links first, each blanked once read, so the `#` in `[[Note#Heading]]` or in an address isn't a tag.
    line = line.replace(WIKILINK, (whole, bang: string, inner: string, at: number) => {
      const parts = parseWikiLink(inner);
      links.push({ raw: inner, target: parts.target, ...(parts.heading ? { heading: parts.heading } : {}), line: lineNo, kind: bang ? "embed" : "wikilink", context });
      return " ".repeat(whole.length);
    });
    line = line.replace(MD_LINK, (whole, bang: string, _text: string, address: string) => {
      const href = address.startsWith("<") ? address.slice(1, -1) : address;
      // Only links to files in the vault are kept; the web is not the index's business.
      if (!SCHEME.test(href) && !href.startsWith("//")) {
        const hash = href.indexOf("#");
        let target = hash < 0 ? href : href.slice(0, hash);
        try {
          target = decodeURIComponent(target);
        } catch {
          // Not percent-encoded after all: taken as written.
        }
        const heading = hash < 0 ? "" : href.slice(hash + 1);
        if (target || heading) links.push({ raw: href, target, ...(heading ? { heading } : {}), line: lineNo, kind: bang ? "embed" : "markdown", context });
      }
      return " ".repeat(whole.length);
    });
    // Bare addresses: their fragments aren't tags either.
    line = line.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, (url) => " ".repeat(url.length));
    for (const match of line.matchAll(TAG)) {
      if (isTagName(match[2])) addTag(match[2]);
    }
  }

  const data = front.data;
  for (const tag of [...frontmatterTags(data?.tags), ...frontmatterTags(data?.tag)]) addTag(tag);
  const title = typeof data?.title === "string" && data.title.trim() ? data.title.trim() : headings[0]?.text || noteName(path);
  return {
    title,
    frontmatter: data,
    aliases: [...new Set([...stringList(data?.aliases), ...stringList(data?.alias)])],
    createdBy: typeof data?.created_by === "string" ? data.created_by : null,
    headings,
    links,
    tags: [...tags.values()],
    body: lines.slice(front.lines).join("\n"),
  };
}
