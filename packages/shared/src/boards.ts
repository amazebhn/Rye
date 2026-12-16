/**
 * Boards (docs/design/board.md): a freeform surface of cards and links that an investigation is built on, with one
 * docked chat (an ordinary chat carrying a server-owned `board_id`). Shared by the server (`packages/agent-core/src/
 * boards/`), which stores and places cards, and the web app, which draws them.
 *
 * **Layout (the user's rule, 2026-12-12).** The agent never gives a position or a size: it says what a card is and
 * what it links to. Rye places a new card next to what it links to (`placeCard`) and then pushes the cards round it
 * apart until nothing overlaps (`settleCards`). A card the user drags or resizes is pinned where they put it: the
 * settle moves the others around it and never moves a pinned card. Both are pure and deterministic: the same cards in
 * the same order always give the same board.
 */

/**
 * `text` (2026-12-14): a text label, bold sized text with no card round it, for a heading or an annotation on the
 * board. Like a note it is just its text (`body`), with no title needed.
 */
export const BOARD_CARD_KINDS = ["note", "result", "chart", "link", "text", "image", "file"] as const;
export type BoardCardKind = (typeof BOARD_CARD_KINDS)[number];

/**
 * Questions and findings are notes (2026-12-14, option B of the board rethink; the user chose "notes with sources").
 * Rows written before keep their `kind` and `status` columns as they were; they are read as a note with a mark
 * (`readCardKind`), so nothing is rewritten and nothing is lost.
 */
export const LEGACY_CARD_KINDS = ["question", "finding"] as const;

/**
 * What a note is marked as, beside its text: one of
 * - `question`: asked and not answered yet ("Question" badge); `answered`: the user or the agent ticked it.
 * - `claim`: a note that states something and should cite where it comes from: it shows "No source yet" while it
 *   cites nothing (`needsSource`). Findings carried over, the agent's notes (unless it says `claim: false`) and notes
 *   the user marks "Needs a source" are claims.
 * - `ruled-out`: shown struck through and faded (it replaces the old "refuted").
 * - "": a plain note.
 */
export const BOARD_NOTE_MARKS = ["", "question", "answered", "claim", "ruled-out"] as const;
export type BoardNoteMark = (typeof BOARD_NOTE_MARKS)[number];

export const isNoteMark = (v: unknown): v is BoardNoteMark => typeof v === "string" && (BOARD_NOTE_MARKS as readonly string[]).includes(v);

/**
 * A card row's kind and mark as the app reads them: a legacy question is a note marked question (answered when it was),
 * a legacy finding a note marked claim (ruled out when it was refuted); a `mark` stored since wins. Any unknown kind
 * reads as a note.
 */
export function readCardKind(kind: string, status: string, mark: string | null | undefined): { kind: BoardCardKind; mark: BoardNoteMark } {
  const stored = isNoteMark(mark) ? mark : null;
  if (kind === "question") return { kind: "note", mark: stored ?? (status === "answered" ? "answered" : "question") };
  if (kind === "finding") return { kind: "note", mark: stored ?? (status === "refuted" ? "ruled-out" : "claim") };
  const known = (BOARD_CARD_KINDS as readonly string[]).includes(kind) ? (kind as BoardCardKind) : "note";
  return { kind: known, mark: known === "note" ? (stored ?? "") : "" };
}

export const isQuestionMark = (mark: string): boolean => mark === "question" || mark === "answered";

/**
 * `image` and `file` (2026-12-14; the user: "dropping image/files maybe link cards onto board"): a file dropped or
 * pasted onto the board, uploaded to the chat attachments store (`att_…`) and kept as long as any card or history
 * row names it (the attachments' prune asks the boards which ids they hold). Only the user makes them.
 */
export const isAttachmentKind = (kind: string): kind is "image" | "file" => kind === "image" || kind === "file";

/** Kinds that are just their text: no title needed, edited in place on the board. */
export const isTextOnlyKind = (kind: string): boolean => kind === "note" || kind === "text";

/**
 * `source`: a note (from) cites a card (to); drawn as an arrow from the source into the note. `arrow`: a plain arrow,
 * with an optional label anyone can type (an arrow between a note and a question makes the note one of its answers).
 * `from`: a chart (from) draws a result (to); never drawn as an arrow (the chart says "from c4").
 */
export const BOARD_LINK_KINDS = ["source", "arrow", "from"] as const;
export type BoardLinkKind = (typeof BOARD_LINK_KINDS)[number];

/** Link kinds stored before the rethink, read as today's: evidence → source, answers and relates → arrow. */
export const LEGACY_LINK_KINDS = ["evidence", "answers", "relates"] as const;

/** A stored or given link kind as today's (legacy names included); null for anything else. */
export function readLinkKind(kind: unknown): BoardLinkKind | null {
  if (kind === "source" || kind === "evidence") return "source";
  if (kind === "arrow" || kind === "answers" || kind === "relates") return "arrow";
  if (kind === "from" || kind === "draws") return "from";
  return null;
}

/** Characters an arrow's label may have. */
export const BOARD_LINK_LABEL_CHARS = 40;

