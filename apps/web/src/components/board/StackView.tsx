/**
 * A stack opened (2026-12-14; the user, after a reference: "When I hovered the group the items slightly fanned to show
 * the hover state then clicking it opens the group. The sizing doesn't need to change on the stack so much either,
 * esp with the tables."). Over the board only (the chat column stays as it is): the board behind dimmed and blurred,
 * a pill bar at the top centre (the stack's name, renamed by clicking it; its count; Ungroup; Close), and the stack's
 * cards in a grid in the stack's order, cover first, each at its own board size at 100% on screen (`stackGrid`: 2
 * columns, 3 when they are many and small), turned a hair. When the grid doesn't fit, the overlay scrolls; nothing is
 * scaled.
 *
 * - **The cards work as on the board:** a double-click or Enter opens one (a note larger, a result in the viewer, an
 *   image full size), a right-click, Shift+F10 or its ⋯ opens its menu (Make cover, Take out of the stack, Ask about
 *   this…), and the buttons on its face work. Hovering one straightens it and lifts it a little (Wren's `.lift`).
 * - **Reordering** (the user: "I would like to drag and reorder them to change the cover", after Wren's Explore,
 *   `Resources/Explore/js/stacks.js`): a card dragged over the grid is carried under the pointer; the slot nearest the
 *   pointer is its new place (`reorderTarget`, measured against the slots as they were when the drag began) and, as in
 *   Wren (2026-12-15, the user preferred its indicator), the card now in that place is ringed in the accent (`slotCard`,
 *   `.is-slot`) while nothing else moves. Let go, it lands there (the others settle with a slide), and the first place
 *   is the cover: drawn on the pile and naming the stack unless it has a name. A quiet "Cover" label sits over the first
 *   slot. Alt+an arrow key moves the focused card one place; each move is announced.
 * - **Dragging a card out** of the grid, onto the dimmed board or past the bar, shows "Take out of the stack" and takes
 *   it out where it is let go (`leavesStack`); back over the grid, it is a reorder again.
 * - **Opening and closing** move the cards between the pile's place on screen and their places in the grid (220 ms, the
 *   outermost a little first, as in Wren; none under reduced motion). Escape (BoardCanvas), Close or a click on the
 *   dimmed board closes it; focus goes back to the pile.
 *
 * The cards are in the DOM in a fixed order (by id) and placed with `translate`, so a reorder moves nothing in the DOM:
 * a slide is a CSS transition that picks up wherever the card is, focus stays on a card moved with the keyboard, and the
 * pointer capture of a dragged card is never lost. Only one card is a tab stop (roving), the arrows step in the
 * stack's order, and each card's label says its place.
 */

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MoreHorizontal, Ungroup, X } from "lucide-react";
import { BOARD_STACK_NAME_CHARS, cardLabel, cardRef, moveInList, stackTitle, type BoardCard } from "@rye/shared";
import BoardCardView, { KIND_NAMES, cardOrigin, noteColor, type CardFacts } from "./BoardCardView";
import { useCardTilt } from "./useCardTilt";
import { isMenuKey } from "./boardMenus";
import { fitColumns, keyReorder, leavesStack, placeStackGrid, reorderAnnouncement, reorderTarget, slotCard, stackColumns, stackGrid, type GridSpot } from "./boardStacks";
import type { Point, Rect } from "./viewport";

/** How long opening and closing take. */
const MOTION_MS = 220;
/** The most a card's opening waits for the outer ones to leave first (Wren's spread delays, kept short). */
const OPEN_STAGGER_MS = 50;
/** A press this soon after opening isn't a click on the dimmed board (the second click of a double-click). */
const SETTLE_MS = 350;
const DRAG_SLOP = 4;
/** Where the grid starts: under the bar (its top 16px, 40px tall), with room for the "Cover" label. */
const GRID_TOP = 84;
/** The least room between the grid and the board's sides. */
const GRID_PAD = 32;
/** How long a reorder or a card taken out is shown before the server's answer, at most. */
const PENDING_MS = 4000;

