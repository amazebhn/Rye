/**
 * How a note's and a text label's text sit on their cards, as plain functions (tested from packages/agent-core/
 * tests/boards-web.test.ts). A note is Wren's: a short plain note is written large, anything else at the cards' text
 * size, and what runs past the card fades out at its foot (`noteIsBig`, `noteOverflows`). A label's size is fitted
 * to its box (`fitText` with `TEXT_FIT`).
 */

/** The longest note written large. */
export const NOTE_BIG_CHARS = 70;

/**
 * Whether a note is written large (Wren's `fitNoteText`): a short plain note, at most `NOTE_BIG_CHARS` with no line
 * break and nothing Markdown would draw (a heading, quote, emphasis, code, a link, a table, a list).
 */
export function noteIsBig(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t.length <= NOTE_BIG_CHARS && !/[\n#>*`[\]|]/.test(t) && !/^[-+]\s/.test(t) && !/^\d+[.)]\s/.test(t);
}

export interface FitOptions {
  /** The size it starts at, px. */
  max: number;
  /** The floor: never smaller than this, px. */
  min: number;
  /** Steps it shrinks by, px. */
  step?: number;
  /** Line height as a share of the size. */
  lineHeight?: number;
  /** An average character's width as a share of the size (the UI font's is about half an em). */
  charWidth?: number;
  /** Space after each paragraph, as a share of the size. */
  paragraphGap?: number;
}

/** A note's two sizes (board.css): large, 17px over 1.35 lines; else the cards' text, 13.5px over 1.5. */
export const NOTE_BIG: FitOptions = { max: 17, min: 17, lineHeight: 1.35, charWidth: 0.52 };
export const NOTE_TEXT: FitOptions = { max: 13.5, min: 13.5, lineHeight: 1.5, charWidth: 0.5, paragraphGap: 0.6 };
export const TEXT_FIT: FitOptions = { max: 28, min: 14, step: 1, lineHeight: 1.2, charWidth: 0.56, paragraphGap: 0.15 };

/** How high `text` stands at `size` in a box `width` wide: each line wrapped by an average character's width. */
export function textHeight(text: string, width: number, size: number, opts: FitOptions): number {
  const lh = opts.lineHeight ?? 1.4;
  const perLine = Math.max(1, Math.floor(width / (size * (opts.charWidth ?? 0.5))));
  const paragraphs = text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").split("\n");
  let lines = 0;
  let gaps = 0;
  for (const p of paragraphs) {
    const words = p.trim().split(/\s+/).filter(Boolean);
    if (!words.length) {
      gaps++;
      continue;
    }
    // Wrapped by words, as the browser wraps: a word longer than a line takes as many lines as it fills.
    let line = 0;
    let count = 1;
    for (const w of words) {
      const len = w.length;
      if (line === 0) line = len;
      else if (line + 1 + len <= perLine) line += 1 + len;
      else {
        count++;
        line = len;
      }
      while (line > perLine) {
        count++;
        line -= perLine;
      }
    }
    lines += count;
  }
  return lines * size * lh + gaps * size * (opts.paragraphGap ?? 0.3);
}

/**
 * The text size for `text` in a box of `width` × `height` (the paper inside its padding): the largest from `max`
 * down to `min`, in `step`s, at which it fits. `clipped`: it doesn't fit even at the floor, so the paper cuts it off
 * with a fade. Estimated from character counts, so it is the same everywhere and costs nothing to draw.
 */
export function fitText(text: string, width: number, height: number, opts: FitOptions): { size: number; clipped: boolean } {
  const step = opts.step ?? 0.5;
  if (!text.trim() || width <= 0 || height <= 0) return { size: opts.max, clipped: false };
  for (let size = opts.max; size >= opts.min - 1e-9; size -= step) {
    if (textHeight(text, width, size, opts) <= height) return { size: Math.round(size * 10) / 10, clipped: false };
  }
  return { size: opts.min, clipped: true };
}

/** A note's text box inside its padding (board.css's `.bcard-note-body`: 14px each side, 12px above and below). */
export const noteBox = (w: number, h: number) => ({ w: Math.max(0, w - 28), h: Math.max(0, h - 24) });

/**
 * Whether a note's text runs past its card (estimated from character counts at the size it is written in): its foot
 * then fades out, and a double-click opens it larger. `reserve`: room at the foot kept for its marks.
 */
export function noteOverflows(text: string, w: number, h: number, reserve = 0): boolean {
  if (!text.trim()) return false;
  const box = noteBox(w, h - reserve);
  const opts = noteIsBig(text) ? NOTE_BIG : NOTE_TEXT;
  return textHeight(text, box.w, opts.max, opts) > box.h;
}
/** A text label's box inside its padding (4px each way). */
export const textLabelBox = (w: number, h: number) => ({ w: Math.max(0, w - 8), h: Math.max(0, h - 8) });
