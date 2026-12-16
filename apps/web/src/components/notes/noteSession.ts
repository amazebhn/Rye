/**
 * One open note's saving (docs/design/notes.md §5.4), apart from React so it outlives a render and
 * can finish a save while the page moves on.
 *
 * - **No Save button.** A change is saved 800 ms after typing stops, when the editor loses focus,
 *   and when the note is left (`close`, which also uses `keepalive` so it survives the tab closing).
 * - **Every save names its base** (`baseHash`). A 409 means the file changed underneath:
 *   - the editor has nothing unsaved: the new version is taken silently, cursor kept;
 *   - otherwise nothing is overwritten either way: saving stops and `conflict` holds what is on
 *     disk, for the page's "changed on disk" bar (use the disk's version, or keep mine).
 * - **Changes from outside arrive as events** (`diskChanged`) and are handled the same way, without
 *   waiting for the next save to find out.
 */

import type { NoteFile } from "@rye/shared";
import { createNote, fetchNote, NotesApiError, saveNote } from "../../utils/notesApi";

export const SAVE_DELAY_MS = 800;
const RETRY_MS = 5_000;

export type SaveState =
  /** What is in the editor is what is on disk. */
  | "saved"
  /** Changed, and waiting for typing to pause. */
  | "edited"
  | "saving"
  /** The last save didn't go through (the server is away); it is tried again. */
  | "failed"
  /** The note changed on disk while it had unsaved changes here; saving waits for a choice. */
  | "conflict"
  /** The file is gone from disk (deleted or moved outside Rye). */
  | "gone";

export interface SessionEditor {
  getDoc(): string;
  /** Replace the text with a version from disk, not as an edit. False when the editor has to be remounted for it. */
  setDoc(text: string): boolean;
}

export interface NoteSessionHooks {
  editor: () => SessionEditor | null;
  onState: (state: SaveState) => void;
  /** The file on disk is now this (after a save, or a version taken from disk): title and outline may differ. */
  onFile: (file: NoteFile, reopened: boolean) => void;
}

export class NoteSession {
  readonly path: string;
  state: SaveState = "saved";
  /** While `state` is "conflict": what is on disk. */
  conflict: { content: string; hash: string } | null = null;
  private baseHash: string;
  private baseContent: string;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private saving: Promise<void> | null = null;
  private dirty = false;
  private closed = false;

  constructor(file: NoteFile, private readonly hooks: NoteSessionHooks) {
    this.path = file.path;
    this.baseHash = file.hash;
    this.baseContent = file.content;
  }

  private set(state: SaveState) {
    if (this.state === state) return;
    this.state = state;
    if (!this.closed) this.hooks.onState(state);
  }

  private doc(): string {
    return this.hooks.editor()?.getDoc() ?? this.baseContent;
  }

