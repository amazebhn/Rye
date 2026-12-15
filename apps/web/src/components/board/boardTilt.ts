/**
 * How much a board's cards lean, after Wren's canvas (plain functions, tested from packages/agent-core/tests/
 * boards-web.test.ts). One setting, "Card tilt" (0…1, 0.3 by default, per browser), scales three things:
 *
 * - a pile: the plain sheets behind its cover lean by `TILT` × `tiltPile` and sit up and to alternate sides
 *   (`BACK_OFF`); hovering the pile splays them wider (`pileSplay`);
 * - an opened stack: each card leans by `TILT` × `tiltSpread`, in its order;
 * - a single card: a small lean of its own (`cardTilt`), for notes, pictures, links and files only, never for a
 *   result, a chart or a text label, whose text and figures stay square. Wren's single cards don't lean; this is the
 *   smallest of the three, half the spread's at most.
 *
 * At 0 every card is square (the pile's sheets keep their offsets, so it still reads as a pile).
 */
import type { BoardCardKind } from "@rye/shared";

/** The four leans, in degrees, used in turn (Wren's). */
export const TILT = [-3.4, 2.6, -1.7, 3.1] as const;
/** Where the sheets behind a pile's cover sit (board px, by depth): up and to alternate sides, so it reads as splayed. */
export const BACK_OFF = [[0, 0], [4.5, -5.5], [-5.5, -9], [7.5, -12]] as const;
/** The most sheets drawn behind a cover. */
export const PILE_BACKS = 3;
/** Hovering a pile turns its sheets this much more and moves them this much further (Wren's 2.1 and 3.2). */
export const PILE_SPLAY_TURN = 2.1;
export const PILE_SPLAY_REACH = 3.2;
/** How far a hovered pile lifts, screen px. */
export const PILE_LIFT = 6;

export const CARD_TILT_DEFAULT = 0.3;
export const CARD_TILT_KEY = "rye.board-card-tilt";

/** A stored or typed setting, kept within 0…1; anything unreadable is the default. */
export function clampTilt(v: unknown): number {
  const n = typeof v === "string" ? (v.trim() === "" ? NaN : Number(v)) : typeof v === "number" ? v : NaN;
  if (!Number.isFinite(n)) return CARD_TILT_DEFAULT;
  return Math.max(0, Math.min(1, Math.round(n * 100) / 100));
}

/** The pile's lean factor (Wren's: twice the setting). */
export const tiltPile = (setting: number) => setting * 2;
/** The opened stack's (Wren's: 0.8 of the setting). */
export const tiltSpread = (setting: number) => setting * 0.8;
/** A single card's: half the spread's. */
export const tiltSingle = (setting: number) => setting * 0.4;

const round2 = (n: number) => Math.round(n * 100) / 100 || 0;

/** Which of the four leans a card takes, from its id alone (a multiplicative hash): the same on every render and tab. */
export function tiltIndex(id: number): number {
  const h = Math.imul((id | 0) ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  const mixed = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return ((mixed ^ (mixed >>> 16)) >>> 0) % TILT.length;
}

/** The kinds that lean on their own: paper and pictures, not tables, charts or labels. */
export const leansAlone = (kind: BoardCardKind): boolean => kind === "note" || kind === "image" || kind === "link" || kind === "file";

/** A single card's lean in degrees (0 for a kind that stays square). */
export function cardTilt(card: { id: number; kind: BoardCardKind }, setting: number): number {
  if (!leansAlone(card.kind)) return 0;
  return round2(TILT[tiltIndex(card.id)] * tiltSingle(setting));
}

export interface Lean {
  dx: number;
  dy: number;
  rotate: number;
}

/** The sheet at `depth` (1…3) behind a pile's cover, at rest. */
export function pileBack(depth: number, setting: number): Lean {
  const d = Math.max(1, Math.min(PILE_BACKS, depth));
  const [dx, dy] = BACK_OFF[d];
  return { dx, dy, rotate: round2(TILT[d % TILT.length] * tiltPile(setting)) };
}

/** The same sheet while the pile is hovered: turned and moved further out. */
export function pileSplay(back: Lean): Lean {
  return { dx: round2(back.dx * PILE_SPLAY_REACH), dy: round2(back.dy * PILE_SPLAY_REACH), rotate: round2(back.rotate * PILE_SPLAY_TURN) };
}

/** A card's lean in the opened stack, by its place in the order. */
export const spreadTilt = (index: number, setting: number): number => round2(TILT[((index % TILT.length) + TILT.length) % TILT.length] * tiltSpread(setting));

/** The setting in words, for its slider: "Off", or a percentage. */
export const tiltLabel = (setting: number): string => (setting < 0.02 ? "Off" : `${Math.round(setting * 100)}%`);

/** The stored setting (this browser's), or the default. */
export function readCardTilt(): number {
  try {
    const v = localStorage.getItem(CARD_TILT_KEY);
    return v === null ? CARD_TILT_DEFAULT : clampTilt(v);
  } catch {
    return CARD_TILT_DEFAULT;
  }
}
