/**
 * The board's surface: Rye's own (2026-12-13; it was React Flow, which the user dropped: "partly with the licensing and
 * we're not really using all its features anyway"). Loaded with this module only when a board is opened.
 *
 * - **One world layer** inside the viewport, moved by a CSS transform (translate, then scale: `viewport.ts`). Cards
 *   sit in it where the server says (board coordinates); links are one SVG in the same space, leaving and entering by
 *   the sides that face each other (`linkSides`), with an arrowhead where the link has a direction.
 * - **Pan:** a two-finger scroll (a wheel without ⌘/Ctrl), Space + drag, or a middle-button drag. **Zoom:** ⌘/Ctrl +
 *   wheel or a pinch, toward the pointer, 25%–200%; the zoom control at the bottom left (−, the level, which fits the
 *   board when clicked, +). The view fits the cards the first time there are some.
 * - **Drag** a card, or the selection, with pointer capture: dropped cards are pinned there (`onMove`), and the server
 *   settles the others round them; nothing else moves while the pointer is down. **Resize** from the corner handle of
 *   a selected card (pins it; CARD_MIN to CARD_MAX). A drag on the empty board draws a marquee; Shift or ⌘ adds.
 * - **Moves the server makes glide** (a short transform transition; none while dragging, none under reduced motion).
 * - **Sticky notes are edited in place.** A double-click on the empty board, "Add note here" or + ▸ Note puts a note
 *   there with the caret in it; a double-click or Enter on a note edits it. Its text is saved 700 ms after typing
 *   stops and when it loses focus, all one undo group (`onSaveNote`'s `group`); a new note left empty is never sent.
 * - **Right-click** (a trackpad's two-finger click), Shift+F10 or the ContextMenu key open a menu at the pointer
 *   (`PointMenu`): a card's, several selected cards', the empty board's or a link's (what each offers: boardMenus.ts).
 * - **Arrows** (2026-12-14; the user: "postit notes, arrows, etc nice styling"). Links are drawn as arrows from the
 *   source card's edge to the target's (`arrowSides`, `arrowPath`: anchored to the facing sides, spread when several
 *   share one, curving out of and into them), the head drawn here at a size constant on screen. A card under the
 *   pointer shows a dot on each side: dragging from one draws a live arrow that snaps to the card under the pointer,
 *   and letting go on it links the two (a plain arrow). A click selects an arrow (Delete removes it, undoable).
 * - **One style of arrow, with a label** (notes with sources, 2026-12-14): every arrow is drawn the same; its label,
 *   typed by anyone (double-click the arrow, or "Label…" in its menu: an inline field at its middle), is drawn on it.
 *   A note's sources are drawn from the source into the note, dashed and faint; a chart's result is its "from c4"
 *   line, not an arrow.
 * - **Free arrows** (2026-12-14; the user: "Arrows can be arbitrarily drawn not just the snap"). Let go on the empty
 *   board, a drawn arrow ends there; the Arrow tool also draws from the empty board. Each end is on a card or a free
 *   point (boardTools' `drawnArrowOps`: two cards make a link, anything else the user's arrow, `board.arrows`). A
 *   selected arrow shows a handle on each end: dragging one onto a card attaches it, anywhere else frees it
 *   (`endMoveOps`); a free arrow's body drags its free ends. Free arrows are drawn plain with a head.
 * - **The dock** at the bottom: Select (V), Sticky note (N, with its colour), Text (T), Arrow (A). A tool stays on
 *   after use until Escape, V or another tool (boardTools.ts). Its ⓘ holds the keys.
 */

import React, { memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, forwardRef } from "react";
import {
  ArrowUpRight,
  ArrowLeftRight,
  Check,
  ClipboardPaste,
  Copy,
  ExternalLink,
  FileCheck,
  Info,
  LogOut,
  Layers,
  BookmarkCheck,
  Link2,
  MessageSquare,
  NotebookPen,
  Ungroup,
  Upload,
  Maximize,
  Maximize2,
  MessageSquarePlus,
  Minus,
  MousePointer2,
  Pencil,
  Pin,
  PinOff,
  Plus,
  StickyNote,
  Trash2,
  Type,
  Unlink,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  BOARD_LINK_LABEL_CHARS,
  BOARD_NOTE_COLORS,
  CARD_MAX,
  CARD_MIN,
  CARD_SIZES,
  LAYOUT_GRID,
  boardStacks,
  cardLabel,
  cardRef,
  chartSpecFor,
  hiddenInStacks,
  isAttachmentKind,
  isTextOnlyKind,
  type BoardArrow,
  type BoardCard,
  type BoardDetail,
  type BoardLink,
  type BoardNoteMark,
} from "@rye/shared";
import BoardCardView, { cardOrigin, ImageViewer, KIND_ICONS, KIND_NAMES, NoteText, QUESTION_ICON, labelText, noteColor, noteFit, openAttachment, openLinkTarget, ResultViewer, textFit, type CardFacts } from "./BoardCardView";
import { canDrop, readDrop, type DropItem } from "./boardDrop";
import { cardFacts, sameFacts } from "./boardReading";
import PointMenu from "../shared/PointMenu";
import SubmenuRow from "../shared/SubmenuRow";
import CodeMenu, { MenuGroup } from "../code/CodeMenu";
import { BOARD_TOOLS, drawnArrowOps, endMoveOps, placesOnClick, reverseArrowOps, toolAfterUse, toolForKey, toolTitle, type BoardTool } from "./boardTools";
import { BoardChatButton, type BoardChatToggle } from "./BoardChatButton";
import { NoteSwatches } from "./NoteSwatches";
import { STACK_HOLD_MS, cardsToStack, opensStack, stackAim } from "./boardStacks";
import { PILE_BACKS, PILE_LIFT, cardTilt, pileBack, pileSplay, tiltLabel } from "./boardTilt";
import { setCardTilt, useCardTilt } from "./useCardTilt";
import { noteKeyEdit, toggleTask } from "./noteEditing";
import ExpandedNote from "./ExpandedNote";
import StackView from "./StackView";
import BoardLinkPicker from "./BoardLinkPicker";
import {
  ADD_HEADING,
  ADD_LABELS,
  addMenuKinds,
  arrowMenuItems,
  cardMenuItems,
  cardText,
  cardsLabel,
  contextSelection,
  isMenuKey,
  openable,
  markToggles,
  plainLink,
  relinkOps,
  selectionMenuItems,
  snapToGrid,
  sourceChoices,
  sourceSwitch,
} from "./boardMenus";
import {
  ZOOM_MAX,
  ZOOM_MIN,
  arrowEndAt,
  arrowHead,
  arrowPath,
  arrowRoute,
  arrowSides,
  cardAt,
  centreOn,
  dropEnd,
  fitView,
  gridSpacing,
  marqueeHits,
  rectBetween,
  screenToWorld,
  shiftFreeEnds,
  sideSlot,
  stepZoom,
  wheelPan,
  wheelZoomFactor,
  zoomAt,
  zoomLabel,
  type EndAt,
  type Point,
  type Rect,
  type Side,
  type View,
} from "./viewport";
import type { ClientOp, OpResult } from "../../utils/boardsApi";
import { readTableCopyFormat } from "../../utils/tablePrefs";

export interface BoardCanvasHandle {
  fit: () => void;
  /** Centres a card and selects it (the Read view's "Show on board", or a search). */
  focusCard: (id: number) => void;
  /** + ▸ Note: a sticky note in the middle of the view, the caret in it. */
  addNote: () => void;
  /** + ▸ Text: a text label in the middle of the view, the caret in it. */
  addText: () => void;
}

export interface BoardCanvasProps {
  board: BoardDetail;
  agentName: (id: string) => string | undefined;
  /** Cards dragged, resized or moved with the arrow keys: pinned where they are now. */
  onMove: (moves: Array<{ card: number; x: number; y: number; w?: number; h?: number }>) => void;
  onSelect: (cardIds: number[]) => void;
  /** Edit a card that isn't a note (notes are edited in place). */
  onEdit: (card: BoardCard) => void;
  onRemove: (cards: BoardCard[]) => void;
  onUndo: () => void;
  /** "Ask about this": the cards are already the selection (so the composer's chips); show and focus the chat. */
  onAsk: (cards: BoardCard[]) => void;
  /** "Paste": the clipboard's text as a note at `at`, pinned there. */
  onPasteAt: (text: string, at: { x: number; y: number }) => void;
  /** Pin cards where they are, or let Rye place them again (unpin). */
  onPin: (cards: BoardCard[], pinned: boolean) => void;
  /** Links made, changed or taken away, a note's colour, from a menu: one undoable group. */
  onOps: (ops: ClientOp[]) => void;
  /**
   * A sticky note's save while it is typed in place: `group` is the editing session's earlier save (joined while it
   * is still the user's latest change). Resolves once the board has been read again.
   */
  onSaveNote: (ops: ClientOp[], group?: string) => Promise<OpResult>;
  /**
   * Files, an address, or a chat, note or task dragged out of Rye, dropped on the board or pasted with ⌘V: their
   * cards go at `at` (board coordinates), pinned there.
   */
  onDropItems?: (item: DropItem<File>, at: { x: number; y: number }) => void;
  /** The docked chat's toggle, drawn last in the dock (Wren's ✨ in its bar); none while the chat is a tab. */
  chat?: BoardChatToggle;
}

/** The open context menu: what it is about and where it opened (window coordinates). */
export type MenuState =
  /** `stackView`: a card's menu in an opened stack (StackView): it can be taken out, and has no place to pin. */
  | { type: "cards"; at: Point; ids: number[]; returnTo: HTMLElement | null; stackView?: boolean }
  | { type: "pane"; at: Point; worldAt: Point; returnTo: HTMLElement | null }
  | { type: "link"; at: Point; linkId: number };

/** What the clipboard holds, for the empty board's Paste: read when the menu opens, where the browser allows it. */
export type Clip = { state: "unknown" } | { state: "text"; text: string } | { state: "none" };

/** A pointer gesture in progress (the viewport holds the pointer's capture). */
type Gesture =
  | { kind: "drag"; pointerId: number; start: Point; ids: number[]; origins: Map<number, Point>; moved: boolean; clicked: number; narrow: boolean; additive: boolean }
  | { kind: "resize"; pointerId: number; start: Point; id: number; orig: Rect }
  | { kind: "pan"; pointerId: number; start: Point; view: View }
  | { kind: "marquee"; pointerId: number; start: Point; base: Set<number> }
  /** An arrow being drawn from a card (a side's dot, or any card with the Arrow tool) or a point (the Arrow tool). */
  | { kind: "connect"; pointerId: number; start: Point; from: EndAt; moved: boolean }
  /** A selected arrow's (or link's) end being dragged: onto a card it attaches, elsewhere it is a free point. */
  | { kind: "arrow-end"; pointerId: number; start: Point; arrow: ArrowShape; end: "from" | "to"; moved: boolean }
  /** A free arrow's body being dragged: its free ends move together. */
  | { kind: "arrow-body"; pointerId: number; start: Point; arrow: ArrowShape; moved: boolean };

/** The arrow being drawn: from a card or point toward a board point, snapped to `target` when a card is under it. */
interface Connect {
  from: EndAt;
  to: Point;
  target: number | null;
}

/** Any arrow on the board, a link between two cards or the user's arrow with a free end, by its ends. */
interface ArrowShape {
  id: number;
  from: EndAt;
  to: EndAt;
  /** Both ends on cards: a typed link (`board.links`). */
  link: boolean;
}

/** An arrow being changed on screen (an end or its body dragged): drawn as `from`/`to` until the board is read again. */
interface ArrowEdit {
  id: number;
  from: EndAt;
  to: EndAt;
  /** The card the dragged end would attach to. */
  target: number | null;
}

const cardEnd = (card: number): EndAt => ({ card, x: 0, y: 0 });

/** Every arrow on the board by id: its links and the user's free arrows. */
function arrowShapes(board: BoardDetail): Map<number, ArrowShape> {
  const out = new Map<number, ArrowShape>();
  for (const l of board.links) out.set(l.id, { id: l.id, from: cardEnd(l.from), to: cardEnd(l.to), link: true });
  for (const a of board.arrows ?? []) out.set(a.id, { id: a.id, from: a.from, to: a.to, link: false });
  return out;
}

/**
 * A sticky note (or a text label) being typed in place. `cardId` is null until its first save makes it; `group` is
 * the undo group its saves share. Mutated by the save queue (it is that session's own record), drawn from `noteEdit`
 * state.
 */
interface NoteSession {
  key: number;
  kind: "note" | "text";
  cardId: number | null;
  number: number | null;
  at: Point;
  color: string;
  title: string;
  text: string;
  saved: string;
  group?: string;
  /** Finishing: shown as text while the last save lands. */
  closing: boolean;
  /** Typed in the larger view (ExpandedNote) rather than on the board. */
  expanded?: boolean;
  /** A new note's mark (a question added from a menu). */
  mark?: BoardNoteMark;
}

/** An arrow's label being typed (double-click on it, or "Label…" in its menu): an inline field at its middle. */
interface LabelEdit {
  id: number;
  at: Point;
  value: string;
}

const NOTE_SAVE_MS = 700;
const DRAG_SLOP = 3;
/** An arrowhead's length and a relates line's end dot, in screen pixels (constant at every zoom). */
const HEAD_PX = 9;
const DOT_PX = 2.5;
/** How near (screen pixels) the pointer must come to a card for a drawn arrow to snap to it. */
const SNAP_PX = 10;
/** How near (screen pixels) a press must be to a selected arrow's end to drag it; an end's handle's radius. */
const END_HIT_PX = 9;
const END_DOT_PX = 5;
/** The shortest arrow drawn between two free points (screen pixels): anything shorter was a click. */
const MIN_ARROW_PX = 16;
const NOTE_COLOR_KEY = "rye.board-note-color";
const CARD_HINT = "Press Enter to edit, the arrow keys to move it, Delete to remove it, Shift+F10 for its menu.";
const TOOL_ICONS: Record<BoardTool, LucideIcon> = { select: MousePointer2, note: StickyNote, text: Type, arrow: ArrowUpRight };

const readNoteColor = (): string => {
  try {
    const v = localStorage.getItem(NOTE_COLOR_KEY) ?? "";
    return (BOARD_NOTE_COLORS as readonly string[]).includes(v) && v !== "yellow" ? v : "";
  } catch {
    return "";
  }
};

const canReadClipboard = () => typeof navigator.clipboard?.readText === "function";
const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
const interactive = (t: Element) => !!t.closest("button, a, input, textarea, select, [contenteditable='true'], .board-zoom, .board-dock");
const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const sameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
const rectOf = (c: BoardCard): Rect => ({ x: c.x, y: c.y, w: c.w, h: c.h });