/** What a link card points at. */
export const BOARD_LINK_TARGETS = ["chat", "note", "task", "url", "artifact"] as const;
export type BoardLinkTargetType = (typeof BOARD_LINK_TARGETS)[number];

export interface BoardLinkTarget {
  type: BoardLinkTargetType;
  /** A chat id, a note's vault path, a task id, an address, or an artifact id ("art_…"). */
  ref: string;
  /** What to call it (a chat's or note's title at the time it was linked). */
  label?: string;
  /** For an artifact: the chat session it belongs to (served from there). */
  sessionId?: string;
  /** For an address the user added: what the page says about itself, fetched by the server (never by the page). */
  preview?: BoardLinkPreview;
}

/**
 * A web page's own description (its Open Graph tags, else its `<title>`), read by the server when the user adds a
 * link to it (boards/link-preview.ts). Never set by a client or the agent: `cleanLinkTarget` drops it.
 */
export interface BoardLinkPreview {
  /** The host the page was finally read from (after redirects). */
  host: string;
  title?: string;
  description?: string;
  site?: string;
  /** Its og:image, or else its icon, downloaded into the attachments store ("att_…"), so the page never loads it. */
  image?: string;
  /** "icon" when the picture is the site's icon (drawn small), not a preview image. */
  imageKind?: "image" | "icon";
  fetchedAt: number;
}

/** Where a pinned or copied result came from: the tool call that made it, as far as it is known. */
export interface BoardResultOrigin {
  tool?: string;
  connection?: string;
  database?: string;
  sql?: string;
  /** The call's arguments (values as the user sees them), for a tool that isn't SQL. */
  args?: Record<string, unknown>;
}

/** A result card's copy: kept as long as the board, whatever happens to the stored result it came from. */
export interface BoardResultData {
  label: string;
  columns: string[];
  rows: Record<string, unknown>[];
  /** Rows the original had; `rows` holds at most `BOARD_RESULT_ROWS` of them. */
  totalRows: number;
  /** When the data was read (the stored result's time, or the pin's). */
  takenAt: number;
  origin?: BoardResultOrigin;
  /** The stored result it was copied from ("res_…"), which may since have expired. */
  resultId?: string;
}

/** An image or file card's file: an attachment in the chat attachments store, served at /chat/attachments/<id>. */
export interface BoardAttachment {
  /** "att_…" (chat/attachments.ts). */
  id: string;
  name: string;
  mime: string;
  /** What the attachments store read it as (by its bytes). */
  kind: "image" | "pdf" | "text";
  size: number;
  /** An image's size in pixels, when the browser knew it: the card takes its shape. */
  width?: number;
  height?: number;
  /** A PDF's pages. */
  pages?: number;
  /** A PDF's or text file's first lines, shown on its card. */
  preview?: string;
}

export interface BoardCardData {
  result?: BoardResultData;
  /** A ```chart spec (the reply renderer's format, apps/web utils/chartSpec.ts), kept as JSON text. */
  chart?: string;
  link?: BoardLinkTarget;
  /** An image or file card's file. */
  attachment?: BoardAttachment;
}

/** Characters of a PDF's or text file's text kept on its card as a preview. */
export const BOARD_FILE_PREVIEW_CHARS = 400;

/** Who made a card and from where (shown at its foot; size B adds more). */
export interface BoardCardSource {
  /** "pin": the user pinned it from a chat; "agent": the board's agent wrote it; "user": made on the board. */
  via: "pin" | "agent" | "user";
  chatId?: string;
  chatTitle?: string;
  messageIndex?: number;
}

/**
 * A note's colour (2026-12-13), drawn as Wren's note tones since 2026-12-14 (the web app's names: Yellow, Rose, Teal,
 * Green, Plain; the stored values are unchanged). "" is the default, yellow. Only notes have one.
 */
export const BOARD_NOTE_COLORS = ["yellow", "pink", "blue", "green", "plain"] as const;
export type BoardNoteColor = (typeof BOARD_NOTE_COLORS)[number];

