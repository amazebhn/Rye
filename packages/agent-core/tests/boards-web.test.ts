/**
 * The web app's pure parts of Boards: the page addresses and the card reference a selection puts in the composer.
 */
import { describe, expect, test } from "bun:test";
import { boardIdFromPath, boardPath, parseAppPath, PANEL_PATHS } from "../../../apps/web/src/utils/routes";
import { refForServer, refKey, refLabel, type ContextRef } from "../../../apps/web/src/utils/attachments";
import { searchTabs } from "../../../apps/web/src/components/shell/searchTabs";
import {
  cardMenuItems,
  cardText,
  cardsLabel,
  contextSelection,
  isMenuKey,
  markToggles,
  pastedNote,
  plainLink,
  relinkOps,
  selectionMenuItems,
  snapToGrid,
  sourceChoices,
  sourceSwitch,
} from "../../../apps/web/src/components/board/boardMenus";
import { READ_PREVIEWS_PER_CARD, cardFacts, filterSections, previewOwners, readBoardView, readingOrder, readText, sameFacts, sectionCount } from "../../../apps/web/src/components/board/boardReading";
import {
  ZOOM_MAX,
  ZOOM_MIN,
  boundsOf,
  centreOn,
  fitView,
  linkPath,
  marqueeHits,
  rectBetween,
  screenToWorld,
  stepZoom,
  wheelPan,
  wheelZoomFactor,
  worldToScreen,
  zoomAt,
  zoomLabel,
} from "../../../apps/web/src/components/board/viewport";
import { arrowHead, arrowPath, arrowSides, cardAt, gridSpacing, looseArrowPath, sideSlot } from "../../../apps/web/src/components/board/viewport";
import { NOTE_BIG_CHARS, TEXT_FIT, fitText, noteBox, noteIsBig, noteOverflows } from "../../../apps/web/src/components/board/boardPaper";
import {
  BACK_OFF,
  CARD_TILT_DEFAULT,
  PILE_LIFT,
  TILT,
  cardTilt,
  clampTilt,
  leansAlone,
  pileBack,
  pileSplay,
  spreadTilt,
  tiltIndex,
  tiltLabel,
} from "../../../apps/web/src/components/board/boardTilt";
import { COMPACT_H, cardFace, fileType, hostLine, refType, resultType } from "../../../apps/web/src/components/board/boardFaces";
import { continueList, indentLines, noteKeyEdit, toggleTask, wrapSelection } from "../../../apps/web/src/components/board/noteEditing";
import { BOARD_TOOLS, drawnArrowOps, endMoveOps, placesOnClick, reverseArrowOps, toolAfterUse, toolForKey, toolTitle } from "../../../apps/web/src/components/board/boardTools";
import {
  STACK_GRID_GAP,
  STACK_HOLD_MS,
  cardsToStack,
  fitColumns,
  keyReorder,
  leavesStack,
  opensStack,
  placeStackGrid,
  reorderAnnouncement,
  reorderTarget,
  slotCard,
  stackAim,
  stackColumns,
  stackGrid,
} from "../../../apps/web/src/components/board/boardStacks";
import { BOARD_REF_MIME, SPRING_LOAD_MS, readDraggedRef, springLoads, taskDragPayload } from "../../../apps/web/src/components/board/boardDrop";
import { boardStacks, hiddenInStacks, moveInList, stackOrderFor, stackTitle } from "@rye/shared";
import { arrowEndAt, arrowRoute, dropEnd, shiftFreeEnds, straightArrowPath } from "../../../apps/web/src/components/board/viewport";
import { ADD_HEADING, ADD_LABELS, BOARD_HEADER_LABELS, addMenuKinds, arrowMenuItems, boardHeaderRows } from "../../../apps/web/src/components/board/boardMenus";
import { BOARD_CARD_BODY_CHARS, cardLabel, readSections, type BoardCard } from "@rye/shared";

describe("board addresses", () => {
  test("/boards/<id> is a board; /boards is no page (there is no list); anything else under it is not a board", () => {
    expect("boards" in PANEL_PATHS).toBe(false);
    expect(parseAppPath("/boards").kind).not.toBe("panel");
    expect(boardPath("b0123456789ab")).toBe("/boards/b0123456789ab");
    expect(parseAppPath("/boards/b0123456789ab")).toEqual({ kind: "board", id: "b0123456789ab" });
    expect(boardIdFromPath("/boards/b0123456789ab/")).toBe("b0123456789ab");
    expect(boardIdFromPath("/boards/../settings")).toBeNull();
    expect(boardIdFromPath("/boards/B0123456789AB")).toBeNull();
    expect(parseAppPath("/boards/nope").kind).not.toBe("board");
  });
});

describe("a selected card as a reference", () => {
  const ref: ContextRef = { type: "board_card", board: "b0123456789ab", card: 7, title: "EU churn doubled" };
  test("the server is sent the board and the number, never the title", () => {
    expect(refForServer(ref)).toEqual({ type: "board_card", board: "b0123456789ab", card: 7 });
  });
  test("one key per card per board, and a label that names it", () => {
    expect(refKey(ref)).toBe("board_card:b0123456789ab:7");
    expect(refKey({ ...ref, card: 8 })).not.toBe(refKey(ref));
    expect(refLabel(ref)).toBe("c7 EU churn doubled");
  });
});

describe("search", () => {
  test("Boards is a type tab, after Tasks", () => {
    const ids = searchTabs({ notes: true }).map((t) => t.id);
    expect(ids.indexOf("boards")).toBe(ids.indexOf("tasks") + 1);
  });
});

