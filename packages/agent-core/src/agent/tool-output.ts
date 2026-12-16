/**
 * How much tool output the model gets to see.
 *
 * Two fixed, tiny limits used to cost answers their evidence: a code search over 20 lines came back as a
 * five-line preview, and every tool result was cut to its first 1,200 characters as soon as the agent took
 * its next step, so it either answered from a fragment or ran the same tool again. Both limits are now sized
 * from the model's context window, and what is left out is always named and can be read back:
 *
 *  - A fresh result up to `resultCharLimit` goes in whole. A bigger one keeps its beginning and its end, cut
 *    at line ends, with a note in the gap saying which lines are missing and where the whole output is stored
 *    (a text result the result tools page and search). Nothing is dropped silently.
 *  - Earlier results stay whole while they fit `historyResultBudget` together. Past it the oldest are reduced
 *    first (agent/trim.ts), in steps, so the conversation's beginning stays byte-for-byte the same between
 *    model calls and providers keep reusing their cached prefix.
 */

/** Rough characters per token for English text, code and logs. */
const CHARS_PER_TOKEN = 4;

/** With no context window to go by (a subagent, a test): about 6,000 tokens for one result. */
export const DEFAULT_RESULT_CHARS = 24_000;
const MIN_RESULT_CHARS = 4_000;
const MAX_RESULT_CHARS = 60_000;
/** One result may take up to this share of the window… */
const RESULT_SHARE = 0.1;
/** …and all earlier results together this share, before the oldest are reduced. */
const HISTORY_SHARE = 0.4;
/** With no context window to go by: room for a 128k-token model. */
export const DEFAULT_HISTORY_CHARS = 200_000;

/** The characters one fresh tool result may take for a model with this context window (in tokens). */
export function resultCharLimit(contextWindow?: number): number {
  if (!contextWindow || contextWindow <= 0) return DEFAULT_RESULT_CHARS;
  return Math.round(Math.min(MAX_RESULT_CHARS, Math.max(MIN_RESULT_CHARS, contextWindow * CHARS_PER_TOKEN * RESULT_SHARE)));
}

/** The characters all earlier tool results may take together before the oldest are reduced. */
export function historyResultBudget(contextWindow?: number): number {
  if (!contextWindow || contextWindow <= 0) return DEFAULT_HISTORY_CHARS;
  return Math.round(contextWindow * CHARS_PER_TOKEN * HISTORY_SHARE);
}

/** The beginning matters most (the best search hits, a file's top); the end is where a log's latest lines are. */
const HEAD_SHARE = 0.75;

export interface Clipped {
  head: string;
  tail: string;
  /** 1-based line numbers of the part left out, when the cut fell on line ends. */
  lines?: { first: number; last: number; total: number };
  omittedChars: number;
}

/**
 * The beginning and end of `text` within `maxChars`, cut at line ends where it has lines to cut at.
 * Null when it already fits. Text with few, very long lines (minified JSON) is cut by characters.
 */
export function clipMiddle(text: string, maxChars: number, headShare = HEAD_SHARE): Clipped | null {
  if (text.length <= maxChars) return null;
  const headRoom = Math.floor(maxChars * headShare);
  const tailRoom = maxChars - headRoom;
  const lines = text.split("\n");

  let headCount = 0;
  let used = 0;
  while (headCount < lines.length && used + lines[headCount].length + 1 <= headRoom) used += lines[headCount++].length + 1;
  let tailCount = 0;
  used = 0;
  while (tailCount < lines.length - headCount && used + lines[lines.length - 1 - tailCount].length + 1 <= tailRoom) {
    used += lines[lines.length - 1 - tailCount++].length + 1;
  }

  // Whole lines only when that keeps a fair part of the room in use: one enormous line would leave it empty.
  const head = lines.slice(0, headCount).join("\n");
  const tail = tailCount > 0 ? lines.slice(lines.length - tailCount).join("\n") : "";
  if (headCount > 0 && head.length + tail.length >= maxChars * 0.5) {
    return {
      head,
      tail,
      lines: { first: headCount + 1, last: lines.length - tailCount, total: lines.length },
      omittedChars: text.length - head.length - tail.length,
    };
  }
  return {
    head: text.slice(0, headRoom),
    tail: text.slice(text.length - tailRoom),
    omittedChars: text.length - maxChars,
  };
}

const n = (value: number) => value.toLocaleString("en-US");

/** What was stored for a result too big to show whole: its id, for the note that says how to read the rest. */
export type StoreFullText = (text: string) => string | null;

/**
 * A tool's output as the model sees it: whole when it fits, else its beginning and end around a note that says
 * exactly what is missing and how to get it. `store` keeps the whole output (a stored text result) and returns
 * its id; without one the note says to narrow the call instead.
 */
export function capToolResult(text: string, maxChars: number, store?: StoreFullText): string {
  const clipped = clipMiddle(text, maxChars);
  if (!clipped) return text;
  const id = store?.(text) ?? null;
  const what = clipped.lines
    ? `lines ${n(clipped.lines.first)}–${n(clipped.lines.last)} of ${n(clipped.lines.total)} (${n(clipped.omittedChars)} characters)`
    : `${n(clipped.omittedChars)} characters from the middle`;
  const howToRead = id
    ? clipped.lines
      ? ` The whole output is stored as ${id}: read any part with result_query_tool (result_id="${id}", offset=${clipped.lines.first - 1} skips to the first missing line, limit up to 200), ` +
        `or find lines with filters=[{"column":"line","op":"contains","value":"…"}].`
      : ` The whole output is stored as ${id}: read it in parts with result_query_tool (result_id="${id}", offset, limit), or find lines with filters=[{"column":"line","op":"contains","value":"…"}].`
    : "";
  const note =
    `[… ${what} left out here so this result fits; everything before and after this note is complete.${howToRead} ` +
    `If what you need is in the missing part, read it rather than guessing, or narrow the original call (a more specific pattern, path, range or limit).]`;
  return `${clipped.head}\n\n${note}${id ? `\n[rye:result:${id}]` : ""}\n\n${clipped.tail}`;
}

/** An earlier result reduced to make room: enough of it to remember what it was, and how to see it again. */
export const REDUCED_RESULT_CHARS = 1_600;

export function reduceOldResult(text: string): string {
  const clipped = clipMiddle(text, REDUCED_RESULT_CHARS, 0.7);
  if (!clipped) return text;
  const ids = [...new Set(text.match(/\bres_[a-z0-9]{8}\b/gi) ?? [])];
  const stored = ids.length > 0 ? ` Stored result id(s): ${ids.join(", ")} (read with result_query_tool / result_aggregate_tool).` : "";
  const note = `[… ${n(clipped.omittedChars)} chars of this earlier tool result were dropped to make room for newer ones.${stored} Run the tool again if you need the rest.]`;
  return `${clipped.head}\n${note}\n${clipped.tail}`;
}
