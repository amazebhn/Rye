import { CARD_SIZES, LAYOUT_GRID, imageCardSize, type BoardLinkTarget } from "@rye/shared";

/**
 * What can be dropped or pasted onto a board (2026-12-14; the user: "dropping image/files maybe link cards onto
 * board"): files from the computer (image and file cards, uploaded as chat attachments first), an address (a link
 * card), or a chat, note or task dragged out of Rye itself (a link card to it). Pure, so the tests read it.
 */

/** The type Rye's own rows carry when dragged (sidebar chats and notes, Tasks rows): JSON `{type, ref, label}`. */
export const BOARD_REF_MIME = "application/x-rye-ref";

/** What a dragged Rye row says about itself. */
export interface DraggedRef {
  type: "chat" | "note" | "task";
  ref: string;
  label?: string;
}

/** The DataTransfer's parts this reads (a real one, or a test's stand-in). */
export interface DropData<F> {
  types: readonly string[];
  getData: (type: string) => string;
  files?: ArrayLike<F> | null;
}

export type DropItem<F> =
  | { kind: "files"; files: F[] }
  | { kind: "url"; target: BoardLinkTarget }
  | { kind: "ref"; target: BoardLinkTarget };

/** Files larger than this are refused before any upload (the attachments store's largest limit, a PDF's). */
export const DROP_MAX_BYTES = 25 * 1024 * 1024;

/** The payload a dragged row sets under `BOARD_REF_MIME`. */
export function dragRefPayload(ref: DraggedRef): string {
  return JSON.stringify({ type: ref.type, ref: ref.ref, ...(ref.label ? { label: ref.label.slice(0, 200) } : {}) });
}

/** A task's payload (Tasks rows and cards): its id as the ref, "T-12 Title" as the label. */
export function taskDragPayload(task: { id: number; number: number; title: string }): string {
  return dragRefPayload({ type: "task", ref: String(task.id), label: `T-${task.number} ${task.title}` });
}

/**
 * Spring-loading (2026-12-14; the user: drag a task, chat or note over a board's sidebar row and it opens): how long
 * the drag rests on the row before the board opens, and whether what is dragged could be dropped on a board at all.
 */
export const SPRING_LOAD_MS = 800;
export const springLoads = (types: readonly string[]): boolean => types.includes(BOARD_REF_MIME) || types.includes("Files") || types.includes("text/uri-list");

/** A dragged row's payload, or null when it isn't one. */
export function readDraggedRef(text: string): DraggedRef | null {
  try {
    const raw = JSON.parse(text) as Partial<DraggedRef>;
    if (raw.type !== "chat" && raw.type !== "note" && raw.type !== "task") return null;
    if (typeof raw.ref !== "string" || !raw.ref.trim() || raw.ref.length > 500) return null;
    if (raw.type === "task" && !/^\d+$/.test(raw.ref)) return null;
    const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim().slice(0, 200) : undefined;
    return { type: raw.type, ref: raw.ref.trim(), ...(label ? { label } : {}) };
  } catch {
    return null;
  }
}

/** One http(s) address, the whole of `text` (spaces round it allowed), else null. */
export function singleUrl(text: string): string | null {
  const t = text.trim();
  if (!t || /\s/.test(t) || t.length > 2000) return null;
  try {
    const u = new URL(t);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/** The first address of a `text/uri-list` (lines starting with "#" are comments). */
export function uriListUrl(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    return singleUrl(t);
  }
  return null;
}

/** A link card's target for an address, named by its host and path ("example.com/docs/a"), never fetched. */
export function urlTarget(url: string): BoardLinkTarget {
  let label = url;
  try {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname).replace(/\/+$/, "");
    label = `${u.host.replace(/^www\./, "")}${path}`;
  } catch {
    // Kept whole.
  }
  return { type: "url", ref: url, label: label.length > 120 ? `${label.slice(0, 119)}…` : label };
}

/** True while a drag carries something the board takes (checked on dragover, when only the types can be read). */
export function canDrop(types: readonly string[]): boolean {
  return types.includes("Files") || types.includes(BOARD_REF_MIME) || types.includes("text/uri-list") || types.includes("text/plain");
}

/**
 * What a drop (or a paste) holds, Rye's own rows first, then files, then an address; null when it is something else
 * (plain text that isn't one address: a paste makes a note of that, a drop does nothing).
 */
export function readDrop<F>(data: DropData<F>): DropItem<F> | null {
  if (data.types.includes(BOARD_REF_MIME)) {
    const ref = readDraggedRef(data.getData(BOARD_REF_MIME));
    if (ref) return { kind: "ref", target: { type: ref.type, ref: ref.ref, ...(ref.label ? { label: ref.label } : {}) } };
  }
  const files = data.files ? Array.from(data.files) : [];
  if (files.length) return { kind: "files", files };
  const url = (data.types.includes("text/uri-list") ? uriListUrl(data.getData("text/uri-list")) : null) ?? (data.types.includes("text/plain") ? singleUrl(data.getData("text/plain")) : null);
  if (url) return { kind: "url", target: urlTarget(url) };
  return null;
}

/** A dropped file's card before it is uploaded: an image or a file, by its type and name (the server checks the bytes). */
export function dropKind(file: { name: string; type: string }): "image" | "file" {
  return /^image\/(png|jpe?g|gif|webp)$/i.test(file.type) || /\.(png|jpe?g|gif|webp)$/i.test(file.name) ? "image" : "file";
}

/** Why a dropped file won't be uploaded, or null: an empty file, or one over `DROP_MAX_BYTES`. */
export function dropRefusal(file: { name: string; size: number }): string | null {
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > DROP_MAX_BYTES) return `${file.name} is too large (the limit is 25 MB).`;
  return null;
}

/** The frame a dropped item's card will have: an image's from its pixels (when known), a file's or link's by its kind. */
export function droppedSize(kind: "image" | "file" | "link", px?: { width: number; height: number } | null): { w: number; h: number } {
  if (kind === "image") return imageCardSize(px?.width, px?.height);
  return { ...CARD_SIZES[kind] };
}

const snap = (v: number) => Math.round(v / LAYOUT_GRID) * LAYOUT_GRID;
/** Up to the grid, so the gap after a card is never less than a grid step. */
const snapUp = (v: number) => Math.ceil(v / LAYOUT_GRID) * LAYOUT_GRID;

/**
 * Where several things dropped at once go: the first's top left at the drop point, the rest beside it in rows (as
 * many columns as rows, near enough), a grid step apart, each on the board's grid. They are pinned there, and the
 * cards around them settle out of their way.
 */
export function dropLayout(at: { x: number; y: number }, sizes: ReadonlyArray<{ w: number; h: number }>): Array<{ x: number; y: number }> {
  const cols = Math.max(1, Math.ceil(Math.sqrt(sizes.length)));
  const out: Array<{ x: number; y: number }> = [];
  let y = snap(at.y);
  for (let row = 0; row * cols < sizes.length; row++) {
    const items = sizes.slice(row * cols, row * cols + cols);
    let x = snap(at.x);
    for (const s of items) {
      out.push({ x, y });
      x = snapUp(x + s.w + LAYOUT_GRID);
    }
    y = snapUp(y + Math.max(...items.map((s) => s.h)) + LAYOUT_GRID);
  }
  return out;
}