describe("context menus", () => {
  let next = 1;
  const card = (kind: BoardCard["kind"], over: Partial<BoardCard> = {}): BoardCard => {
    const id = next++;
    return {
      id,
      number: id,
      kind,
      title: `${kind} ${id}`,
      body: "",
      mark: "",
      status: "",
      color: "",
      stack: "",
      stackOrder: 0,
      data: {},
      source: { via: "user" },
      x: 0,
      y: 0,
      w: 280,
      h: 120,
      pinned: false,
      rev: 1,
      createdBy: "user",
      updatedBy: "user",
      createdAt: 0,
      updatedAt: 0,
      ...over,
    };
  };
  const result = { label: "r", columns: ["region", "n"], rows: [{ region: "EU", n: 3 }, { region: "US", n: 5 }], totalRows: 2, takenAt: 0 };

  test("a right-click on a card outside the selection selects just that card; inside it, keeps the selection", () => {
    expect(contextSelection(4, [1, 2])).toEqual([4]);
    expect(contextSelection(2, [1, 2])).toEqual([1, 2]);
    expect(contextSelection(3, [])).toEqual([3]);
  });

  test("a card's menu offers what that card can do", () => {
    const note = card("note");
    // Wren's note menu: Edit, Open full page, the swatches; then Rye's marks, sources, Ask, Link, Copy, Pin; Delete last.
    expect(cardMenuItems(note, true)).toEqual(["edit", "expand", "color", "marks", "sources", "ask", "link", "copy", "pin", "remove"]);
    expect(cardMenuItems({ ...note, pinned: true }, false)).toEqual(["edit", "expand", "color", "marks", "ask", "copy", "unpin", "remove"]);
    expect(cardMenuItems(note, true, true).slice(0, 3)).toEqual(["open-stack", "unstack", "edit"]);
    // A question cites nothing: no Sources.
    expect(cardMenuItems({ ...note, mark: "question" }, true)).not.toContain("sources");
    expect(cardMenuItems(card("text"), false)).toEqual(["edit", "ask", "pin", "copy", "remove"]);
    expect(cardMenuItems(card("text"), false, true)).toEqual(["open-stack", "unstack", "edit", "ask", "pin", "copy", "remove"]);
    // In the opened stack: it can be taken out, and has no place of its own to pin.
    // In the opened stack: it can be made the cover (unless it is) and taken out, and has no place of its own to pin.
    expect(cardMenuItems(card("text"), false, "open")).toEqual(["make-cover", "take-out", "edit", "ask", "copy", "remove"]);
    expect(cardMenuItems(card("text"), false, "open", true)).toEqual(["take-out", "edit", "ask", "copy", "remove"]);
    expect(cardMenuItems(card("text"), false, true, true)).not.toContain("make-cover");
    expect(cardMenuItems(card("result", { data: { result } }), true)).toContain("view");
    expect(cardMenuItems(card("note"), true)).not.toContain("view");
    const link = card("link", { data: { link: { type: "url", ref: "https://example.com" } } });
    expect(cardMenuItems(link, true)).toContain("open");
    // A target this page couldn't open (a task by a non-number, an address that isn't http) isn't offered.
    expect(cardMenuItems(card("link", { data: { link: { type: "url", ref: "javascript:alert(1)" } } }), true)).not.toContain("open");
    expect(cardMenuItems(card("link", { data: { link: { type: "task", ref: "T-3" } } }), true)).not.toContain("open");
    expect(cardMenuItems(card("link", { data: { link: { type: "artifact", ref: "a1" } } }), true)).not.toContain("open");
  });

  test("several cards: ask, link only for two, pin and unpin by what they are, delete", () => {
    const a = card("note");
    const b = card("chart", { pinned: true });
    expect(selectionMenuItems([a, b])).toEqual(["ask", "link-pair", "stack", "pin", "unpin", "remove"]);
    // Only notes: they can take one colour together.
    expect(selectionMenuItems([a, card("note"), card("note")])).toEqual(["ask", "color", "stack", "pin", "remove"]);
    expect(selectionMenuItems([b, card("note", { pinned: true })])).toEqual(["ask", "link-pair", "stack", "unpin", "remove"]);
    // Any card already in a stack: Unstack too.
    expect(selectionMenuItems([a, card("note", { stack: "s1" })])).toContain("unstack");
    expect(cardsLabel([a, b])).toBe(`c${a.number} and c${b.number}`);
    expect(cardsLabel([a, b, a, b, a])).toBe("5 cards");
  });

  test("a link made from a menu is a plain arrow, from the first card to the second", () => {
    const q = card("note", { mark: "question" });
    const r = card("result");
    expect(plainLink(q, r)).toEqual({ from: q.number, to: r.number, kind: "arrow" });
    expect(plainLink(r, q)).toEqual({ from: r.number, to: q.number, kind: "arrow" });
  });

  test("changing or removing a link is one group that keeps the pair's other links, labels included", () => {
    const num = (id: number) => id * 10;
    const link = { id: 1, from: 1, to: 2, kind: "arrow" as const, label: "see", createdBy: "user" };
    const other = { id: 2, from: 2, to: 1, kind: "source" as const, label: "", createdBy: "rye" };
    const unrelated = { id: 3, from: 1, to: 3, kind: "arrow" as const, label: "", createdBy: "user" };
    expect(relinkOps(link, "source", [link, unrelated], num)).toEqual([
      { op: "unlink", from: 10, to: 20 },
      { op: "link", from: 10, to: 20, kind: "source", label: "see" },
    ]);
    // Turned round: a plain arrow into a note becomes the note's source (the row runs note → source).
    expect(relinkOps(link, { kind: "source", reverse: true }, [link], num)).toEqual([
      { op: "unlink", from: 10, to: 20 },
      { op: "link", from: 20, to: 10, kind: "source", label: "see" },
    ]);
    expect(relinkOps(link, null, [link, other, unrelated], num)).toEqual([
      { op: "unlink", from: 10, to: 20 },
      { op: "link", from: 20, to: 10, kind: "source" },
    ]);
    expect(relinkOps(link, "source", [link], () => undefined)).toEqual([]);
  });

  test("a note's marks, one at a time; its sources to cite or stop citing", () => {
    const note = card("note");
    expect(markToggles(note).map((t) => [t.label, t.on, t.next])).toEqual([
      ["Question", false, "question"],
      ["Needs a source", false, "claim"],
      ["Ruled out", false, "ruled-out"],
    ]);
    expect(markToggles({ ...note, mark: "claim" }).find((t) => t.label === "Needs a source")).toMatchObject({ on: true, next: "" });
    expect(markToggles({ ...note, mark: "question" }).map((t) => [t.label, t.on, t.next])).toEqual([["Question", true, ""], ["Answered", false, "answered"]]);
    expect(markToggles({ ...note, mark: "answered" }).map((t) => [t.label, t.on, t.next])).toEqual([["Question", true, ""], ["Answered", true, "question"]]);
    expect(markToggles(card("result"))).toEqual([]);
    const r = card("result");
    const q = card("note", { mark: "question" });
    const label = card("text");
    const cited = { id: 50, from: note.id, to: r.id, kind: "source" as const, label: "", createdBy: "user" };
    const choices = sourceChoices(note, [note, r, q, label], [cited]);
    // Questions and text labels aren't sources.
    expect(choices.map((c) => [c.card.id, c.on])).toEqual([[r.id, true]]);
    expect(choices[0].ops).toEqual([{ op: "unlink", from: note.number, to: r.number }]);
    expect(sourceChoices(note, [note, r], [])[0].ops).toEqual([{ op: "link", from: note.number, to: r.number, kind: "source" }]);
  });

  test("an arrow's source switch: which way it turns", () => {
    const note = card("note");
    const r = card("result");
    const q = card("note", { mark: "question" });
    const into = { id: 1, from: r.id, to: note.id, kind: "arrow" as const, label: "", createdBy: "user" };
    expect(sourceSwitch(into, [note, r])).toMatchObject({ on: false, change: { kind: "source", reverse: true } });
    const out = { ...into, from: note.id, to: r.id };
    expect(sourceSwitch(out, [note, r])).toMatchObject({ on: false, change: { kind: "source" } });
    const src = { ...out, kind: "source" as const };
    expect(sourceSwitch(src, [note, r])).toMatchObject({ on: true, change: { kind: "arrow", reverse: true } });
    // Between a question and a result there is no note to cite; a note never cites a question (an answer's arrow).
    expect(sourceSwitch({ ...into, to: q.id }, [q, r])).toBeNull();
    expect(sourceSwitch({ ...into, from: note.id, to: q.id }, [note, q])).toBeNull();
  });

  test("Copy text: title, text, a result's rows in the chosen format, a link's target", () => {
    expect(cardText(card("note", { title: "Churn", body: "EU doubled\n" }))).toBe("Churn\n\nEU doubled");
    expect(cardText(card("note", { title: "", body: "Just a sticky\n" }))).toBe("Just a sticky");
    expect(cardText(card("result", { title: "By region", data: { result } }))).toBe("By region\n\nregion\tn\nEU\t3\nUS\t5");
    expect(cardText(card("result", { title: "By region", data: { result } }), "csv")).toContain("region,n");
    expect(cardText(card("link", { title: "Docs", data: { link: { type: "url", ref: "https://example.com", label: "Example" } } }))).toBe("Docs\n\nExample: https://example.com");
  });

  test("pasted text becomes a sticky note: just its text, no title", () => {
    expect(pastedNote("  Revenue dipped\nin March\r\nby 4%  ")).toEqual({ title: "", body: "Revenue dipped\nin March\nby 4%" });
    expect(pastedNote("one line")).toEqual({ title: "", body: "one line" });
    expect(pastedNote("  \n ")).toBeNull();
    expect(pastedNote("x".repeat(BOARD_CARD_BODY_CHARS + 50))!.body.length).toBe(BOARD_CARD_BODY_CHARS);
  });

  test("a card added here lands on the grid at the point", () => {
    expect(snapToGrid({ x: 133, y: -47 })).toEqual({ x: 140, y: -40 });
    expect(snapToGrid({ x: 0, y: 9 })).toEqual({ x: 0, y: 0 });
  });

  test("Shift+F10 and the ContextMenu key open a menu; F10 alone or with a modifier doesn't", () => {
    expect(isMenuKey({ key: "F10", shiftKey: true })).toBe(true);
    expect(isMenuKey({ key: "ContextMenu", shiftKey: false })).toBe(true);
    expect(isMenuKey({ key: "F10", shiftKey: false })).toBe(false);
    expect(isMenuKey({ key: "F10", shiftKey: true, metaKey: true })).toBe(false);
  });
});