export interface BoardCard {
  id: number;
  /** Issued in order per board and never reused: "c7" is what the agent and the user see. */
  number: number;
  kind: BoardCardKind;
  /** May be "" for a note, which is just its text: name it with `cardLabel`. Every other kind has one. */
  title: string;
  /** Markdown. */
  body: string;
  /** What a note is marked as (`BOARD_NOTE_MARKS`); "" for other kinds. */
  mark: BoardNoteMark;
  /**
   * The raw legacy status column (question: open | answered; finding: supported | unsupported | refuted), kept as
   * written and never shown: `mark` says what it meant. "" for cards made since.
   */
  status: string;
  data: BoardCardData;
  source: BoardCardSource;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Placed by the user (a drag or a resize): never moved by the settle. */
  pinned: boolean;
  /** A note's colour (`BOARD_NOTE_COLORS`); "" is yellow, and other kinds have none. */
  color: string;
  /**
   * The stack the card is piled in ("" for none; the user's arrangement, like its place): cards sharing one sit on
   * one spot, drawn as a pile with the highest `stackOrder` on top: the stack's cover (`boardStacks` lists a stack cover
   * first, so the stored numbers of stacks made before reordering never needed rewriting).
   */
  stack: string;
  stackOrder: number;
  /** The stack's name, the same on each of its cards ("" for the default: `stackTitle`). "" when not in a stack. */
  stackName: string;
  /** Bumped by every change to the card's content (not its place). */
  rev: number;
  /** "user", "rye" or an agent's id. */
  createdBy: string;
  updatedBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface BoardLink {
  id: number;
  from: number;
  to: number;
  kind: BoardLinkKind;
  /** A short label typed on the arrow ("because", "rules out"); "" for none. */
  label: string;
  createdBy: string;
}

/**
 * One end of a drawn arrow (2026-12-14; the user: "Arrows can be arbitrarily drawn not just the snap"): on a card
 * (`card`, its id; drawn from where the card is now, so it follows the card) or a free point on the board (`card`
 * null, at `x`, `y`).
 */
export interface BoardArrowEnd {
  card: number | null;
  x: number;
  y: number;
}

/**
 * An arrow the user drew with at least one free end: their drawing, never content for the agent (not in the outline,
 * not in `revision`). It is a row of the same table as a link, so dragging an end onto a card makes it a link (and
 * off one makes a link an arrow) by changing one row. An arrow joining two cards is always a `BoardLink`.
 */
export interface BoardArrow {
  id: number;
  from: BoardArrowEnd;
  to: BoardArrowEnd;
  /** The kind it had as a link, kept for when both ends are on cards again; drawn plain while an end is free. */
  kind: BoardLinkKind;
  /** Its label, drawn on it ("" for none). */
  label: string;
  createdBy: string;
}

export interface BoardSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Bumped by every change the agent would be told about (cards and links; never a move). */
  revision: number;
  cardCount: number;
  /** The board's chat (one in size A); null when it was deleted and no new one was started. */
  chatId: string | null;
  /** The chat folder the board is filed in (absent: unfiled). Server-owned: set only by `PATCH /boards/:id {folder_id}`. */
  folderId?: string;
}

export interface BoardDetail extends BoardSummary {
  cards: BoardCard[];
  /** Links between two cards: what the agent reads. */
  links: BoardLink[];
  /** The user's arrows with a free end (never the agent's to read). Absent from a server before them: none. */
  arrows?: BoardArrow[];
  /** Bumped by every change at all, moves included: what the page compares to know it is current. */
  version: number;
}

/** One entry of a board's history: one user action or one agent tool call, undone whole. */
export interface BoardHistoryEntry {
  group: string;
  actor: string;
  chatId: string | null;
  at: number;
  summary: string;
  undone: boolean;
}

export const BOARD_TITLE_CHARS = 120;
export const BOARD_CARD_TITLE_CHARS = 200;
export const BOARD_CARD_BODY_CHARS = 20_000;
/** A result card keeps at most this many rows of what it copied. */
export const BOARD_RESULT_ROWS = 500;
/** And at most this much JSON (the artifact store's cap, so a pin is never bigger than a saved file). */
export const BOARD_RESULT_BYTES = 2_000_000;

export const cardRef = (n: number): string => `c${n}`;

/**
 * What to call a card where a line is needed (the outline, history, a composer chip, a menu): its title, else, for a
 * note (which needs none), the first line of its text without Markdown marks, cut at a word to `max` characters;
 * "Empty note" when it has neither. Cut between words where it can (only a first word longer than a third of `max`
 * is cut inside), so a value written without spaces (an email, a number) is left whole or left out.
 */
export function cardLabel(card: Pick<BoardCard, "title" | "body">, max = 60): string {
  const title = card.title.replace(/\s+/g, " ").trim();
  if (title) return cutAtWord(title, max);
  for (const raw of card.body.split("\n")) {
    const line = raw
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/(\*\*|__|~~|==|`)/g, "")
      .replace(/(^|\s)[*_](\S)/g, "$1$2")
      .replace(/(\S)[*_](?=\s|$)/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (line && !/^(```|---|\*\*\*)/.test(raw.trim())) return cutAtWord(line, max);
  }
  return "Empty note";
}

function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, Math.max(1, max - 1));
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 3 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** "c7", "C7", "#c7" or 7 → 7; anything else null. */
export function parseCardRef(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  if (typeof raw !== "string") return null;
  const m = /^#?c?(\d{1,7})$/i.exec(raw.trim());
  return m ? Number(m[1]) : null;
}

// ── Layout ──────────────────────────────────────────────────────────────────

/** Each kind's frame: content clamps inside it, so a card's size is known without measuring. */
export const CARD_SIZES: Readonly<Record<BoardCardKind, { w: number; h: number }>> = {
  // A note: squarer than the others, since it is only its text (a short one written large).
  note: { w: 240, h: 200 },
  link: { w: 260, h: 88 },
  result: { w: 460, h: 300 },
  chart: { w: 460, h: 300 },
  // A text label: a line or two of large bold text.
  text: { w: 320, h: 72 },
  // An image whose size isn't known; one that is takes its shape (`imageCardSize`).
  image: { w: 320, h: 240 },
  // A file: a small page (its first lines, or its icon) beside its name and TYPE; taller, its first lines under them.
  file: { w: 280, h: 140 },
};

