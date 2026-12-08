/**
 * The notes vault: a folder of Markdown files that belong to the user (docs/design/notes.md §3).
 * Everything that touches a file in it goes through here.
 *
 * - **Nothing leaves the vault.** A path is relative, has no `..`, and after `realpath` is still
 *   inside the vault's own real path, so a symlink can't lead out. Dot folders (`.obsidian`, `.git`,
 *   `.trash`) and `node_modules` are never read or written through a path.
 * - **Only notes are written**, and only whole: the new bytes go to a temp file beside the note and
 *   are renamed over it, so a reader never sees half a file. Rye writes nothing else into the vault.
 * - **Nothing is reformatted.** A save writes exactly the text it was given; what the editor didn't
 *   change comes back byte for byte (line endings, trailing newline, front matter).
 * - **A save names the version it was based on** (`baseHash`, the SHA-256 of the file's bytes). If
 *   the file is no longer that, the save is refused with what is on disk now.
 * - **Deleting moves the note to `.trash/`** in the vault, as Obsidian does.
 */

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { isNotePath, noteName } from "@rye/shared";

export type NoteErrorCode = "invalid" | "not_found" | "exists" | "conflict" | "too_large" | "not_a_note";

export class NoteError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 404 | 409 | 413,
    public readonly code: NoteErrorCode,
    /** A conflict carries what is on disk now. */
    public readonly current?: { content: string; hash: string },
  ) {
    super(message);
    this.name = "NoteError";
  }
}

/** A note bigger than this is refused: it is text someone edits by hand. */
export const MAX_NOTE_BYTES = 5 * 1024 * 1024;
const TRASH_DIR = ".trash";
const SKIPPED_FOLDERS = new Set(["node_modules"]);

export const hashBytes = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

export interface NoteRead {
  path: string;
  content: string;
  hash: string;
  mtime: number;
  size: number;
  /** The file isn't valid UTF-8, so writing this text back would change bytes the user didn't touch. */
  lossy: boolean;
}

export interface VaultFile {
  path: string;
  mtime: number;
  size: number;
}

export interface VaultListing {
  notes: VaultFile[];
  attachments: VaultFile[];
  folders: string[];
}

/** A path as the vault accepts it: relative, `/`-separated, no hidden or skipped folders. Throws otherwise. */
export function cleanNotePath(rel: unknown): string {
  if (typeof rel !== "string" || rel.trim() === "") throw new NoteError("A path is required.", 400, "invalid");
  if (rel.includes("\0")) throw new NoteError("The path contains a NUL byte.", 400, "invalid");
  if (rel.includes("\\")) throw new NoteError("Use '/' between folders.", 400, "invalid");
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) throw new NoteError("The path must be relative to the vault.", 400, "invalid");
  if (rel.length > 1024) throw new NoteError("The path is too long.", 400, "invalid");
  const segments = rel.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === ".") throw new NoteError("The path has an empty part.", 400, "invalid");
    if (segment === "..") throw new NoteError("The path must not contain '..'.", 400, "invalid");
    if (segment.startsWith(".")) throw new NoteError("Hidden files and folders aren't part of the vault.", 400, "invalid");
    if (SKIPPED_FOLDERS.has(segment)) throw new NoteError(`'${segment}' isn't part of the vault.`, 400, "invalid");
    if (segment.length > 255) throw new NoteError("A name in the path is too long.", 400, "invalid");
  }
  return segments.join("/");
}

// ── .gitignore ───────────────────────────────────────────────────────────

/**
 * The rules of a `.gitignore` at the vault's root, enough for what people keep out of a vault
 * (`drafts/`, `*.tmp.md`, `/private`, `!keep.md`): the last rule that matches a path decides it.
 */
export function gitignoreMatcher(text: string): (path: string, isDir: boolean) => boolean {
  const rules: { pattern: RegExp; negated: boolean; dirOnly: boolean }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/(?<!\\)\s+$/, "");
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);
    const dirOnly = line.endsWith("/");
    if (dirOnly) line = line.slice(0, -1);
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    if (!line) continue;
    let source = "";
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "*") {
        if (line[i + 1] === "*") {
          // "**/" spans any number of folders, a trailing "**" everything beneath.
          if (line[i + 2] === "/") {
            source += "(?:.*/)?";
            i += 2;
          } else {
            source += ".*";
            i += 1;
          }
        } else source += "[^/]*";
      } else if (ch === "?") source += "[^/]";
      else if (ch === "[") {
        const close = line.indexOf("]", i + 1);
        if (close < 0) source += "\\[";
        else {
          source += `[${line.slice(i + 1, close).replace(/\\/g, "\\\\")}]`;
          i = close;
        }
      } else if (ch === "\\" && i + 1 < line.length) source += line[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      else source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    try {
      rules.push({ pattern: new RegExp(anchored ? `^${source}$` : `^(?:.*/)?${source}$`), negated, dirOnly });
    } catch {
      // A pattern this reader can't turn into an expression ignores nothing.
    }
  }
  return (path, isDir) => {
    let ignored = false;
    for (const rule of rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.pattern.test(path)) ignored = !rule.negated;
    }
    return ignored;
  };
}

