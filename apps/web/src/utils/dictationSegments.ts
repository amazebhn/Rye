// Dictation's bookkeeping, kept apart from React and the microphone so it can be tested (useDictation.ts drives it;
// packages/agent-core/tests/dictation-segments.test.ts tests it).
//
// The field holds, in order: the user's own text before the dictated region (`pre` characters), the region, and the
// user's own text after it (`post` characters). The region is the words the user has made their own by editing them
// while dictating (`frozen`), then the current segment's words, which every new pass rewrites.
//
// Each pass transcribes only the current segment's audio (from sample `from` on). When the user edits the region (types,
// deletes, pastes, replaces a selection inside it or right at its edge), the whole region as it now reads becomes
// `frozen` and a new segment starts: later passes cover only the audio after the cut and write only after the frozen
// text, and a pass for an older segment (one in flight when the edit happened) is thrown away. Edits before or after
// the region just move it.

export interface DictationSpan {
  /** The field as dictation last wrote it, or as the user last left it. */
  text: string;
  /** Characters of the user's own text before the dictated region. */
  pre: number;
  /** Characters of the user's own text after it. */
  post: number;
  /** The start of the region, as the user edited it while dictating: never rewritten. "" until an edit. */
  frozen: string;
  /** Counts the freezes; a result for an older segment is dropped. */
  segment: number;
  /** Where the current segment's audio starts (a sample offset into the recording). */
  from: number;
  /** Where the audio behind the words last written for this segment ends (`from` until something is written). */
  heardTo: number;
  /** Whether this dictation has written any words yet. */
  wrote: boolean;
}

/** Joins what comes before (typed, or kept) with what has been said since. */
export function joinDictation(before: string, spoken: string): string {
  const said = spoken.trim();
  if (!said) return before;
  return before && !/\s$/.test(before) ? `${before} ${said}` : `${before}${said}`;
}

/** Dictation starting after `text` (it always adds at the end of the field). */
export function beginSpan(text: string, from = 0): DictationSpan {
  return { text, pre: text.length, post: 0, frozen: "", segment: 0, from, heardTo: from, wrote: false };
}

const wordKey = (word: string): string => word.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, "");

/**
 * The new segment's first words with any that repeat the end of the frozen text dropped (the same speech heard on both
 * sides of the cut). Up to three words are compared, ignoring case and punctuation.
 */
export function dropRepeat(frozen: string, spoken: string): string {
  const tail = frozen.split(/\s+/).map(wordKey).filter(Boolean).slice(-3);
  const said = spoken.trim().split(/\s+/).filter(Boolean);
  for (let n = Math.min(3, tail.length, said.length); n >= 1; n--) {
    const head = said.slice(0, n).map(wordKey);
    if (head.every((w, i) => w !== "" && w === tail[tail.length - n + i])) return said.slice(n).join(" ");
  }
  return spoken.trim();
}

/** What the field becomes with `spoken` as the current segment's words. */
export function placeSpoken(span: DictationSpan, spoken: string): string {
  const before = span.text.slice(0, span.pre) + span.frozen;
  const after = span.text.slice(span.text.length - span.post);
  const said = dropRepeat(span.frozen, spoken);
  let middle = joinDictation(before, said);
  if (said && after && !/^\s/.test(after) && !/\s$/.test(middle)) middle += " ";
  return middle + after;
}

export interface DictationResult {
  /** The segment the transcribed audio belonged to. */
  segment: number;
  text: string;
  /** Where that audio ended (a sample offset; 0 for the browser's recognition, which has no samples). */
  heardTo: number;
}

/** Writes a result into the field, or null when it is out of date (an older segment) or has no words. */
export function applyResult(span: DictationSpan, result: DictationResult): { span: DictationSpan; text: string } | null {
  if (result.segment !== span.segment || !result.text.trim()) return null;
  const text = placeSpoken(span, result.text);
  return { span: { ...span, text, heardTo: Math.max(span.from, result.heardTo), wrote: true }, text };
}

/**
 * The field's text is now `now`. An edit before or after the region moves it; one inside it or touching it freezes
 * the region as it reads and starts a new segment, whose audio starts at `cut(heardTo)` (never before this segment's
 * start, never after the end of what was written).
 */
export function noteEdit(span: DictationSpan, now: string, cut: (heardTo: number) => number = (at) => at): { span: DictationSpan; froze: boolean } {
  const old = span.text;
  if (now === old) return { span, froze: false };
  const max = Math.min(old.length, now.length);
  let p = 0;
  while (p < max && old[p] === now[p]) p++;
  let s = 0;
  while (s < max - p && old[old.length - 1 - s] === now[now.length - 1 - s]) s++;
  const changeStart = p;
  const changeEnd = old.length - s;
  const regionStart = span.pre;
  const regionEnd = old.length - span.post;
  const delta = now.length - old.length;

  // Before the region (not reaching into it): the region moves along.
  if (changeEnd <= regionStart && changeStart < regionStart) return { span: { ...span, text: now, pre: span.pre + delta }, froze: false };
  // After it.
  if (changeStart >= regionEnd && changeEnd > regionEnd) return { span: { ...span, text: now, post: span.post + delta }, froze: false };
  // Nothing dictated is in the field yet: what was typed is the user's, before the words to come.
  if (regionStart === regionEnd) {
    const post = Math.min(span.post, s);
    return { span: { ...span, text: now, pre: now.length - post, post }, froze: false };
  }
  // Inside the region or at its edge: it is the user's now.
  const pre = Math.min(span.pre, p);
  const post = Math.min(span.post, s);
  const from = Math.max(span.from, Math.min(span.heardTo, cut(span.heardTo)));
  return {
    span: { ...span, text: now, pre, post, frozen: now.slice(pre, now.length - post), segment: span.segment + 1, from, heardTo: from },
    froze: true,
  };
}

/** How much of the user's corrected words go with the next segment's audio, as the transcriber's context. */
export const CONTEXT_CHARS = 200;

/** The end of the frozen words (whole words only), sent so the transcriber carries on from them; "" before any. */
export function dictationContext(span: DictationSpan, max = CONTEXT_CHARS): string {
  const frozen = span.frozen.replace(/\s+/g, " ").trim();
  if (frozen.length <= max) return frozen;
  const tail = frozen.slice(-max);
  const space = tail.indexOf(" ");
  return space >= 0 ? tail.slice(space + 1) : tail;
}