/**
 * An address card once its page's preview has come in (it grows from `CARD_SIZES.link` unless the user has resized it):
 * room for the picture over the title, two lines of description and the host; without a picture, the text alone.
 */
export const LINK_PREVIEW_SIZES = { image: { w: 300, h: 280 }, text: { w: 300, h: 140 } } as const;

export const CARD_MIN = { w: 180, h: 72 };
export const CARD_MAX = { w: 1400, h: 1200 };

/**
 * Room kept under an image card's picture for a caption: none since the cards became Wren's (2026-12-14), where a
 * picture card is the picture alone and its name shows over its foot on hover. Kept as a constant for the size rule.
 */
export const IMAGE_CAPTION_H = 0;
/** The largest picture a dropped image starts at on the board (the user can resize it). */
export const IMAGE_MAX = { w: 360, h: 300 };

/**
 * An image card's frame for a picture of `width` × `height` pixels: the picture scaled down (never up) to fit
 * `IMAGE_MAX`, at least `CARD_MIN` wide, with the caption under it. The kind's size when the picture's isn't known.
 */
export function imageCardSize(width?: number, height?: number): { w: number; h: number } {
  if (!width || !height || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return { ...CARD_SIZES.image };
  const scale = Math.min(IMAGE_MAX.w / width, IMAGE_MAX.h / height, 1);
  const w = Math.min(Math.max(Math.round(width * scale), CARD_MIN.w), IMAGE_MAX.w);
  const pictureH = Math.min(Math.max(Math.round(height * scale), CARD_MIN.h - IMAGE_CAPTION_H), IMAGE_MAX.h);
  return { w, h: pictureH + IMAGE_CAPTION_H };
}

/** Space kept between cards (the settle's gutter) and between a card and the one it is placed beside. */
export const LAYOUT_GUTTER = 24;
export const LAYOUT_GAP = 60;
/** New cards' positions are on this grid. */
export const LAYOUT_GRID = 20;

export interface LayoutRect {
  id: number;
  x: number;
  y: number;
  w: number;
  h: number;
  pinned: boolean;
}

/** Where a new card goes relative to one it links to. */
export type AnchorSide = "right" | "left" | "below";
export interface LayoutAnchor {
  id: number;
  side: AnchorSide;
}

/**
 * Which side of an existing card a new card goes on, from the link between them (ranks run left to right, as a
 * Mermaid `flowchart LR`: question → answer → its sources; a chart sits under the result it draws). `answers` is an
 * arrow between a note and a question. `newIsFrom`: the new card is the link's `from` end.
 */
export function anchorSide(kind: BoardLinkKind | "answers", newIsFrom: boolean): AnchorSide {
  if (kind === "source") return newIsFrom ? "left" : "right";
  if (kind === "answers") return newIsFrom ? "right" : "left";
  if (kind === "from") return newIsFrom ? "below" : "right";
  return "right";
}

const snap = (v: number) => Math.round(v / LAYOUT_GRID) * LAYOUT_GRID;

function overlaps(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }, gutter: number): boolean {
  return a.x < b.x + b.w + gutter && b.x < a.x + a.w + gutter && a.y < b.y + b.h + gutter && b.y < a.y + a.h + gutter;
}

/**
 * The next free slot in rows of `cols` slots under the board's top left: where a card with no links goes. An empty
 * board's first card is at (0, 0).
 */
export function freeSlot(rects: readonly LayoutRect[], size: { w: number; h: number }, cols = 4): { x: number; y: number } {
  if (rects.length === 0) return { x: 0, y: 0 };
  const left = Math.min(...rects.map((r) => r.x));
  const top = Math.min(...rects.map((r) => r.y));
  const stepX = size.w + LAYOUT_GAP;
  const stepY = LAYOUT_GRID * 2;
  for (let row = 0; row < 2000; row++) {
    for (let col = 0; col < cols; col++) {
      const at = { x: snap(left + col * stepX), y: snap(top + row * stepY), w: size.w, h: size.h };
      if (!rects.some((r) => overlaps(at, r, LAYOUT_GUTTER))) return { x: at.x, y: at.y };
    }
  }
  return { x: snap(left), y: snap(Math.max(...rects.map((r) => r.y + r.h)) + LAYOUT_GAP) };
}

/**
 * Where a new card of `size` goes: beside the cards it links to (the mean of where each link would put it), else in
 * the next free slot. It may overlap others there: `settleCards` makes room afterwards.
 */