describe("the surface's geometry (viewport.ts)", () => {
  const close = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    expect(a.x).toBeCloseTo(b.x, 6);
    expect(a.y).toBeCloseTo(b.y, 6);
  };

  test("screen and board points turn into each other", () => {
    const view = { x: 120, y: -40, zoom: 0.5 };
    expect(screenToWorld(view, { x: 120, y: -40 })).toEqual({ x: 0, y: 0 });
    expect(worldToScreen(view, { x: 200, y: 100 })).toEqual({ x: 220, y: 10 });
    for (const p of [{ x: 0, y: 0 }, { x: 333, y: -77 }, { x: -1000, y: 2500 }]) close(screenToWorld(view, worldToScreen(view, p)), p);
  });

  test("zooming keeps the board point under the pointer where it was, within 25%–200%", () => {
    const view = { x: 40, y: 30, zoom: 1 };
    const pointer = { x: 500, y: 260 };
    const under = screenToWorld(view, pointer);
    for (const z of [0.3, 0.8, 1.7]) {
      const next = zoomAt(view, z, pointer);
      expect(next.zoom).toBe(z);
      close(screenToWorld(next, pointer), under);
    }
    expect(zoomAt(view, 9, pointer).zoom).toBe(ZOOM_MAX);
    expect(zoomAt(view, 0.01, pointer).zoom).toBe(ZOOM_MIN);
    close(screenToWorld(zoomAt(view, 9, pointer), pointer), under);
  });

  test("a wheel zooms in on a scroll up, a mouse notch is capped, a pinch is gentle; a scroll pans", () => {
    expect(wheelZoomFactor(-100)).toBeGreaterThan(1);
    expect(wheelZoomFactor(100)).toBeLessThan(1);
    expect(wheelZoomFactor(-1000)).toBeCloseTo(wheelZoomFactor(-100), 6);
    expect(wheelZoomFactor(-3)).toBeLessThan(1.05);
    expect(wheelZoomFactor(-3, 1)).toBeCloseTo(wheelZoomFactor(-48), 6);
    expect(wheelPan({ deltaX: 10, deltaY: 20, deltaMode: 0, shiftKey: false })).toEqual({ x: -10, y: -20 });
    expect(wheelPan({ deltaX: 0, deltaY: 30, deltaMode: 0, shiftKey: true })).toEqual({ x: -30, y: 0 });
  });

  test("fit shows every card in the frame, centred, never above 100%", () => {
    const rects = [{ x: 0, y: 0, w: 240, h: 200 }, { x: 1600, y: 900, w: 460, h: 300 }];
    const size = { w: 1000, h: 600 };
    const view = fitView(rects, size);
    const b = boundsOf(rects)!;
    const tl = worldToScreen(view, { x: b.x, y: b.y });
    const br = worldToScreen(view, { x: b.x + b.w, y: b.y + b.h });
    expect(tl.x).toBeGreaterThanOrEqual(0);
    expect(tl.y).toBeGreaterThanOrEqual(0);
    expect(br.x).toBeLessThanOrEqual(size.w);
    expect(br.y).toBeLessThanOrEqual(size.h);
    expect((tl.x + br.x) / 2).toBeCloseTo(size.w / 2, 6);
    expect((tl.y + br.y) / 2).toBeCloseTo(size.h / 2, 6);
    expect(fitView([{ x: 0, y: 0, w: 100, h: 100 }], size).zoom).toBe(1);
    expect(fitView([], size)).toEqual({ x: 24, y: 24, zoom: 1 });
    // The floating chat covers the frame's right: the fit centres in what it leaves (never under 40% of the frame).
    const covered = fitView([{ x: 0, y: 0, w: 100, h: 100 }], { w: 1000, h: 800 }, 0.06, 1, 400);
    expect(covered.x + 50 * covered.zoom).toBeCloseTo(300);
    expect(fitView([{ x: 0, y: 0, w: 100, h: 100 }], { w: 1000, h: 800 }, 0.06, 1, 900).x + 50).toBeCloseTo(200);
    expect(boundsOf([])).toBeNull();
    // A board far bigger than the frame stops at 25%.
    expect(fitView([{ x: 0, y: 0, w: 40_000, h: 100 }], size).zoom).toBe(ZOOM_MIN);
    close(screenToWorld(centreOn({ x: 50, y: 70 }, size, 1), { x: 500, y: 300 }), { x: 50, y: 70 });
  });

  test("a marquee selects every card it touches, dragged either way; a click (no box) selects nothing", () => {
    const cards = [
      { id: 1, x: 0, y: 0, w: 100, h: 100 },
      { id: 2, x: 200, y: 0, w: 100, h: 100 },
      { id: 3, x: 0, y: 300, w: 100, h: 100 },
    ];
    expect(marqueeHits(cards, rectBetween({ x: 150, y: 50 }, { x: -10, y: -10 }))).toEqual([1]);
    expect(marqueeHits(cards, rectBetween({ x: 90, y: 90 }, { x: 210, y: 10 }))).toEqual([1, 2]);
    // Touching an edge isn't touching the card.
    expect(marqueeHits(cards, { x: 100, y: 0, w: 100, h: 100 })).toEqual([]);
    expect(marqueeHits(cards, { x: 50, y: 50, w: 0, h: 0 })).toEqual([]);
    expect(rectBetween({ x: 5, y: 9 }, { x: 1, y: 2 })).toEqual({ x: 1, y: 2, w: 4, h: 7 });
  });

  test("the zoom control steps by a quarter, lands on 100% on the way past, stops at the ends", () => {
    expect(stepZoom(1, 1)).toBe(1.25);
    expect(stepZoom(1, -1)).toBe(0.8);
    expect(stepZoom(0.9, 1)).toBe(1);
    expect(stepZoom(1.1, -1)).toBe(1);
    expect(stepZoom(ZOOM_MAX, 1)).toBe(ZOOM_MAX);
    expect(stepZoom(ZOOM_MIN, -1)).toBe(ZOOM_MIN);
    expect(zoomLabel(0.8)).toBe("80%");
  });

  test("a link leaves straight out of its side and comes in straight into the other", () => {
    const { d, mid } = linkPath({ x: 0, y: 50 }, "right", { x: 400, y: 50 }, "left");
    expect(d).toBe("M0,50 C160,50 240,50 400,50");
    expect(mid).toEqual({ x: 200, y: 50 });
  });
});

describe("a note's label", () => {
  const note = (title: string, body: string) => ({ title, body });
  test("a title wins; else the first line of the text without Markdown marks; else 'Empty note'", () => {
    expect(cardLabel(note("Churn", "body"))).toBe("Churn");
    expect(cardLabel(note("", "\n\n## **EU churn** doubled\nmore"))).toBe("EU churn doubled");
    expect(cardLabel(note("", "- [ ] call [Ana](https://x.test) about `orders_v2`"))).toBe("call Ana about orders_v2");
    expect(cardLabel(note("", "> quoted *soft* text"))).toBe("quoted soft text");
    expect(cardLabel(note("", "1. first"))).toBe("first");
    expect(cardLabel(note("", "  \n "))).toBe("Empty note");
    expect(cardLabel(note("", "```\ncode\n```"))).toBe("code");
  });

  test("cut at a word, with an ellipsis, never longer than asked", () => {
    const long = "Revenue in the EU dipped sharply in March after the price change";
    const out = cardLabel(note("", long), 30);
    expect(out.length).toBeLessThanOrEqual(30);
    expect(out.endsWith("…")).toBe(true);
    expect(long.startsWith(out.slice(0, -1))).toBe(true);
    expect(out).toBe("Revenue in the EU dipped…");
    // One long word is cut inside it only when there is nothing else.
    expect(cardLabel(note("", "x".repeat(100)), 20)).toHaveLength(20);
  });
});

describe("arrows", () => {
  const A = { x: 0, y: 0, w: 200, h: 100 };
  /** The points a path's d visits, in order. */
  const points = (d: string) => [...d.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));

  test("anchored to the facing sides: by the axis with a gap, else by the larger offset", () => {
    expect(arrowSides(A, { x: 400, y: 20, w: 200, h: 100 })).toEqual({ source: "right", target: "left" });
    expect(arrowSides(A, { x: -400, y: 0, w: 200, h: 100 })).toEqual({ source: "left", target: "right" });
    expect(arrowSides(A, { x: 50, y: 300, w: 200, h: 100 })).toEqual({ source: "bottom", target: "top" });
    expect(arrowSides(A, { x: 0, y: -300, w: 200, h: 100 })).toEqual({ source: "top", target: "bottom" });
    // Diagonal, apart on both axes: the larger relative offset wins.
    expect(arrowSides(A, { x: 600, y: 150, w: 200, h: 100 }).source).toBe("right");
    expect(arrowSides(A, { x: 250, y: 600, w: 200, h: 100 }).source).toBe("bottom");
    // Overlapping cards still get a pair of sides.
    expect(arrowSides(A, { x: 20, y: 10, w: 200, h: 100 })).toEqual({ source: "right", target: "left" });
  });

  test("ends sit on the card's edge, spread along a side shared by several arrows", () => {
    expect(sideSlot(A, "right")).toEqual({ x: 200, y: 50 });
    expect(sideSlot(A, "top")).toEqual({ x: 100, y: 0 });
    const spread = [0, 1, 2].map((i) => sideSlot(A, "left", i, 3));
    for (const p of spread) {
      expect(p.x).toBe(0);
      expect(p.y).toBeGreaterThan(0);
      expect(p.y).toBeLessThan(100);
    }
    expect(spread[0].y).toBeLessThan(spread[1].y);
    expect(spread[1].y).toBe(50);
    // Never past the middle 60% of the side, however many.
    const many = Array.from({ length: 9 }, (_, i) => sideSlot(A, "bottom", i, 9));
    expect(many[0].x).toBeGreaterThanOrEqual(40 - 1e-9);
    expect(many[8].x).toBeLessThanOrEqual(160 + 1e-9);
  });

  test("the path leaves the source edge and stops short of the tip by the head; the head points into the target", () => {
    const B = { x: 400, y: 0, w: 200, h: 100 };
    const sides = arrowSides(A, B);
    const start = sideSlot(A, sides.source);
    const tip = sideSlot(B, sides.target);
    const path = arrowPath(start, sides.source, tip, sides.target, 10);
    const pts = points(path.d);
    expect(pts[0]).toEqual({ x: 200, y: 50 });
    expect(pts.at(-1)).toEqual({ x: 392, y: 50 }); // 0.8 of the head short of the left edge
    expect(path.tip).toEqual({ x: 400, y: 50 });
    expect(path.angle).toBeCloseTo(0); // pointing right, into the left side
    // Leaves straight out of its side and arrives straight into the other: control points on the same line.
    expect(pts[1].y).toBe(50);
    expect(pts[1].x).toBeGreaterThan(200);
    expect(pts[2].x).toBeLessThan(392);
    // Into a top side the head points down; into a bottom side, up.
    expect(arrowPath({ x: 0, y: 0 }, "bottom", { x: 0, y: 300 }, "top", 10).angle).toBeCloseTo(Math.PI / 2);
    expect(arrowPath({ x: 0, y: 300 }, "top", { x: 0, y: 0 }, "bottom", 10).angle).toBeCloseTo(-Math.PI / 2);
    // Close cards still curve out of their sides (no hairpin through either card).
    const near = arrowPath({ x: 200, y: 50 }, "right", { x: 210, y: 50 }, "left", 0);
    expect(points(near.d)[1].x).toBeGreaterThanOrEqual(224);
  });

  test("the head is a triangle with its point at the tip, as long as asked, symmetric about the angle", () => {
    const [tip, left, right] = points(arrowHead({ x: 100, y: 50 }, 0, 10));
    expect(tip).toEqual({ x: 100, y: 50 });
    expect(left.x).toBe(90);
    expect(right.x).toBe(90);
    expect(Math.abs(left.y - 50)).toBe(5);
    expect(left.y + right.y).toBe(100);
    const down = points(arrowHead({ x: 0, y: 0 }, Math.PI / 2, 8));
    expect(down[1].y).toBe(-8);
    expect(down[2].y).toBe(-8);
  });

  test("a free end follows the pointer; the card under it (with a margin, topmost first) is the target", () => {
    const loose = looseArrowPath({ x: 200, y: 50 }, "right", { x: 320, y: 140 }, 10);
    expect(loose.tip).toEqual({ x: 320, y: 140 });
    expect(points(loose.d)[0]).toEqual({ x: 200, y: 50 });
    const cards = [{ id: 1, ...A }, { id: 2, x: 150, y: 50, w: 100, h: 100 }];
    expect(cardAt(cards, { x: 160, y: 60 })).toBe(2);
    expect(cardAt(cards, { x: 160, y: 60 }, 0, 2)).toBe(1);
    expect(cardAt(cards, { x: 255, y: 60 })).toBeNull();
    expect(cardAt(cards, { x: 255, y: 60 }, 8)).toBe(2);
  });

  test("the dot grid doubles its step when zoomed out, so dots never crowd", () => {
    expect(gridSpacing(20, 1)).toBe(20);
    expect(gridSpacing(20, 2)).toBe(40);
    expect(gridSpacing(20, 0.5)).toBe(20);
    expect(gridSpacing(20, 0.25)).toBe(20);
    expect(gridSpacing(20, 0.3)).toBe(12);
  });
});