// ── The vault ────────────────────────────────────────────────────────────

export class NotesVault {
  constructor(public readonly dir: string) {}

  /** False until something is written: looking at an empty vault creates nothing. */
  exists(): boolean {
    try {
      return statSync(this.dir).isDirectory();
    } catch {
      return false;
    }
  }

  /** Whether Obsidian also uses this folder (it keeps its settings in `.obsidian/`). */
  isObsidian(): boolean {
    try {
      return statSync(join(this.dir, ".obsidian")).isDirectory();
    } catch {
      return false;
    }
  }

  private realRoot(): string {
    try {
      return realpathSync(this.dir);
    } catch {
      throw new NoteError("The vault folder doesn't exist yet.", 404, "not_found");
    }
  }

  private inside(root: string, real: string): boolean {
    return real === root || real.startsWith(root + sep);
  }

  /** The real path of an existing file in the vault. */
  resolveFile(rel: unknown): { real: string; path: string } {
    const path = cleanNotePath(rel);
    const root = this.realRoot();
    let real: string;
    try {
      real = realpathSync(join(root, path));
    } catch {
      throw new NoteError(`Not found: ${path}`, 404, "not_found");
    }
    if (!this.inside(root, real)) throw new NoteError("The path leads outside the vault.", 400, "invalid");
    if (!statSync(real).isFile()) throw new NoteError(`Not a file: ${path}`, 400, "invalid");
    return { real, path };
  }

  /**
   * Where a file at `rel` would be written: its deepest existing folder is resolved for real, so a
   * symlinked folder can't put the file outside the vault. Creates the vault itself on first use.
   */
  private resolveTarget(rel: unknown, kind: "note" | "folder"): { real: string; path: string } {
    const path = cleanNotePath(rel);
    if (kind === "note" && !isNotePath(path)) throw new NoteError("A note's name ends in .md.", 400, "not_a_note");
    mkdirSync(this.dir, { recursive: true });
    const root = this.realRoot();
    const segments = path.split("/");
    let real = root;
    let i = 0;
    // The folders on the way, for real. The last name is kept as written (a rename may change only its capitals).
    for (; i < segments.length - 1; i++) {
      const next = join(real, segments[i]);
      if (!existsSync(next) && !isLink(next)) break;
      try {
        real = realpathSync(next);
      } catch {
        throw new NoteError("The path goes through a broken link.", 400, "invalid");
      }
      if (!this.inside(root, real)) throw new NoteError("The path leads outside the vault.", 400, "invalid");
    }
    const target = join(real, ...segments.slice(i));
    // Something already there is never written through, but say so only for what is the vault's own.
    if (isLink(target) && !this.inside(root, safeReal(target) ?? "")) throw new NoteError("The path leads outside the vault.", 400, "invalid");
    return { real: target, path };
  }

  read(rel: unknown): NoteRead {
    const { real, path } = this.resolveFile(rel);
    if (!isNotePath(path)) throw new NoteError("Not a note: only .md files are read as notes.", 400, "not_a_note");
    const stat = statSync(real);
    if (stat.size > MAX_NOTE_BYTES) throw new NoteError("This note is too large to open here.", 413, "too_large");
    const bytes = readFileSync(real);
    const content = bytes.toString("utf8");
    return { path, content, hash: hashBytes(bytes), mtime: stat.mtimeMs, size: stat.size, lossy: !Buffer.from(content, "utf8").equals(bytes) };
  }

  /** Create a note; refuses to replace anything that is already there. */
  create(rel: unknown, content: string): NoteRead {
    const { real, path } = this.resolveTarget(rel, "note");
    if (existsSync(real) || isLink(real)) throw new NoteError(`'${path}' already exists.`, 409, "exists");
    const bytes = Buffer.from(content, "utf8");
    if (bytes.length > MAX_NOTE_BYTES) throw new NoteError("This note is too large.", 413, "too_large");
    mkdirSync(dirname(real), { recursive: true });
    atomicWrite(real, bytes);
    return this.read(path);
  }

  /** Replace a note's content, if it is still the version `baseHash` names. */
  save(rel: unknown, content: string, baseHash: string): NoteRead {
    const { real, path } = this.resolveFile(rel);
    if (!isNotePath(path)) throw new NoteError("Not a note: only .md files are written.", 400, "not_a_note");
    const current = readFileSync(real);
    const currentHash = hashBytes(current);
    if (currentHash !== baseHash) {
      throw new NoteError("This note changed on disk since it was opened.", 409, "conflict", { content: current.toString("utf8"), hash: currentHash });
    }
    const bytes = Buffer.from(content, "utf8");
    if (bytes.length > MAX_NOTE_BYTES) throw new NoteError("This note is too large.", 413, "too_large");
    // Nothing to write: the file keeps its mtime, so nothing watching it sees a change.
    if (!bytes.equals(current)) atomicWrite(real, bytes, statSync(real).mode);
    return this.read(path);
  }