export function placeCard(rects: readonly LayoutRect[], size: { w: number; h: number }, anchors: readonly LayoutAnchor[]): { x: number; y: number } {
  const byId = new Map(rects.map((r) => [r.id, r]));
  const spots = anchors.flatMap((a) => {
    const r = byId.get(a.id);
    if (!r) return [];
    if (a.side === "right") return [{ x: r.x + r.w + LAYOUT_GAP, y: r.y }];
    if (a.side === "left") return [{ x: r.x - size.w - LAYOUT_GAP, y: r.y }];
    return [{ x: r.x, y: r.y + r.h + LAYOUT_GAP }];
  });
  if (spots.length === 0) return freeSlot(rects, size);
  const x = spots.reduce((s, p) => s + p.x, 0) / spots.length;
  const y = spots.reduce((s, p) => s + p.y, 0) / spots.length;
  return { x: snap(x), y: snap(y) };
}

export interface SettleOptions {
  /**
   * Cards that hold their place against other unpinned cards this time (the card just added or resized): the others
   * make room round them. They still give way to a pinned card.
   */
  hold?: ReadonlySet<number>;
  gutter?: number;
  maxIterations?: number;
}

/**
 * Pushes overlapping cards apart until no two overlap (a pinned card overlapping another pinned card is the user's
 * choice and is left alone). Only cards that overlap something move at all, so a settle after one change leaves the
 * rest of the board where it was. Pinned cards never move. Returns the new position of every card that moved.
 *
 * Pairs are resolved along the axis that overlaps least, in id order, a few passes over; anything still overlapping
 * after that goes to the nearest free spot (a spiral search), which always ends with no overlap.
 */
export function settleCards(rects: readonly LayoutRect[], opts: SettleOptions = {}): Map<number, { x: number; y: number }> {
  const gutter = opts.gutter ?? LAYOUT_GUTTER;
  const hold = opts.hold ?? new Set<number>();
  const cards = [...rects].sort((a, b) => a.id - b.id).map((r) => ({ ...r }));
  const start = new Map(cards.map((c) => [c.id, { x: c.x, y: c.y }]));
  const weight = (c: LayoutRect, other: LayoutRect) => {
    if (c.pinned) return 0;
    // A held card makes the other move, unless the other can't (pinned) or is held too.
    if (hold.has(c.id) && !other.pinned && !hold.has(other.id)) return 0;
    return 1;
  };
  const maxIterations = opts.maxIterations ?? 40;
  for (let iter = 0; iter < maxIterations; iter++) {
    let moved = false;
    for (let i = 0; i < cards.length; i++) {
      for (let j = i + 1; j < cards.length; j++) {
        const a = cards[i];
        const b = cards[j];
        if (a.pinned && b.pinned) continue;
        if (!overlaps(a, b, gutter)) continue;
        const ox = Math.min(a.x + a.w, b.x + b.w) + gutter - Math.max(a.x, b.x);
        const oy = Math.min(a.y + a.h, b.y + b.h) + gutter - Math.max(a.y, b.y);
        const wa = weight(a, b);
        const wb = weight(b, a);
        if (wa + wb === 0) continue;
        const acx = a.x + a.w / 2;
        const bcx = b.x + b.w / 2;
        const acy = a.y + a.h / 2;
        const bcy = b.y + b.h / 2;
        if (ox <= oy) {
          // b goes right of a when its middle is right of a's (ties: the later card goes right).
          const dir = bcx >= acx ? 1 : -1;
          const amount = Math.ceil(ox);
          const moveA = Math.round((amount * wa) / (wa + wb));
          a.x -= dir * moveA;
          b.x += dir * (amount - moveA);
        } else {
          const dir = bcy >= acy ? 1 : -1;
          const amount = Math.ceil(oy);
          const moveA = Math.round((amount * wa) / (wa + wb));
          a.y -= dir * moveA;
          b.y += dir * (amount - moveA);
        }
        moved = true;
      }
    }
    if (!moved) break;
  }
  // Whatever still overlaps moves to the nearest free spot, the latest card first giving way.
  for (let i = cards.length - 1; i >= 0; i--) {
    const c = cards[i];
    if (c.pinned) continue;
    const others = cards.filter((o) => o !== c);
    if (!others.some((o) => overlaps(c, o, gutter))) continue;
    const spot = nearestFree(c, others, gutter);
    c.x = spot.x;
    c.y = spot.y;
  }
  const out = new Map<number, { x: number; y: number }>();
  for (const c of cards) {
    const was = start.get(c.id)!;
    if (was.x !== c.x || was.y !== c.y) out.set(c.id, { x: c.x, y: c.y });
  }
  return out;
}

/** The free position nearest `card`'s own, searched on rings of the grid around it. */
function nearestFree(card: LayoutRect, others: readonly LayoutRect[], gutter: number): { x: number; y: number } {
  const step = LAYOUT_GRID;
  for (let ring = 1; ring < 400; ring++) {
    let best: { x: number; y: number; d: number } | null = null;
    for (let dx = -ring; dx <= ring; dx++) {
      for (let dy = -ring; dy <= ring; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        const at = { x: card.x + dx * step, y: card.y + dy * step, w: card.w, h: card.h };
        if (others.some((o) => overlaps(at, o, gutter))) continue;
        const d = dx * dx + dy * dy;
        if (!best || d < best.d) best = { x: at.x, y: at.y, d };
      }
    }
    if (best) return { x: best.x, y: best.y };
  }
  const bottom = Math.max(...others.map((o) => o.y + o.h));
  return { x: card.x, y: bottom + gutter + step };
}