describe("free arrows", () => {
  const A = { x: 0, y: 0, w: 200, h: 100 };
  const B = { x: 400, y: 0, w: 200, h: 100 };
  const rects = new Map([[1, A], [2, B]]);
  const free = (x: number, y: number) => ({ card: null, x, y });
  const on = (card: number) => ({ card, x: 0, y: 0 });
  const mk = (id: number, kind: BoardCard["kind"]): BoardCard => ({
    id, number: id * 10, kind, title: kind, body: "", mark: "", status: "", color: "", stack: "", stackOrder: 0, data: {}, source: { via: "user" },
    x: 0, y: 0, w: 280, h: 120, pinned: false, rev: 1, createdBy: "user", updatedBy: "user", createdAt: 0, updatedAt: 0,
  });
  const finding = { ...mk(1, "note"), mark: "claim" as const };
  const note = mk(2, "note");
  const question = { ...mk(3, "note"), mark: "question" as const };
  const cards = [finding, note, question];

  test("a route between ends: two cards by their facing sides, a card and a point, two points straight", () => {
    const both = arrowRoute(on(1), on(2), rects)!;
    expect(both.start).toEqual({ x: 200, y: 50 });
    expect(both.tip).toEqual({ x: 400, y: 50 });
    const out = arrowRoute(on(1), free(100, 400), rects)!;
    expect(out.start).toEqual(sideSlot(A, "bottom"));
    expect(out.tip).toEqual({ x: 100, y: 400 });
    const into = arrowRoute(free(500, -300), on(2), rects)!;
    expect(into.start).toEqual({ x: 500, y: -300 });
    expect(into.tip).toEqual(sideSlot(B, "top"));
    const line = arrowRoute(free(0, 0), free(100, 0), rects, 10)!;
    expect(line.d).toBe("M0,0 L92,0");
    expect(line.angle).toBe(0);
    // An end on a card that is gone draws nothing.
    expect(arrowRoute(on(9), free(0, 0), rects)).toBeNull();
    expect(straightArrowPath({ x: 0, y: 0 }, { x: 0, y: 3 }, 10).d).toBe("M0,0 L0,0");
  });

  test("grabbing an end: within the radius, the nearer one, the tip on a tie", () => {
    const route = { start: { x: 0, y: 0 }, tip: { x: 100, y: 0 } };
    expect(arrowEndAt(route, { x: 3, y: 4 }, 6)).toBe("from");
    expect(arrowEndAt(route, { x: 97, y: 1 }, 6)).toBe("to");
    expect(arrowEndAt(route, { x: 50, y: 0 }, 6)).toBeNull();
    expect(arrowEndAt({ start: { x: 0, y: 0 }, tip: { x: 2, y: 0 } }, { x: 1, y: 0 }, 6)).toBe("to");
  });

  test("an end let go lands on the card under it (not the other end's), else a rounded point", () => {
    const list = [{ id: 1, ...A }, { id: 2, ...B }];
    expect(dropEnd(list, { x: 450, y: 50 })).toEqual(on(2));
    expect(dropEnd(list, { x: 395, y: 50 }, 10)).toEqual(on(2));
    expect(dropEnd(list, { x: 450, y: 50 }, 0, 2)).toEqual(free(450, 50));
    expect(dropEnd(list, { x: 300.6, y: 20.2 })).toEqual(free(301, 20));
  });

  test("dragging a free arrow moves its free ends; an end on a card stays", () => {
    expect(shiftFreeEnds(on(1), free(10, 10), 5, -5)).toEqual({ from: on(1), to: free(15, 5) });
    expect(shiftFreeEnds(free(0, 0), free(10, 10), 1, 1)).toEqual({ from: free(1, 1), to: free(11, 11) });
  });

  test("a drawn arrow: two cards are a plain arrow the way it was drawn, anything else a free arrow, a click nothing", () => {
    expect(drawnArrowOps(on(2), on(1), cards)).toEqual([{ op: "link", from: 20, to: 10, kind: "arrow" }]);
    expect(drawnArrowOps(on(1), on(1), cards)).toEqual([]);
    expect(drawnArrowOps(on(1), free(300.4, 9), cards)).toEqual([{ op: "arrow", from: { card: 10 }, to: { x: 300, y: 9 } }]);
    expect(drawnArrowOps(free(0, 0), on(3), cards)).toEqual([{ op: "arrow", from: { x: 0, y: 0 }, to: { card: 30 } }]);
    // Reverse direction (Wren's arrow menu): a free arrow made again from its far end, kind and label kept, one group.
    expect(reverseArrowOps({ id: 7, from: on(1), to: free(300, 9), kind: "arrow", label: "why" }, cards)).toEqual([
      { op: "arrow-remove", arrow: 7 },
      { op: "arrow", from: { x: 300, y: 9 }, to: { card: 10 }, kind: "arrow", label: "why" },
    ]);
    // The arrow's menu: Edit label, Reverse direction (not for a source), the source switch when it can cite, Remove.
    expect(arrowMenuItems(null, false)).toEqual(["label", "reverse", "remove"]);
    expect(arrowMenuItems("arrow", true)).toEqual(["label", "reverse", "source", "remove"]);
    expect(arrowMenuItems("source", true)).toEqual(["label", "source", "remove"]);
    expect(drawnArrowOps(free(0, 0), free(200, 0), cards, 16)).toEqual([{ op: "arrow", from: { x: 0, y: 0 }, to: { x: 200, y: 0 } }]);
    expect(drawnArrowOps(free(0, 0), free(5, 5), cards, 16)).toEqual([]);
  });

  test("an end moved: attached (the arrow keeps its kind and label), freed, or nothing", () => {
    const arrow = { id: 7, from: on(1), to: free(500, 500) };
    expect(endMoveOps(arrow, "to", on(2), cards)).toEqual([{ op: "arrow-end", arrow: 7, end: "to", to: { card: 20 } }]);
    expect(endMoveOps({ id: 8, from: free(0, 0), to: on(1) }, "from", on(2), cards)[0]).not.toHaveProperty("kind");
    expect(endMoveOps(arrow, "to", free(40, 40), cards)).toEqual([{ op: "arrow-end", arrow: 7, end: "to", to: { x: 40, y: 40 } }]);
    // Where it was, or onto the other end's card: nothing.
    expect(endMoveOps(arrow, "to", free(500, 500), cards)).toEqual([]);
    expect(endMoveOps(arrow, "to", on(1), cards)).toEqual([]);
    expect(endMoveOps({ id: 9, from: on(1), to: on(2) }, "to", on(2), cards)).toEqual([]);
    // A link's end pulled off its card frees it.
    expect(endMoveOps({ id: 9, from: on(1), to: on(2) }, "to", free(9, 9), cards)).toEqual([{ op: "arrow-end", arrow: 9, end: "to", to: { x: 9, y: 9 } }]);
  });

  test("the Arrow tool's hint says it draws from anywhere", () => {
    expect(BOARD_TOOLS.find((t) => t.id === "arrow")?.hint).toMatch(/anywhere/);
  });
});

