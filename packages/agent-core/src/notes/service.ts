/**
 * Notes for the rest of Rye: the vault, its index and the watcher behind one object
 * (docs/design/notes.md). The `/notes/` routes use it now; the agent's note tools will use the same
 * methods, so a note the agent writes is saved, indexed and announced exactly like one the user typed.
 *
 * **Off until used.** Nothing is created by looking: while the vault folder doesn't exist, the tree
 * and search answer empty, and `notes.db` isn't opened. The folder is made when the first note or
 * folder is written (or is already there, when `[notes] dir` points at an existing vault); from
 * then on the index exists and, in the server, the folder is watched.
 *
 * **Keeping current.** A recursive `fs.watch` marks the index stale when anything in the vault
 * changes; while a tab is listening on `/notes/events` the change is read after a short pause and
 * sent out, otherwise the next request reads it. Every request also compares the vault with the
 * index as a backstop (at most every few seconds while the watcher is working, always without one:
 * the scan is a `stat` per file, and only changed files are read).
 */

import { watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { NoteFile, NoteHeading, NoteLinks, NoteSearchHit, NotesEvent, NotesTree } from "@rye/shared";
import { NotesIndex } from "./index-db.js";
import { parseNote } from "./parse.js";
import { NoteError, NotesVault, type NoteRead } from "./vault.js";

export interface NotesServiceOptions {
  /** The vault folder. */
  dir: string;
  /** `notes.db`, outside the vault. */
  dbPath: string;
  /** Watch the folder for changes made outside Rye. Only the server does; tests call `sync()`. */
  watch?: boolean;
  /** How long after the last file event the vault is read again (ms). */
  settleMs?: number;
}

/** With a working watcher, an unprompted full comparison at most this often. */
const BACKSTOP_SCAN_MS = 5_000;
/** Without one (a platform with no recursive watch), how often listeners are kept current. */
const POLL_MS = 3_000;

const hidden = (path: string) => path.split(/[\\/]/).some((part) => part.startsWith(".") || part === "node_modules");

export class NotesService {
  readonly vault: NotesVault;
  private db: NotesIndex | null = null;
  private watcher: FSWatcher | null = null;
  private watchFailed = false;
  private stale = true;
  private scannedAt = 0;
  private settle: ReturnType<typeof setTimeout> | undefined;
  private poll: ReturnType<typeof setInterval> | undefined;
  private readonly listeners = new Set<(event: NotesEvent) => void>();

  constructor(private readonly options: NotesServiceOptions) {
    this.vault = new NotesVault(options.dir);
  }

  /** The index, opened the first time the vault is there to read. */
  private index(): NotesIndex | null {
    if (this.db) return this.db;
    if (!this.vault.exists()) return null;
    this.db = new NotesIndex(this.vault, this.options.dbPath);
    this.startWatching();
    return this.db;
  }

  private startWatching(): void {
    if (!this.options.watch || this.watcher || this.watchFailed) return;
    try {
      this.watcher = watch(this.vault.dir, { recursive: true }, (_event, filename) => {
        // Rye's own temp files, and whatever Obsidian or git keep in their dot folders, change nothing here.
        if (typeof filename === "string" && hidden(filename)) return;
        this.stale = true;
        if (this.listeners.size === 0) return;
        clearTimeout(this.settle);
        this.settle = setTimeout(() => this.sync(true), this.options.settleMs ?? 200);
      });
      this.watcher.on("error", () => this.stopWatching(true));
      this.watcher.unref?.();
    } catch {
      this.stopWatching(true);
    }
    this.keepPolling();
  }

  private stopWatching(failed: boolean): void {
    this.watcher?.close();
    this.watcher = null;
    this.watchFailed = failed;
    this.keepPolling();
  }

  /** No recursive watch here (some Linux setups): compare on a timer, but only while a tab is listening. */
  private keepPolling(): void {
    const wanted = !!this.options.watch && this.watchFailed && this.listeners.size > 0;
    if (wanted && !this.poll) {
      this.poll = setInterval(() => this.sync(true), POLL_MS);
      this.poll.unref?.();
    } else if (!wanted && this.poll) {
      clearInterval(this.poll);
      this.poll = undefined;
    }
  }

  private emit(events: NotesEvent[]): void {
    for (const event of events) for (const listener of this.listeners) listener(event);
  }

  /**
   * Take in what changed in the vault outside Rye. Runs before every read; `force` skips the
   * "the watcher says nothing changed" shortcut.
   */
  sync(force = false): void {
    const index = this.index();
    if (!index) return;
    const now = Date.now();
    if (!force && this.watcher && !this.stale && now - this.scannedAt < BACKSTOP_SCAN_MS) return;
    this.stale = false;
    this.scannedAt = now;
    try {
      this.emit(index.sync());
    } catch (err) {
      this.stale = true;
      // The vault folder itself going away (an unmounted drive) isn't an error of the request being served.
      if (this.vault.exists()) throw err;
    }
  }

  /** Called with every change to a note, whoever made it. Returns the unsubscribe. */
  subscribe(listener: (event: NotesEvent) => void): () => void {
    this.listeners.add(listener);
    this.index();
    this.keepPolling();
    return () => {
      this.listeners.delete(listener);
      this.keepPolling();
    };
  }

  close(): void {
    clearTimeout(this.settle);
    this.stopWatching(false);
    this.listeners.clear();
    this.db?.close();
    this.db = null;
  }

  // ── Reading ────────────────────────────────────────────────────────────

  tree(): NotesTree {
    this.sync();
    const index = this.index();
    const vault = { dir: this.vault.dir, exists: this.vault.exists(), obsidian: this.vault.isObsidian() };
    if (!index) return { vault, notes: [], folders: [], attachments: [], tags: [] };
    return { vault, notes: index.notes(), folders: index.folders(), attachments: index.attachments(), tags: index.tags() };
  }

  private file(read: NoteRead): NoteFile {
    const note = parseNote(read.path, read.content);
    return {
      path: read.path,
      content: read.content,
      hash: read.hash,
      mtime: read.mtime,
      size: read.size,
      title: note.title,
      frontmatter: note.frontmatter,
      outline: note.headings,
      ...(read.lossy ? { readOnly: "encoding" as const } : {}),
    };
  }

  /** A note as it is on disk right now (never from the index). */
  read(path: unknown): NoteFile {
    return this.file(this.vault.read(path));
  }

  outline(path: unknown): NoteHeading[] {
    return parseNote(String(path), this.vault.read(path).content).headings;
  }

  links(path: unknown): NoteLinks {
    const { path: clean } = this.vault.resolveFile(path);
    this.sync();
    return this.index()?.linksOf(clean) ?? { outgoing: [], backlinks: [], unlinked: [] };
  }

  search(query: string, limit?: number): NoteSearchHit[] {
    this.sync();
    return this.index()?.search(query, limit) ?? [];
  }

  /** A file in the vault that isn't a note (an image, a PDF), to serve. */
  attachment(path: unknown): { real: string; path: string } {
    return this.vault.resolveFile(path);
  }

  // ── Writing ────────────────────────────────────────────────────────────

  private written(path: string): void {
    const index = this.index();
    if (index) this.emit(index.refresh(path));
  }

  create(path: unknown, content: string): NoteFile {
    const read = this.vault.create(path, content);
    this.written(read.path);
    return this.file(read);
  }

  /** Throws a `conflict` NoteError carrying what is on disk when the note is no longer `baseHash`. */
  save(path: unknown, content: string, baseHash: string): NoteFile {
    const read = this.vault.save(path, content, baseHash);
    this.written(read.path);
    return this.file(read);
  }

  createFolder(path: unknown): string {
    const created = this.vault.createFolder(path);
    this.stale = true;
    return created;
  }

  move(from: unknown, to: unknown): { from: string; to: string } {
    const moved = this.vault.move(from, to);
    const index = this.index();
    if (index) this.emit(index.renamed(moved.from, moved.to));
    return moved;
  }

  /** To `.trash/` in the vault. Returns where it went. */
  remove(path: unknown): { path: string; trashed: string } {
    const { path: clean } = this.vault.resolveFile(path);
    const trashed = this.vault.trash(clean);
    this.written(clean);
    return { path: clean, trashed };
  }
}

export { NoteError };

/** The vault folder and index file for a data directory and `[notes] dir` (blank: `<data dir>/notes`). */
export function notesLocation(dataDir: string, configuredDir: string): { dir: string; dbPath: string } {
  return { dir: configuredDir || join(dataDir, "notes"), dbPath: join(dataDir, "notes.db") };
}
