/**
 * Notes (docs/design/notes.md): what the server's `/notes/` routes answer, and the link rules both
 * sides use. The server resolves links when it indexes a note; the editor resolves the same links in
 * text that isn't saved yet, to dim the ones that lead nowhere. One implementation, so they agree.
 *
 * A note's `path` is always relative to the vault, with `/` separators and its `.md` ending.
 */

export interface NoteSummary {
  path: string;
  /** Front matter `title`, else the first heading, else the file name. */
  title: string;
  mtime: number;
  size: number;
  /** How many different tags it carries. */
  tags: number;
  aliases?: string[];
}

export interface NoteAttachment {
  path: string;
  mtime: number;
  size: number;
}

export interface NotesTree {
  /** `exists` is false until the first note is written: nothing is created by looking. */
  vault: { dir: string; exists: boolean; obsidian: boolean };
  notes: NoteSummary[];
  /** Every folder, empty ones too. */
  folders: string[];
  /** Other files in the vault (images, PDFs): listed and served, not indexed as text. */
  attachments: NoteAttachment[];
  tags: { tag: string; count: number }[];
}

export interface NoteHeading {
  level: number;
  text: string;
  /** 1-based. */
  line: number;
}

export interface NoteFile {
  path: string;
  content: string;
  /** SHA-256 of the file's bytes; a save sends it back as `baseHash`. */
  hash: string;
  mtime: number;
  size: number;
  title: string;
  frontmatter: Record<string, unknown> | null;
  outline: NoteHeading[];
  /** Set when the file can't be saved back unchanged (it isn't valid UTF-8): shown, not edited. */
  readOnly?: "encoding";
}

/** The body of a 409 from `PUT /notes/file`: what is on disk now. */
export interface NoteConflict {
  error: string;
  code: "conflict";
  content: string;
  hash: string;
}

export interface NoteSearchHit {
  path: string;
  title: string;
  /** The words matched the title, file name or an alias. */
  titleMatch: boolean;
  excerpts: { line: number; text: string }[];
}

export type NoteLinkKind = "wikilink" | "embed" | "markdown";

export interface NoteOutgoingLink {
  /** As written, without the brackets: `Returns#Policy|the policy`. */
  target: string;
  /** The note or attachment it leads to, or null when nothing in the vault matches. */
  resolved: string | null;
  line: number;
  kind: NoteLinkKind;
}

export interface NoteMention {
  path: string;
  title: string;
  line: number;
  /** The line it is on, trimmed. */
  text: string;
}

export interface NoteLinks {
  outgoing: NoteOutgoingLink[];
  backlinks: NoteMention[];
  /** Notes that name this one in their text without linking to it. */
  unlinked: NoteMention[];
}

/** `GET /notes/events` (SSE). A change made through Rye is announced the same way as one made outside it. */
export type NotesEvent =
  | { type: "added" | "changed"; path: string; hash: string }
  | { type: "removed"; path: string }
  | { type: "moved"; from: string; to: string; hash: string };

// ── Paths ────────────────────────────────────────────────────────────────

export const NOTE_EXT = ".md";
export const isNotePath = (path: string): boolean => /\.md$/i.test(path);

/**
 * A line as it reads: without its list, quote or heading marker, with links as the text they show
 * and emphasis marks gone. Tags stay (they are words). Search hits and backlinks.
 */