describe("the Add menus", () => {
  test("a heading, Add, over plain items: a note, a question (a note marked as one), a text label; no findings", () => {
    expect(ADD_HEADING).toBe("Add");
    expect(addMenuKinds().map((k) => ADD_LABELS[k])).toEqual(["Note", "Question", "Text"]);
    for (const label of Object.values(ADD_LABELS)) expect(label).not.toMatch(/here|add|finding/i);
  });
});

describe("the board's rows in the chat header's ⋯", () => {
  test("no rename, copy or delete (the sidebar row's menu has them); on a phone History only (elsewhere a button)", () => {
    expect(boardHeaderRows(false)).toEqual([]);
    expect(boardHeaderRows(true).map((r) => BOARD_HEADER_LABELS[r])).toEqual(["History"]);
  });
});

describe("the Read view", () => {
  const mk = (id: number, kind: BoardCard["kind"], over: Partial<BoardCard> = {}): BoardCard =>
    ({ id, number: id, kind, title: "", body: `${kind} ${id}`, mark: "", status: "", color: "", stack: "", stackOrder: 0, data: {}, source: { via: "user" }, x: 0, y: 0, w: 240, h: 200, pinned: false, rev: 1, createdBy: "user", updatedBy: "user", createdAt: 0, updatedAt: 0, ...over }) as BoardCard;
  const link = (id: number, from: number, to: number, kind: "source" | "arrow" | "from") => ({ id, from, to, kind, label: "", createdBy: "user" });
  const result = { label: "Orders by region", columns: ["region", "orders"], rows: [{ region: "EU", orders: 3 }], totalRows: 1, takenAt: 0 };
  const cards = [
    mk(1, "note", { mark: "question", body: "Why did churn rise?" }),
    mk(2, "note", { mark: "claim", body: "EU leads churn" }),
    mk(3, "result", { title: "Orders", data: { result } }),
    mk(4, "note", { mark: "claim", body: "A guess" }),
    mk(5, "chart", { title: "Chart" }),
    mk(6, "link", { title: "Docs", data: { link: { type: "url", ref: "https://example.com/pricing" } } }),
  ];
  const links = [link(1, 2, 3, "source"), link(2, 2, 1, "arrow"), link(3, 5, 3, "from")];

  test("each card's facts: sources, No source yet, a chart's result, a question's answers", () => {
    const f = cardFacts(cards, links);
    expect(f.get(2)!.sources.map((c) => c.id)).toEqual([3]);
    expect(f.get(2)!.noSource).toBe(false);
    expect(f.get(4)!.noSource).toBe(true);
    expect(f.get(1)!.answers).toBe(1);
    expect(f.get(5)!.chartFrom).toBe(3);
    expect(f.has(3)).toBe(false);
    expect(sameFacts(f.get(2), cardFacts(cards, links).get(2))).toBe(true);
    expect(sameFacts(f.get(2), f.get(4))).toBe(false);
  });

  test("a search narrows every section; a question stays for an answer that matches", () => {
    const s = readSections(cards, links);
    expect(sectionCount(s)).toBe(6);
    const eu = filterSections(s, "eu leads");
    expect(eu.questions.map((q) => [q.card.id, q.answers.map((a) => a.id)])).toEqual([[1, [2]]]);
    expect(eu.notes).toEqual([]);
    expect(sectionCount(filterSections(s, "pricing"))).toBe(1);
    expect(filterSections(s, "region").data.map((c) => c.id)).toEqual([3]);
    // A question matching keeps all its answers.
    expect(filterSections(s, "churn rise").questions[0].answers.map((a) => a.id)).toEqual([2]);
    expect(filterSections(s, "  ")).toBe(s);
    expect(readText(cards[2])).toContain("c3");
  });

  test("a result two notes cite shows its rows once, under the first in reading order; the other gets its chip", () => {
    const shared = [
      mk(1, "note", { mark: "question", body: "Why did churn rise?" }),
      mk(2, "note", { mark: "claim", body: "EU leads churn" }),
      mk(3, "result", { title: "Orders", data: { result } }),
      mk(4, "note", { mark: "claim", body: "EU also leads refunds" }),
      mk(7, "result", { title: "Refunds", data: { result } }),
      mk(8, "result", { title: "Returns", data: { result } }),
      mk(9, "note", { mark: "claim", body: "Three sources" }),
      mk(10, "link", { title: "Docs", data: { link: { type: "url", ref: "https://example.com" } } }),
    ];
    // c2 answers c1 and cites c3; c4 (a plain note, after the question in reading order) cites c3 and c7; c9 cites
    // c7, c8, then a link (not a table).
    const sharedLinks = [link(1, 2, 3, "source"), link(2, 2, 1, "arrow"), link(3, 4, 3, "source"), link(4, 4, 7, "source"), link(5, 9, 7, "source"), link(6, 9, 8, "source"), link(7, 9, 10, "source")];
    const s = readSections(shared, sharedLinks);
    expect(readingOrder(s).map((c) => c.id).slice(0, 2)).toEqual([1, 2]);
    const owners = previewOwners(s, cardFacts(shared, sharedLinks));
    expect(owners.get(3)).toBe(2); // the answer under the question comes first
    expect(owners.get(7)).toBe(4);
    expect(owners.get(8)).toBe(9);
    expect(owners.has(10)).toBe(false); // a link has no rows to preview
    // Never more than READ_PREVIEWS_PER_CARD under one card.
    const perCard = new Map<number, number>();
    for (const owner of owners.values()) perCard.set(owner, (perCard.get(owner) ?? 0) + 1);
    expect(Math.max(...perCard.values())).toBeLessThanOrEqual(READ_PREVIEWS_PER_CARD);
    // A search that hides c2 gives c3's preview to the next card showing it.
    expect(previewOwners(filterSections(s, "refunds"), cardFacts(shared, sharedLinks)).get(3)).toBe(4);
  });

  test('the stored view: "outline" from before reads as Read', () => {
    expect(readBoardView("outline")).toBe("read");
    expect(readBoardView("read")).toBe("read");
    expect(readBoardView("canvas")).toBe("canvas");
    expect(readBoardView(null)).toBe("canvas");
  });
});

describe("note text (boardPaper.ts)", () => {
  test("a short plain note is written large; anything Markdown would draw, or longer, isn't", () => {
    expect(noteIsBig("Check EU churn")).toBe(true);
    expect(noteIsBig("x".repeat(NOTE_BIG_CHARS))).toBe(true);
    expect(noteIsBig("x".repeat(NOTE_BIG_CHARS + 1))).toBe(false);
    expect(noteIsBig("")).toBe(false);
    expect(noteIsBig("   ")).toBe(false);
    for (const t of ["two\nlines", "# Heading", "> quoted", "**bold**", "`code`", "[a](b)", "a | b", "- item", "+ item", "1. first", "2) second"]) expect(noteIsBig(t)).toBe(false);
    // A dash inside words, a number not starting a list, are still plain.
    expect(noteIsBig("EU churn - check Q3")).toBe(true);
    expect(noteIsBig("3 regions lag")).toBe(true);
  });

  test("a note overflows its card only when its text runs past the box (its marks' room kept)", () => {
    expect(noteBox(240, 200)).toEqual({ w: 212, h: 176 });
    expect(noteOverflows("", 240, 200)).toBe(false);
    expect(noteOverflows("Check EU churn", 240, 200)).toBe(false);
    expect(noteOverflows("word ".repeat(20), 240, 200)).toBe(false);
    expect(noteOverflows("word ".repeat(400), 240, 200)).toBe(true);
    // Something that just fits stops fitting once the marks' row takes its room.
    let n = 1;
    while (!noteOverflows("word ".repeat(n + 1), 240, 200)) n++;
    expect(noteOverflows("word ".repeat(n), 240, 200, 30)).toBe(true);
  });

  test("a text label is fitted to its box and shrinks for longer words", () => {
    expect(fitText("Pricing", 312, 64, TEXT_FIT).size).toBe(TEXT_FIT.max);
    expect(fitText("A longer heading over the pricing cards", 312, 64, TEXT_FIT).size).toBeLessThan(TEXT_FIT.max);
  });
});