/** Whether any two cards overlap (two pinned cards excepted): what the settle guarantees never happens. */
export function anyOverlap(rects: readonly LayoutRect[], gutter = 0): boolean {
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      if (rects[i].pinned && rects[j].pinned) continue;
      if (overlaps(rects[i], rects[j], gutter)) return true;
    }
  }
  return false;
}

// ── Reading the board (the Read view, Copy as Markdown, printing, and what the agent reads) ──

/** A note marked as a question, open or answered. */
export const isQuestion = (card: Pick<BoardCard, "kind" | "mark">): boolean => card.kind === "note" && isQuestionMark(card.mark);

/** The cards a note cites (its `source` links), in number order. */
export function sourcesOf(card: Pick<BoardCard, "id">, cards: readonly BoardCard[], links: readonly BoardLink[]): BoardCard[] {
  const ids = new Set(links.filter((l) => l.kind === "source" && l.from === card.id).map((l) => l.to));
  return cards.filter((c) => ids.has(c.id)).sort((a, b) => a.number - b.number);
}

/** The notes answering a question: notes (not questions) joined to it by an arrow, either way. */
export function answersOf(question: Pick<BoardCard, "id">, cards: readonly BoardCard[], links: readonly BoardLink[]): BoardCard[] {
  const ids = new Set<number>();
  for (const l of links) {
    if (l.kind !== "arrow") continue;
    if (l.to === question.id) ids.add(l.from);
    else if (l.from === question.id) ids.add(l.to);
  }
  return cards.filter((c) => ids.has(c.id) && c.kind === "note" && !isQuestion(c)).sort((a, b) => a.number - b.number);
}

/**
 * Whether a note shows "No source yet": a note marked as a claim that cites nothing. Questions, ruled-out notes and
 * plain notes never do, so a quick remark or a to-do on the board is never nagged.
 */
export function needsSource(card: Pick<BoardCard, "id" | "kind" | "mark">, links: readonly BoardLink[]): boolean {
  return card.kind === "note" && card.mark === "claim" && !links.some((l) => l.kind === "source" && l.from === card.id);
}

/** The result card a chart draws (its `from` link), if any: the chart says "from c4". */
export function chartSource(card: Pick<BoardCard, "id" | "kind">, cards: readonly BoardCard[], links: readonly BoardLink[]): BoardCard | undefined {
  if (card.kind !== "chart") return undefined;
  const to = links.find((l) => l.kind === "from" && l.from === card.id)?.to;
  return to === undefined ? undefined : cards.find((c) => c.id === to);
}

/** How a card is named in a line: "question (open)", "question (answered)", "note (ruled out)", "note", "result"… */
export function cardKindWord(card: Pick<BoardCard, "kind" | "mark">): string {
  if (card.kind !== "note") return card.kind;
  if (card.mark === "question") return "question (open)";
  if (card.mark === "answered") return "question (answered)";
  if (card.mark === "ruled-out") return "note (ruled out)";
  return "note";
}

/**
 * The board read top to bottom (the Read view; Copy as Markdown, printing and the agent's outline follow it):
 * - `questions`: each question note with the notes answering it;
 * - `notes`: every other note and text label (a label is a heading there);
 * - `data`: results and charts;
 * - `files`: links, images and files.
 * Within each, cards go by number, except that a stack's cards are kept together where its first one is.
 */
export interface ReadSections {
  questions: Array<{ card: BoardCard; answers: BoardCard[] }>;
  notes: BoardCard[];
  data: BoardCard[];
  files: BoardCard[];
}

export function readSections(cards: readonly BoardCard[], links: readonly BoardLink[]): ReadSections {
  const ordered = readingOrder(cards);
  const questions = ordered.filter(isQuestion).map((card) => ({ card, answers: readingOrder(answersOf(card, cards, links)) }));
  const answering = new Set(questions.flatMap((q) => q.answers.map((a) => a.id)));
  return {
    questions,
    notes: ordered.filter((c) => (c.kind === "note" || c.kind === "text") && !isQuestion(c) && !answering.has(c.id)),
    data: ordered.filter((c) => c.kind === "result" || c.kind === "chart"),
    files: ordered.filter((c) => c.kind === "link" || c.kind === "image" || c.kind === "file"),
  };
}

/** By number, a stack's cards kept together (cover first, in the stack's order) where the lowest-numbered of them is. */
function readingOrder(cards: readonly BoardCard[]): BoardCard[] {
  const first = new Map<string, number>();
  for (const c of cards) if (c.stack) first.set(c.stack, Math.min(first.get(c.stack) ?? Infinity, c.number));
  const key = (c: BoardCard) => (c.stack && cards.filter((o) => o.stack === c.stack).length > 1 ? first.get(c.stack)! : c.number);
  return [...cards].sort((a, b) => key(a) - key(b) || (a.stack === b.stack && a.stack ? coverFirst(a, b) : a.number - b.number));
}

