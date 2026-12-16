/**
 * The notes index, `notes.db` in Rye's data directory (docs/design/notes.md §3.3). Never in the
 * vault: the files are the source of truth, and everything here can be thrown away and built again
 * from them (which is what happens when `INDEX_VERSION` changes).
 *
 * It answers what reading every file each time would be too slow for: the tree with titles, a
 * note's backlinks, tags across the vault, and search by words (FTS5, `porter unicode61` like chats).
 * Later phases add their own tables here (chunks and vectors for search by meaning, the agent's
 * proposals and versions); bump `INDEX_VERSION` only when the tables below change shape.
 *
 * `sync()` brings it up to date with the folder: it compares every note's mtime and size with what
 * it has and re-reads only the ones that differ. `refresh(path)` does the same for one file, after
 * Rye itself wrote it. Both return what changed, as the events `GET /notes/events` sends.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  linkCatalog,
  noteName,
  resolveNoteLink,
  type LinkCatalog,
  type NoteAttachment,
  type NoteHeading,
  type NoteLinks,
  type NoteMention,
  type NoteSearchHit,
  type NoteSummary,
  type NotesEvent,
} from "@rye/shared";
import { parseNote, plainLine, type ParsedNote } from "./parse.js";
import { hashBytes, NoteError, type NotesVault, type VaultFile } from "./vault.js";

/** Bump to rebuild every index from the files (a change to the tables, or to how a note is read). */
export const INDEX_VERSION = "2"; // 2: a title from a heading is read without its marks

const EXCERPTS_PER_NOTE = 3;
const EXCERPT_CHARS = 200;
const MENTION_LIMIT = 20;