  createFolder(rel: unknown): string {
    const { real, path } = this.resolveTarget(rel, "folder");
    if (existsSync(real)) throw new NoteError(`'${path}' already exists.`, 409, "exists");
    mkdirSync(real, { recursive: true });
    return path;
  }

  /** Rename or move a note. Never replaces another file. */
  move(from: unknown, to: unknown): { from: string; to: string } {
    const source = this.resolveFile(from);
    if (!isNotePath(source.path)) throw new NoteError("Only notes can be moved here.", 400, "not_a_note");
    const target = this.resolveTarget(to, "note");
    if (existsSync(target.real) || isLink(target.real)) {
      // A change of capitals only, on a file system that doesn't tell them apart, is still a rename.
      const sameFile = source.path !== target.path && source.path.toLowerCase() === target.path.toLowerCase() && safeReal(target.real) === source.real;
      if (!sameFile) throw new NoteError(`'${target.path}' already exists.`, 409, "exists");
    }
    mkdirSync(dirname(target.real), { recursive: true });
    renameSync(join(this.realRoot(), source.path), target.real);
    return { from: source.path, to: target.path };
  }

  /** Move a note to `.trash/` at the vault's root (numbered if that name is taken). Returns where it went. */
  trash(rel: unknown): string {
    const { path } = this.resolveFile(rel);
    if (!isNotePath(path)) throw new NoteError("Only notes can be deleted here.", 400, "not_a_note");
    const root = this.realRoot();
    const trash = join(root, TRASH_DIR);
    mkdirSync(trash, { recursive: true });
    if (!this.inside(root, realpathSync(trash))) throw new NoteError("The vault's .trash leads outside the vault.", 400, "invalid");
    const name = noteName(path);
    let target = join(trash, `${name}.md`);
    for (let n = 1; existsSync(target) || isLink(target); n++) target = join(trash, `${name} ${n}.md`);
    // The link itself is moved, never the file a link points at.
    renameSync(join(root, path), target);
    return `${TRASH_DIR}/${basename(target)}`;
  }

  private ignoreRules(root: string): (path: string, isDir: boolean) => boolean {
    try {
      return gitignoreMatcher(readFileSync(join(root, ".gitignore"), "utf8"));
    } catch {
      return () => false;
    }
  }

  /** One note as `list()` would give it; null when it isn't there, or a `.gitignore` keeps it out of the listing. */
  stat(rel: string): VaultFile | null {
    try {
      const { real, path } = this.resolveFile(rel);
      if (!isNotePath(path)) return null;
      const ignored = this.ignoreRules(this.realRoot());
      const segments = path.split("/");
      for (let i = 1; i < segments.length; i++) if (ignored(segments.slice(0, i).join("/"), true)) return null;
      if (ignored(path, false)) return null;
      const stat = statSync(real);
      return { path, mtime: stat.mtimeMs, size: stat.size };
    } catch {
      return null;
    }
  }

  /**
   * Every note, attachment and folder. Skipped: dot files and folders, `node_modules`, whatever a
   * `.gitignore` at the root ignores, linked folders (they could loop or lead out) and linked files
   * that lead out of the vault.
   */
  list(): VaultListing {
    const listing: VaultListing = { notes: [], attachments: [], folders: [] };
    if (!this.exists()) return listing;
    const root = this.realRoot();
    const ignored = this.ignoreRules(root);
    const walk = (dir: string, prefix: string) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const name = entry.name;
        if (name.startsWith(".") || SKIPPED_FOLDERS.has(name)) continue;
        const path = prefix ? `${prefix}/${name}` : name;
        const full = join(dir, name);
        if (entry.isDirectory()) {
          if (ignored(path, true)) continue;
          listing.folders.push(path);
          walk(full, path);
          continue;
        }
        let stat;
        try {
          if (entry.isSymbolicLink()) {
            const real = realpathSync(full);
            if (!this.inside(root, real)) continue;
            stat = statSync(real);
            if (!stat.isFile()) continue;
          } else if (entry.isFile()) stat = statSync(full);
          else continue;
        } catch {
          continue;
        }
        if (ignored(path, false)) continue;
        (isNotePath(name) ? listing.notes : listing.attachments).push({ path, mtime: stat.mtimeMs, size: stat.size });
      }
    };
    walk(root, "");
    return listing;
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function safeReal(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** A temp file beside the target, then a rename: the note is the old bytes or the new, never part of either. */
function atomicWrite(path: string, bytes: Uint8Array, mode?: number): void {
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, bytes);
    if (mode !== undefined) chmodSync(tmp, mode & 0o7777);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