/**
 * The cards in reading order (`readSections` flattened): questions, each with its answers under it at `depth` 1 (an
 * answer to two questions is listed under each), then the other notes, the data, and the files and links.
 */
export function outlineOrder(cards: readonly BoardCard[], links: readonly BoardLink[]): Array<{ card: BoardCard; depth: 0 | 1 }> {
  const s = readSections(cards, links);
  return [
    ...s.questions.flatMap((q) => [{ card: q.card, depth: 0 as const }, ...q.answers.map((card) => ({ card, depth: 1 as const }))]),
    ...[...s.notes, ...s.data, ...s.files].map((card) => ({ card, depth: 0 as const })),
  ];
}

export type CardSide = "left" | "right" | "top" | "bottom";

/**
 * Which sides of two cards a link between them leaves and enters by: the sides that face each other, along whichever
 * axis separates them more (relative to their sizes), so a line never runs back under either card.
 */
export function linkSides(from: Pick<LayoutRect, "x" | "y" | "w" | "h">, to: Pick<LayoutRect, "x" | "y" | "w" | "h">): { source: CardSide; target: CardSide } {
  const dx = to.x + to.w / 2 - (from.x + from.w / 2);
  const dy = to.y + to.h / 2 - (from.y + from.h / 2);
  const horizontal = Math.abs(dx) / ((from.w + to.w) / 2 || 1) >= Math.abs(dy) / ((from.h + to.h) / 2 || 1);
  if (horizontal) return dx >= 0 ? { source: "right", target: "left" } : { source: "left", target: "right" };
  return dy >= 0 ? { source: "bottom", target: "top" } : { source: "top", target: "bottom" };
}

/** Rows a chart card takes from the result card it draws, at most. */
export const CHART_ROWS = 500;

/**
 * The chart spec to draw for a chart card. A spec without its own rows (`data`, or a `result_id` the chat can read)
 * plots the rows of the result card it draws (its `from` link: the agent's `draws`), so a board's chart never depends
 * on a stored result that expires. Anything else is drawn as written.
 */
export function chartSpecFor(card: BoardCard, cards: readonly BoardCard[], links: readonly BoardLink[]): string | undefined {
  const text = card.data.chart;
  if (!text) return undefined;
  let spec: Record<string, unknown>;
  try {
    spec = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return text;
  }
  if (!spec || typeof spec !== "object" || Array.isArray(spec) || spec.data !== undefined || spec.result_id !== undefined) return text;
  const byId = new Map(cards.map((c) => [c.id, c]));
  for (const link of links) {
    if (link.kind !== "from" || link.from !== card.id) continue;
    const rows = byId.get(link.to)?.data.result?.rows;
    if (rows?.length) return JSON.stringify({ ...spec, data: rows.slice(0, CHART_ROWS) });
  }
  return text;
}

/**
 * What a card cites and points at, as "sources c4, c5 · answers c1 · → c7 "because" · no source yet": its sources,
 * the questions it answers, a chart's result ("from c4"), its other arrows (with their labels), and "no source yet"
 * when it needs one.
 */
export function linkSummary(card: BoardCard, cards: readonly BoardCard[], links: readonly BoardLink[]): string {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const refs = (ids: number[]) => ids.map((id) => byId.get(id)!.number).sort((a, b) => a - b).map(cardRef).join(", ");
  const sources: number[] = [];
  const answers: number[] = [];
  const from: number[] = [];
  const arrows: string[] = [];
  const asQuestion = isQuestion(card);
  for (const l of links) {
    const otherId = l.from === card.id ? l.to : l.to === card.id && l.kind === "arrow" ? l.from : null;
    const other = otherId === null ? undefined : byId.get(otherId);
    if (!other) continue;
    if (l.kind === "source") {
      if (l.from === card.id) sources.push(other.id);
    } else if (l.kind === "from") {
      if (l.from === card.id) from.push(other.id);
    } else if (!asQuestion && card.kind === "note" && isQuestion(other)) answers.push(other.id);
    else if (l.from === card.id && !(asQuestion && other.kind === "note" && !isQuestion(other))) {
      arrows.push(`→ ${cardRef(other.number)}${l.label ? ` "${l.label}"` : ""}`);
    }
  }
  const parts: string[] = [];
  if (sources.length) parts.push(`source${sources.length === 1 ? "" : "s"} ${refs(sources)}`);
  if (answers.length) parts.push(`answers ${refs(answers)}`);
  if (from.length) parts.push(`from ${refs(from)}`);
  parts.push(...arrows);
  if (needsSource(card, links)) parts.push("no source yet");
  return parts.join(" · ");
}

// ── Stacks (2026-12-14; the user: "group or stack items") ──
// Cards sharing a `stack` id are one pile on the board, at the cover's spot. A stack of one (the others removed or
// taken out) is just that card. Stacking is the user's arrangement, like a move: it bumps `version`, never `revision`.
//
// A stack's order (2026-12-14, after Wren's Explore: "drag and reorder them to change the cover"): its cards are listed
// cover first, the first being the card drawn on the pile and the one whose label names it. Stored, the cover is the
// card with the highest `stack_order` (ties: the highest number), as it was before there was any reordering, so a stack
// made earlier keeps the cover it showed: the order is flipped as it is read, never rewritten.