describe("card tilt (boardTilt.ts)", () => {
  test("the setting is kept within 0…1, unreadable values are the default, and it reads Off or a percentage", () => {
    expect(CARD_TILT_DEFAULT).toBe(0.3);
    expect(clampTilt("0.5")).toBe(0.5);
    expect(clampTilt(2)).toBe(1);
    expect(clampTilt(-1)).toBe(0);
    expect(clampTilt("nope")).toBe(CARD_TILT_DEFAULT);
    expect(clampTilt("")).toBe(CARD_TILT_DEFAULT);
    expect(clampTilt(null)).toBe(CARD_TILT_DEFAULT);
    expect(clampTilt(0.333)).toBe(0.33);
    expect(tiltLabel(0)).toBe("Off");
    expect(tiltLabel(0.3)).toBe("30%");
    expect(tiltLabel(1)).toBe("100%");
  });

  test("a single card leans by its id, the same every time, only for paper and pictures, within a degree and a half", () => {
    for (let id = 1; id <= 200; id++) {
      expect(tiltIndex(id)).toBe(tiltIndex(id));
      expect(TILT[tiltIndex(id)]).toBeDefined();
    }
    expect(new Set(Array.from({ length: 40 }, (_, i) => tiltIndex(i + 1))).size).toBe(4);
    expect(["note", "image", "link", "file"].every((k) => leansAlone(k as BoardCard["kind"]))).toBe(true);
    for (const kind of ["result", "chart", "text", "question", "finding"] as const) expect(cardTilt({ id: 3, kind }, 1)).toBe(0);
    for (let id = 1; id <= 50; id++) {
      expect(cardTilt({ id, kind: "note" }, 0)).toBe(0);
      expect(Math.abs(cardTilt({ id, kind: "note" }, 1))).toBeLessThanOrEqual(1.5);
      expect(Math.abs(cardTilt({ id, kind: "note" }, 0.3))).toBeLessThanOrEqual(Math.abs(cardTilt({ id, kind: "note" }, 1)));
    }
  });

  test("a pile's sheets sit up and to alternate sides and lean twice the setting; hovering splays them wider", () => {
    const backs = [1, 2, 3].map((d) => pileBack(d, CARD_TILT_DEFAULT));
    backs.forEach((b, i) => {
      expect([b.dx, b.dy]).toEqual([...BACK_OFF[i + 1]]);
      expect(b.rotate).toBeCloseTo(TILT[(i + 1) % 4] * 0.6, 5);
    });
    expect(Math.sign(backs[0].dx)).not.toBe(Math.sign(backs[1].dx));
    // At 0 they are square but still offset, so a pile still reads as one.
    expect(pileBack(2, 0)).toEqual({ dx: BACK_OFF[2][0], dy: BACK_OFF[2][1], rotate: 0 });
    // Depth out of range is held to the sheets there are.
    expect(pileBack(9, 0.3)).toEqual(pileBack(3, 0.3));
    for (const b of backs) {
      const s = pileSplay(b);
      expect(Math.abs(s.rotate)).toBeGreaterThan(Math.abs(b.rotate));
      expect(Math.sign(s.rotate)).toBe(Math.sign(b.rotate));
      expect(Math.hypot(s.dx, s.dy)).toBeGreaterThan(Math.hypot(b.dx, b.dy));
      expect(Math.abs(s.rotate)).toBeLessThanOrEqual(15);
    }
    expect(PILE_LIFT).toBeGreaterThan(0);
    expect(PILE_LIFT).toBeLessThanOrEqual(8);
  });

  test("an opened stack's cards lean in turn by their place, 0.8 of the setting", () => {
    expect([0, 1, 2, 3, 4].map((i) => spreadTilt(i, 1))).toEqual([-2.72, 2.08, -1.36, 2.48, -2.72]);
    expect(spreadTilt(2, 0)).toBe(0);
  });
});

describe("card faces (boardFaces.ts)", () => {
  const c = (over: Partial<BoardCard>) => ({ kind: "note", data: {}, h: 200, ...over }) as Pick<BoardCard, "kind" | "data" | "h">;
  const att = (over: Record<string, unknown> = {}) => ({ id: "att_1", name: "a.pdf", mime: "application/pdf", kind: "pdf", size: 1000, ...over }) as never;

  test("each kind gets its face; a short card gets the compact one", () => {
    expect(cardFace(c({ kind: "note" }))).toBe("note");
    expect(cardFace(c({ kind: "text" }))).toBe("label");
    expect(cardFace(c({ kind: "image", data: { attachment: att({ kind: "image" }) } }))).toBe("photo");
    expect(cardFace(c({ kind: "file", data: { attachment: att() }, h: 140 }))).toBe("file-row");
    expect(cardFace(c({ kind: "file", data: { attachment: att({ preview: "first lines" }) }, h: 140 }))).toBe("file-row");
    expect(cardFace(c({ kind: "file", data: { attachment: att({ preview: "first lines" }) }, h: COMPACT_H }))).toBe("file-doc");
    expect(cardFace(c({ kind: "file", data: { attachment: att({ preview: "first lines" }) }, h: 300 }), { compact: true })).toBe("file-row");
    expect(cardFace(c({ kind: "link", data: { link: { type: "url", ref: "https://a.com" } }, h: 88 }))).toBe("link-compact");
    expect(cardFace(c({ kind: "link", data: { link: { type: "url", ref: "https://a.com" } }, h: 300 }))).toBe("link");
    expect(cardFace(c({ kind: "link", data: { link: { type: "chat", ref: "c1" } }, h: 88 }))).toBe("ref");
    expect(cardFace(c({ kind: "result", data: { result: { columns: [], rows: [], totalRows: 0 } as never } }))).toBe("result");
    expect(cardFace(c({ kind: "chart", data: {} }), { chart: true })).toBe("chart");
    expect(cardFace(c({ kind: "finding" }))).toBe("plain");
  });

  test("TYPE lines say what a card holds", () => {
    expect(resultType({ columns: ["a", "b"], rows: [], totalRows: 1204, origin: { connection: "shop" } } as never)).toBe("Result · 1,204 rows · 2 columns · shop");
    expect(resultType({ columns: ["a"], rows: [], totalRows: 1 } as never)).toBe("Result · 1 row · 1 column");
    expect(fileType({ kind: "pdf", name: "a.pdf", pages: 3 }, "1.2 MB")).toBe("PDF · 3 pages · 1.2 MB");
    expect(fileType({ kind: "text", name: "rows.csv" }, "4 KB")).toBe("CSV · 4 KB");
    expect(fileType({ kind: "text", name: "README" }, "1 KB")).toBe("Text · 1 KB");
    expect(refType({ type: "chat", ref: "c" })).toBe("Chat");
    expect(refType({ type: "note", ref: "Projects/Plan.md" })).toBe("Note · Projects");
    expect(refType({ type: "note", ref: "Plan.md" })).toBe("Note");
    expect(refType({ type: "artifact", ref: "a" })).toBe("Artifact");
    expect(hostLine("https://www.example.com/docs/")).toBe("example.com/docs");
    expect(hostLine("https://example.com/")).toBe("example.com");
    expect(hostLine("not a url")).toBe("not a url");
  });
});

