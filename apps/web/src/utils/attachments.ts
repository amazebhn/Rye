/**
 * Files attached to chat messages: uploaded to the server as soon as they are
 * picked (POST /chat/attachments/), then sent with the message by id.
 */

export type AttachmentKind = "image" | "pdf" | "text";

/** An uploaded file, as stored on a message. */
export interface AttachmentRef {
  id: string;
  name: string;
  kind: AttachmentKind;
  mime: string;
  size: number;
  pages?: number | null;
}

/** A file in the composer: uploading, ready to send, or refused. */
export interface PendingAttachment {
  key: string;
  name: string;
  size: number;
  status: "uploading" | "ready" | "error";
  ref?: AttachmentRef;
  error?: string;
  /** Local preview of an image while (and after) it uploads. */
  previewUrl?: string;
}

export const MAX_ATTACHMENTS = 10;

/** What the file picker offers: images, PDFs and text files. The server checks the bytes either way. */
export const ATTACHMENT_ACCEPT = [
  "image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "text/*",
  ".md", ".csv", ".tsv", ".json", ".jsonl", ".log", ".yaml", ".yml", ".xml", ".sql", ".txt", ".toml", ".ini", ".conf",
  ".ts", ".tsx", ".js", ".jsx", ".py", ".go", ".rs", ".java", ".rb", ".sh", ".tf", ".html", ".css",
].join(",");

export const attachmentUrl = (id: string) => `/chat/attachments/${encodeURIComponent(id)}`;

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export async function uploadAttachment(file: File): Promise<AttachmentRef> {
  const res = await fetch("/chat/attachments/", {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-Filename": encodeURIComponent(file.name) },
    body: file,
  });
  const json = (await res.json().catch(() => ({}))) as Partial<AttachmentRef> & { error?: string };
  if (!res.ok || !json.id) throw new Error(json.error ?? `Upload failed (HTTP ${res.status})`);
  return { id: json.id, name: json.name ?? file.name, kind: json.kind ?? "text", mime: json.mime ?? "", size: json.size ?? file.size, pages: json.pages ?? null };
}

/** Where a quoted excerpt came from. `label` is what the chip shows ("fingerprint.js", "Rye's reply"). */
export interface QuoteSource {
  kind: "diff" | "message" | "document" | "other";
  label: string;
  path?: string;
  lines?: { start: number; end: number };
  side?: "old" | "new";
}

/** An excerpt the user selected somewhere and added to the chat (`SelectionActions`, `addContextToChat`). */
export interface QuoteContextRef {
  type: "quote";
  text: string;
  source: QuoteSource;
}

/** A task from the Tasks page: `id` is what the server is sent, `number` and `title` are what the chip shows ("T-12 Call the bank"). */
export interface TaskContextRef {
  type: "task";
  id: number;
  number: number;
  title: string;
}

/**
 * A value the user asked about from a bite's card ("Ask about this", components/chat/BiteMark.tsx): the server is sent
 * the bite's id and the value, and tells the model what the bite is; no lookup goes with it. `name` is the chip's.
 */
export interface BiteContextRef {
  type: "bite";
  bite: number;
  name: string;
  value: string;
}

/**
 * What the user points a message at: an SOP or tool (the + menu's "Use an SOP" / "Use a tool"),
 * a task (typing "#" or "T-" in the composer, or the + menu's "Use a task"), a quote (text selected in
 * a reply, a diff or a document; see utils/contextRefs.ts), or a bite's value (its card's "Ask about this").
 */
/**
 * A card on a board, selected on the board's page into its chat's composer (docs/design/board.md): the server is sent
 * the board and the card's number, puts the card's text in the turn's context, and lets the board's agent change or
 * remove that card even when the user made it. `title` is the chip's.
 */
export interface BoardCardContextRef {
  type: "board_card";
  board: string;
  card: number;
  title: string;
}

export type ContextRef =
  | { type: "sop"; id: number; title: string }
  | { type: "tool"; name: string; group?: string }
  | TaskContextRef
  | QuoteContextRef
  | BiteContextRef
  | BoardCardContextRef;

/** The reference for a task, as its chip and the server need it. */
export const taskRef = (task: { id: number; number: number; title: string }): TaskContextRef => ({ type: "task", id: task.id, number: task.number, title: task.title });

/** Characters of a quote kept (the server cuts at the same length). */
export const QUOTE_CHARS = 4_000;

/** The quote's text cut to `QUOTE_CHARS`, saying how much was left out. */
export function capQuoteText(text: string): string {
  if (text.length <= QUOTE_CHARS) return text;
  return `${text.slice(0, QUOTE_CHARS)}\n...(cut: ${text.length - QUOTE_CHARS} more characters)`;
}

/** A short stable hash, so two quotes of different text never share a key. */
function hashText(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

export const refKey = (ref: ContextRef): string => {
  if (ref.type === "sop") return `sop:${ref.id}`;
  if (ref.type === "tool") return `tool:${ref.name}`;
  if (ref.type === "task") return `task:${ref.id}`;
  if (ref.type === "bite") return `bite:${ref.bite}:${ref.value}`;
  if (ref.type === "board_card") return `board_card:${ref.board}:${ref.card}`;
  const { source } = ref;
  const where = [source.kind, source.path ?? source.label, source.side ?? "", source.lines ? `${source.lines.start}-${source.lines.end}` : ""].join(":");
  return `quote:${where}:${hashText(ref.text)}`;
};

/** What the server needs: no titles. A quote goes whole (its text is the point). */
export const refForServer = (ref: ContextRef) => {
  if (ref.type === "sop") return { type: "sop", id: ref.id };
  if (ref.type === "tool") return { type: "tool", name: ref.name };
  if (ref.type === "task") return { type: "task", id: ref.id };
  if (ref.type === "bite") return { type: "bite", bite: ref.bite, value: ref.value };
  if (ref.type === "board_card") return { type: "board_card", board: ref.board, card: ref.card };
  return { type: "quote", text: capQuoteText(ref.text), source: ref.source };
};

/** "L12–18" / "L12": the lines a quote covers, for its chip. */
export function quoteLines(source: QuoteSource): string | null {
  if (!source.lines) return null;
  const { start, end } = source.lines;
  return start === end ? `L${start}` : `L${start}–${end}`;
}

/** The chip's name for a quote: "fingerprint.js · L12–18", or the label and the text's first words. */
export function quoteTitle(ref: QuoteContextRef): string {
  const lines = quoteLines(ref.source);
  if (lines) return `${ref.source.label} · ${lines}`;
  return ref.source.label;
}

/** The first words of a quote, one line, for its chip. */
export function quoteSnippet(text: string, max = 48): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** The name of any ref, for a queued message's summary or a label. */
export const refLabel = (ref: ContextRef): string =>
  ref.type === "sop"
    ? ref.title
    : ref.type === "tool"
      ? ref.name
      : ref.type === "task"
        ? `T-${ref.number} ${ref.title}`
        : ref.type === "bite"
          ? `${ref.value} (${ref.name})`
          : ref.type === "board_card"
            ? `c${ref.card} ${ref.title}`
            : quoteTitle(ref);

/** The refs of composer attachments that finished uploading. */
export const readyRefs = (items: PendingAttachment[]): AttachmentRef[] =>
  items.flatMap((a) => (a.status === "ready" && a.ref ? [a.ref] : []));

/** What a file stacks with in the chips: images, PDFs, or other files. */
export type FileGroup = "image" | "pdf" | "file";
/** What anything on a message stacks with: a kind of file, or a kind of reference. */
export type StackGroup = FileGroup | ContextRef["type"];

/**
 * This many items of one kind are one stacked pill ("2 images", "3 SOPs") instead of a pill each. Two, so the row
 * above the composer stays short however much is added (the user asked: "ideally never gets too crowded").
 */
export const STACK_AT = 2;

/** Items in order, with each group that has `STACK_AT` or more gathered into one stack where its first item was. */
export function stackUnits<T extends { group: StackGroup }>(items: T[]): Array<T | T[]> {
  const byGroup = new Map<StackGroup, T[]>();
  for (const f of items) byGroup.set(f.group, [...(byGroup.get(f.group) ?? []), f]);
  const units: Array<T | T[]> = [];
  for (const f of items) {
    const group = byGroup.get(f.group)!;
    if (group.length < STACK_AT) units.push(f);
    else if (group[0] === f) units.push(group);
  }
  return units;
}

const STACK_NAMES: Record<StackGroup, [string, string]> = {
  image: ["image", "images"],
  pdf: ["PDF", "PDFs"],
  file: ["file", "files"],
  sop: ["SOP", "SOPs"],
  tool: ["tool", "tools"],
  task: ["task", "tasks"],
  quote: ["quote", "quotes"],
  bite: ["value", "values"],
  board_card: ["card", "cards"],
};
export const stackLabel = (group: StackGroup, n: number) => `${n} ${STACK_NAMES[group][n === 1 ? 0 : 1]}`;

/** A stack's fanned cards: their size, and a hand of cards spread as wide as `room` allows and no wider. */
export const FAN_CARD = 116;
const FAN_PAD = 14;
export function fanLayout(n: number, room: number): { width: number; height: number; cards: Array<{ x: number; y: number; r: number }> } {
  const mid = (n - 1) / 2;
  // The outer cards lean at most 10°, and the sides leave room for their top corners, which lean out past them.
  const turn = mid > 0 ? Math.min(6, 10 / mid) : 0;
  const side = FAN_PAD + Math.ceil(FAN_CARD * Math.sin((mid * turn * Math.PI) / 180));
  const step = n > 1 ? Math.max(0, Math.min(FAN_CARD * 0.72, (room - FAN_CARD - side * 2) / (n - 1))) : 0;
  const cards = Array.from({ length: n }, (_, i) => {
    const off = mid > 0 ? (i - mid) / mid : 0;
    return { x: side + i * step, y: FAN_PAD + 6 + off * off * 10, r: (i - mid) * turn };
  });
  return { width: FAN_CARD + step * (n - 1) + side * 2, height: FAN_CARD + FAN_PAD * 2 + 22, cards };
}

/** Files already sent, as composer items (ready, keyed by their id), so an edit can keep or remove them. */
export const sentAsPending = (items: AttachmentRef[]): PendingAttachment[] =>
  items.map((ref) => ({ key: ref.id, name: ref.name, size: ref.size, status: "ready", ref }));

/**
 * Adds files to a composer's list and uploads each: as many as there is room for (`room`), shown at once as
 * uploading (an image with a local preview), then ready or refused. `update` changes that composer's list.
 */
export function addAndUpload(files: File[], room: number, update: (fn: (items: PendingAttachment[]) => PendingAttachment[]) => void): void {
  const picked = files.slice(0, Math.max(0, room)).map((file) => ({
    file,
    pending: {
      key: crypto.randomUUID(),
      name: file.name,
      size: file.size,
      status: "uploading" as const,
      ...(file.type.startsWith("image/") ? { previewUrl: URL.createObjectURL(file) } : {}),
    },
  }));
  if (picked.length === 0) return;
  update((items) => [...items, ...picked.map((p) => p.pending)]);
  for (const { file, pending } of picked) {
    uploadAttachment(file)
      .then((ref) => update((items) => items.map((a) => (a.key === pending.key ? { ...a, status: "ready", ref } : a))))
      .catch((err: unknown) =>
        update((items) => items.map((a) => (a.key === pending.key ? { ...a, status: "error", error: err instanceof Error ? err.message : String(err) } : a))),
      );
  }
}