const BoardCanvas = forwardRef<BoardCanvasHandle, BoardCanvasProps>(function BoardCanvas(
  { board, agentName, onMove, onSelect, onEdit, onRemove, onUndo, onAsk, onPasteAt, onPin, onOps, onSaveNote, onDropItems, chat },
  ref,
) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setViewState] = useState<View>({ x: 24, y: 24, zoom: 1 });
  const viewRef = useRef(view);
  const [easing, setEasing] = useState(false);
  const easeTimer = useRef<number | undefined>(undefined);
  /** Sets the view; `ease` glides there (the Fit button, a card shown from the Read view), never under reduced motion. */
  const setView = useCallback((next: View, ease = false) => {
    viewRef.current = next;
    setViewState(next);
    window.clearTimeout(easeTimer.current);
    if (ease && !reduced()) {
      setEasing(true);
      easeTimer.current = window.setTimeout(() => setEasing(false), 260);
    } else setEasing(false);
  }, []);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const read = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ── Selection ──
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const commitSelection = useCallback((ids: Iterable<number>) => {
    const next = new Set(ids);
    setSelected(next);
    selectedRef.current = next;
    onSelect([...next]);
  }, [onSelect]);

  // ── Where cards are: the server's place, or where the pointer, a resize or the arrow keys put them ──
  const [live, setLiveState] = useState<Map<number, Rect> | null>(null);
  // Read by the pointer's end, which can come before the last move has been drawn.
  const liveRef = useRef(live);
  const setLive = (next: Map<number, Rect> | null) => {
    liveRef.current = next;
    setLiveState(next);
  };
  /** Moves sent and not yet read back: kept until the board changes, so a dropped card doesn't jump back. */
  const [held, setHeld] = useState<Map<number, Rect>>(() => new Map());
  useEffect(() => setHeld((h) => (h.size ? new Map() : h)), [board]);
  const rectFor = useCallback((c: BoardCard): Rect => live?.get(c.id) ?? held.get(c.id) ?? rectOf(c), [live, held]);
  const boardRef = useRef(board);
  boardRef.current = board;

  // ── Stacks: piles of cards (boardStacks.ts). Cards under a pile's top card aren't drawn, hit or selected. ──
  const stacks = useMemo(() => boardStacks(board.cards), [board.cards]);
  const hidden = useMemo(() => hiddenInStacks(board.cards), [board.cards]);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const stacksRef = useRef(stacks);
  stacksRef.current = stacks;
  /** The stack opened (its id), if one is (StackView), and whether it is closing (its cards going back to the pile). */
  const [fan, setFanState] = useState<string | null>(null);
  const fanRef = useRef<string | null>(null);
  const [fanClosing, setFanClosing] = useState(false);
  const setFan = (id: string | null) => {
    fanRef.current = id;
    setFanState(id);
    setFanClosing(false);
  };
  // A stack taken apart (Ungroup, its cards dragged out, an undo) closes at once.
  useEffect(() => {
    if (fan && !stacks.has(fan)) setFan(null);
  }, [fan, stacks]);
  /** Closes the open stack: its cards go back to the pile (StackView), then focus goes to the pile. */
  const closeStack = () => {
    if (fanRef.current !== null) setFanClosing(true);
  };
  const stackClosed = () => {
    const id = fanRef.current;
    setFan(null);
    // The pile's cover (the first card), which is what is drawn and focused on the board.
    const top = id ? stacksRef.current.get(id)?.[0] : undefined;
    if (top) {
      commitSelection([top.id]);
      window.requestAnimationFrame(() => (cardElement(top.id) ?? rootRef.current)?.focus({ preventScroll: true }));
    } else rootRef.current?.focus({ preventScroll: true });
  };
  /** The card a drag would stack onto once held over it `STACK_HOLD_MS`. */
  const [stackTarget, setStackTargetState] = useState<number | null>(null);
  const stackTargetRef = useRef<number | null>(null);
  const setStackTarget = (id: number | null) => {
    stackTargetRef.current = id;
    setStackTargetState(id);
  };
  const aimRef = useRef<{ target: number; since: number } | null>(null);
  const aimTimer = useRef<number | undefined>(undefined);
  const clearAim = () => {
    window.clearTimeout(aimTimer.current);
    aimRef.current = null;
    if (stackTargetRef.current !== null) setStackTarget(null);
  };
  /** The note open in the larger view (ExpandedNote), by card id. */
  const [expanded, setExpanded] = useState<number | null>(null);
  /** Add ▸ Chat… / Note…: the picker open at the menu's click. */
  const [picker, setPicker] = useState<{ kind: "chat" | "note"; worldAt: Point; screenAt: Point; returnTo: HTMLElement | null } | null>(null);
  /** Add ▸ Upload…: the file chooser, and where its files go. */
  const uploadRef = useRef<HTMLInputElement>(null);
  const uploadAt = useRef<Point>({ x: 0, y: 0 });

  // ── Sticky note editing ──
  const [noteEdit, setNoteEdit] = useState<NoteSession | null>(null);
  const noteRef = useRef<NoteSession | null>(null);
  const noteKey = useRef(0);
  const saveQueue = useRef<Promise<void>>(Promise.resolve());
  const saveTimer = useRef<number | undefined>(undefined);
  const showNote = (s: NoteSession | null) => {
    noteRef.current = s;
    setNoteEdit(s ? { ...s } : null);
  };

  /** One save of a session's text: makes the note on its first, changes its text after; never sends an empty note. */
  const saveNote = useCallback(async (s: NoteSession) => {
    const text = s.text;
    if (text === s.saved || !text.trim()) return;
    const op: ClientOp = s.cardId === null || s.number === null
      ? { op: "add", kind: s.kind, title: "", body: text, at: s.at, ...(s.kind === "note" && s.color ? { color: s.color } : {}), ...(s.mark ? { mark: s.mark } : {}) }
      : { op: "update", card: s.number, body: text };
    try {
      const res = await onSaveNote([op], s.group);
      s.group = res.group;
      s.saved = text;
      if (s.cardId === null && res.added[0]) {
        s.cardId = res.added[0].id;
        s.number = res.added[0].number;
      }
    } catch {
      // The page has said why (a toast); the text stays in the note and is tried again at the next save.
    }
  }, [onSaveNote]);

  const queueSave = useCallback((s: NoteSession) => {
    saveQueue.current = saveQueue.current.then(() => saveNote(s));
    return saveQueue.current;
  }, [saveNote]);

  /** Finishes the note being typed: its last save, then a note left empty is taken away (one made now: no history). */
  const finishNote = useCallback((focusAfter = false) => {
    const s = noteRef.current;
    if (!s || s.closing) return;
    window.clearTimeout(saveTimer.current);
    s.closing = true;
    showNote(s);
    void queueSave(s).then(async () => {
      if (!s.text.trim() && s.number !== null) {
        try {
          await onSaveNote([{ op: "remove", card: s.number }], s.group);
        } catch {
          // Said by the page.
        }
      }
      if (noteRef.current?.key === s.key) showNote(null);
      if (focusAfter) {
        const el = s.cardId !== null ? rootRef.current?.querySelector<HTMLElement>(`[data-card-id="${s.cardId}"]`) : null;
        (el ?? rootRef.current)?.focus({ preventScroll: true });
      }
    });
  }, [queueSave, onSaveNote]);

  const startNote = useCallback((s: Omit<NoteSession, "key" | "closing" | "saved"> & { saved?: string }) => {
    if (noteRef.current && !noteRef.current.closing) finishNote();
    const session: NoteSession = { ...s, key: ++noteKey.current, saved: s.saved ?? s.text, closing: false };
    showNote(session);
    if (session.cardId !== null) commitSelection([session.cardId]);
    else if (selectedRef.current.size) commitSelection([]);
  }, [finishNote, commitSelection]);

  /** The colour new sticky notes take (the dock's choice; "" is yellow), kept per browser. */
  const [noteColorChoice, setNoteColorChoiceState] = useState<string>(readNoteColor);
  const noteColorRef = useRef(noteColorChoice);
  noteColorRef.current = noteColorChoice;
  const setNoteColorChoice = (c: string) => {
    setNoteColorChoiceState(c);
    try {
      localStorage.setItem(NOTE_COLOR_KEY, c || "yellow");
    } catch {
      // Private mode: for this page only.
    }
  };

  /**
   * A new note (or text label, or a question: a note marked as one) typed in place at a board point: a note's top
   * left near it, a label's left middle.
   */
  const newNoteAt = useCallback((world: Point, kind: "note" | "text" | "question" = "note") => {
    const at = kind === "text"
      ? snapToGrid({ x: world.x - LAYOUT_GRID / 2, y: world.y - CARD_SIZES.text.h / 2 })
      : snapToGrid({ x: world.x - LAYOUT_GRID, y: world.y - LAYOUT_GRID });
    const paper = kind === "text" ? "text" : "note";
    startNote({ kind: paper, cardId: null, number: null, at, color: paper === "note" ? noteColorRef.current : "", title: "", text: "", ...(kind === "question" ? { mark: "question" as const } : {}) });
  }, [startNote]);

  const editNote = useCallback((card: BoardCard, inLargerView = false) => {
    startNote({ kind: card.kind === "text" ? "text" : "note", cardId: card.id, number: card.number, at: { x: card.x, y: card.y }, color: card.color, title: card.title, text: card.body, ...(inLargerView ? { expanded: true } : {}) });
  }, [startNote]);

  /** A note opened larger: its whole text rendered, edited there (the same session and saves as in place). */
  const expandNote = useCallback((card: BoardCard) => {
    if (noteRef.current && !noteRef.current.closing) finishNote();
    setExpanded(card.id);
  }, [finishNote]);
  const closeExpanded = useCallback(() => {
    const s = noteRef.current;
    if (s?.expanded && !s.closing) finishNote();
    const id = expanded;
    setExpanded(null);
    // Back to the card, on the board or in the opened stack.
    const el = id !== null ? rootRef.current?.querySelector<HTMLElement>(`[data-card-id="${id}"], [data-stack-card="${id}"]`) : null;
    (el ?? rootRef.current)?.focus({ preventScroll: true });
  }, [expanded, finishNote]);

  // Stable for the memoised cards: their expand control.
  const expandById = useCallback((id: number) => {
    const card = boardRef.current.cards.find((c) => c.id === id);
    if (card) expandNote(card);
  }, [expandNote]);

  /** "Card tilt" (boardTilt.ts): how much cards, piles and opened stacks lean. */
  const tilt = useCardTilt();
  /** Cards that just arrived (an agent's, a drop, an undo): they grow into place for a moment (Wren's `born`). */
  const [born, setBorn] = useState<ReadonlySet<number>>(() => new Set());
  const seenIds = useRef<Set<number> | null>(null);
  const bornTimer = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const ids = board.cards.map((c) => c.id);
    if (seenIds.current === null) {
      seenIds.current = new Set(ids);
      return;
    }
    const fresh = ids.filter((id) => !seenIds.current!.has(id));
    for (const id of fresh) seenIds.current.add(id);
    if (!fresh.length || reduced()) return;
    setBorn(new Set(fresh));
    window.clearTimeout(bornTimer.current);
    bornTimer.current = window.setTimeout(() => setBorn(new Set()), 480);
  }, [board.cards]);
  useEffect(() => () => window.clearTimeout(bornTimer.current), []);
  /** A task's box on a note's face, clicked: ticked or unticked in its text, one change of the user's (Wren's). */
  const onOpsRef = useRef(onOps);
  onOpsRef.current = onOps;
  const toggleNoteTask = useCallback((card: BoardCard, index: number) => {
    const next = toggleTask(card.body, index);
    if (next !== null) onOpsRef.current([{ op: "update", card: card.number, body: next }]);
  }, []);

  /** Whether a note's text is cut off on the board (a double-click then opens it larger). */
  const clippedNote = (card: BoardCard) => card.kind === "note" && noteFit({ title: card.title, body: card.body }, rectFor(card), !!card.mark).clipped;

  /** A card open in the full-screen viewer: a result's table, an image at full size. */
  const [viewing, setViewing] = useState<number | null>(null);
  /** An image or file card's open: the image full size here, a file in a new tab. */
  const openFile = useCallback((card: BoardCard) => openAttachment(card, (c) => setViewing(c.id)), []);

  // Editing an image or file is opening it (there is nothing to type); a note or label is typed in place.
  const edit = useCallback(
    (card: BoardCard) => (isTextOnlyKind(card.kind) ? editNote(card) : isAttachmentKind(card.kind) ? openFile(card) : onEdit(card)),
    [editNote, onEdit, openFile],
  );

  const onNoteText = (text: string) => {
    const s = noteRef.current;
    if (!s || s.closing) return;
    s.text = text;
    setNoteEdit({ ...s });
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => void queueSave(s), NOTE_SAVE_MS);
  };

  // The page going away (or the board changing) still saves what was typed.
  useEffect(() => () => {
    window.clearTimeout(saveTimer.current);
    const s = noteRef.current;
    if (s && !s.closing) void queueSave(s);
  }, [queueSave]);

  // ── Fitting ──
  const fitted = useRef(false);
  const fit = useCallback((ease = false) => {
    const b = boardRef.current;
    const el = rootRef.current;
    if (!el) return;
    // The board's chat floats over its right side (BoardFrame): fit the cards into what it leaves visible. Only a fit
    // reads it; opening or closing the chat moves nothing.
    const panel = el.closest(".board-row")?.querySelector<HTMLElement>(".board-chat.is-floating:not([hidden])");
    const cover = panel ? Math.max(0, el.getBoundingClientRect().right - panel.getBoundingClientRect().left) : 0;
    setView(fitView(b.cards.map(rectOf), { w: el.clientWidth, h: el.clientHeight }, undefined, undefined, cover), ease);
  }, [setView]);
  // Once, when the first cards are there and the frame has its size (and again when an emptied board gets one).
  useLayoutEffect(() => {
    if (board.cards.length === 0) {
      fitted.current = false;
      return;
    }
    if (fitted.current || size.w === 0) return;
    fitted.current = true;
    fit();
  }, [board.cards.length, size.w, fit]);

  // ── The opened stack (StackView) ──
  /** A card taken out of the opened stack, its top left at `world` (pinned there); a stack left with one card closes. */
  const takeOut = (card: BoardCard, world: Point) => {
    const at = snapToGrid(world);
    setHeld(new Map([[card.id, { x: at.x, y: at.y, w: card.w, h: card.h }]]));
    onOps([{ op: "unstack", cards: [card.number], at }]);
    if ((stacksRef.current.get(card.stack)?.length ?? 0) <= 2) setFan(null);
  };
  /**
   * A card opened in the stack (a double-click, Enter): a note larger, a result in the viewer, an image full size, a
   * file in a new tab, a link card's target; a text label closes the stack and is typed on the board; anything else
   * opens its edit dialog.
   */
  const openInStack = (card: BoardCard) => {
    if (card.kind === "note") expandNote(card);
    else if (card.data.result) setViewing(card.id);
    else if (isAttachmentKind(card.kind)) openFile(card);
    else if (card.data.link && openable(card)) openLinkTarget(card.data.link);
    else editInStack(card);
  };
  /** Edit from the opened stack: a text label is typed in place on the board, so the stack closes first. */
  const editInStack = (card: BoardCard) => {
    if (card.kind !== "text" || fanRef.current === null || card.stack !== fanRef.current) return edit(card);
    setFan(null);
    window.requestAnimationFrame(() => edit(card));
  };

  const centreAt = useCallback(() => {
    const el = rootRef.current;
    return screenToWorld(viewRef.current, { x: (el?.clientWidth ?? 0) / 2, y: (el?.clientHeight ?? 0) / 2 });
  }, []);

  useImperativeHandle(ref, () => ({
    fit: () => fit(true),
    focusCard: (id) => {
      const card = boardRef.current.cards.find((c) => c.id === id);
      const el = rootRef.current;
      if (!card || !el) return;
      setView(centreOn({ x: card.x + card.w / 2, y: card.y + card.h / 2 }, { w: el.clientWidth, h: el.clientHeight }, Math.max(viewRef.current.zoom, 0.9)), true);
      commitSelection([id]);
    },
    addNote: () => {
      const c = centreAt();
      newNoteAt({ x: c.x - CARD_SIZES.note.w / 2 + LAYOUT_GRID, y: c.y - CARD_SIZES.note.h / 2 + LAYOUT_GRID });
    },
    addText: () => {
      const c = centreAt();
      newNoteAt({ x: c.x - CARD_SIZES.text.w / 2, y: c.y }, "text");
    },
  }), [fit, setView, commitSelection, centreAt, newNoteAt]);

  // ── Wheel: pan, or zoom toward the pointer with ⌘/Ctrl or a pinch ──
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const local = (e: { clientX: number; clientY: number }) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const onWheel = (e: WheelEvent) => {
      const zooming = e.ctrlKey || e.metaKey;
      // An opened stack scrolls itself and never zooms the board (or the page) behind it.
      if ((e.target as Element | null)?.closest?.(".board-stack")) {
        if (zooming) e.preventDefault();
        return;
      }
      if (!zooming) {
        // A table in a card, or the note being typed, scrolls itself when it can.
        const inner = (e.target as Element | null)?.closest?.(".board-scrolls, .bcard-note-input") as HTMLElement | null;
        if (inner && (inner.scrollHeight > inner.clientHeight + 1 || inner.scrollWidth > inner.clientWidth + 1)) return;
      }
      e.preventDefault();
      const v = viewRef.current;
      if (zooming) setView(zoomAt(v, v.zoom * wheelZoomFactor(e.deltaY, e.deltaMode), local(e)));
      else {
        const d = wheelPan(e);
        setView({ ...v, x: v.x + d.x, y: v.y + d.y });
      }
    };
    // Safari's pinch: gesture events with a running scale.
    let pinchFrom: View | null = null;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      pinchFrom = viewRef.current;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const g = e as Event & { scale: number; clientX: number; clientY: number };
      if (pinchFrom) setView(zoomAt(pinchFrom, pinchFrom.zoom * g.scale, local(g)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", onGestureStart);
    el.addEventListener("gesturechange", onGestureChange);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
    };
  }, [setView]);

  // ── Space held: the hand ──
  const [space, setSpace] = useState(false);
  const spaceRef = useRef(false);
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat || typing(e.target) || fanRef.current !== null || !rootRef.current?.contains(document.activeElement)) return;
      e.preventDefault();
      spaceRef.current = true;
      setSpace(true);
    };
    const up = (e: KeyboardEvent) => {
      if (e.code !== "Space") return;
      spaceRef.current = false;
      setSpace(false);
    };
    const blur = () => {
      spaceRef.current = false;
      setSpace(false);
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
    };
  }, []);

  // ── Tools, arrows ──
  const [tool, setToolState] = useState<BoardTool>("select");
  const toolRef = useRef<BoardTool>("select");
  /** The Arrow tool's first click: the card or point the arrow starts from. */
  const [arrowFrom, setArrowFromState] = useState<EndAt | null>(null);
  const arrowFromRef = useRef<EndAt | null>(null);
  const setArrowFrom = (end: EndAt | null) => {
    arrowFromRef.current = end;
    setArrowFromState(end);
  };
  const [connect, setConnect] = useState<Connect | null>(null);
  /** An arrow's end or body being dragged, or just let go of (held until the board is read again, so it doesn't jump back). */
  const [arrowEdit, setArrowEditState] = useState<ArrowEdit | null>(null);
  const arrowEditRef = useRef<ArrowEdit | null>(null);
  const setArrowEdit = (next: ArrowEdit | null) => {
    arrowEditRef.current = next;
    setArrowEditState(next);
  };
  useEffect(() => {
    const g = gesture.current;
    if (arrowEditRef.current && !(g && (g.kind === "arrow-end" || g.kind === "arrow-body"))) setArrowEdit(null);
  }, [board]);
  const [selectedLink, setSelectedLinkState] = useState<number | null>(null);
  const selectedLinkRef = useRef<number | null>(null);
  const setSelectedLink = (id: number | null) => {
    selectedLinkRef.current = id;
    setSelectedLinkState(id);
  };
  const chooseTool = (next: BoardTool) => {
    toolRef.current = next;
    setToolState(next);
    setArrowFrom(null);
    setConnect(null);
  };

  const cardRects = () => boardRef.current.cards.filter((c) => !hiddenRef.current.has(c.id)).map((c) => ({ id: c.id, ...rectFor(c) }));

  /**
   * An arrow drawn from `from` and let go at `world`: onto a card (snapped) or a free point there (boardTools'
   * `drawnArrowOps`: a link between two cards, else the user's arrow). False when nothing was made (a click; let go on
   * the card it started from).
   */
  const finishArrow = (from: EndAt, world: Point): boolean => {
    const list = cardRects();
    const zoomNow = viewRef.current.zoom;
    const to = dropEnd(list, world, SNAP_PX / zoomNow, from.card);
    if (to.card === null && from.card !== null && cardAt(list, world, 0) === from.card) return false;
    const ops = drawnArrowOps(from, to, boardRef.current.cards, MIN_ARROW_PX / zoomNow);
    if (!ops.length) return false;
    onOps(ops);
    return true;
  };

  /** Where the arrow being drawn points: the card under `world` (snapped), else the point itself. */
  const connectTo = (from: EndAt, world: Point): Connect => ({ from, to: world, target: cardAt(cardRects(), world, SNAP_PX / viewRef.current.zoom, from.card ?? undefined) });

  /** Where every arrow's ends are drawn now (set as the board draws), for grabbing a selected arrow's end. */
  const drawnEnds = useRef(new Map<number, { start: Point; tip: Point; mid: Point }>());

  // ── Arrow labels: typed by anyone, drawn on the arrow ──
  const [labelEdit, setLabelEdit] = useState<LabelEdit | null>(null);
  /** Opens the label field on an arrow (a link or a free one), at its middle. */
  const editLabel = useCallback((id: number) => {
    const route = drawnEnds.current.get(id);
    if (!route) return;
    const b = boardRef.current;
    const label = b.links.find((l) => l.id === id)?.label ?? b.arrows?.find((a) => a.id === id)?.label ?? "";
    setLabelEdit({ id, at: route.mid, value: label });
  }, []);
  const finishLabel = (save: boolean) => {
    const e = labelEdit;
    setLabelEdit(null);
    rootRef.current?.focus({ preventScroll: true });
    if (!e || !save) return;
    const b = boardRef.current;
    const was = b.links.find((l) => l.id === e.id)?.label ?? b.arrows?.find((a) => a.id === e.id)?.label ?? "";
    const next = e.value.replace(/\s+/g, " ").trim();
    if (next !== was) onOps([{ op: "label", arrow: e.id, label: next }]);
  };

  // ── "2 sources": the cards a note cites, lit up for a moment ──
  const [lit, setLit] = useState<Set<number>>(new Set());
  const litTimer = useRef<number | undefined>(undefined);
  const lightSources = useCallback((card: BoardCard) => {
    const b = boardRef.current;
    const ids = new Set(b.links.filter((l) => l.kind === "source" && l.from === card.id).map((l) => l.to));
    window.clearTimeout(litTimer.current);
    setLit(ids);
    litTimer.current = window.setTimeout(() => setLit(new Set()), 2400);
  }, []);
  useEffect(() => () => window.clearTimeout(litTimer.current), []);

  /** The selected arrow's end under a board point, if any. */
  const selectedEndAt = (world: Point): { shape: ArrowShape; end: "from" | "to" } | null => {
    const id = selectedLinkRef.current;
    if (id === null) return null;
    const shape = arrowShapes(boardRef.current).get(id);
    const route = drawnEnds.current.get(id);
    if (!shape || !route) return null;
    const end = arrowEndAt(route, world, END_HIT_PX / viewRef.current.zoom);
    return end ? { shape, end } : null;
  };

  // ── Pointer gestures ──
  const gesture = useRef<Gesture | null>(null);
  const [marquee, setMarqueeState] = useState<Rect | null>(null);
  const marqueeRef = useRef<Rect | null>(null);
  const setMarquee = (next: Rect | null) => {
    marqueeRef.current = next;
    setMarqueeState(next);
  };
  const [panning, setPanning] = useState(false);
  const [moving, setMoving] = useState<Set<number> | null>(null);

  const localPoint = (e: { clientX: number; clientY: number }): Point => {
    const r = rootRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (gesture.current || menu) return;
    // A press in a portal (the larger note, a menu) is a React child here but not on the board.
    if (!e.currentTarget.contains(e.target as globalThis.Node)) return;
    const target = e.target as Element;
    const root = e.currentTarget;
    const p = localPoint(e);
    // An opened stack (StackView) takes its own presses; nothing under it is reached.
    if (fanRef.current !== null) return;
    const pan = e.button === 1 || (e.button === 0 && spaceRef.current);
    if (pan) {
      e.preventDefault();
      gesture.current = { kind: "pan", pointerId: e.pointerId, start: p, view: viewRef.current };
      root.setPointerCapture(e.pointerId);
      setPanning(true);
      return;
    }
    if (e.button !== 0) return;
    const handle = target.closest<HTMLElement>("[data-resize]");
    if (handle) {
      const id = Number(handle.dataset.resize);
      const card = boardRef.current.cards.find((c) => c.id === id);
      if (!card) return;
      e.preventDefault();
      e.stopPropagation();
      gesture.current = { kind: "resize", pointerId: e.pointerId, start: p, id, orig: rectFor(card) };
      root.setPointerCapture(e.pointerId);
      setMoving(new Set([id]));
      return;
    }
    if (interactive(target) || target.closest(".bcard-note-editor")) return;
    const world = screenToWorld(viewRef.current, p);
    // A selected arrow's end (its handle): dragged to a card or anywhere.
    const grabbed = selectedEndAt(world);
    if (grabbed) {
      e.preventDefault();
      e.stopPropagation();
      root.focus({ preventScroll: true });
      gesture.current = { kind: "arrow-end", pointerId: e.pointerId, start: p, arrow: grabbed.shape, end: grabbed.end, moved: false };
      root.setPointerCapture(e.pointerId);
      return;
    }
    // A side's dot: an arrow drawn from its card.
    const port = target.closest<HTMLElement>("[data-port]");
    const cardEl = target.closest<HTMLElement>("[data-card-id]");
    if (port && cardEl) {
      e.preventDefault();
      e.stopPropagation();
      const from = cardEnd(Number(cardEl.dataset.cardId));
      setSelectedLink(null);
      gesture.current = { kind: "connect", pointerId: e.pointerId, start: p, from, moved: false };
      root.setPointerCapture(e.pointerId);
      setConnect(connectTo(from, world));
      return;
    }
    // An arrow: selected (Delete removes it); a free one's body also drags it.
    const linkEl = target.closest<SVGElement>("[data-link-id]");
    if (linkEl && !cardEl && toolRef.current !== "arrow") {
      e.preventDefault();
      root.focus({ preventScroll: true });
      if (selectedRef.current.size) commitSelection([]);
      const id = Number(linkEl.dataset.linkId);
      setSelectedLink(id);
      const shape = arrowShapes(boardRef.current).get(id);
      if (shape && !shape.link) {
        gesture.current = { kind: "arrow-body", pointerId: e.pointerId, start: p, arrow: shape, moved: false };
        root.setPointerCapture(e.pointerId);
      }
      return;
    }
    if (selectedLinkRef.current !== null) setSelectedLink(null);
    const current = toolRef.current;
    if (current === "arrow") {
      e.preventDefault();
      root.focus({ preventScroll: true });
      const pending = arrowFromRef.current;
      if (pending !== null) {
        // The second click: the arrow ends here (a card, or this point). The tool stays on for the next arrow.
        finishArrow(pending, world);
        chooseTool(toolAfterUse("arrow"));
        return;
      }
      // Drawn from the card pressed on, or from this point of the empty board.
      const from = cardEl ? cardEnd(Number(cardEl.dataset.cardId)) : { card: null, x: Math.round(world.x), y: Math.round(world.y) };
      gesture.current = { kind: "connect", pointerId: e.pointerId, start: p, from, moved: false };
      root.setPointerCapture(e.pointerId);
      setConnect(connectTo(from, world));
      return;
    }
    const places = placesOnClick(current);
    if (places && !cardEl) {
      e.preventDefault();
      // The tool stays on (toolAfterUse): the next click on the board places another, until Escape, V or another tool.
      newNoteAt(world, places);
      return;
    }
    // A note or text tool pressed on a card: the card is selected as usual, and the tool stays on.
    if (cardEl) {
      const id = Number(cardEl.dataset.cardId);
      const additive = e.shiftKey || e.metaKey || e.ctrlKey;
      let ids: Set<number>;
      if (additive) {
        ids = new Set(selectedRef.current);
        if (ids.has(id)) ids.delete(id);
        else ids.add(id);
        commitSelection(ids);
      } else if (!selectedRef.current.has(id)) {
        ids = new Set([id]);
        commitSelection(ids);
      } else ids = selectedRef.current;
      if (!ids.has(id)) return;
      const editingId = noteRef.current?.cardId;
      const dragIds = [...ids].filter((i) => i !== editingId);
      const origins = new Map<number, Point>();
      for (const c of boardRef.current.cards) if (dragIds.includes(c.id)) origins.set(c.id, rectFor(c));
      gesture.current = { kind: "drag", pointerId: e.pointerId, start: p, ids: dragIds, origins, moved: false, clicked: id, narrow: !additive && ids.size > 1, additive };
      root.setPointerCapture(e.pointerId);
      return;
    }
    // The empty board: a marquee (Shift or ⌘ adds to what is selected).
    e.preventDefault();
    root.focus({ preventScroll: true });
    const base = e.shiftKey || e.metaKey || e.ctrlKey ? new Set(selectedRef.current) : new Set<number>();
    gesture.current = { kind: "marquee", pointerId: e.pointerId, start: p, base };
    root.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g) {
      // The Arrow tool after its first click: the arrow follows the pointer until the second.
      const pending = arrowFromRef.current;
      if (pending !== null && toolRef.current === "arrow") setConnect(connectTo(pending, screenToWorld(viewRef.current, localPoint(e))));
      return;
    }
    if (g.pointerId !== e.pointerId) return;
    const p = localPoint(e);
    const v = viewRef.current;
    if (g.kind === "connect") {
      if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) >= DRAG_SLOP) g.moved = true;
      setConnect(connectTo(g.from, screenToWorld(v, p)));
      return;
    }
    if (g.kind === "arrow-end" || g.kind === "arrow-body") {
      if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) < DRAG_SLOP) return;
      g.moved = true;
      const world = screenToWorld(v, p);
      if (g.kind === "arrow-body") {
        const moved = shiftFreeEnds(g.arrow.from, g.arrow.to, (p.x - g.start.x) / v.zoom, (p.y - g.start.y) / v.zoom);
        setArrowEdit({ id: g.arrow.id, ...moved, target: null });
        return;
      }
      // The dragged end follows the pointer, snapping to a card under it (never the one the other end is on).
      const other = g.end === "from" ? g.arrow.to : g.arrow.from;
      const target = cardAt(cardRects(), world, SNAP_PX / v.zoom, other.card ?? undefined);
      const end: EndAt = target !== null ? cardEnd(target) : { card: null, x: world.x, y: world.y };
      setArrowEdit({ id: g.arrow.id, from: g.end === "from" ? end : g.arrow.from, to: g.end === "to" ? end : g.arrow.to, target });
      return;
    }
    if (g.kind === "pan") {
      setView({ ...g.view, x: g.view.x + p.x - g.start.x, y: g.view.y + p.y - g.start.y });
      return;
    }
    if (g.kind === "marquee") {
      const box = rectBetween(g.start, p);
      if (!marqueeRef.current && box.w < DRAG_SLOP && box.h < DRAG_SLOP) return;
      setMarquee(box);
      const a = screenToWorld(v, { x: box.x, y: box.y });
      const world = { x: a.x, y: a.y, w: box.w / v.zoom, h: box.h / v.zoom };
      const hits = marqueeHits(cardRects(), world);
      const next = new Set([...g.base, ...hits]);
      setSelected(next);
      selectedRef.current = next;
      return;
    }
    const dx = (p.x - g.start.x) / v.zoom;
    const dy = (p.y - g.start.y) / v.zoom;
    if (g.kind === "resize") {
      const w = Math.min(CARD_MAX.w, Math.max(CARD_MIN.w, Math.round((g.orig.w + dx) / LAYOUT_GRID) * LAYOUT_GRID));
      const h = Math.min(CARD_MAX.h, Math.max(CARD_MIN.h, Math.round((g.orig.h + dy) / LAYOUT_GRID) * LAYOUT_GRID));
      setLive(new Map([[g.id, { ...g.orig, w, h }]]));
      return;
    }
    if (!g.moved) {
      if (Math.hypot(p.x - g.start.x, p.y - g.start.y) < DRAG_SLOP || g.ids.length === 0) return;
      g.moved = true;
      setMoving(new Set(g.ids));
    }
    const next = new Map<number, Rect>();
    for (const c of boardRef.current.cards) {
      const o = g.origins.get(c.id);
      if (!o) continue;
      next.set(c.id, { x: Math.round((o.x + dx) / LAYOUT_GRID) * LAYOUT_GRID, y: Math.round((o.y + dy) / LAYOUT_GRID) * LAYOUT_GRID, w: c.w, h: c.h });
    }
    setLive(next);
    // Held over another card for a moment: letting go stacks onto it (boardStacks.ts).
    const pointer = screenToWorld(v, p);
    const under = cardAt(cardRects().filter((r) => !g.ids.includes(r.id)), pointer, 0);
    const { aim } = stackAim(aimRef.current, under, performance.now());
    if (aim?.target !== aimRef.current?.target) {
      window.clearTimeout(aimTimer.current);
      if (stackTargetRef.current !== null) setStackTarget(null);
      if (aim) {
        const target = aim.target;
        aimTimer.current = window.setTimeout(() => {
          if (aimRef.current?.target === target && gesture.current?.kind === "drag") setStackTarget(target);
        }, STACK_HOLD_MS);
      }
    }
    aimRef.current = aim;
  };

  const endGesture = (e: React.PointerEvent<HTMLDivElement>, cancelled = false) => {
    const g = gesture.current;
    if (!g || g.pointerId !== e.pointerId) return;
    gesture.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    setMoving(null);
    if (g.kind === "pan") {
      setPanning(false);
      return;
    }
    if (g.kind === "connect") {
      const p = localPoint(e);
      const world = screenToWorld(viewRef.current, p);
      if (!cancelled && g.moved && finishArrow(g.from, world)) {
        // Let go on a card (a link) or anywhere else (an arrow ending there).
        setConnect(null);
        setArrowFrom(null);
      } else if (!cancelled && !g.moved && toolRef.current === "arrow") {
        // A click with the Arrow tool: the arrow starts here; the next click (on a card or anywhere) ends it.
        setArrowFrom(g.from);
        setConnect(connectTo(g.from, world));
      } else {
        // Cancelled, or let go where it started: nothing is made.
        setConnect(null);
        setArrowFrom(null);
      }
      return;
    }
    if (g.kind === "arrow-end" || g.kind === "arrow-body") {
      const edit = arrowEditRef.current;
      if (cancelled || !g.moved || !edit) {
        setArrowEdit(null);
        return;
      }
      let ops: ClientOp[] = [];
      if (g.kind === "arrow-body") {
        const v = viewRef.current;
        const p = localPoint(e);
        const dx = Math.round((p.x - g.start.x) / v.zoom);
        const dy = Math.round((p.y - g.start.y) / v.zoom);
        if (dx || dy) ops = [{ op: "arrow-move", arrow: g.arrow.id, dx, dy }];
      } else {
        const world = screenToWorld(viewRef.current, localPoint(e));
        const other = g.end === "from" ? g.arrow.to : g.arrow.from;
        const next = dropEnd(cardRects(), world, SNAP_PX / viewRef.current.zoom, other.card);
        ops = endMoveOps(g.arrow, g.end, next, boardRef.current.cards);
        // Held where it was let go (snapped to its card) until the board is read again.
        if (ops.length) setArrowEdit({ id: g.arrow.id, from: g.end === "from" ? next : g.arrow.from, to: g.end === "to" ? next : g.arrow.to, target: null });
      }
      if (ops.length) onOps(ops);
      else setArrowEdit(null);
      return;
    }
    if (g.kind === "marquee") {
      if (!marqueeRef.current && !cancelled) {
        // A click on the empty board: nothing selected (unless Shift or ⌘ was held).
        commitSelection(g.base);
      } else commitSelection(selectedRef.current);
      setMarquee(null);
      return;
    }
    const placed = liveRef.current;
    setLive(null);
    // A drag held over another card long enough: the dragged cards (and any piled under them) go onto it.
    const stackOnto = g.kind === "drag" ? stackTargetRef.current : null;
    clearAim();
    if (g.kind === "drag" && g.moved && !cancelled && stackOnto !== null) {
      const onto = boardRef.current.cards.find((c) => c.id === stackOnto);
      const piled = cardsToStack(g.ids, boardRef.current.cards).filter((c) => c.id !== stackOnto);
      if (onto && piled.length) {
        setHeld(new Map(piled.map((c) => [c.id, { x: onto.x, y: onto.y, w: c.w, h: c.h }])));
        onOps([{ op: "stack", cards: piled.map((c) => c.number), onto: onto.number }]);
        commitSelection([piled[piled.length - 1].id]);
        return;
      }
    }
    if (g.kind === "resize") {
      const r = placed?.get(g.id);
      if (!cancelled && r && !sameRect(r, g.orig)) {
        setHeld(new Map([[g.id, r]]));
        onMove([{ card: g.id, x: r.x, y: r.y, w: r.w, h: r.h }]);
      }
      return;
    }
    if (g.moved && placed && !cancelled) {
      const moves = [...placed].filter(([id, r]) => {
        const o = g.origins.get(id);
        return o && (o.x !== r.x || o.y !== r.y);
      });
      if (moves.length) {
        setHeld(new Map(moves));
        onMove(moves.map(([card, r]) => ({ card, x: r.x, y: r.y })));
      }
      return;
    }
    // A plain click on a pile opens it (a drag moves it instead).
    const opens = opensStack({ moved: g.moved, additive: g.additive, cancelled }, boardRef.current.cards.find((c) => c.id === g.clicked), stacksRef.current, toolRef.current);
    if (opens) {
      commitSelection([g.clicked]);
      setFan(opens);
    } else if (!g.moved && g.narrow) commitSelection([g.clicked]);
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    // The root holds pointer capture during a press, and Chrome then sends the dblclick to the root: what was
    // double-clicked is what is under the pointer.
    const target = document.elementFromPoint(e.clientX, e.clientY) ?? (e.target as Element);
    if (!rootRef.current?.contains(target) || fanRef.current !== null || target.closest(".board-stack")) return;
    if (interactive(target) || target.closest("[data-resize], .bcard-note-editor")) return;
    const cardEl = target.closest<HTMLElement>("[data-card-id]");
    if (cardEl) {
      const card = boardRef.current.cards.find((c) => c.id === Number(cardEl.dataset.cardId));
      if (!card) return;
      // A pile was opened by the first click; a note whose text is cut off opens larger; anything else is edited.
      if (card.stack && stacksRef.current.has(card.stack)) return;
      if (clippedNote(card)) expandNote(card);
      else edit(card);
      return;
    }
    // A double-click on an arrow (or its label) types its label.
    const linkEl = target.closest<SVGElement>("[data-link-id]");
    if (linkEl) {
      editLabel(Number(linkEl.dataset.linkId));
      return;
    }
    if (target.closest("[data-arrow-end]") || toolRef.current === "arrow") return;
    newNoteAt(screenToWorld(viewRef.current, localPoint(e)));
  };

  // ── Context menus ──
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [clip, setClip] = useState<Clip>({ state: "unknown" });
  const closeMenu = useCallback(() => setMenu(null), []);
  const cardElement = (id: number) => rootRef.current?.querySelector<HTMLElement>(`[data-card-id="${id}"]`) ?? null;

  /** A card's menu: about the selection when the card is in it, else the card alone, which becomes the selection. */
  const openCardMenu = (id: number, at: Point, returnTo: HTMLElement | null) => {
    const ids = contextSelection(id, [...selectedRef.current]);
    if (ids.length !== selectedRef.current.size || ids.some((i) => !selectedRef.current.has(i))) commitSelection(ids);
    setMenu({ type: "cards", at, ids, returnTo });
  };

  const openPaneMenu = (at: Point, returnTo: HTMLElement | null) => {
    const r = rootRef.current!.getBoundingClientRect();
    setMenu({ type: "pane", at, worldAt: screenToWorld(viewRef.current, { x: at.x - r.left, y: at.y - r.top }), returnTo });
    setClip({ state: canReadClipboard() ? "unknown" : "none" });
    // Read now only where it is already allowed (asking would put a permission prompt over a menu); otherwise Paste
    // stays offered and reading waits for the click.
    void (async () => {
      if (!canReadClipboard()) return;
      try {
        const status = await navigator.permissions?.query({ name: "clipboard-read" as PermissionName });
        if (status?.state === "denied") return setClip({ state: "none" });
        if (status?.state !== "granted") return;
        const text = await navigator.clipboard.readText();
        setClip(text.trim() ? { state: "text", text } : { state: "none" });
      } catch {
        // A browser without that permission's name: Paste stays offered.
      }
    })();
  };

  const paste = async (at: Point) => {
    let text = clip.state === "text" ? clip.text : "";
    if (!text) {
      try {
        text = await navigator.clipboard.readText();
      } catch {
        text = "";
      }
    }
    if (text.trim()) onPasteAt(text, at);
  };

  // ── Dropping and pasting files, addresses and Rye's own rows ──────────────
  // A calm highlight while something the board takes is dragged over it; the cards are made on the drop.
  const [dropping, setDropping] = useState(false);
  const onDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!onDropItems || !canDrop(e.dataTransfer.types) || !e.currentTarget.contains(e.target as globalThis.Node)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!dropping) setDropping(true);
  };
  const onDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as globalThis.Node | null)) setDropping(false);
  };
  const onDrop = (e: React.DragEvent<HTMLDivElement>) => {
    setDropping(false);
    if (!onDropItems || !canDrop(e.dataTransfer.types) || !e.currentTarget.contains(e.target as globalThis.Node)) return;
    e.preventDefault();
    const at = screenToWorld(viewRef.current, localPoint(e));
    const item = readDrop<File>(e.dataTransfer);
    if (item) onDropItems(item, at);
    else {
      // Plain text that isn't one address: a note, as a paste makes.
      const text = e.dataTransfer.getData("text/plain");
      if (text.trim()) onPasteAt(text, snapToGrid(at));
    }
    rootRef.current?.focus({ preventScroll: true });
  };
  // ⌘V while the board has focus (not while a note is typed): an image or file, an address, else the text as a note.
  const onPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (!onDropItems || typing(e.target) || !e.currentTarget.contains(e.target as globalThis.Node)) return;
    const data = e.clipboardData;
    const item = readDrop<File>(data);
    const at = centreAt();
    if (item) {
      e.preventDefault();
      onDropItems(item, { x: at.x - 120, y: at.y - 90 });
      return;
    }
    const text = data.getData("text/plain");
    if (text.trim()) {
      e.preventDefault();
      onPasteAt(text, snapToGrid({ x: at.x - 120, y: at.y - 100 }));
    }
  };

  const onContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    // A right-click in a portal (the larger note, a menu) isn't on the board.
    if (!e.currentTarget.contains(e.target as globalThis.Node)) return;
    // The browser's own menu never shows on the board: every right-click there is one of ours, or nothing.
    e.preventDefault();
    const target = e.target as Element;
    if (target.closest(".bcard-note-editor, .board-zoom, .board-dock, .board-stack")) return;
    const at = { x: e.clientX, y: e.clientY };
    const cardEl = target.closest<HTMLElement>("[data-card-id]");
    if (cardEl) {
      setSelectedLink(null);
      return openCardMenu(Number(cardEl.dataset.cardId), at, cardEl);
    }
    // An arrow's line, or the selected arrow's end handle.
    const linkEl = target.closest<SVGElement>("[data-link-id]");
    const linkId = linkEl ? Number(linkEl.dataset.linkId) : target.closest("[data-arrow-end]") ? selectedLinkRef.current : null;
    if (linkId !== null) {
      if (selectedRef.current.size) commitSelection([]);
      setSelectedLink(linkId);
      return setMenu({ type: "link", at, linkId });
    }
    setSelectedLink(null);
    openPaneMenu(at, null);
  };

  // ── Keys ──
  const keyTimer = useRef<number | undefined>(undefined);
  const keyMoves = useRef(new Map<number, Rect>());
  useEffect(() => () => {
    window.clearTimeout(keyTimer.current);
    window.clearTimeout(easeTimer.current);
  }, []);

  const selectedCards = () => boardRef.current.cards.filter((c) => selectedRef.current.has(c.id));

  /** Remove, then keep focus on the board (the focused card is gone), so ⌘Z brings the cards straight back. */
  const removeCards = (cards: BoardCard[]) => {
    onRemove(cards);
    rootRef.current?.focus({ preventScroll: true });
  };

  const onKeyDownCapture = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // Keys from the context menu (a portal, so a React child here) are the menu's.
    if (!e.currentTarget.contains(e.target as globalThis.Node)) return;
    if (typing(e.target)) return;
    // An opened stack: Escape closes it; every other key is its own (StackView), never the board's under it.
    if (fanRef.current !== null) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeStack();
      }
      return;
    }
    if (isMenuKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      const own = (e.target as HTMLElement).closest<HTMLElement>("[data-card-id]");
      const id = own ? Number(own.dataset.cardId) : [...selectedRef.current][0];
      const el = own ?? (id !== undefined ? cardElement(id) : null);
      if (el && id !== undefined && Number.isFinite(id)) {
        const r = el.getBoundingClientRect();
        openCardMenu(id, { x: Math.round(r.left + Math.min(24, r.width / 2)), y: Math.round(r.top + Math.min(28, r.height / 2)) }, el);
      } else if (rootRef.current) {
        const r = rootRef.current.getBoundingClientRect();
        openPaneMenu({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }, e.target as HTMLElement);
      }
      return;
    }
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) {
      e.preventDefault();
      onUndo();
      return;
    }
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      commitSelection(boardRef.current.cards.filter((c) => !hiddenRef.current.has(c.id)).map((c) => c.id));
      return;
    }
    // Escape: back to Select (dropping an arrow half drawn), then the selected arrow, then the cards.
    if (e.key === "Escape") {
      if (toolRef.current !== "select" || arrowFromRef.current !== null) {
        e.preventDefault();
        chooseTool("select");
        return;
      }
      if (selectedLinkRef.current !== null) {
        e.preventDefault();
        setSelectedLink(null);
        return;
      }
      if (selectedRef.current.size) {
        e.preventDefault();
        commitSelection([]);
      }
      return;
    }
    const pick = toolForKey(e);
    if (pick && !e.shiftKey) {
      e.preventDefault();
      chooseTool(pick);
      return;
    }
    // A selected arrow: Delete or Backspace removes it (⌘Z puts it back).
    if ((e.key === "Delete" || e.key === "Backspace") && selectedLinkRef.current !== null) {
      e.preventDefault();
      e.stopPropagation();
      const id = selectedLinkRef.current;
      const link = boardRef.current.links.find((l) => l.id === id);
      setSelectedLink(null);
      if (link) {
        const numberOf = (cardId: number) => boardRef.current.cards.find((c) => c.id === cardId)?.number;
        onOps(relinkOps(link, null, boardRef.current.links, numberOf));
      } else if (boardRef.current.arrows?.some((a) => a.id === id)) onOps([{ op: "arrow-remove", arrow: id }]);
      return;
    }
    const cards = selectedCards();
    if (!cards.length) return;
    if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      e.stopPropagation();
      removeCards(cards);
      return;
    }
    if (e.key === "Enter" && cards.length === 1) {
      e.preventDefault();
      e.stopPropagation();
      // A pile opens; any other card is edited.
      const pile = cards[0].stack && stacksRef.current.has(cards[0].stack) ? cards[0].stack : null;
      if (pile) setFan(pile);
      else edit(cards[0]);
      return;
    }
    const step = LAYOUT_GRID * (e.shiftKey ? 5 : 1);
    const delta = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (!delta) return;
    e.preventDefault();
    e.stopPropagation();
    const next = new Map(held);
    for (const c of cards) {
      const r = keyMoves.current.get(c.id) ?? next.get(c.id) ?? rectOf(c);
      const moved = { ...r, x: r.x + delta[0], y: r.y + delta[1] };
      keyMoves.current.set(c.id, moved);
      next.set(c.id, moved);
    }
    setHeld(next);
    window.clearTimeout(keyTimer.current);
    keyTimer.current = window.setTimeout(() => {
      const moves = [...keyMoves.current].map(([card, r]) => ({ card, x: r.x, y: r.y }));
      keyMoves.current.clear();
      if (moves.length) onMove(moves);
    }, 450);
  };

  // A card focused from the keyboard is the selection (a click selects on its own).
  const onCardFocus = useCallback((id: number, el: HTMLElement) => {
    if (!el.matches(":focus-visible") || (selectedRef.current.size === 1 && selectedRef.current.has(id))) return;
    commitSelection([id]);
  }, [commitSelection]);

  // ── Drawing ──
  const cards = board.cards;
  const rects = useMemo(() => {
    const out = new Map<number, Rect>();
    for (const c of cards) out.set(c.id, rectFor(c));
    // A card under a pile's cover is where the pile is: its links are drawn to the pile.
    for (const list of stacks.values()) {
      const top = out.get(list[0].id)!;
      for (const c of list.slice(1)) out.set(c.id, top);
    }
    return out;
  }, [cards, rectFor, stacks]);

  const zoom = view.zoom;
  // The arrow being changed is drawn as the free arrows are (where it is being put), not as its link. A link between
  // two cards of one pile isn't drawn (both ends are the pile).
  const editId = arrowEdit?.id ?? null;
  const links = useMemo(
    () => drawLinks(board.links.filter((l) => l.id !== editId && rects.get(l.from) !== rects.get(l.to)), rects, zoom),
    [board.links, rects, zoom, editId],
  );
  const freeArrows = useMemo(() => drawArrows(board.arrows ?? [], arrowEdit, rects, zoom), [board.arrows, arrowEdit, rects, zoom]);
  drawnEnds.current = new Map([...links.paths.map((l) => [l.id, l] as const), ...freeArrows.paths.map((a) => [a.id, a] as const)].map(([id, d]) => [id, { start: d.start, tip: d.tip, mid: d.mid }]));
  const charts = useMemo(() => new Map(cards.map((c) => [c.id, chartSpecFor(c, cards, board.links)])), [cards, board.links]);
  const facts = useMemo(() => cardFacts(cards, board.links), [cards, board.links]);
  // A note typed in place is drawn by its editor; one typed in the larger view stays drawn on the board.
  const editingId = noteEdit && !noteEdit.expanded ? noteEdit.cardId : null;
  const fanList = fan !== null ? stacks.get(fan) : undefined;
  const fanTop = fanList ? rects.get(fanList[0].id) : undefined;
  // The pile on screen (the opened stack's cards come from it and go back to it).
  const fanPile: Rect | null = fanTop ? { x: view.x + fanTop.x * zoom, y: view.y + fanTop.y * zoom, w: fanTop.w * zoom, h: fanTop.h * zoom } : null;
  const noteCard = editingId !== null ? cards.find((c) => c.id === editingId) : undefined;
  const noteRect: Rect | null = noteEdit ? (noteCard ? rects.get(noteCard.id)! : { ...noteEdit.at, ...CARD_SIZES[noteEdit.kind] }) : null;
  const grid = gridSpacing(LAYOUT_GRID, zoom);
  const shownLink = selectedLink !== null && drawnEnds.current.has(selectedLink) ? selectedLink : null;
  const shownEnds = shownLink !== null ? drawnEnds.current.get(shownLink)! : null;
  const drawing = connect ? liveArrow(connect, rects, zoom) : null;
  const sourceId = connect?.from.card ?? arrowFrom?.card ?? null;
  const targetId = connect?.target ?? arrowEdit?.target ?? null;

  return (
    <div
      ref={rootRef}
      className={`board-canvas tool-${tool}${space || panning ? " is-hand" : ""}${panning ? " is-panning" : ""}${moving ? " is-gesturing" : ""}${connect ? " is-connecting" : ""}`}
      tabIndex={0}
      role="region"
      aria-roledescription="board"
      aria-label={`${board.title}: ${cards.length} card${cards.length === 1 ? "" : "s"}. Double-click to add a note.`}
      style={{ backgroundSize: `${grid}px ${grid}px`, backgroundPosition: `${view.x}px ${view.y}px` }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => endGesture(e)}
      onPointerCancel={(e) => endGesture(e, true)}
      onLostPointerCapture={(e) => endGesture(e, true)}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      onKeyDownCapture={onKeyDownCapture}
      onDragEnter={onDragOver}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onPaste={onPaste}
    >
      {dropping && (
        <div className="board-drop-hint" aria-hidden="true">
          <span>Drop to add to board</span>
        </div>
      )}
      <div className={`board-world${easing ? " is-easing" : ""}`} style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`, ["--board-zoom" as string]: view.zoom }}>
        {links.paths.length > 0 && (
          <svg className="board-links" style={{ left: links.box.x, top: links.box.y, width: links.box.w, height: links.box.h }} viewBox={`${links.box.x} ${links.box.y} ${links.box.w} ${links.box.h}`} aria-hidden="true">
            {links.paths.map((l) => {
              const related = selected.has(l.from) || selected.has(l.to);
              return (
                <g key={l.id} className={`board-link${l.source ? " board-link--source" : ""}${shownLink === l.id ? " is-selected" : ""}${related ? " is-related" : ""}`}>
                  <path d={l.d} className="board-link-line" />
                  <path d={l.head} className="board-link-head" />
                  <path d={l.d} className="board-link-hit" data-link-id={l.id} />
                  {l.label && labelEdit?.id !== l.id && <ArrowLabel id={l.id} at={l.mid} text={l.label} zoom={zoom} />}
                </g>
              );
            })}
          </svg>
        )}
        {freeArrows.paths.length > 0 && (
          // The user's own arrows (a free end): plain, with a head, drawn under the cards like the links.
          <svg className="board-links" style={{ left: freeArrows.box.x, top: freeArrows.box.y, width: freeArrows.box.w, height: freeArrows.box.h }} viewBox={`${freeArrows.box.x} ${freeArrows.box.y} ${freeArrows.box.w} ${freeArrows.box.h}`} aria-hidden="true">
            {freeArrows.paths.map((a) => (
              <g key={a.id} className={`board-link board-link--free${shownLink === a.id ? " is-selected" : ""}${editId === a.id ? " is-editing" : ""}${editId === a.id && arrowEdit?.target !== null ? " is-snapped" : ""}`}>
                <path d={a.d} className="board-link-line" />
                <path d={a.head} className="board-link-head" />
                <path d={a.d} className="board-link-hit" data-link-id={a.id} />
                {a.label && labelEdit?.id !== a.id && <ArrowLabel id={a.id} at={a.mid} text={a.label} zoom={zoom} />}
              </g>
            ))}
          </svg>
        )}
        {cards.map((card) => {
          if (card.id === editingId || hidden.has(card.id)) return null;
          const pile = card.stack ? stacks.get(card.stack) : undefined;
          const rect = rects.get(card.id)!;
          // An opened pile's cards are in the overlay: only where it sits is marked (until they go back to it).
          const open = pile && fan === card.stack && !fanClosing;
          if (open) {
            return <div key={card.id} className="bcard-pile-slot" style={{ transform: `translate(${rect.x}px, ${rect.y}px)`, width: rect.w, height: rect.h }} aria-hidden="true" />;
          }
          // A pile (Wren's): up to three plain sheets behind the cover, leaning and set up and to alternate sides
          // (`pileBack`); hovering the pile lifts it and splays them wider (`pileSplay`, CSS `.bcard-pile:hover`).
          // The deepest is drawn first. The wrapper has no box (display: contents).
          const Wrap = pile ? "div" : React.Fragment;
          return (
            <Wrap key={card.id} {...(pile ? { className: "bcard-pile" } : {})}>
              {pile && (
                pile.slice(1, 1 + PILE_BACKS).map((under, i) => ({ under, depth: i + 1 })).reverse().map(({ under, depth }) => {
                  const rest = pileBack(depth, tilt);
                  const fan = pileSplay(rest);
                  return (
                    <div
                      key={under.id}
                      className={`bcard-peek${under.kind === "note" ? ` is-note tone-${noteColor(under)}` : ""}${moving?.has(card.id) ? " is-moving" : ""}`}
                      style={{
                        ["--rest" as string]: `translate(${rect.x + rest.dx}px, ${rect.y + rest.dy}px) rotate(${rest.rotate}deg)`,
                        // The whole pile lifts the same few screen pixels at any zoom (PILE_LIFT), the cover by CSS.
                        ["--fan" as string]: `translate(${rect.x + fan.dx}px, ${rect.y + fan.dy - PILE_LIFT / zoom}px) rotate(${fan.rotate}deg)`,
                        width: rect.w,
                        height: rect.h,
                      }}
                      aria-hidden="true"
                    />
                  );
                })
              )}
              <CardBox
                card={card}
                rect={rect}
                selected={selected.has(card.id)}
                moving={!!moving?.has(card.id)}
                linkRole={card.id === sourceId ? "source" : card.id === targetId ? "target" : null}
                origin={cardOrigin(card, agentName)}
                chart={charts.get(card.id)}
                stackCount={pile ? pile.length : 0}
                stackTarget={card.id === stackTarget}
                facts={facts.get(card.id)}
                lit={lit.has(card.id)}
                onSources={lightSources}
                onFocus={onCardFocus}
                onOpenFile={openFile}
                onExpand={expandById}
                onToggleTask={toggleNoteTask}
                tilt={tilt}
                born={born.has(card.id)}
              />
            </Wrap>
          );
        })}
        {drawing && (
          // The arrow being drawn, over the cards; it takes no pointer.
          <svg className="board-links board-link-live" style={{ left: 0, top: 0, width: 1, height: 1 }} aria-hidden="true">
            <g className={`board-link board-link--drawing${connect?.target !== null ? " is-snapped" : ""}`}>
              <path d={drawing.d} className="board-link-line" />
              <path d={arrowHead(drawing.tip, drawing.angle, HEAD_PX / zoom)} className="board-link-head" />
            </g>
          </svg>
        )}
        {shownEnds && !drawing && (
          // The selected arrow's ends, over the cards: drag one onto a card to attach it, anywhere else to free it.
          <svg className="board-links board-arrow-ends" style={{ left: 0, top: 0, width: 1, height: 1 }} aria-hidden="true">
            {(["from", "to"] as const).map((end) => {
              const at = end === "from" ? shownEnds.start : shownEnds.tip;
              return <circle key={end} cx={at.x} cy={at.y} r={END_DOT_PX / zoom} className="board-arrow-end" data-arrow-end={end} style={{ strokeWidth: 1.5 / zoom }} />;
            })}
          </svg>
        )}
        {labelEdit && (
          // An arrow's label being typed, at its middle, at the board's text size on screen.
          <input
            className="board-label-input"
            style={{ transform: `translate(${labelEdit.at.x}px, ${labelEdit.at.y}px) scale(${1 / zoom}) translate(-50%, -50%)` }}
            value={labelEdit.value}
            maxLength={BOARD_LINK_LABEL_CHARS}
            placeholder="Label"
            aria-label="The arrow's label (Enter saves, Escape cancels)"
            autoFocus
            onChange={(e) => setLabelEdit({ ...labelEdit, value: e.target.value })}
            onBlur={() => finishLabel(true)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                finishLabel(true);
              } else if (e.key === "Escape") {
                e.preventDefault();
                finishLabel(false);
              }
            }}
            onPointerDown={(e) => e.stopPropagation()}
          />
        )}
        {noteEdit && noteRect && !noteEdit.expanded && (
          <NoteEditor
            key={noteEdit.key}
            session={noteEdit}
            rect={noteRect}
            onText={onNoteText}
            onDone={(focus) => finishNote(focus)}
          />
        )}
      </div>
      {marquee && <div className="board-marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }} aria-hidden="true" />}
      {/* Wren's corner: zoom out, the level (fits the board), zoom in, then the ⓘ (arrows, keys, Card tilt). */}
      <div className="board-zoom board-glass" role="group" aria-label="Zoom and help">
        <button type="button" className="board-pill board-zoom-btn" onClick={() => setView(zoomAt(view, stepZoom(view.zoom, -1), { x: size.w / 2, y: size.h / 2 }))} disabled={view.zoom <= ZOOM_MIN + 1e-6} title="Zoom out" aria-label="Zoom out">
          <Minus size={14} aria-hidden="true" />
        </button>
        <button type="button" className="board-pill board-zoom-level" onClick={() => fit(true)} title="Fit the board to the view" aria-label={`Zoom ${zoomLabel(view.zoom)}: fit the board`}>
          {zoomLabel(view.zoom)}
        </button>
        <button type="button" className="board-pill board-zoom-btn" onClick={() => setView(zoomAt(view, stepZoom(view.zoom, 1), { x: size.w / 2, y: size.h / 2 }))} disabled={view.zoom >= ZOOM_MAX - 1e-6} title="Zoom in" aria-label="Zoom in">
          <Plus size={14} aria-hidden="true" />
        </button>
        <span className="board-glass-sep" aria-hidden="true" />
        <BoardHelpMenu />
      </div>
      <BoardDockBar
        tool={tool}
        chat={chat}
        onTool={(t) => {
          chooseTool(t);
          rootRef.current?.focus({ preventScroll: true });
        }}
      />
      {fanList && fanList.length > 1 && (
        <StackView
          cards={fanList}
          pile={fanPile}
          closing={fanClosing}
          onClosed={stackClosed}
          onClose={closeStack}
          onRename={(name) => onOps([{ op: "stack-name", card: fanList[0].number, name }])}
          onReorder={(card, index) => onOps([{ op: "stack-order", card: card.number, index }])}
          onUngroup={() => {
            onOps([{ op: "unstack", cards: fanList.map((c) => c.number) }]);
            setFan(null);
            rootRef.current?.focus({ preventScroll: true });
          }}
          onOpenCard={openInStack}
          onMenu={(card, at, el) => setMenu({ type: "cards", at, ids: [card.id], returnTo: el, stackView: true })}
          onTakeOut={(card, at) => takeOut(card, screenToWorld(viewRef.current, at))}
          onOpenFile={openFile}
          agentName={agentName}
          charts={charts}
          facts={facts}
        />
      )}
      {menu && (
        <BoardContextMenu
          menu={menu}
          board={board}
          clip={clip}
          scope={rootRef.current}
          onClose={closeMenu}
          actions={{
            edit: editInStack,
            ask: onAsk,
            pin: onPin,
            remove: removeCards,
            view: (card) => setViewing(card.id),
            addNote: (at) => newNoteAt(at),
            addText: (at) => newNoteAt(at, "text"),
            addQuestion: (at) => newNoteAt(at, "question"),
            label: (id) => editLabel(id),
            paste: (at) => void paste(at),
            fit: () => fit(true),
            ops: onOps,
            noteColorUsed: setNoteColorChoice,
            expand: expandNote,
            openStack: (card) => card.stack && setFan(card.stack),
            takeOut: (card) => {
              // Beside the pile, to its right, where it can be seen once the stack closes.
              const top = fanTop;
              takeOut(card, top ? { x: top.x + top.w + 2 * LAYOUT_GRID, y: top.y } : { x: card.x, y: card.y });
            },
            stack: (picked) => {
              // Onto the first in reading order (top, then left); the rest, with anything piled under them, on top.
              const ordered = [...picked].sort((a, b) => a.y - b.y || a.x - b.x);
              const onto = ordered[0];
              const piled = cardsToStack(ordered.slice(1).map((c) => c.id), board.cards).filter((c) => c.id !== onto.id && (!onto.stack || c.stack !== onto.stack));
              if (piled.length) onOps([{ op: "stack", cards: piled.map((c) => c.number), onto: onto.number }]);
            },
            unstack: (picked) => {
              const all = cardsToStack(picked.map((c) => c.id), board.cards).filter((c) => c.stack);
              if (all.length) onOps([{ op: "unstack", cards: all.map((c) => c.number) }]);
              setFan(null);
            },
            upload: (at) => {
              uploadAt.current = at;
              uploadRef.current?.click();
            },
            pick: (kind, worldAt, screenAt, returnTo) => setPicker({ kind, worldAt, screenAt, returnTo }),
          }}
        />
      )}
      {picker && onDropItems && (
        <BoardLinkPicker
          kind={picker.kind}
          at={picker.screenAt}
          excludeChat={board.chatId}
          scope={rootRef.current}
          returnFocus={picker.returnTo ?? rootRef.current}
          onClose={() => setPicker(null)}
          onPick={(target) => onDropItems({ kind: "ref", target }, picker.worldAt)}
        />
      )}
      <input
        ref={uploadRef}
        type="file"
        multiple
        hidden
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (files.length && onDropItems) onDropItems({ kind: "files", files }, uploadAt.current);
          rootRef.current?.focus({ preventScroll: true });
        }}
      />
      {expanded !== null && (() => {
        const card = board.cards.find((c) => c.id === expanded);
        if (!card) return null;
        const session = noteEdit?.expanded && noteEdit.cardId === card.id ? noteEdit : null;
        return (
          <ExpandedNote
            card={card}
            editing={session ? { text: session.text, closing: session.closing } : null}
            onEdit={() => editNote(card, true)}
            onText={onNoteText}
            onDone={() => finishNote()}
            onClose={closeExpanded}
          />
        );
      })()}
      {viewing !== null && (() => {
        const card = board.cards.find((c) => c.id === viewing);
        if (card?.kind === "image" && card.data.attachment) return <ImageViewer card={card} onClose={() => setViewing(null)} />;
        return card?.data.result ? <ResultViewer result={card.data.result} title={card.title} onClose={() => setViewing(null)} /> : null;
      })()}
    </div>
  );
});

export default BoardCanvas;

interface DrawnLink {
  id: number;
  from: number;
  to: number;
  /** A source (drawn from the source into the note citing it) or a plain arrow. */
  source: boolean;
  label: string;
  d: string;
  mid: Point;
  /** Where the link's `from` and `to` ends are drawn (the selected arrow's end handles). */
  start: Point;
  tip: Point;
  head: string;
}

/**
 * The links as arrows in board coordinates, and the box the SVG covers (so every path is inside it and can be hit).
 * Ends sharing a card's side are spread along it, ordered by where the other card is, so arrows don't cross there.
 * Heads are `HEAD_PX` on screen whatever the zoom.
 */
function drawLinks(rows: readonly BoardLink[], rects: Map<number, Rect>, zoom: number) {
  const paths: DrawnLink[] = [];
  const routes: Array<{ l: BoardLink; a: Rect; b: Rect; source: Side; target: Side; flip: boolean }> = [];
  for (const row of rows) {
    // A chart's result is its "from c4" line, not an arrow.
    if (row.kind === "from") continue;
    // A source runs from the source into the note that cites it (the row is note → source).
    const flip = row.kind === "source";
    const l = flip ? { ...row, from: row.to, to: row.from } : row;
    const a = rects.get(l.from);
    const b = rects.get(l.to);
    if (!a || !b) continue;
    routes.push({ l, a, b, flip, ...arrowSides(a, b) });
  }
  // Each card side's ends, in order along the side (by the other card's middle).
  const ends = new Map<string, Array<{ route: number; end: "s" | "t"; along: number }>>();
  routes.forEach((r, i) => {
    const add = (card: number, side: Side, other: Rect, end: "s" | "t") => {
      const key = `${card}:${side}`;
      const along = side === "left" || side === "right" ? other.y + other.h / 2 : other.x + other.w / 2;
      const list = ends.get(key) ?? [];
      list.push({ route: i, end, along });
      ends.set(key, list);
    };
    add(r.l.from, r.source, r.b, "s");
    add(r.l.to, r.target, r.a, "t");
  });
  const slot = new Map<string, Point>();
  for (const [key, list] of ends) {
    const [card, side] = key.split(":") as [string, Side];
    const rect = rects.get(Number(card))!;
    list.sort((p, q) => p.along - q.along || p.route - q.route);
    list.forEach((e, i) => slot.set(`${e.route}:${e.end}`, sideSlot(rect, side, i, list.length)));
  }
  const head = HEAD_PX / zoom;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  routes.forEach((r, i) => {
    const { l, a, b, flip } = r;
    const start = slot.get(`${i}:s`)!;
    const tip = slot.get(`${i}:t`)!;
    const path = arrowPath(start, r.source, tip, r.target, head);
    paths.push({
      id: l.id,
      from: flip ? l.to : l.from,
      to: flip ? l.from : l.to,
      source: flip,
      label: l.label,
      d: path.d,
      mid: path.mid,
      start: flip ? tip : start,
      tip: flip ? start : tip,
      head: arrowHead(path.tip, path.angle, head),
    });
    for (const r of [a, b]) {
      x0 = Math.min(x0, r.x);
      y0 = Math.min(y0, r.y);
      x1 = Math.max(x1, r.x + r.w);
      y1 = Math.max(y1, r.y + r.h);
    }
  });
  // Curves bow out up to 160px past their cards.
  const pad = 200;
  return { paths, box: paths.length ? { x: x0 - pad, y: y0 - pad, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 } : { x: 0, y: 0, w: 0, h: 0 } };
}

/** An arrow's label at its middle, the board's text size on screen at any zoom; a double-click on it edits it. */
function ArrowLabel({ id, at, text, zoom }: { id: number; at: Point; text: string; zoom: number }) {
  return (
    <text x={at.x} y={at.y} className="board-link-label" data-link-id={id} textAnchor="middle" dominantBaseline="central" style={{ fontSize: 12 / zoom, strokeWidth: 5 / zoom }}>
      {text}
    </text>
  );
}

/**
 * The user's arrows with a free end (and the arrow being changed, where it is being put), in board coordinates, and
 * the box their SVG covers. Each end is on its card (following it as it moves) or at its point (`arrowRoute`).
 */
function drawArrows(arrows: readonly BoardArrow[], edit: ArrowEdit | null, rects: Map<number, Rect>, zoom: number) {
  const head = HEAD_PX / zoom;
  const list: Array<{ id: number; from: EndAt; to: EndAt; label?: string }> = arrows.filter((a) => a.id !== edit?.id);
  if (edit) list.push(edit);
  const paths: Array<{ id: number; d: string; head: string; start: Point; tip: Point; mid: Point; label: string }> = [];
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const a of list) {
    const route = arrowRoute(a.from, a.to, rects, head);
    if (!route) continue;
    paths.push({ id: a.id, d: route.d, head: arrowHead(route.tip, route.angle, head), start: route.start, tip: route.tip, mid: route.mid, label: a.label ?? "" });
    for (const p of [route.start, route.tip]) {
      x0 = Math.min(x0, p.x);
      y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x);
      y1 = Math.max(y1, p.y);
    }
  }
  // Curves bow out up to 120px past their ends.
  const pad = 160;
  return { paths, box: paths.length ? { x: x0 - pad, y: y0 - pad, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 } : { x: 0, y: 0, w: 0, h: 0 } };
}

/** The arrow being drawn: to the card it has snapped to (as it will be drawn once made), else to the pointer. */
function liveArrow(c: Connect, rects: Map<number, Rect>, zoom: number) {
  const head = HEAD_PX / zoom;
  return arrowRoute(c.from, c.target !== null ? cardEnd(c.target) : { card: null, x: c.to.x, y: c.to.y }, rects, head);
}

const PORT_SIDES: readonly Side[] = ["top", "right", "bottom", "left"];

/**
 * One card on the surface: its face where its rect says, a focusable group, a resize corner while selected, and a
 * dot on each side (shown while the pointer is over it or it is selected) to draw an arrow from. A note, picture, link
 * or file leans a little (`cardTilt`, by "Card tilt"), straightening while it is selected, moved or focused (CSS).
 */
const CardBox = memo(
  function CardBox({ card, rect, selected, moving, linkRole, origin, chart, stackCount, stackTarget, facts, lit, onSources, onFocus, onOpenFile, onExpand, onToggleTask, tilt, born }: {
    /** Just arrived: it grows into place. */
    born: boolean;
    /** A task's box on a note clicked. */
    onToggleTask: (card: BoardCard, index: number) => void;
    /** "Card tilt", 0…1. */
    tilt: number;
    /** Its sources, "No source yet", a chart's result. */
    facts?: CardFacts;
    /** One of the sources a note's "2 sources" is showing. */
    lit: boolean;
    onSources: (card: BoardCard) => void;
    onOpenFile: (card: BoardCard) => void;
    /** A note's open-larger control. */
    onExpand: (id: number) => void;
    /** How many cards the pile this card tops holds (0: not a pile). */
    stackCount: number;
    /** A dragged card held over this one: letting go stacks onto it. */
    stackTarget: boolean;
    card: BoardCard;
    rect: Rect;
    selected: boolean;
    moving: boolean;
    /** The arrow being drawn starts here, or would end here. */
    linkRole: "source" | "target" | null;
    origin: string;
    chart?: string;
    onFocus: (id: number, el: HTMLElement) => void;
  }) {
    const kindName = card.kind === "note" && (card.mark === "question" || card.mark === "answered") ? "Question" : KIND_NAMES[card.kind];
    const label = `${kindName} ${cardRef(card.number)}: ${cardLabel(card, 80)}${stackCount ? `, on top of a stack of ${stackCount} (Enter opens it)` : ""}${card.pinned ? ", pinned" : ""}${selected ? ", selected" : ""}`;
    const kindClass = card.kind === "text" ? " bcard--textlabel" : card.kind === "note" ? ` bcard--note tone-${noteColor(card)}` : card.kind === "image" ? " bcard--photo" : "";
    const style: React.CSSProperties = { transform: `translate(${rect.x}px, ${rect.y}px)`, width: rect.w, height: rect.h };
    const lean = stackCount ? 0 : cardTilt(card, tilt);
    if (lean) (style as Record<string, string | number>)["--tilt"] = `${lean}deg`;
    return (
      <div
        className={`bcard${kindClass}${card.pinned ? " is-pinned" : ""}${selected ? " is-selected" : ""}${moving ? " is-moving" : ""}${linkRole ? ` is-link-${linkRole}` : ""}${stackTarget ? " is-stack-target" : ""}${stackCount ? " is-pile" : ""}${lit ? " is-lit" : ""}${born ? " is-born" : ""}`}
        data-card-id={card.id}
        tabIndex={0}
        role="group"
        aria-roledescription="card"
        aria-label={label}
        aria-description={CARD_HINT}
        style={style}
        onFocus={(e) => e.target === e.currentTarget && onFocus(card.id, e.currentTarget)}
      >
        <BoardCardView card={card} origin={origin} chart={chart} size={{ w: rect.w, h: rect.h }} onOpenFile={onOpenFile} facts={facts} onSources={onSources} onToggleTask={onToggleTask} />
        {PORT_SIDES.map((side) => (
          <span key={side} className={`board-port is-${side}`} data-port={side} title="Drag to another card to link them" aria-hidden="true" />
        ))}
        {selected && <span className="board-resize" data-resize={card.id} aria-hidden="true" />}
        {card.kind === "note" && !stackCount && (
          // Opens the note larger (its whole text, rendered, editable there): shown on hover or selection.
          <button type="button" className="bcard-expand" tabIndex={-1} title="Open note" aria-label={`Open ${cardRef(card.number)} larger`} onClick={() => onExpand(card.id)}>
            <Maximize2 size={13} aria-hidden="true" />
          </button>
        )}
        {stackCount > 0 && (
          // The count only says how many: a click anywhere on the pile opens it.
          <span className="bcard-stack-count" aria-hidden="true">{stackCount}</span>
        )}
        {stackTarget && <span className="bcard-stack-hint" aria-hidden="true">Drop to stack</span>}
      </div>
    );
  },
  (a, b) =>
    a.card.id === b.card.id &&
    a.card.rev === b.card.rev &&
    a.card.updatedAt === b.card.updatedAt &&
    a.card.pinned === b.card.pinned &&
    a.card.color === b.card.color &&
    a.card.mark === b.card.mark &&
    sameFacts(a.facts, b.facts) &&
    a.lit === b.lit &&
    a.onSources === b.onSources &&
    sameRect(a.rect, b.rect) &&
    a.selected === b.selected &&
    a.moving === b.moving &&
    a.linkRole === b.linkRole &&
    a.origin === b.origin &&
    a.chart === b.chart &&
    a.stackCount === b.stackCount &&
    a.stackTarget === b.stackTarget &&
    a.onFocus === b.onFocus &&
    a.onOpenFile === b.onOpenFile &&
    a.onExpand === b.onExpand &&
    a.onToggleTask === b.onToggleTask &&
    a.tilt === b.tilt &&
    a.born === b.born,
);

/**
 * The note (or text label) being typed, in place on its card (Wren's): the same card, its Markdown source in a plain
 * text box at the note's size (large while it is short and plain), the caret at the end when it opens. Escape or
 * ⌘Enter finishes it; so does focus leaving it. While its last save lands it shows its text.
 */
function NoteEditor({ session, rect, onText, onDone }: {
  session: NoteSession;
  rect: Rect;
  onText: (text: string) => void;
  onDone: (focusCard: boolean) => void;
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  /** Where the caret goes once an edit made by a key (`noteKeyEdit`) has been drawn. */
  const caret = useRef<{ start: number; end: number } | null>(null);
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
    // Only when it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useLayoutEffect(() => {
    const el = inputRef.current;
    const at = caret.current;
    if (!el || !at) return;
    caret.current = null;
    el.setSelectionRange(at.start, at.end);
  });
  const text = session.kind === "text";
  const content = { title: session.title, body: session.text || "M" };
  const fit = text ? textFit(content, rect) : null;
  const big = !text && noteFit({ title: session.title, body: session.text }).big;
  const input = session.closing ? (
    session.text.trim() ? (text ? <div className="bcard-text-label">{labelText({ title: session.title, body: session.text })}</div> : <NoteText text={session.text} />) : null
  ) : (
    <textarea
      ref={inputRef}
      className={text ? "bcard-note-input bcard-text-input" : "bcard-note-input"}
      value={session.text}
      placeholder={text ? "Type a label…" : "Write something…"}
      aria-label={session.number !== null ? `${text ? "Text" : "Note"} ${cardRef(session.number)}` : text ? "New text label" : "New note"}
      spellCheck
      onChange={(e) => onText(e.target.value)}
      onBlur={() => onDone(false)}
      onKeyDown={(e) => {
        // A label is a line or two: Enter finishes it (Shift+Enter for a new line). A note takes Enter as a new line.
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey || (text && !e.shiftKey)))) {
          e.preventDefault();
          e.stopPropagation();
          onDone(true);
          return;
        }
        if (text) return;
        const el = e.currentTarget;
        const edit = noteKeyEdit(e.nativeEvent, el.value, el.selectionStart, el.selectionEnd);
        if (!edit) return;
        e.preventDefault();
        e.stopPropagation();
        caret.current = { start: edit.start, end: edit.end };
        onText(edit.value);
      }}
    />
  );
  const color = noteColor({ color: session.color });
  return (
    <div
      className={`bcard ${text ? "bcard--textlabel" : `bcard--note tone-${color}`} bcard-note-editor is-editing`}
      style={{ transform: `translate(${rect.x}px, ${rect.y}px)`, width: rect.w, height: rect.h }}
    >
      {text ? (
        <div className="bcard-face bcard--text" style={fit ? { fontSize: fit.size } : undefined}>{input}</div>
      ) : (
        <div className={`bcard-face bcard-note tone-${color}`}>
          <div className={`bcard-note-body is-editing${big ? " is-big" : ""}`}>
            {session.title && <h3 className="bcard-note-title">{session.title}</h3>}
            {input}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The dock at the bottom of the board, Wren's toolbar (chrome.js, chrome.css): a frosted pill of 38×34 round buttons
 * with 18px icons, Select, a separator, the tools that add (Sticky note, Text, Arrow), a separator and the chat toggle.
 * The tool that is on is tinted; tooltips name each tool and its key ("Arrow (A)"). No colours here (the user): a
 * note's colour is set on the note (its menu's swatches), and a new note takes the last one used.
 */
function BoardDockBar({ tool, chat, onTool }: {
  tool: BoardTool;
  chat?: BoardChatToggle;
  onTool: (tool: BoardTool) => void;
}) {
  return (
    <div className="board-dock board-glass" role="toolbar" aria-label="Board tools">
      {BOARD_TOOLS.map((t) => {
        const Icon = TOOL_ICONS[t.id];
        return (
          <React.Fragment key={t.id}>
            <button
              type="button"
              className={`board-dock-btn${tool === t.id ? " is-on" : ""}`}
              aria-pressed={tool === t.id}
              aria-keyshortcuts={t.key}
              title={toolTitle(t.id)}
              aria-label={t.label}
              aria-description={t.hint}
              onClick={() => onTool(t.id)}
            >
              <Icon size={18} aria-hidden="true" />
            </button>
            {t.id === "select" && <span className="board-glass-sep" aria-hidden="true" />}
          </React.Fragment>
        );
      })}
      {chat && (
        <>
          <span className="board-glass-sep" aria-hidden="true" />
          <BoardChatButton chat={chat} />
        </>
      )}
    </div>
  );
}

/**
 * The ⓘ at the end of the zoom corner (2026-12-15: out of the dock, tucked into the corner as Wren keeps its secondary
 * controls there): how arrows are drawn, the keys, and Card tilt.
 */
function BoardHelpMenu() {
  return (
    <CodeMenu
      label="Board help and card tilt"
      title="Arrows, keys and card tilt"
      trigger={<Info size={15} aria-hidden="true" />}
      triggerClassName="board-pill board-zoom-info"
      menuClassName="board-legend-menu"
      above
      align="right"
      gap={10}
    >
      {() => (
        <div className="board-legend">
          <p className="board-legend-note">Drag from a dot on a card's edge, or use the Arrow tool anywhere. Double-click an arrow to label it; drag a selected arrow's ends to move them. A note's sources: its menu's Sources.</p>
          <p className="board-legend-head">Keys</p>
          <p className="board-legend-keys">
            {BOARD_TOOLS.map((t) => (
              <span key={t.id}><kbd>{t.key}</kbd> {t.label}</span>
            ))}
            <span><kbd>Esc</kbd> Back to Select</span>
          </p>
          <TiltSetting />
        </div>
      )}
    </CodeMenu>
  );
}

/**
 * "Card tilt" (boardTilt.ts, Wren's Settings ▸ Explore ▸ Card Tilt), per browser: how much cards lean, most of all in
 * a pile and an opened stack. All the way down keeps every card square.
 */
function TiltSetting() {
  const tilt = useCardTilt();
  const id = useId();
  return (
    <div className="board-tilt">
      <div className="board-tilt-row">
        <label className="board-legend-head board-tilt-label" htmlFor={id}>Card tilt</label>
        <span className="board-tilt-value" aria-hidden="true">{tiltLabel(tilt)}</span>
      </div>
      <input
        id={id}
        type="range"
        className="board-tilt-range"
        min={0}
        max={1}
        step={0.05}
        value={tilt}
        aria-valuetext={tiltLabel(tilt)}
        onChange={(e) => setCardTilt(Number(e.target.value))}
      />
      <p className="board-legend-note board-tilt-note">How much cards lean, most of all when they're stacked and when a stack is opened out. All the way down keeps every card square.</p>
    </div>
  );
}

export interface MenuActions {
  edit: (card: BoardCard) => void;
  ask: (cards: BoardCard[]) => void;
  pin: (cards: BoardCard[], pinned: boolean) => void;
  remove: (cards: BoardCard[]) => void;
  view: (card: BoardCard) => void;
  addNote: (at: Point) => void;
  addText: (at: Point) => void;
  /** A question (a note marked as one) typed in place at the click. */
  addQuestion: (at: Point) => void;
  /** An arrow's label typed in place. */
  label: (id: number) => void;
  paste: (at: Point) => void;
  fit: () => void;
  ops: (ops: ClientOp[]) => void;
  /** A colour picked for notes from a menu: the one the next new note takes ("" is yellow). */
  noteColorUsed?: (color: string) => void;
  /** A note opened larger. */
  expand: (card: BoardCard) => void;
  /** A pile opened (StackView). */
  openStack: (card: BoardCard) => void;
  /** A card in the opened stack taken out of it, beside the pile. */
  takeOut: (card: BoardCard) => void;
  /** Cards piled onto the first of them in reading order. */
  stack: (cards: BoardCard[]) => void;
  /** Every stack among `cards` taken apart. */
  unstack: (cards: BoardCard[]) => void;
  /** Add ▸ Upload…, Chat…, Note… at the click (boardPickers). */
  upload: (at: Point) => void;
  pick: (kind: "chat" | "note", worldAt: Point, screenAt: Point, returnTo: HTMLElement | null) => void;
}

/** One row of a context menu: the app's menu item, its icon and label. */
function Item({ icon: Icon, label, onClick, danger = false, disabled = false, title, kbd }: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  /** Its key, muted at the row's end (Wren's: ↩ Edit, ⌫ Delete). */
  kbd?: string;
}) {
  return (
    <button type="button" role="menuitem" className={`sidebar-dropdown-item${danger ? " code-menu-danger" : ""}`} onClick={onClick} disabled={disabled} title={title}>
      <Icon size={15} aria-hidden={true} />
      <span>{label}</span>
      {kbd && <kbd className="chat-header-dropdown-key">{kbd}</kbd>}
    </button>
  );
}

const Separator = () => <div className="sidebar-dropdown-separator" role="separator" />;

/**
 * The colours a note can be, Wren's way: a row of round swatches right in the note's menu (no heading), the chosen one
 * ringed. Several notes take one colour; the colour picked is the one the next new note takes.
 */
function ColorSubmenu({ notes, close, ops, used }: { notes: BoardCard[]; close: () => void; ops: (ops: ClientOp[]) => void; used?: (color: string) => void }) {
  const current = new Set(notes.map((n) => noteColor(n)));
  return (
    <div className="board-menu-swatches">
      <NoteSwatches
        value={current.size === 1 ? [...current][0] : null}
        label={notes.length === 1 ? "Note colour" : "Colour of these notes"}
        onPick={(c) => {
          close();
          const stored = c === "yellow" ? "" : c;
          used?.(stored);
          const change = notes.filter((n) => noteColor(n) !== c).map((n): ClientOp => ({ op: "update", card: n.number, color: stored }));
          if (change.length) ops(change);
        }}
      />
    </div>
  );
}

/**
 * The board's context menus (what each offers: boardMenus.ts), at the pointer. The Read view opens a card's from its
 * ⋯ (BoardRead), so the two offer the same.
 */
export function BoardContextMenu({ menu, board, clip, scope, onClose, actions }: {
  menu: MenuState;
  board: BoardDetail;
  clip: Clip;
  /** The board's surface: panning or scrolling it closes the menu. */
  scope: HTMLElement | null;
  onClose: () => void;
  actions: MenuActions;
}) {
  const byId = new Map(board.cards.map((c) => [c.id, c]));
  const returnTo = menu.type === "link" ? null : menu.returnTo;
  const common = { at: menu.at, menuClassName: "board-context-menu", onClose, scope, returnFocus: returnTo };
  const run = (close: () => void, fn: () => void) => () => {
    close();
    fn();
  };

  if (menu.type === "pane") {
    const at = snapToGrid(menu.worldAt);
    return (
      <PointMenu {...common} label="Board">
        {(close) => (
          <>
            <MenuGroup label={ADD_HEADING}>
              {addMenuKinds().map((kind) => (
                <Item
                  key={kind}
                  icon={kind === "question" ? QUESTION_ICON : KIND_ICONS[kind]}
                  label={ADD_LABELS[kind]}
                  onClick={run(close, () => (kind === "note" ? actions.addNote(menu.worldAt) : kind === "text" ? actions.addText(menu.worldAt) : actions.addQuestion(menu.worldAt)))}
                />
              ))}
              {/* What isn't typed here: a file from this computer, a link to a chat or a note (the drop pipeline's cards). */}
              <Item icon={Upload} label="Upload…" onClick={run(close, () => actions.upload(menu.worldAt))} />
              <Item icon={MessageSquare} label="Chat…" onClick={() => {
                close();
                actions.pick("chat", menu.worldAt, menu.at, menu.returnTo);
              }} />
              {/* Not "Note…": the sticky note above is already "Note". */}
              <Item icon={NotebookPen} label="From Notes…" title="A link to a note from your Notes" onClick={() => {
                close();
                actions.pick("note", menu.worldAt, menu.at, menu.returnTo);
              }} />
            </MenuGroup>
            {canReadClipboard() && <Separator />}
            {canReadClipboard() && (
              <Item
                icon={ClipboardPaste}
                label="Paste as a note"
                disabled={clip.state === "none"}
                title={clip.state === "none" ? "The clipboard holds no text" : undefined}
                onClick={run(close, () => actions.paste(at))}
              />
            )}
            {board.cards.length > 0 && (
              <>
                <Separator />
                <Item icon={Maximize} label="Fit view" onClick={run(close, actions.fit)} />
              </>
            )}
          </>
        )}
      </PointMenu>
    );
  }

  if (menu.type === "link") {
    const link = board.links.find((l) => l.id === menu.linkId);
    const arrow = link ? undefined : board.arrows?.find((a) => a.id === menu.linkId);
    if (arrow) {
      // The user's arrow with a free end, Wren's menu: Edit label, Reverse direction, Remove arrow.
      return (
        <PointMenu {...common} label="Arrow">
          {(close) => (
            <>
              {arrowMenuItems(null, false).map((item) =>
                item === "label" ? (
                  <Item key={item} icon={Pencil} label={arrow.label ? "Edit label" : "Add label"} onClick={run(close, () => actions.label(arrow.id))} />
                ) : item === "reverse" ? (
                  <Item key={item} icon={ArrowLeftRight} label="Reverse direction" onClick={run(close, () => actions.ops(reverseArrowOps(arrow, board.cards)))} />
                ) : item === "remove" ? (
                  <React.Fragment key={item}>
                    <Separator />
                    <Item icon={Trash2} label="Remove arrow" kbd="⌫" danger onClick={run(close, () => actions.ops([{ op: "arrow-remove", arrow: arrow.id }]))} />
                  </React.Fragment>
                ) : null,
              )}
            </>
          )}
        </PointMenu>
      );
    }
    if (!link) return null;
    const from = byId.get(link.from);
    const to = byId.get(link.to);
    const numberOf = (id: number) => byId.get(id)?.number;
    // A source is drawn from the source into its note, so its heading reads that way too.
    const label = from && to ? (link.kind === "source" ? `${cardRef(to.number)} → ${cardRef(from.number)}` : `${cardRef(from.number)} → ${cardRef(to.number)}`) : "Link";
    const swap = sourceSwitch(link, board.cards);
    return (
      <PointMenu {...common} label={`Arrow ${label}`}>
        {(close) => (
          <>
            <p className="code-menu-heading">{label}{link.label ? ` · ${link.label}` : ""}</p>
            {/* Wren's arrow menu (Edit label, Reverse direction, Remove arrow), Rye's source switch after Reverse. */}
            {arrowMenuItems(link.kind, !!swap).map((item) => {
              switch (item) {
                case "label":
                  return <Item key={item} icon={Pencil} label={link.label ? "Edit label" : "Add label"} onClick={run(close, () => actions.label(link.id))} />;
                case "reverse":
                  return <Item key={item} icon={ArrowLeftRight} label="Reverse direction" onClick={run(close, () => actions.ops(relinkOps(link, { kind: link.kind, reverse: true }, board.links, numberOf)))} />;
                case "source":
                  return swap ? (
                    <button
                      key={item}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={swap.on}
                      className="sidebar-dropdown-item code-menu-check"
                      onClick={run(close, () => actions.ops(relinkOps(link, swap.change, board.links, numberOf)))}
                    >
                      <span>{swap.label}</span>
                      {swap.on && <Check size={14} aria-hidden="true" />}
                    </button>
                  ) : null;
                case "remove":
                  return (
                    <React.Fragment key={item}>
                      <Separator />
                      <Item icon={Unlink} label="Remove arrow" kbd="⌫" danger onClick={run(close, () => actions.ops(relinkOps(link, null, board.links, numberOf)))} />
                    </React.Fragment>
                  );
              }
            })}
          </>
        )}
      </PointMenu>
    );
  }

  const cards = menu.ids.map((id) => byId.get(id)).filter((c): c is BoardCard => !!c);
  if (cards.length === 0) return null;

  const stacks = boardStacks(board.cards);
  const inStack = (c: BoardCard) => !!c.stack && stacks.has(c.stack);

  if (cards.length > 1) {
    const items = selectionMenuItems(cards, inStack);
    const names = cardsLabel(cards);
    return (
      <PointMenu {...common} label={`${cards.length} cards`}>
        {(close) => (
          <>
            <p className="code-menu-heading">{names}</p>
            {items.map((item) => {
              switch (item) {
                case "ask":
                  return <Item key={item} icon={MessageSquarePlus} label="Ask about these" onClick={run(close, () => actions.ask(cards))} />;
                case "color":
                  return <ColorSubmenu key={item} notes={cards} close={close} ops={actions.ops} used={actions.noteColorUsed} />;
                case "link-pair": {
                  const l = plainLink(cards[0], cards[1]);
                  return <Item key={item} icon={Link2} label={`Arrow ${cardRef(l.from)} → ${cardRef(l.to)}`} title="Right-click the arrow to label it" onClick={run(close, () => actions.ops([{ op: "link", ...l }]))} />;
                }
                case "stack":
                  return <Item key={item} icon={Layers} label={`Stack ${cards.length} cards`} onClick={run(close, () => actions.stack(cards))} />;
                case "unstack":
                  return <Item key={item} icon={Ungroup} label="Unstack" onClick={run(close, () => actions.unstack(cards))} />;
                case "pin":
                  return <Item key={item} icon={Pin} label="Pin positions" onClick={run(close, () => actions.pin(cards.filter((c) => !c.pinned), true))} />;
                case "unpin":
                  return <Item key={item} icon={PinOff} label="Unpin (let Rye place them)" onClick={run(close, () => actions.pin(cards.filter((c) => c.pinned), false))} />;
                case "remove":
                  return (
                    <React.Fragment key={item}>
                      <Separator />
                      <Item icon={Trash2} label={`Delete ${cards.length} cards`} danger onClick={run(close, () => actions.remove(cards))} />
                    </React.Fragment>
                  );
              }
            })}
          </>
        )}
      </PointMenu>
    );
  }

  const card = cards[0];
  const others = board.cards.filter((c) => c.id !== card.id).sort((a, b) => a.number - b.number);
  // A card in the opened stack (StackView) can be taken out; a note there is edited in its larger view (its place on the
  // board is under the overlay).
  const inView = menu.stackView === true;
  const cover = inView && card.stack ? stacks.get(card.stack)?.[0]?.id === card.id : false;
  const items = cardMenuItems(card, others.length > 0, inView ? "open" : inStack(card), cover);
  return (
    <PointMenu {...common} label={`${cardRef(card.number)} ${cardLabel(card)}`}>
      {(close) => (
        <>
          {items.map((item) => {
            switch (item) {
              case "make-cover":
                // First in the stack: drawn on the pile, and its label names the stack unless it has a name.
                return <Item key={item} icon={BookmarkCheck} label="Make cover" onClick={run(close, () => actions.ops([{ op: "stack-order", card: card.number, index: 0 }]))} />;
              case "take-out":
                return <Item key={item} icon={LogOut} label="Take out of the stack" onClick={run(close, () => actions.takeOut(card))} />;
              case "open-stack":
                return <Item key={item} icon={Layers} label={`Open stack (${stacks.get(card.stack)!.length})`} onClick={run(close, () => actions.openStack(card))} />;
              case "unstack":
                return <Item key={item} icon={Ungroup} label="Unstack" onClick={run(close, () => actions.unstack([card]))} />;
              case "expand":
                return <Item key={item} icon={Maximize2} label="Open full page" onClick={run(close, () => actions.expand(card))} />;
              case "edit":
                return <Item key={item} icon={Pencil} label="Edit" kbd="↩" onClick={run(close, () => (inView && card.kind === "note" ? actions.expand(card) : actions.edit(card)))} />;
              case "color":
                return <ColorSubmenu key={item} notes={[card]} close={close} ops={actions.ops} used={actions.noteColorUsed} />;
              case "marks":
                // Question / Answered, or Question / Needs a source / Ruled out: one mark at a time. After Wren's
                // swatches, a rule: what Rye adds to a note.
                return (
                  <React.Fragment key={item}>
                    <Separator />
                    {markToggles(card).map((t) => (
                      <button
                        key={t.mark}
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={t.on}
                        className="sidebar-dropdown-item code-menu-check"
                        onClick={run(close, () => actions.ops([{ op: "update", card: card.number, mark: t.next }]))}
                      >
                        <span>{t.label}</span>
                        {t.on && <Check size={14} aria-hidden="true" />}
                      </button>
                    ))}
                  </React.Fragment>
                );
              case "sources":
                return (
                  <SubmenuRow key={item} icon={<FileCheck size={15} aria-hidden="true" />} label="Sources" menuLabel={`Sources of ${cardRef(card.number)}`} subClassName="board-context-submenu">
                    {() =>
                      sourceChoices(card, board.cards, board.links).map(({ card: other, on, ops }) => {
                        const Icon = KIND_ICONS[other.kind];
                        return (
                          <button
                            key={other.id}
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={on}
                            className="sidebar-dropdown-item code-menu-check"
                            title={on ? `Stop citing ${cardRef(other.number)}` : `Cite ${cardRef(other.number)} as a source`}
                            onClick={run(close, () => actions.ops(ops))}
                          >
                            <Icon size={15} aria-hidden="true" />
                            <span>{cardRef(other.number)} {cardLabel(other)}</span>
                            {on && <Check size={14} aria-hidden="true" />}
                          </button>
                        );
                      })
                    }
                  </SubmenuRow>
                );
              case "ask":
                return <Item key={item} icon={MessageSquarePlus} label="Ask about this" onClick={run(close, () => actions.ask([card]))} />;
              case "pin":
                return <Item key={item} icon={Pin} label="Pin position" onClick={run(close, () => actions.pin([card], true))} />;
              case "unpin":
                return <Item key={item} icon={PinOff} label="Unpin (let Rye place it)" onClick={run(close, () => actions.pin([card], false))} />;
              case "link":
                return (
                  <SubmenuRow key={item} icon={<Link2 size={15} aria-hidden="true" />} label="Link to…" menuLabel={`Link ${cardRef(card.number)} to`} subClassName="board-context-submenu">
                    {() =>
                      others.map((other) => {
                        const l = plainLink(card, other);
                        const Icon = other.kind === "note" && (other.mark === "question" || other.mark === "answered") ? QUESTION_ICON : KIND_ICONS[other.kind];
                        const name = cardLabel(other);
                        return (
                          <button
                            key={other.id}
                            type="button"
                            role="menuitem"
                            className="sidebar-dropdown-item"
                            title={`An arrow to ${cardRef(other.number)} ${name}`}
                            onClick={run(close, () => actions.ops([{ op: "link", ...l }]))}
                          >
                            <Icon size={15} aria-hidden="true" />
                            <span>{cardRef(other.number)} {name}</span>
                          </button>
                        );
                      })
                    }
                  </SubmenuRow>
                );
              case "copy":
                return <Item key={item} icon={Copy} label="Copy text" onClick={run(close, () => void navigator.clipboard?.writeText(cardText(card, readTableCopyFormat())))} />;
              case "view":
                return <Item key={item} icon={Maximize2} label={card.kind === "image" ? "View full size" : "Open in viewer"} onClick={run(close, () => actions.view(card))} />;
              case "open":
                return (
                  <Item
                    key={item}
                    icon={ExternalLink}
                    label={card.data.attachment ? "Open file" : "Open"}
                    onClick={run(close, () => (card.data.attachment ? openAttachment(card) : card.data.link && openLinkTarget(card.data.link)))}
                  />
                );
              case "remove":
                return (
                  <React.Fragment key={item}>
                    <Separator />
                    <Item icon={Trash2} label="Delete" kbd="⌫" danger onClick={run(close, () => actions.remove([card]))} />
                  </React.Fragment>
                );
            }
          })}
        </>
      )}
    </PointMenu>
  );
}