describe("typing a note (noteEditing.ts)", () => {
  const key = (k: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({ key: k, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods });

  test("a task box ticks and unticks by its place, outside fenced code", () => {
    const text = "- [ ] one\n```\n- [ ] code\n```\n1. [x] two\nplain";
    expect(toggleTask(text, 0)).toBe("- [x] one\n```\n- [ ] code\n```\n1. [x] two\nplain");
    expect(toggleTask(text, 1)).toBe("- [ ] one\n```\n- [ ] code\n```\n1. [ ] two\nplain");
    expect(toggleTask(text, 2)).toBeNull();
  });

  test("⌘B, ⌘I and ⌘⇧X wrap the selection and unwrap it again", () => {
    expect(wrapSelection("a word b", 2, 6, "**")).toEqual({ value: "a **word** b", start: 4, end: 8 });
    expect(wrapSelection("a **word** b", 4, 8, "**")).toEqual({ value: "a word b", start: 2, end: 6 });
    expect(wrapSelection("a **word** b", 2, 10, "**")).toEqual({ value: "a word b", start: 2, end: 6 });
    expect(wrapSelection("ab", 1, 1, "*")).toEqual({ value: "a**b", start: 2, end: 2 });
    expect(noteKeyEdit(key("b", { metaKey: true }), "word", 0, 4)?.value).toBe("**word**");
    expect(noteKeyEdit(key("i", { ctrlKey: true }), "word", 0, 4)?.value).toBe("*word*");
    expect(noteKeyEdit(key("X", { metaKey: true, shiftKey: true }), "word", 0, 4)?.value).toBe("~~word~~");
    expect(noteKeyEdit(key("b"), "word", 0, 4)).toBeNull();
    expect(noteKeyEdit(key("b", { metaKey: true, altKey: true }), "word", 0, 4)).toBeNull();
  });

  test("Enter carries a list on, numbers count up, a box comes back empty, an empty item ends the list", () => {
    expect(continueList("- one", 5)).toEqual({ value: "- one\n- ", start: 8, end: 8 });
    expect(continueList("1. one", 6)).toEqual({ value: "1. one\n2. ", start: 10, end: 10 });
    expect(continueList("  - [x] done", 12)?.value).toBe("  - [x] done\n  - [ ] ");
    expect(continueList("- one\n- ", 8)).toEqual({ value: "- one\n", start: 6, end: 6 });
    expect(continueList("plain", 5)).toBeNull();
    // Not at the end of the item: the text box's own new line.
    expect(continueList("- one", 3)).toBeNull();
    expect(noteKeyEdit(key("Enter"), "- one", 5, 5)?.value).toBe("- one\n- ");
    expect(noteKeyEdit(key("Enter", { shiftKey: true }), "- one", 5, 5)).toBeNull();
  });

  test("Tab and Shift+Tab indent list lines only", () => {
    expect(indentLines("- a\n- b", 0, 7, false)).toEqual({ value: "  - a\n  - b", start: 2, end: 11 });
    expect(indentLines("  - a", 3, 3, true)).toEqual({ value: "- a", start: 1, end: 1 });
    expect(indentLines("- a", 0, 0, true)).toBeNull();
    expect(indentLines("plain", 0, 0, false)).toBeNull();
    expect(noteKeyEdit(key("Tab"), "plain", 0, 0)).toBeNull();
    expect(noteKeyEdit(key("Tab"), "- a", 1, 1)?.value).toBe("  - a");
  });
});

describe("the dock", () => {
  test("V, N, T and A pick the tools (any case); Escape is Select; modifiers and other keys pick nothing", () => {
    expect(BOARD_TOOLS.map((t) => t.key)).toEqual(["V", "N", "T", "A"]);
    expect(toolForKey({ key: "v" })).toBe("select");
    expect(toolForKey({ key: "N" })).toBe("note");
    expect(toolForKey({ key: "t" })).toBe("text");
    expect(toolForKey({ key: "a" })).toBe("arrow");
    expect(toolForKey({ key: "Escape" })).toBe("select");
    expect(toolForKey({ key: "a", metaKey: true })).toBeNull();
    expect(toolForKey({ key: "n", ctrlKey: true })).toBeNull();
    expect(toolForKey({ key: "t", altKey: true })).toBeNull();
    expect(toolForKey({ key: "x" })).toBeNull();
    expect(toolForKey({ key: "ArrowLeft" })).toBeNull();
    expect(toolTitle("note")).toBe("Sticky note (N)");
    expect(placesOnClick("note")).toBe("note");
    expect(placesOnClick("text")).toBe("text");
    expect(placesOnClick("arrow")).toBeNull();
    expect(placesOnClick("select")).toBeNull();
  });

  test("a tool stays on after it is used: only Escape, V or another pick changes it", () => {
    for (const t of BOARD_TOOLS) expect(toolAfterUse(t.id)).toBe(t.id);
  });
});

describe("stacks (boardStacks.ts)", () => {
  const card = (id: number, over: Partial<BoardCard> = {}): BoardCard =>
    ({ id, number: id, kind: "note", title: "", body: "", status: "", data: {}, source: { via: "user" }, x: 0, y: 0, w: 240, h: 200, pinned: false, color: "", stack: "", stackOrder: 0, rev: 1, createdBy: "user", updatedBy: "user", createdAt: 0, updatedAt: 0, ...over }) as BoardCard;

  test("holding over a card arms it after STACK_HOLD_MS; moving to another starts again", () => {
    let aim = stackAim(null, 4, 0);
    expect(aim.aim).toEqual({ target: 4, since: 0 });
    expect(aim.ready).toBe(false);
    aim = stackAim(aim.aim, 4, STACK_HOLD_MS - 1);
    expect(aim.ready).toBe(false);
    expect(stackAim(aim.aim, 4, STACK_HOLD_MS).ready).toBe(true);
    expect(stackAim(aim.aim, 5, STACK_HOLD_MS).aim).toEqual({ target: 5, since: STACK_HOLD_MS });
    expect(stackAim(aim.aim, null, STACK_HOLD_MS).aim).toBeNull();
  });

  test("dragging a pile's top carries the whole pile", () => {
    const cards = [card(1, { stack: "s1", stackOrder: 0 }), card(2, { stack: "s1", stackOrder: 1 }), card(3)];
    expect(cardsToStack([2], cards).map((c) => c.id).sort()).toEqual([1, 2]);
    expect(cardsToStack([3], cards).map((c) => c.id)).toEqual([3]);
  });

  test("the shared helpers: piles of two or more, cover first, and the cards hidden under each cover", () => {
    const cards = [card(1, { stack: "s1", stackOrder: 1 }), card(2, { stack: "s1", stackOrder: 0 }), card(3, { stack: "lonely" }), card(4)];
    expect(boardStacks(cards).get("s1")!.map((c) => c.id)).toEqual([1, 2]);
    expect(boardStacks(cards).has("lonely")).toBe(false);
    expect([...hiddenInStacks(cards)]).toEqual([2]);
  });

  test("a stack made before reordering keeps the cover it showed: the highest order on top, a tie to the higher number", () => {
    // Stored as the old code wrote them (bottom to top, the last drawn on the pile), ties included.
    const cards = [card(5, { stack: "s1", stackOrder: 1 }), card(6, { stack: "s1", stackOrder: 3 }), card(7, { stack: "s1", stackOrder: 3 }), card(8, { stack: "s1", stackOrder: 2 })];
    // The old reading: ascending, the last on the pile.
    const oldTop = [...cards].sort((a, b) => a.stackOrder - b.stackOrder || a.number - b.number).at(-1)!.id;
    const list = boardStacks(cards).get("s1")!;
    expect(list[0].id).toBe(oldTop);
    expect(list.map((c) => c.id)).toEqual([7, 6, 8, 5]);
    expect([...hiddenInStacks(cards)].sort()).toEqual([5, 6, 8]);
    // The default name is the cover's label.
    expect(stackTitle(list.map((c) => ({ ...c, body: `card ${c.id}`, stackName: "" })))).toBe("card 7");
  });

  test("reordering: the slot nearest the pointer, the card in it ringed, Alt+arrows, what is said", () => {
    // Two columns of 240×200 cards, 32 apart: slots 0 1 / 2 3 / 4.
    const grid = stackGrid(Array.from({ length: 5 }, (_, i) => ({ id: i + 1, w: 240, h: 200 })), 2);
    const centre = (i: number) => ({ x: grid.spots[i].x + 120, y: grid.spots[i].y + 100 });
    grid.spots.forEach((_, i) => expect(reorderTarget(centre(i), grid.spots)).toBe(i));
    // Nearer the first slot than any other, even in the gap or past the grid's corner.
    expect(reorderTarget({ x: 250, y: 90 }, grid.spots)).toBe(0);
    expect(reorderTarget({ x: -40, y: -40 }, grid.spots)).toBe(0);
    expect(reorderTarget({ x: 600, y: 900 }, grid.spots)).toBe(4);
    expect(reorderTarget({ x: 400, y: 330 }, grid.spots)).toBe(3);
    // Wren's indicator: nothing slides; the card in the place it would land in is ringed. Not its own place, not out of
    // the grid, not when nothing is carried.
    expect(slotCard([1, 2, 3, 4, 5], 4, 0)).toBe(1);
    expect(slotCard([1, 2, 3, 4, 5], 1, 3)).toBe(4);
    expect(slotCard([1, 2, 3, 4, 5], 2, 1)).toBeNull();
    expect(slotCard([1, 2, 3, 4, 5], 2, "out")).toBeNull();
    expect(slotCard([1, 2, 3], 2, null)).toBeNull();
    expect(slotCard([1, 2, 3], 9, 0)).toBeNull();
    expect(slotCard([1, 2, 3], 1, 7)).toBe(3);
    // The drop lands in the ringed card's place: it takes that place and the ringed card moves along.
    expect(moveInList([1, 2, 3, 4, 5], 3, 0)).toEqual([4, 1, 2, 3, 5]);
    expect(moveInList([1, 2, 3, 4, 5], 3, 0)[1]).toBe(slotCard([1, 2, 3, 4, 5], 4, 0));
    // Alt+← ↑ one earlier, Alt+→ ↓ one later; never past either end, and not without Alt (or with other keys held).
    const alt = (key: string) => ({ key, altKey: true });
    expect(keyReorder(alt("ArrowLeft"), 2, 5)).toBe(1);
    expect(keyReorder(alt("ArrowUp"), 2, 5)).toBe(1);
    expect(keyReorder(alt("ArrowRight"), 2, 5)).toBe(3);
    expect(keyReorder(alt("ArrowDown"), 2, 5)).toBe(3);
    expect(keyReorder(alt("ArrowLeft"), 0, 5)).toBeNull();
    expect(keyReorder(alt("ArrowRight"), 4, 5)).toBeNull();
    expect(keyReorder({ key: "ArrowLeft", altKey: false }, 2, 5)).toBeNull();
    expect(keyReorder({ key: "ArrowLeft", altKey: true, shiftKey: true }, 2, 5)).toBeNull();
    expect(keyReorder(alt("Enter"), 2, 5)).toBeNull();
    expect(reorderAnnouncement("c4", 0, 5)).toBe("Moved c4 to position 1, now the cover.");
    expect(reorderAnnouncement("c4", 2, 5)).toBe("Moved c4 to position 3 of 5.");
  });

  test("the stored orders for a new order: the cover highest, only the cards that change", () => {
    const current = new Map([[1, 1], [2, 2], [3, 3]]);
    // Today's order, cover first, is 3 2 1: nothing to write.
    expect([...stackOrderFor([3, 2, 1], current)]).toEqual([]);
    // 1 made the cover: 1 gets 3, 3 gets 2, 2 gets 1.
    expect(new Map(stackOrderFor([1, 3, 2], current))).toEqual(new Map([[1, 3], [3, 2], [2, 1]]));
    // Ties from before are written apart.
    expect(new Map(stackOrderFor([7, 6], new Map([[7, 3], [6, 3]])))).toEqual(new Map([[7, 2], [6, 1]]));
  });

  test("a plain click on a pile opens it; a drag, Shift/⌘, another tool or a lone card doesn't", () => {
    const stacks = new Map([["s1", [card(1), card(2)]], ["s2", [card(3)]]]);
    const click = { moved: false, additive: false, cancelled: false };
    expect(opensStack(click, card(2, { stack: "s1" }), stacks, "select")).toBe("s1");
    expect(opensStack({ ...click, moved: true }, card(2, { stack: "s1" }), stacks, "select")).toBeNull();
    expect(opensStack({ ...click, additive: true }, card(2, { stack: "s1" }), stacks, "select")).toBeNull();
    expect(opensStack({ ...click, cancelled: true }, card(2, { stack: "s1" }), stacks, "select")).toBeNull();
    expect(opensStack(click, card(2, { stack: "s1" }), stacks, "arrow")).toBeNull();
    expect(opensStack(click, card(3, { stack: "s2" }), stacks, "select")).toBeNull();
    expect(opensStack(click, card(4), stacks, "select")).toBeNull();
    expect(opensStack(click, undefined, stacks, "select")).toBeNull();
  });

  test("the opened group: 2 columns (3 for many small cards), in stack order, every card at its own size", () => {
    const sized = (n: number, w: number, h: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, w, h }));
    expect(stackColumns(sized(1, 240, 200))).toBe(1);
    expect(stackColumns(sized(2, 240, 200))).toBe(2);
    expect(stackColumns(sized(4, 240, 200))).toBe(2);
    expect(stackColumns(sized(5, 240, 200))).toBe(3);
    expect(stackColumns(sized(6, 420, 260))).toBe(2);
    expect(stackColumns([...sized(5, 240, 200), { id: 9, w: 480, h: 320 }])).toBe(2);

    // A note, a wide result, a chart, an image: never scaled, row by row in order.
    const mixed = [{ id: 7, w: 240, h: 200 }, { id: 3, w: 480, h: 320 }, { id: 9, w: 420, h: 280 }, { id: 2, w: 300, h: 228 }, { id: 5, w: 240, h: 200 }];
    const grid = stackGrid(mixed);
    expect(grid.columns).toBe(2);
    expect(grid.spots.map((s) => s.id)).toEqual([7, 3, 9, 2, 5]);
    grid.spots.forEach((s, i) => {
      expect(s.w).toBe(mixed[i].w);
      expect(s.h).toBe(mixed[i].h);
      // Each leans in turn by its place (Wren's spread tilt at the default setting).
      expect(s.rotate).toBe(spreadTilt(i, CARD_TILT_DEFAULT));
    });
    // Rows: 0–1, 2–3, 4; a row's cards share its top, the next row starts below its tallest card.
    const [a, b, c, d, e] = grid.spots;
    expect(a.y).toBe(0);
    expect(b.y).toBe(0);
    expect(c.y).toBe(320 + STACK_GRID_GAP);
    expect(d.y).toBe(c.y);
    expect(e.y).toBe(c.y + 280 + STACK_GRID_GAP);
    // Columns: as wide as their widest card, each card centred in its column, never overlapping.
    expect(a.x).toBe(Math.round((420 - 240) / 2));
    expect(b.x).toBe(420 + STACK_GRID_GAP + Math.round((480 - 480) / 2));
    expect(grid.width).toBe(420 + STACK_GRID_GAP + 480);
    expect(grid.height).toBe(e.y + 200);
    for (const p of grid.spots) for (const q of grid.spots) if (p !== q) expect(p.x + p.w <= q.x || q.x + q.w <= p.x || p.y + p.h <= q.y || q.y + q.h <= p.y).toBe(true);
    // At tilt 0 the opened stack is square.
    expect(stackGrid(mixed, undefined, undefined, 0).spots.every((s) => s.rotate === 0)).toBe(true);
  });

  test("a board too narrow for the columns gets fewer (down to one), never smaller cards", () => {
    const wide = [{ id: 1, w: 460, h: 300 }, { id: 2, w: 460, h: 204 }, { id: 3, w: 240, h: 200 }];
    expect(fitColumns(wide, 1200)).toBe(2);
    expect(fitColumns(wide, 628)).toBe(1);
    const small = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, w: 240, h: 200 }));
    expect(fitColumns(small, 1200)).toBe(3);
    expect(fitColumns(small, 600)).toBe(2);
    expect(fitColumns(small, 100)).toBe(1);
    expect(stackGrid(small, fitColumns(small, 100)).spots.every((s) => s.w === 240 && s.h === 200)).toBe(true);
  });

  test("the grid is centred under the bar; too big for the board, the overlay scrolls instead of shrinking it", () => {
    const fits = placeStackGrid({ width: 500, height: 300 }, { w: 1000, h: 800 }, 80);
    expect(fits.x).toBe(250);
    expect(fits.y).toBeGreaterThanOrEqual(80);
    expect(fits.content).toEqual({ w: 1000, h: 800 });
    const big = placeStackGrid({ width: 1400, height: 1200 }, { w: 1000, h: 800 }, 80);
    expect(big.x).toBe(32);
    expect(big.y).toBe(80);
    expect(big.content).toEqual({ w: 32 + 1400 + 32, h: 80 + 1200 + 32 });
  });

  test("a card dragged out of the grid (onto the dimmed board, or past the bar) leaves the stack; over the grid it stays", () => {
    const grid = { x: 200, y: 100, w: 500, h: 400 };
    expect(leavesStack({ x: 400, y: 300 }, grid, 56)).toBe(false);
    expect(leavesStack({ x: 150, y: 300 }, grid, 56)).toBe(true);
    expect(leavesStack({ x: 760, y: 300 }, grid, 56)).toBe(true);
    expect(leavesStack({ x: 400, y: 560 }, grid, 56)).toBe(true);
    // Past the bar, even over the grid's own top rows when they scroll under it.
    expect(leavesStack({ x: 400, y: 40 }, { ...grid, y: 0 }, 56)).toBe(true);
  });

  test("Add ▸ Upload, Chat and Note; a task dragged from Tasks is a link card; spring-loading takes Rye's drags", () => {
    const payload = taskDragPayload({ id: 42, number: 12, title: "Check the EU numbers" });
    expect(readDraggedRef(payload)).toEqual({ type: "task", ref: "42", label: "T-12 Check the EU numbers" });
    expect(springLoads([BOARD_REF_MIME, "text/plain"])).toBe(true);
    expect(springLoads(["Files"])).toBe(true);
    expect(springLoads(["text/plain"])).toBe(false);
    expect(SPRING_LOAD_MS).toBe(800);
  });
});