export function plainNoteLine(line: string): string {
  return plainInline(line.replace(/^[ \t]*(?:>[ \t]?)*[ \t]*(?:#{1,6}[ \t]+|(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?/, ""));
}

/**
 * Text with its inline Markdown read: links as the text they show, emphasis, highlight, strike and
 * code marks gone. A heading's text in the outline ("**Plan**" reads "Plan"; "1. Intro" stays).
 */
export function plainInline(text: string): string {
  return text
    .replace(/!?\[\[([^[\]|]*\|)?([^[\]]+?)\]\]/g, "$2")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~|==|`)/g, "")
    .replace(/(^|[^\\*\w])[*_]([^*_\s][^*_]*)[*_](?![\w*])/g, "$1$2")
    .trim();
}

/** `Ideas/Returns.md` → `Returns`. */
export function noteName(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return isNotePath(base) ? base.slice(0, -NOTE_EXT.length) : base;
}

/** `Ideas/Returns.md` → `Ideas`; a note at the vault's root → "". */
export function noteFolder(path: string): string {
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : path.slice(0, at);
}

// ── Tags ─────────────────────────────────────────────────────────────────

/** What a tag may hold after its `#`: letters, digits, `_`, `-`, and `/` for nesting. */
export const TAG_BODY = "[\\p{L}\\p{N}_/-]+";

/** Obsidian's rule: a tag needs something that isn't a digit (`#2024` is a number, `#y2024` a tag). */
export function isTagName(name: string): boolean {
  return new RegExp(`^${TAG_BODY}$`, "u").test(name) && /[^\d/-]/.test(name);
}

// ── Links ────────────────────────────────────────────────────────────────

export interface WikiLinkParts {
  /** The note (or file) named, as written. Empty for `[[#Heading]]`, a link within the same note. */
  target: string;
  heading?: string;
  /** The text shown instead of the target (`[[Note|shown text]]`). */
  display?: string;
}

/** The inside of `[[…]]`: `Note#Heading|shown text`. */
export function parseWikiLink(inner: string): WikiLinkParts {
  const bar = inner.indexOf("|");
  const link = bar < 0 ? inner : inner.slice(0, bar);
  const display = bar < 0 ? "" : inner.slice(bar + 1).trim();
  const hash = link.indexOf("#");
  const target = (hash < 0 ? link : link.slice(0, hash)).trim();
  const heading = hash < 0 ? "" : link.slice(hash + 1).trim();
  return { target, ...(heading ? { heading } : {}), ...(display ? { display } : {}) };
}

export interface LinkCatalogEntry {
  path: string;
  aliases?: string[];
}

/** Every file a link can lead to, arranged for looking up. Build one with `linkCatalog`. */
export interface LinkCatalog {
  /** Notes by path without `.md`, and every file by its whole path; all keys lower-cased. */
  byPath: Map<string, string>;
  /** Notes by name without `.md`, and every file by its whole name. */
  byName: Map<string, string[]>;
  byAlias: Map<string, string[]>;
}

const push = (map: Map<string, string[]>, key: string, path: string) => {
  const list = map.get(key);
  if (list) list.push(path);
  else map.set(key, [path]);
};

export function linkCatalog(notes: Iterable<LinkCatalogEntry>, attachments: Iterable<string> = []): LinkCatalog {
  const catalog: LinkCatalog = { byPath: new Map(), byName: new Map(), byAlias: new Map() };
  for (const note of notes) {
    const lower = note.path.toLowerCase();
    catalog.byPath.set(lower, note.path);
    if (isNotePath(lower)) catalog.byPath.set(lower.slice(0, -NOTE_EXT.length), note.path);
    push(catalog.byName, noteName(note.path).toLowerCase(), note.path);
    for (const alias of note.aliases ?? []) {
      const key = alias.trim().toLowerCase();
      if (key) push(catalog.byAlias, key, note.path);
    }
  }
  for (const path of attachments) {
    const lower = path.toLowerCase();
    catalog.byPath.set(lower, path);
    push(catalog.byName, lower.slice(lower.lastIndexOf("/") + 1), path);
  }
  return catalog;
}

/** `a/b/../c` → `a/c`; null when it climbs out of the vault. */
function joinPath(folder: string, rel: string): string | null {
  const out: string[] = folder ? folder.split("/") : [];
  for (const part of rel.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

/** Among several files a link could mean: the one beside the linking note, else the one nearest the vault's root. */
function nearest(candidates: string[], sourceFolder: string): string {
  if (candidates.length === 1) return candidates[0];
  const depth = (path: string) => path.split("/").length;
  return [...candidates].sort((a, b) => {
    const beside = Number(noteFolder(b) === sourceFolder) - Number(noteFolder(a) === sourceFolder);
    return beside || depth(a) - depth(b) || a.length - b.length || a.localeCompare(b);
  })[0];
}

/**
 * Where a link leads, the way Obsidian decides it. `target` is the note part only (no `#heading`, no
 * `|text`), `source` the note it is written in. In order:
 *
 * 1. nothing named (`[[#Heading]]`): the note itself;
 * 2. a path from the vault's root, with or without `.md`;
 * 3. a path relative to the linking note's folder (`../Other`, and Markdown links);
 * 4. the end of a path (`Ideas/Returns` for `Work/Ideas/Returns.md`);
 * 5. a file name anywhere in the vault;
 * 6. an alias from a note's front matter.
 *
 * Case doesn't matter. When several files fit, the one in the linking note's folder wins, then the
 * one with the shortest path. Returns null when nothing fits (the link is "unresolved").
 */
export function resolveNoteLink(catalog: LinkCatalog, target: string, source: string): string | null {
  let wanted = target.trim().replace(/\\/g, "/");
  if (wanted === "") return source;
  const sourceFolder = noteFolder(source);
  const fromRoot = wanted.startsWith("/");
  if (fromRoot) wanted = wanted.replace(/^\/+/, "");
  const key = (path: string) => {
    const lower = path.toLowerCase();
    return isNotePath(lower) ? lower.slice(0, -NOTE_EXT.length) : lower;
  };

  const rooted = joinPath("", wanted);
  if (rooted !== null) {
    const hit = catalog.byPath.get(key(rooted));
    if (hit) return hit;
  }
  if (!fromRoot) {
    const relative = joinPath(sourceFolder, wanted);
    if (relative !== null) {
      const hit = catalog.byPath.get(key(relative));
      if (hit) return hit;
    }
  }
  if (rooted === null || rooted === "") return null;

  const wantedKey = key(rooted);
  if (wantedKey.includes("/")) {
    const ends: string[] = [];
    for (const [path, real] of catalog.byPath) {
      if (path.endsWith(`/${wantedKey}`) && !ends.includes(real)) ends.push(real);
    }
    return ends.length ? nearest(ends, sourceFolder) : null;
  }
  const named = catalog.byName.get(wantedKey);
  if (named?.length) return nearest(named, sourceFolder);
  const aliased = catalog.byAlias.get(rooted.toLowerCase());
  if (aliased?.length) return nearest(aliased, sourceFolder);
  return null;
}

/**
 * The note an unresolved link would create: `Returns` → `Returns.md` at the vault's root, as
 * Obsidian does by default; a link written as a path keeps its folders. Null when the target can't
 * be a file name (or names something other than a note, like an image).
 */
export function notePathForLink(target: string): string | null {
  const wanted = joinPath("", target.trim().replace(/\\/g, "/").replace(/^\/+/, ""));
  if (!wanted) return null;
  if (wanted.split("/").some((part) => part.startsWith(".") || /[\\:*?"<>|#^[\]]/.test(part) || part !== part.trim())) return null;
  if (isNotePath(wanted)) return wanted;
  if (/\.[A-Za-z0-9]{1,8}$/.test(wanted)) return null;
  return `${wanted}${NOTE_EXT}`;
}