const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export interface StackViewProps {
  /** The stack's cards, cover first. */
  cards: BoardCard[];
  /** The pile on screen (the canvas's own coordinates), where the cards come from and go back to. */
  pile: Rect | null;
  /** Closing: the cards go back to the pile, then `onClosed`. */
  closing: boolean;
  onClosed: () => void;
  onClose: () => void;
  onRename: (name: string) => void;
  /** A card moved to `index` in the stack (0 is the cover). */
  onReorder: (card: BoardCard, index: number) => void;
  onUngroup: () => void;
  /** Open a card: a note larger, a result in the viewer, an image full size, a file in a new tab… */
  onOpenCard: (card: BoardCard) => void;
  onMenu: (card: BoardCard, at: Point, el: HTMLElement) => void;
  /** A card dragged out of the grid: out of the stack, its top left at `at` on screen (the canvas's coordinates). */
  onTakeOut: (card: BoardCard, at: Point) => void;
  onOpenFile: (card: BoardCard) => void;
  agentName: (id: string) => string | undefined;
  charts: Map<number, string | undefined>;
  facts: Map<number, CardFacts>;
}

/** A card pressed in the grid: where it started, and the grid as it was then (targets are measured against it). */
interface Press {
  id: number;
  pointerId: number;
  start: Point;
  moved: boolean;
  /** Its place in the stack. */
  from: number;
  /** The slots when the drag began, in the stack's order (grid coordinates). */
  spots: GridSpot[];
  /** Its top left in the overlay's content when the drag began. */
  origin: Point;
  /** The grid when the drag began, in the overlay's own screen coordinates. */
  grid: Rect;
  barBottom: number;
  scroll: Point;
}

interface Drag {
  id: number;
  dx: number;
  dy: number;
  /** The place it would land in, or "out": let go, it leaves the stack. */
  target: number | "out";
}

const sameIds = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((id, i) => id === b[i]);