describe("a board's event stream (followBoard)", () => {
  test("held only while the tab is visible; shown again or back after an error, the page reads the board", async () => {
    const g = globalThis as Record<string, unknown>;
    const saved = { window: g.window, document: g.document, EventSource: g.EventSource };
    const sources: Array<{ url: string; closed: boolean; onopen?: () => void; onerror?: () => void; close: () => void }> = [];
    let visibility = "visible";
    const listeners = new Set<() => void>();
    const timers: Array<() => void> = [];
    g.window = { setTimeout: (fn: () => void) => (timers.push(fn), timers.length), clearTimeout: () => {} };
    g.document = {
      get visibilityState() {
        return visibility;
      },
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    };
    g.EventSource = class {
      url: string;
      closed = false;
      constructor(url: string) {
        this.url = url;
        sources.push(this as never);
      }
      close() {
        this.closed = true;
      }
    };
    const setVisibility = (v: string) => {
      visibility = v;
      for (const fn of listeners) fn();
    };
    try {
      const { followBoard } = await import("../../../apps/web/src/utils/boardsApi");
      let resumed = 0;
      const stop = followBoard("b1", () => {}, () => {}, () => resumed++);
      expect(sources.map((s) => s.url)).toEqual(["/boards/b1/events"]);
      setVisibility("hidden");
      expect(sources[0].closed).toBe(true);
      setVisibility("visible");
      expect(sources).toHaveLength(2);
      expect(resumed).toBe(1);
      // An error, then the stream back: read again (nothing was announced meanwhile).
      sources[1].onerror?.();
      timers.shift()?.();
      expect(sources).toHaveLength(3);
      sources[2].onopen?.();
      expect(resumed).toBe(2);
      stop();
      expect(sources[2].closed).toBe(true);
      expect(listeners.size).toBe(0);
      // Opened in a hidden tab: nothing until it is shown.
      setVisibility("hidden");
      const stop2 = followBoard("b2", () => {}, () => {});
      expect(sources).toHaveLength(3);
      setVisibility("visible");
      expect(sources.at(-1)?.url).toBe("/boards/b2/events");
      stop2();
    } finally {
      Object.assign(g, saved);
    }
  });
});