/** A stack's cards compared cover first: the highest `stackOrder` first, a tie going to the higher number. */
export function coverFirst(a: Pick<BoardCard, "stackOrder" | "number">, b: Pick<BoardCard, "stackOrder" | "number">): number {
  return b.stackOrder - a.stackOrder || b.number - a.number;
}

/** A board's stacks: each live stack id with its cards cover first (the first is drawn on the pile). Two or more only. */
export function boardStacks(cards: readonly BoardCard[]): Map<string, BoardCard[]> {
  const out = new Map<string, BoardCard[]>();
  for (const c of cards) {
    if (!c.stack) continue;
    const list = out.get(c.stack) ?? [];
    list.push(c);
    out.set(c.stack, list);
  }
  for (const [id, list] of out) {
    if (list.length < 2) out.delete(id);
    else list.sort(coverFirst);
  }
  return out;
}

/**
 * The stored `stackOrder` for each card of a stack given cover first (`ids`): the cover gets the highest, `ids.length`,
 * down to 1 for the last. Only cards whose number changes are returned (a reorder writes no more rows than it must).
 */
export function stackOrderFor(ids: readonly number[], current: ReadonlyMap<number, number>): Map<number, number> {
  const out = new Map<number, number>();
  ids.forEach((id, i) => {
    const order = ids.length - i;
    if (current.get(id) !== order) out.set(id, order);
  });
  return out;
}

/** `list` with the item at `from` moved to `to` (clamped), the others keeping their order. */
export function moveInList<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  if (from < 0 || from >= out.length) return out;
  const [item] = out.splice(from, 1);
  out.splice(Math.min(Math.max(0, Math.round(to)), out.length), 0, item);
  return out;
}

/** The longest a stack's name may be. */
export const BOARD_STACK_NAME_CHARS = 60;

/**
 * What a stack is called: the name the user gave it (any of its cards carries it), else its cover's label (the first
 * card, drawn on the pile; Wren's rule), else "Stack". `cards` are the stack's, cover first (`boardStacks`).
 */
export function stackTitle(cards: ReadonlyArray<Pick<BoardCard, "title" | "body" | "stackName">>, max = 40): string {
  const named = cards.find((c) => c.stackName?.trim())?.stackName.trim();
  if (named) return cutAtWord(named.replace(/\s+/g, " "), max);
  const first = cards[0];
  if (!first) return "Stack";
  const label = cardLabel(first, max);
  return label && label !== "Empty note" ? label : "Stack";
}

/** The cards drawn on their own: every card but those under a stack's cover. */
export function hiddenInStacks(cards: readonly BoardCard[]): Set<number> {
  const hidden = new Set<number>();
  for (const list of boardStacks(cards).values()) for (const c of list.slice(1)) hidden.add(c.id);
  return hidden;
}

/** The board as Markdown (Copy as Markdown): the Read view's sections in its order. */
export function boardMarkdown(board: Pick<BoardDetail, "title" | "cards" | "links">): string {
  const lines = [`# ${board.title}`];
  const card = (c: BoardCard, depth: 0 | 1) => {
    const pad = depth ? "  " : "";
    const links = linkSummary(c, board.cards, board.links);
    lines.push(`${pad}- **${cardRef(c.number)} ${cardKindWord(c)}**${c.title ? ` ${c.title}` : ""}${links ? ` (${links})` : ""}`);
    if (c.body.trim()) for (const line of c.body.trim().split("\n").slice(0, 12)) lines.push(`${pad}  ${line}`);
    const r = c.data.result;
    if (r) lines.push(`${pad}  ${r.columns.length} columns × ${r.totalRows} rows${r.origin?.sql ? ` · \`${r.origin.sql.replace(/\s+/g, " ").slice(0, 200)}\`` : ""}`);
    const t = c.data.link;
    if (t) lines.push(`${pad}  ${t.type}: ${t.label ?? t.ref}`);
    const a = c.data.attachment;
    if (a) lines.push(`${pad}  ${c.kind === "image" ? "image" : "file"}: ${a.name}`);
  };
  const s = readSections(board.cards, board.links);
  const section = (title: string, list: () => void, any: boolean) => {
    if (!any) return;
    lines.push("", `## ${title}`, "");
    list();
  };
  section("Questions", () => s.questions.forEach((q) => {
    card(q.card, 0);
    q.answers.forEach((a) => card(a, 1));
  }), s.questions.length > 0);
  section("Notes", () => s.notes.forEach((c) => card(c, 0)), s.notes.length > 0);
  section("Data", () => s.data.forEach((c) => card(c, 0)), s.data.length > 0);
  section("Files and links", () => s.files.forEach((c) => card(c, 0)), s.files.length > 0);
  return lines.join("\n");
}