interface NoteRow {
  id: number;
  path: string;
  title: string;
  mtime: number;
  size: number;
  hash: string;
  aliases: string;
  body_line: number;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** An excerpt of `line` as it reads (no Markdown marks) around the first of `words`, cut at words where it can be. */
function excerpt(line: string, words: readonly string[]): string {
  const text = plainLine(line);
  if (text.length <= EXCERPT_CHARS) return text;
  const lower = text.toLowerCase();
  const found = words.map((word) => lower.indexOf(word.toLowerCase())).filter((index) => index >= 0);
  let start = Math.max(0, (found.length ? Math.min(...found) : 0) - 60);
  if (start > 0) {
    const space = text.indexOf(" ", start);
    if (space >= 0 && space < start + 20) start = space + 1;
  }
  const end = Math.min(text.length, start + EXCERPT_CHARS);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

export class NotesIndex {
  private db: Database;
  private catalog: LinkCatalog | null = null;
  private listed = "";

  constructor(private readonly vault: NotesVault, dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA busy_timeout = 3000");
    this.db.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const version = (this.db.query("SELECT value FROM meta WHERE key = 'version'").get() as { value: string } | null)?.value;
    // Which folder the rows describe: pointing Rye at another vault starts the index again.
    const indexed = (this.db.query("SELECT value FROM meta WHERE key = 'vault'").get() as { value: string } | null)?.value;
    if (version !== INDEX_VERSION || (indexed !== undefined && indexed !== vault.dir)) this.drop();
    this.create();
    this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('version', ?), ('vault', ?)").run(INDEX_VERSION, vault.dir);
  }

  private drop(): void {
    for (const table of ["notes_fts", "headings", "links", "tags", "attachments", "folders", "notes"]) this.db.run(`DROP TABLE IF EXISTS ${table}`);
  }

  private create(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS notes (
        id          INTEGER PRIMARY KEY,
        path        TEXT NOT NULL UNIQUE,
        title       TEXT NOT NULL,
        mtime       REAL NOT NULL,
        size        INTEGER NOT NULL,
        hash        TEXT NOT NULL,
        frontmatter TEXT,
        aliases     TEXT NOT NULL DEFAULT '[]',
        created_by  TEXT,
        body_line   INTEGER NOT NULL DEFAULT 0
      )`);
    this.db.run("CREATE TABLE IF NOT EXISTS headings (note_id INTEGER NOT NULL, level INTEGER NOT NULL, text TEXT NOT NULL, line INTEGER NOT NULL)");
    this.db.run("CREATE INDEX IF NOT EXISTS headings_note ON headings(note_id)");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS links (
        note_id  INTEGER NOT NULL,
        raw      TEXT NOT NULL,
        target   TEXT NOT NULL,
        heading  TEXT,
        resolved TEXT,
        line     INTEGER NOT NULL,
        kind     TEXT NOT NULL,
        context  TEXT NOT NULL DEFAULT ''
      )`);
    this.db.run("CREATE INDEX IF NOT EXISTS links_note ON links(note_id)");
    this.db.run("CREATE INDEX IF NOT EXISTS links_resolved ON links(resolved)");
    this.db.run("CREATE TABLE IF NOT EXISTS tags (note_id INTEGER NOT NULL, tag TEXT NOT NULL, tag_key TEXT NOT NULL)");
    this.db.run("CREATE INDEX IF NOT EXISTS tags_note ON tags(note_id)");
    this.db.run("CREATE INDEX IF NOT EXISTS tags_key ON tags(tag_key)");
    this.db.run("CREATE TABLE IF NOT EXISTS attachments (path TEXT PRIMARY KEY, mtime REAL NOT NULL, size INTEGER NOT NULL)");
    this.db.run("CREATE TABLE IF NOT EXISTS folders (path TEXT PRIMARY KEY)");
    // rowid = notes.id. `name` and `aliases` are there so a note is found by its file name and other names.
    this.db.run("CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(title, name, aliases, headings, tags, body, tokenize='porter unicode61')");
  }

  close(): void {
    this.db.close();
  }

  /** Forget everything and read the vault again. */
  rebuild(): NotesEvent[] {
    this.drop();
    this.create();
    this.catalog = null;
    this.listed = "";
    return this.sync();
  }

  // ── Keeping current ────────────────────────────────────────────────────

  private links(): LinkCatalog {
    if (!this.catalog) {
      const notes = (this.db.query("SELECT path, aliases FROM notes").all() as Pick<NoteRow, "path" | "aliases">[]).map((row) => ({ path: row.path, aliases: JSON.parse(row.aliases) as string[] }));
      const attachments = (this.db.query("SELECT path FROM attachments").all() as { path: string }[]).map((row) => row.path);
      this.catalog = linkCatalog(notes, attachments);
    }
    return this.catalog;
  }

  /** Where every link in the vault leads, worked out again: a note added, gone or renamed changes other notes' links. */
  private resolveAll(): void {
    this.catalog = null;
    const catalog = this.links();
    const rows = this.db.query("SELECT l.rowid AS rowid, l.target, l.resolved, n.path FROM links l JOIN notes n ON n.id = l.note_id").all() as { rowid: number; target: string; resolved: string | null; path: string }[];
    const update = this.db.query("UPDATE links SET resolved = ? WHERE rowid = ?");
    for (const row of rows) {
      const resolved = resolveNoteLink(catalog, row.target, row.path);
      if (resolved !== row.resolved) update.run(resolved, row.rowid);
    }
  }

  private writeNote(id: number | null, file: VaultFile, hash: string, note: ParsedNote, bodyLine: number): number {
    const aliases = JSON.stringify(note.aliases);
    const front = note.frontmatter ? safeJson(note.frontmatter) : null;
    if (id === null) {
      this.db.query("INSERT INTO notes (path, title, mtime, size, hash, frontmatter, aliases, created_by, body_line) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(file.path, note.title, file.mtime, file.size, hash, front, aliases, note.createdBy, bodyLine);
      id = (this.db.query("SELECT id FROM notes WHERE path = ?").get(file.path) as { id: number }).id;
    } else {
      this.db.query("UPDATE notes SET title = ?, mtime = ?, size = ?, hash = ?, frontmatter = ?, aliases = ?, created_by = ?, body_line = ? WHERE id = ?").run(note.title, file.mtime, file.size, hash, front, aliases, note.createdBy, bodyLine, id);
      this.clearParts(id);
    }
    const heading = this.db.query("INSERT INTO headings (note_id, level, text, line) VALUES (?, ?, ?, ?)");
    for (const h of note.headings) heading.run(id, h.level, h.text, h.line);
    const link = this.db.query("INSERT INTO links (note_id, raw, target, heading, resolved, line, kind, context) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const catalog = this.links();
    for (const l of note.links) link.run(id, l.raw, l.target, l.heading ?? null, resolveNoteLink(catalog, l.target, file.path), l.line, l.kind, l.context);
    const tag = this.db.query("INSERT INTO tags (note_id, tag, tag_key) VALUES (?, ?, ?)");
    for (const t of note.tags) tag.run(id, t, t.toLowerCase());
    this.db
      .query("INSERT INTO notes_fts (rowid, title, name, aliases, headings, tags, body) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, note.title, noteName(file.path), note.aliases.join("\n"), note.headings.map((h) => h.text).join("\n"), note.tags.join(" "), note.body);
    return id;
  }

  private clearParts(id: number): void {
    this.db.query("DELETE FROM headings WHERE note_id = ?").run(id);
    this.db.query("DELETE FROM links WHERE note_id = ?").run(id);
    this.db.query("DELETE FROM tags WHERE note_id = ?").run(id);
    this.db.query("DELETE FROM notes_fts WHERE rowid = ?").run(id);
  }

  private deleteNote(id: number): void {
    this.clearParts(id);
    this.db.query("DELETE FROM notes WHERE id = ?").run(id);
  }

  /**
   * Read one listed file into the index if it differs from what is there. Returns the event, null
   * when nothing changed, and whether the change can alter where other notes' links lead.
   */
  private take(file: VaultFile, known: NoteRow | undefined): { event: NotesEvent | null; relink: boolean } {
    if (known && known.mtime === file.mtime && known.size === file.size) return { event: null, relink: false };
    let content = "";
    let hash: string;
    try {
      const read = this.vault.read(file.path);
      content = read.content;
      hash = read.hash;
    } catch (err) {
      // Too large to read as a note, or gone between the listing and now (the next sync drops it).
      if (!(err instanceof NoteError) || err.code !== "too_large") return { event: null, relink: false };
      hash = hashBytes(`${file.path}:${file.size}:${file.mtime}`);
    }
    if (known && known.hash === hash) {
      // Touched, not changed (a checkout, a copy back): only the times move.
      this.db.query("UPDATE notes SET mtime = ?, size = ? WHERE id = ?").run(file.mtime, file.size, known.id);
      return { event: null, relink: false };
    }
    const note = parseNote(file.path, content);
    const bodyLine = content.split(/\r?\n/).length - note.body.split(/\r?\n/).length;
    const aliases = JSON.stringify(note.aliases);
    this.writeNote(known?.id ?? null, file, hash, note, bodyLine);
    return { event: { type: known ? "changed" : "added", path: file.path, hash }, relink: !known || known.aliases !== aliases };
  }

  private row(path: string): NoteRow | undefined {
    return (this.db.query("SELECT id, path, title, mtime, size, hash, aliases, body_line FROM notes WHERE path = ?").get(path) as NoteRow | null) ?? undefined;
  }

  /** Compare the whole vault with the index and take in what changed outside Rye. */
  sync(): NotesEvent[] {
    const listing = this.vault.list();
    const events: NotesEvent[] = [];
    let relink = false;
    this.db.transaction(() => {
      const known = new Map((this.db.query("SELECT id, path, title, mtime, size, hash, aliases, body_line FROM notes").all() as NoteRow[]).map((row) => [row.path, row]));
      const gone = new Map(known);
      const added: NotesEvent[] = [];
      for (const file of listing.notes) {
        gone.delete(file.path);
        const taken = this.take(file, known.get(file.path));
        relink ||= taken.relink;
        if (taken.event?.type === "added") added.push(taken.event);
        else if (taken.event) events.push(taken.event);
      }
      // A note that vanished while one with the same content appeared was moved or renamed.
      const removed = [...gone.values()];
      for (const event of added) {
        if (event.type !== "added") continue;
        const from = removed.filter((row) => row.hash === event.hash);
        const twins = added.filter((other) => other.type === "added" && other.hash === event.hash);
        if (from.length === 1 && twins.length === 1) {
          events.push({ type: "moved", from: from[0].path, to: event.path, hash: event.hash });
          removed.splice(removed.indexOf(from[0]), 1);
          this.deleteNote(from[0].id);
        } else events.push(event);
      }
      for (const row of removed) {
        this.deleteNote(row.id);
        events.push({ type: "removed", path: row.path });
      }
      relink ||= gone.size > 0;

      // Folders and attachments are small lists: rewritten whenever the listing differs.
      const listed = JSON.stringify([listing.folders, listing.attachments]);
      if (listed !== this.listed) {
        this.db.run("DELETE FROM attachments");
        const attach = this.db.query("INSERT OR REPLACE INTO attachments (path, mtime, size) VALUES (?, ?, ?)");
        for (const file of listing.attachments) attach.run(file.path, file.mtime, file.size);
        this.db.run("DELETE FROM folders");
        const folder = this.db.query("INSERT OR REPLACE INTO folders (path) VALUES (?)");
        for (const path of listing.folders) folder.run(path);
        this.listed = listed;
        relink = true;
      }
      if (relink) this.resolveAll();
    })();
    return events;
  }

  /** One file, after Rye wrote, created or trashed it. */
  refresh(path: string): NotesEvent[] {
    const events: NotesEvent[] = [];
    this.db.transaction(() => {
      const known = this.row(path);
      const file = this.vault.stat(path);
      if (!file) {
        if (known) {
          this.deleteNote(known.id);
          events.push({ type: "removed", path });
          this.resolveAll();
        }
        return;
      }
      const taken = this.take(file, known);
      if (taken.event) events.push(taken.event);
      if (taken.relink) this.resolveAll();
    })();
    return events;
  }

  /** A note Rye renamed or moved: its row keeps its place, and every link is worked out again. */
  renamed(from: string, to: string): NotesEvent[] {
    const known = this.row(from);
    if (!known) return this.sync();
    this.db.transaction(() => {
      const taken = this.row(to);
      if (taken && taken.id !== known.id) this.deleteNote(taken.id);
      this.db.query("UPDATE notes SET path = ? WHERE id = ?").run(to, known.id);
      this.db.query("UPDATE notes_fts SET name = ? WHERE rowid = ?").run(noteName(to), known.id);
      // A note with no title of its own is called by its file name.
      if (known.title === noteName(from)) {
        this.db.query("UPDATE notes SET title = ? WHERE id = ?").run(noteName(to), known.id);
        this.db.query("UPDATE notes_fts SET title = ? WHERE rowid = ?").run(noteName(to), known.id);
      }
      this.resolveAll();
    })();
    return [{ type: "moved", from, to, hash: known.hash }];
  }

  // ── Reading ────────────────────────────────────────────────────────────

  notes(): NoteSummary[] {
    const rows = this.db
      .query("SELECT n.path, n.title, n.mtime, n.size, n.aliases, (SELECT COUNT(*) FROM tags t WHERE t.note_id = n.id) AS tags FROM notes n ORDER BY n.path COLLATE NOCASE")
      .all() as { path: string; title: string; mtime: number; size: number; aliases: string; tags: number }[];
    return rows.map((row) => {
      const aliases = JSON.parse(row.aliases) as string[];
      return { path: row.path, title: row.title, mtime: row.mtime, size: row.size, tags: row.tags, ...(aliases.length ? { aliases } : {}) };
    });
  }

  folders(): string[] {
    return (this.db.query("SELECT path FROM folders ORDER BY path COLLATE NOCASE").all() as { path: string }[]).map((row) => row.path);
  }

  attachments(): NoteAttachment[] {
    return this.db.query("SELECT path, mtime, size FROM attachments ORDER BY path COLLATE NOCASE").all() as NoteAttachment[];
  }

  tags(): { tag: string; count: number }[] {
    return this.db.query("SELECT MIN(tag) AS tag, COUNT(DISTINCT note_id) AS count FROM tags GROUP BY tag_key ORDER BY count DESC, tag_key").all() as { tag: string; count: number }[];
  }

  outline(path: string): NoteHeading[] | null {
    const row = this.row(path);
    if (!row) return null;
    return this.db.query("SELECT level, text, line FROM headings WHERE note_id = ? ORDER BY line").all(row.id) as NoteHeading[];
  }

  /** Links out of a note, links into it, and notes that name it without linking. */
  linksOf(path: string): NoteLinks | null {
    const row = this.row(path);
    if (!row) return null;
    const outgoing = this.db.query("SELECT raw AS target, resolved, line, kind FROM links WHERE note_id = ? ORDER BY line").all(row.id) as NoteLinks["outgoing"];
    const backlinks = this.db
      // One mention per line, however many links to this note the line holds.
      .query("SELECT n.path, n.title, l.line, l.context AS text FROM links l JOIN notes n ON n.id = l.note_id WHERE l.resolved = ? AND n.id != ? GROUP BY n.id, l.line ORDER BY n.path COLLATE NOCASE, l.line")
      .all(path, row.id) as NoteMention[];

    const linking = new Set(backlinks.map((link) => link.path));
    const names = [...new Set([noteName(path), row.title, ...(JSON.parse(row.aliases) as string[])].map((name) => name.trim()).filter((name) => name.length >= 3))];
    const unlinked: NoteMention[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      const phrase = `"${name.replace(/"/g, " ")}"`;
      let found: { id: number; path: string; title: string; body: string; body_line: number }[] = [];
      try {
        found = this.db
          .query("SELECT n.id, n.path, n.title, f.body, n.body_line FROM notes_fts f JOIN notes n ON n.id = f.rowid WHERE notes_fts MATCH ? AND n.id != ? LIMIT 60")
          .all(`body : ${phrase}`, row.id) as typeof found;
      } catch {
        // A name FTS can't take as a phrase (only punctuation) is mentioned nowhere.
      }
      // The words themselves, not another form of them: FTS matches word roots, a mention is the name.
      const literal = new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, "iu");
      for (const hit of found) {
        if (linking.has(hit.path) || seen.has(hit.path)) continue;
        const lines = hit.body.split(/\r?\n/);
        const at = lines.findIndex((line) => literal.test(line));
        if (at < 0) continue;
        seen.add(hit.path);
        unlinked.push({ path: hit.path, title: hit.title, line: hit.body_line + at + 1, text: excerpt(lines[at], [name]) });
        if (unlinked.length >= MENTION_LIMIT) break;
      }
      if (unlinked.length >= MENTION_LIMIT) break;
    }
    return { outgoing, backlinks, unlinked };
  }

  /** Notes by words: every word must be there, whole or as the start of a longer word; best match first. */
  search(query: string, limit = 20): NoteSearchHit[] {
    const words = (query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 8);
    if (words.length === 0) return [];
    type Found = { id: number; path: string; title: string; aliases: string; body: string; body_line: number };
    const columns = "n.id, n.path, n.title, n.aliases, f.body, n.body_line";
    let found: Found[] = [];
    try {
      found = this.db
        .query(`SELECT ${columns} FROM notes_fts f JOIN notes n ON n.id = f.rowid WHERE notes_fts MATCH ? ORDER BY bm25(notes_fts, 10.0, 8.0, 6.0, 4.0, 3.0, 1.0) LIMIT ?`)
        .all(words.map((word) => `"${word}"*`).join(" "), limit) as Found[];
    } catch {
      found = [];
    }
    if (found.length < limit) {
      // Part of a name ("eturn" in "Returns"), which word search can't see.
      const have = new Set(found.map((hit) => hit.id));
      const like = `%${query.trim().toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
      const byName = this.db
        .query(`SELECT ${columns} FROM notes n JOIN notes_fts f ON f.rowid = n.id WHERE lower(n.path) LIKE ? ESCAPE '\\' OR lower(n.title) LIKE ? ESCAPE '\\' ORDER BY n.mtime DESC LIMIT ?`)
        .all(like, like, limit) as Found[];
      for (const hit of byName) if (!have.has(hit.id) && found.length < limit) found.push(hit);
    }
    return found.map((hit) => {
      const names = `${hit.title}\n${noteName(hit.path)}\n${(JSON.parse(hit.aliases) as string[]).join("\n")}`.toLowerCase();
      const excerpts: NoteSearchHit["excerpts"] = [];
      const lines = hit.body.split(/\r?\n/);
      for (let i = 0; i < lines.length && excerpts.length < EXCERPTS_PER_NOTE; i++) {
        const lower = lines[i].toLowerCase();
        if (!words.some((word) => lower.includes(word))) continue;
        const text = excerpt(lines[i], words);
        if (text) excerpts.push({ line: hit.body_line + i + 1, text });
      }
      return { path: hit.path, title: hit.title, titleMatch: words.every((word) => names.includes(word)), excerpts };
    });
  }
}

/** Front matter as JSON; YAML can hold values JSON can't (a cycle through anchors), which are dropped. */
function safeJson(value: unknown): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}
