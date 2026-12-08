/**
 * The web app's side of `/notes/` (packages/agent-core/src/notes/routes.ts). Types come from
 * `@rye/shared`. Every write sends JSON, which is also what lets the server tell the app from
 * another site.
 */

import type { NoteConflict, NoteFile, NoteHeading, NoteLinks, NoteSearchHit, NotesEvent, NotesTree } from "@rye/shared";

export class NotesApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
    /** A 409 from a save: the note as it is on disk now. */
    public readonly conflict?: NoteConflict,
  ) {
    super(message);
    this.name = "NotesApiError";
  }
}

const JSON_HEADERS = { "Content-Type": "application/json" };
const query = (path: string) => `path=${encodeURIComponent(path)}`;

async function answer<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as (T & { error?: string; code?: string }) | null;
  if (!res.ok) {
    const code = body?.code ?? "failed";
    throw new NotesApiError(body?.error ?? `The server answered ${res.status}.`, res.status, code, code === "conflict" ? (body as unknown as NoteConflict) : undefined);
  }
  if (body === null) throw new NotesApiError("The server's answer couldn't be read.", res.status, "failed");
  return body;
}

export const fetchNotesTree = (signal?: AbortSignal) => fetch("/notes/tree", { signal }).then((res) => answer<NotesTree>(res));
export const fetchNote = (path: string, signal?: AbortSignal) => fetch(`/notes/file?${query(path)}`, { signal }).then((res) => answer<NoteFile>(res));
export const fetchNoteLinks = (path: string, signal?: AbortSignal) => fetch(`/notes/links?${query(path)}`, { signal }).then((res) => answer<NoteLinks>(res));
export const fetchNoteOutline = (path: string) => fetch(`/notes/outline?${query(path)}`).then((res) => answer<{ outline: NoteHeading[] }>(res)).then((body) => body.outline);
export const searchNotes = (q: string, signal?: AbortSignal) =>
  fetch(`/notes/search?q=${encodeURIComponent(q)}&limit=12`, { signal }).then((res) => answer<{ hits: NoteSearchHit[] }>(res)).then((body) => body.hits);

/** `keepalive`: the save still goes out when the page is being left. */
export const saveNote = (path: string, content: string, baseHash: string, keepalive = false) =>
  fetch("/notes/file", { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ path, content, baseHash }), keepalive }).then((res) => answer<NoteFile>(res));
export const createNote = (path: string, content = "") =>
  fetch("/notes/file", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ path, content }) }).then((res) => answer<NoteFile>(res));
export const moveNote = (from: string, to: string) =>
  fetch("/notes/move", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ from, to }) }).then((res) => answer<{ from: string; to: string }>(res));
export const createNoteFolder = (path: string) =>
  fetch("/notes/folder", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ path }) }).then((res) => answer<{ path: string }>(res));
export const trashNote = (path: string) =>
  fetch(`/notes/file?${query(path)}`, { method: "DELETE", headers: JSON_HEADERS }).then((res) => answer<{ path: string; trashed: string }>(res));

export const attachmentUrl = (path: string) => `/notes/attachment?${query(path)}`;

/** Changes to the vault as the server notices them. The browser reconnects by itself. Returns the unsubscribe. */
export function subscribeNotesEvents(onEvent: (event: NotesEvent) => void, onReconnect?: () => void): () => void {
  if (typeof EventSource === "undefined") return () => {};
  const source = new EventSource("/notes/events");
  let opened = false;
  source.onopen = () => {
    // Anything that happened while the stream was down wasn't announced: the page reads again.
    if (opened) onReconnect?.();
    opened = true;
  };
  source.onmessage = (message) => {
    try {
      onEvent(JSON.parse(message.data as string) as NotesEvent);
    } catch {
      // Not an event this page knows.
    }
  };
  return () => source.close();
}