  /** The editor's text changed. */
  changed() {
    this.dirty = true;
    if (this.state === "conflict" || this.state === "gone") return;
    this.set("edited");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.save(), SAVE_DELAY_MS);
  }

  /** Save now if there is anything to save (blur, leaving the note). */
  flush(keepalive = false): Promise<void> {
    clearTimeout(this.timer);
    if (!this.dirty || this.state === "conflict" || this.state === "gone") return this.saving ?? Promise.resolve();
    return this.save(keepalive);
  }

  /** The note is being left: save what there is, then stop reporting. */
  close() {
    void this.flush(true);
    this.closed = true;
  }

  private save(keepalive = false): Promise<void> {
    // One request at a time; what was typed meanwhile goes in the next.
    if (this.saving) return this.saving.then(() => (this.dirty && this.state !== "conflict" && this.state !== "gone" ? this.save(keepalive) : undefined));
    const content = this.doc();
    if (content === this.baseContent) {
      this.dirty = false;
      this.set("saved");
      return Promise.resolve();
    }
    this.dirty = false;
    this.set("saving");
    this.saving = saveNote(this.path, content, this.baseHash, keepalive)
      .then((file) => {
        this.baseHash = file.hash;
        this.baseContent = content;
        if (!this.closed) this.hooks.onFile(file, false);
        if (this.dirty) this.set("edited");
        else this.set("saved");
      })
      .catch((err: unknown) => {
        this.dirty = true;
        if (err instanceof NotesApiError && err.conflict) {
          this.onDisk(err.conflict.content, err.conflict.hash);
        } else if (err instanceof NotesApiError && err.status === 404) {
          this.set("gone");
        } else {
          this.set("failed");
          clearTimeout(this.timer);
          if (!this.closed) this.timer = setTimeout(() => void this.save(), RETRY_MS);
        }
      })
      .finally(() => {
        this.saving = null;
      });
    return this.saving;
  }

  /** What is on disk differs from this session's base: take it, or stop and ask. */
  private onDisk(content: string, hash: string, file?: NoteFile) {
    const mine = this.doc();
    if (mine === content) {
      // The same text got there another way (this tab's own save, or the same edit elsewhere).
      this.baseHash = hash;
      this.baseContent = content;
      this.dirty = false;
      this.conflict = null;
      this.set("saved");
      return;
    }
    if (mine === this.baseContent) {
      // Nothing unsaved here: the disk's version simply becomes the note.
      this.baseHash = hash;
      this.baseContent = content;
      this.dirty = false;
      this.conflict = null;
      const taken = this.hooks.editor()?.setDoc(content) ?? false;
      this.set("saved");
      if (!this.closed) {
        if (file) this.hooks.onFile(file, !taken);
        else void fetchNote(this.path).then((fresh) => !this.closed && fresh.hash === this.baseHash && this.hooks.onFile(fresh, !taken)).catch(() => {});
      }
      return;
    }
    clearTimeout(this.timer);
    this.conflict = { content, hash };
    this.state = "saved"; // so the next line always reports, even from "conflict" with a newer version
    this.set("conflict");
  }

  /** The server says the file changed (an event, or the page coming back into view). */
  async diskChanged(hash?: string): Promise<void> {
    if (this.closed || hash === this.baseHash) return;
    // A save of ours may be what the event is about; let it land first.
    if (this.saving) await this.saving;
    if (this.closed || hash === this.baseHash || (this.conflict && hash === this.conflict.hash)) return;
    try {
      const file = await fetchNote(this.path);
      if (this.closed || file.hash === this.baseHash) return;
      this.onDisk(file.content, file.hash, file);
    } catch (err) {
      if (err instanceof NotesApiError && err.status === 404) this.diskRemoved();
    }
  }

  /** The file is no longer on disk. */
  diskRemoved() {
    clearTimeout(this.timer);
    this.conflict = null;
    this.set("gone");
  }

  /** Gone: write the note back where it was, with what is in the editor. */
  async restore(): Promise<void> {
    if (this.state !== "gone") return;
    const content = this.doc();
    const file = await createNote(this.path, content);
    this.baseHash = file.hash;
    this.baseContent = content;
    this.dirty = false;
    this.set("saved");
    if (!this.closed) this.hooks.onFile(file, false);
  }

  /** Conflict: drop what is here and take the disk's version. */
  useDisk() {
    const conflict = this.conflict;
    if (!conflict) return;
    this.conflict = null;
    this.baseHash = conflict.hash;
    this.baseContent = conflict.content;
    this.dirty = false;
    const taken = this.hooks.editor()?.setDoc(conflict.content) ?? false;
    this.set("saved");
    void fetchNote(this.path).then((fresh) => !this.closed && this.hooks.onFile(fresh, !taken)).catch(() => {});
  }

  /** Conflict: write what is here over the disk's version (which is now the base it knowingly replaces). */
  keepMine(): Promise<void> {
    const conflict = this.conflict;
    if (!conflict) return Promise.resolve();
    this.conflict = null;
    this.baseHash = conflict.hash;
    this.baseContent = conflict.content;
    this.dirty = true;
    this.state = "edited";
    return this.save();
  }
}