export default function StackView({ cards, pile, closing, onClosed, onClose, onRename, onReorder, onUngroup, onOpenCard, onMenu, onTakeOut, onOpenFile, agentName, charts, facts }: StackViewProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const openedAt = useRef(performance.now());
  const [area, setArea] = useState({ w: 0, h: 0 });
  const [renaming, setRenaming] = useState<string | null>(null);
  const [drag, setDragState] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const setDrag = (d: Drag | null) => {
    dragRef.current = d;
    setDragState(d);
  };
  const press = useRef<Press | null>(null);
  /** Slides are transitions only once the cards have arrived (the first measure and the opening don't slide). */
  const [settled, setSettled] = useState(false);
  /** The order just made here, shown until the server's answer has it (or `PENDING_MS`). */
  const [pending, setPending] = useState<number[] | null>(null);
  /** A card just dragged out: hidden, its gap closed, until it is no longer in the stack. */
  const [gone, setGone] = useState<number | null>(null);
  /** The card that is the group's tab stop (roving): the last one focused, else the cover. */
  const [focusId, setFocusId] = useState<number | null>(null);
  const [live, setLive] = useState("");
  const say = (text: string) => setLive((was) => (was === text ? `${text} ` : text));

  const byId = new Map(cards.map((c) => [c.id, c]));
  /** "Card tilt": each card leans by its place (Wren's spread tilt). */
  const tilt = useCardTilt();
  const committed = cards.map((c) => c.id);
  const pendingFits = pending !== null && pending.length === committed.length && pending.every((id) => byId.has(id));
  const order = (pendingFits ? pending! : committed).filter((id) => id !== gone);
  const ordered = order.map((id) => byId.get(id)!);

  // The server's answer has the order made here (or something else happened): it is the order again.
  const committedKey = committed.join(",");
  useEffect(() => {
    if (pending === null) return;
    if (!pendingFits || sameIds(pending, committed)) {
      setPending(null);
      return;
    }
    const t = window.setTimeout(() => setPending(null), PENDING_MS);
    return () => window.clearTimeout(t);
    // The committed order by value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, committedKey]);
  useEffect(() => {
    if (gone === null) return;
    if (!byId.has(gone)) {
      setGone(null);
      return;
    }
    const t = window.setTimeout(() => setGone(null), PENDING_MS);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone, committedKey]);

  // A cover changed from elsewhere (the menu's Make cover, an undo) is said too; one made here was said already.
  const coverId = committed[0];
  const lastCover = useRef(coverId);
  const saidCover = useRef<number | null>(null);
  useEffect(() => {
    if (lastCover.current === coverId) return;
    lastCover.current = coverId;
    if (saidCover.current !== coverId) {
      const c = byId.get(coverId);
      if (c) say(`${cardRef(c.number)} is now the cover.`);
    }
    saidCover.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coverId]);

  const name = stackTitle(ordered);
  const sizeOf = (id: number) => {
    const c = byId.get(id)!;
    return { id, w: c.w, h: c.h };
  };
  const sized = order.map(sizeOf);
  // 2 columns (3 for many small cards), fewer when the board is too narrow for them: it scrolls down, never across. The
  // count is fixed while a card is carried, so the grid doesn't change shape as it leaves and comes back.
  const columns = area.w ? fitColumns(sized, area.w - 2 * GRID_PAD) : stackColumns(sized);
  // Nothing moves while a card is carried (Wren's indicator): the grid stays as the stack is, and the card in the place
  // it would land in is ringed (`slotCard`). Once let go, the cards settle into the new order with a slide.
  const base = stackGrid(sized, columns, undefined, tilt);
  const place = placeStackGrid(base, area, GRID_TOP, GRID_PAD);
  const spotOf = new Map(base.spots.map((s) => [s.id, s]));
  const ringed = drag ? slotCard(order, drag.id, drag.target) : null;
  const focus = focusId !== null && order.includes(focusId) ? focusId : order[0];

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const read = () => setArea({ w: el.clientWidth, h: el.clientHeight });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /** A card's place in the grid on screen (the overlay's content coordinates, before any scroll). */
  const slotRect = useCallback((s: GridSpot): Rect => ({ x: place.x + s.x, y: place.y + s.y, w: s.w, h: s.h }), [place.x, place.y]);

  /** The transform that puts a card in its slot back on the pile (its middle on the pile's, at the pile's width). */
  const fromPile = useCallback((s: GridSpot): string | null => {
    if (!pile) return null;
    const r = slotRect(s);
    const scroll = scrollRef.current;
    const dx = pile.x + pile.w / 2 - (r.x - (scroll?.scrollLeft ?? 0) + r.w / 2);
    const dy = pile.y + pile.h / 2 - (r.y - (scroll?.scrollTop ?? 0) + r.h / 2);
    return `translate(${Math.round(dx)}px, ${Math.round(dy)}px) scale(${Math.max(0.05, pile.w / Math.max(1, r.w)).toFixed(3)})`;
  }, [pile, slotRect]);

  // Opening: each card from the pile to its slot, once the overlay has its size; the farthest leave first, so the
  // spread lands as one burst (Wren's `spreadDelays`).
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (opened.current || area.w === 0) return;
    opened.current = true;
    rootRef.current?.querySelector<HTMLElement>(`[data-stack-card="${order[0]}"]`)?.focus({ preventScroll: true });
    if (reduced() || !pile) {
      setSettled(true);
      return;
    }
    const far = base.spots.map((s) => {
      const r = slotRect(s);
      return Math.hypot(r.x + r.w / 2 - (pile.x + pile.w / 2), r.y + r.h / 2 - (pile.y + pile.h / 2));
    });
    const most = Math.max(1, ...far);
    base.spots.forEach((s, i) => {
      const el = rootRef.current?.querySelector<HTMLElement>(`[data-stack-card="${s.id}"]`);
      const from = fromPile(s);
      if (!el || !from) return;
      el.animate([{ transform: from, opacity: 0.5 }, { transform: `rotate(${s.rotate}deg)`, opacity: 1 }], {
        duration: MOTION_MS,
        delay: Math.round((1 - far[i] / most) * OPEN_STAGGER_MS),
        easing: "cubic-bezier(0.2, 0, 0, 1)",
        fill: "backwards",
      });
    });
    const t = window.setTimeout(() => setSettled(true), MOTION_MS + OPEN_STAGGER_MS + 20);
    return () => window.clearTimeout(t);
    // Only when the overlay first has its size.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [area.w]);

  // Closing: back to the pile, then gone.
  useEffect(() => {
    if (!closing) return;
    press.current = null;
    setDrag(null);
    if (reduced()) {
      onClosed();
      return;
    }
    const runs: Animation[] = [];
    for (const s of base.spots) {
      const el = rootRef.current?.querySelector<HTMLElement>(`[data-stack-card="${s.id}"]`);
      const to = fromPile(s);
      if (!el || !to) continue;
      runs.push(el.animate([{ transform: `rotate(${s.rotate}deg)`, opacity: 1 }, { transform: to, opacity: 0.4 }], { duration: MOTION_MS, easing: "cubic-bezier(0.3, 0, 0.8, 0.15)", fill: "forwards" }));
    }
    const done = window.setTimeout(onClosed, MOTION_MS + 40);
    return () => {
      window.clearTimeout(done);
      for (const a of runs) a.cancel();
    };
    // Once per close.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closing]);

  /** A card moved to `to` here (a drop, a key): shown at once, said, and sent. */
  const moveCard = (card: BoardCard, from: number, to: number) => {
    if (from === to || from < 0) return;
    const next = moveInList(order, from, to);
    setPending(next);
    if (next[0] !== order[0]) saidCover.current = next[0];
    say(reorderAnnouncement(cardRef(card.number), to, next.length));
    onReorder(card, to);
  };

  // ── Dragging a card: over the grid it is reordered, out of it it leaves the stack ──
  const onCardPointerDown = (e: React.PointerEvent<HTMLDivElement>, card: BoardCard) => {
    if (e.button !== 0 || closing) return;
    const target = e.target as Element;
    if (target.closest("button, a, input, textarea, select, .board-scrolls")) return;
    const from = order.indexOf(card.id);
    const spot = base.spots[from];
    const root = rootRef.current;
    if (from < 0 || !spot || !root) return;
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    const scroll = { x: scrollRef.current?.scrollLeft ?? 0, y: scrollRef.current?.scrollTop ?? 0 };
    const top = root.getBoundingClientRect().top;
    press.current = {
      id: card.id,
      pointerId: e.pointerId,
      start: { x: e.clientX, y: e.clientY },
      moved: false,
      from,
      spots: base.spots,
      origin: { x: place.x + spot.x, y: place.y + spot.y },
      grid: { x: place.x - scroll.x, y: place.y - scroll.y, w: base.width, h: base.height },
      barBottom: (barRef.current?.getBoundingClientRect().bottom ?? top) - top,
      scroll,
    };
  };
  /** Where a pointer at `client` would put the carried card. */
  const aimAt = (p: Press, client: Point): number | "out" => {
    const box = rootRef.current!.getBoundingClientRect();
    const pointer = { x: client.x - box.left, y: client.y - box.top };
    if (leavesStack(pointer, p.grid, p.barBottom)) return "out";
    return reorderTarget({ x: pointer.x - p.grid.x, y: pointer.y - p.grid.y }, p.spots);
  };
  const onCardPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const p = press.current;
    if (!p || p.pointerId !== e.pointerId) return;
    const dx = e.clientX - p.start.x;
    const dy = e.clientY - p.start.y;
    if (!p.moved && Math.hypot(dx, dy) < DRAG_SLOP) return;
    p.moved = true;
    setDrag({ id: p.id, dx, dy, target: aimAt(p, { x: e.clientX, y: e.clientY }) });
  };
  const onCardPointerUp = (e: React.PointerEvent<HTMLDivElement>, cancelled = false) => {
    const p = press.current;
    if (!p || p.pointerId !== e.pointerId) return;
    press.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    setDrag(null);
    const card = byId.get(p.id);
    if (cancelled || !p.moved || !card || !rootRef.current) return;
    const target = aimAt(p, { x: e.clientX, y: e.clientY });
    if (target !== "out") {
      moveCard(card, p.from, target);
      return;
    }
    // Its top left where it was let go, on screen in the board's frame.
    const scroll = scrollRef.current;
    setGone(card.id);
    onTakeOut(card, { x: p.origin.x - (scroll?.scrollLeft ?? 0) + e.clientX - p.start.x, y: p.origin.y - (scroll?.scrollTop ?? 0) + e.clientY - p.start.y });
  };

  // The arrow keys step between the cards in the stack's order; Alt+an arrow moves the card one place; Enter opens
  // one; Shift+F10 or the ContextMenu key opens its menu.
  const onCardKeyDown = (e: React.KeyboardEvent<HTMLDivElement>, card: BoardCard) => {
    if (e.target !== e.currentTarget) return;
    const index = order.indexOf(card.id);
    if (isMenuKey(e)) {
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      onMenu(card, { x: Math.round(r.left + 24), y: Math.round(r.top + 28) }, e.currentTarget);
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onOpenCard(card);
      return;
    }
    const to = keyReorder(e, index, order.length);
    if (to !== null) {
      e.preventDefault();
      moveCard(card, index, to);
      return;
    }
    if (e.altKey) return;
    const step = { ArrowRight: 1, ArrowDown: base.columns, ArrowLeft: -1, ArrowUp: -base.columns }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    const next = order[index + step];
    if (next !== undefined) rootRef.current?.querySelector<HTMLElement>(`[data-stack-card="${next}"]`)?.focus();
  };

  const saveName = (value: string) => {
    setRenaming(null);
    const next = value.replace(/\s+/g, " ").trim();
    const current = cards.find((c) => c.stackName)?.stackName ?? "";
    // Typing the default back keeps it the default (it follows the cover).
    if (next === current || (!current && next === name)) return;
    onRename(next);
  };

  const scrollDelta = drag && press.current ? { x: (scrollRef.current?.scrollLeft ?? 0) - press.current.scroll.x, y: (scrollRef.current?.scrollTop ?? 0) - press.current.scroll.y } : { x: 0, y: 0 };
  const coverSpot = base.spots[0];
  // In the DOM by id (a reorder moves nothing there); placed by `translate`.
  const domOrder = [...cards].sort((a, b) => a.id - b.id);

  return (
    <div
      ref={rootRef}
      className={`board-stack${closing ? " is-closing" : ""}${drag ? " is-dragging" : ""}${settled ? " is-settled" : ""}`}
      role="dialog"
      aria-label={`Stack: ${name}, ${cards.length} cards. The first is the cover. Drag a card to reorder it, or out to take it out of the stack.`}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <div className="board-stack-scrim" aria-hidden="true" />
      <div
        ref={scrollRef}
        className="board-stack-scroll"
        onClick={(e) => {
          // A click on the dimmed board closes it (not the second click of the double-click that opened it).
          if ((e.target as Element).closest("[data-stack-card]") || performance.now() - openedAt.current < SETTLE_MS) return;
          onClose();
        }}
      >
        <div className="board-stack-content" style={{ width: place.content.w, height: place.content.h }}>
          {domOrder.map((card) => {
            const s = spotOf.get(card.id);
            const dragging = drag?.id === card.id;
            const p = dragging ? press.current : null;
            if (!s && !p) return null;
            const at = p ? { x: p.origin.x + drag!.dx + scrollDelta.x, y: p.origin.y + drag!.dy + scrollDelta.y } : { x: place.x + s!.x, y: place.y + s!.y };
            const w = s?.w ?? card.w;
            const h = s?.h ?? card.h;
            const index = order.indexOf(card.id);
            const leaving = dragging && drag!.target === "out";
            const kindClass = card.kind === "text" ? " bcard--textlabel" : card.kind === "note" ? ` bcard--note tone-${noteColor(card)}` : card.kind === "image" ? " bcard--photo" : "";
            const style: React.CSSProperties = { width: w, height: h, translate: `${Math.round(at.x)}px ${Math.round(at.y)}px` };
            (style as Record<string, string | number>)["--tilt"] = `${s?.rotate ?? 0}deg`;
            return (
              <div
                key={card.id}
                className={`board-stack-card${dragging ? " is-dragging" : ""}${leaving ? " is-leaving" : ""}${card.id === ringed ? " is-slot" : ""}${card.id === gone ? " is-gone" : ""}`}
                data-stack-card={card.id}
                tabIndex={card.id === focus ? 0 : -1}
                role="group"
                aria-roledescription="card"
                aria-label={`${KIND_NAMES[card.kind]} ${cardRef(card.number)}: ${cardLabel(card, 80)}. ${index === 0 ? "The cover, " : ""}${index + 1} of ${order.length}.`}
                aria-description="Enter opens it, Shift+F10 its menu, Alt+arrow keys move it in the stack (the first is the cover). Drag it to reorder it, or out of the stack to take it out."
                style={style}
                onFocus={(e) => e.target === e.currentTarget && setFocusId(card.id)}
                onPointerDown={(e) => onCardPointerDown(e, card)}
                onPointerMove={onCardPointerMove}
                onPointerUp={(e) => onCardPointerUp(e)}
                onPointerCancel={(e) => onCardPointerUp(e, true)}
                onLostPointerCapture={(e) => onCardPointerUp(e, true)}
                onDoubleClick={(e) => {
                  // Not the double-click whose first click opened the stack.
                  if ((e.target as Element).closest("button, a, input, textarea") || performance.now() - openedAt.current < SETTLE_MS) return;
                  onOpenCard(card);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onMenu(card, { x: e.clientX, y: e.clientY }, e.currentTarget);
                }}
                onKeyDown={(e) => onCardKeyDown(e, card)}
              >
                <div className={`bcard${kindClass}`} style={{ width: w, height: h }}>
                  <BoardCardView card={card} origin={cardOrigin(card, agentName)} chart={charts.get(card.id)} size={{ w, h }} facts={facts.get(card.id)} onOpenFile={onOpenFile} />
                </div>
                <button
                  type="button"
                  className="board-stack-card-menu"
                  tabIndex={-1}
                  title="More"
                  aria-label={`${cardRef(card.number)}: more`}
                  aria-haspopup="menu"
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    onMenu(card, { x: Math.round(r.left), y: Math.round(r.bottom + 4) }, e.currentTarget.parentElement as HTMLElement);
                  }}
                >
                  <MoreHorizontal size={14} aria-hidden="true" />
                </button>
                {leaving && <span className="board-stack-leave-hint" aria-hidden="true">Take out of the stack</span>}
              </div>
            );
          })}
          {coverSpot && (
            // The first place is the cover: a quiet label over its slot, which moves with it.
            <div className="board-stack-cover" style={{ translate: `${place.x + coverSpot.x}px ${place.y + coverSpot.y - 26}px` }} aria-hidden="true">
              Cover
            </div>
          )}
        </div>
      </div>
      <div ref={barRef} className="board-stack-bar">
        {renaming !== null ? (
          <input
            className="board-stack-name-input"
            value={renaming}
            maxLength={BOARD_STACK_NAME_CHARS}
            autoFocus
            aria-label="The stack's name (Enter saves, Escape cancels)"
            onChange={(e) => setRenaming(e.target.value)}
            onBlur={() => saveName(renaming)}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                saveName(renaming);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setRenaming(null);
              }
            }}
          />
        ) : (
          <button type="button" className="board-stack-name" onClick={() => setRenaming(name)} title="Rename this stack">
            {name}
          </button>
        )}
        <span className="board-stack-count" aria-label={`${cards.length} cards`}>{cards.length}</span>
        <span className="board-stack-rule" aria-hidden="true" />
        <button type="button" className="board-stack-btn" onClick={onUngroup}>
          <Ungroup size={14} aria-hidden="true" /> Ungroup
        </button>
        <button type="button" className="board-stack-btn" onClick={onClose}>
          <X size={14} aria-hidden="true" /> Close
        </button>
      </div>
      <div className="board-stack-live" aria-live="polite">{live}</div>
    </div>
  );
}
