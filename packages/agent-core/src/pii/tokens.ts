/**
 * PII mode: the tokens (docs/design/pii-mode.md §5) and getting the values back.
 *
 * A token is `<TYPE_pp_n>`: a type in capitals ("EMAIL"), the chat's two-character prefix, and the
 * value's number in that chat, counted up from 1 and never reused. `<EMAIL_k7_3>`.
 *
 * Models don't always copy a token exactly, so reading one back is tolerant: the brackets may be
 * missing or doubled, the case changed, spaces or a line break put inside. One reader
 * (`matchToken`) decides, for whole text and for text arriving a piece at a time, which is what
 * makes the streamed result the same wherever the stream happens to be cut: a decision is only
 * made once everything it depends on has arrived, and until then the text is held back.
 */

/** The strict form, as Rye writes it. */
export const TOKEN_RE = /<([A-Z]{2,20})_([a-z0-9]{2})_(\d{1,9})>/g;

export function formatToken(type: string, prefix: string, n: number): string {
  return `<${type}_${prefix}_${n}>`;
}

export interface TokenMatch {
  start: number;
  end: number;
  /** Upper case. */
  type: string;
  /** Lower case. */
  prefix: string;
  n: number;
  /** Written with at least one bracket. */
  bracketed: boolean;
}

/** `partial`: the text ran out while it could still become a token (or a longer one). */
type MatchResult = TokenMatch | "partial" | null;

/** White space tolerated at each joint inside a token (a space the model put in, a wrapped line). */
const MAX_GAP = 2;
const TYPE_MAX = 20;
const NUMBER_MAX = 9;
const LT = 60;
const GT = 62;
const UNDERSCORE = 95;
const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isDigit = (c: number) => c >= 48 && c <= 57;
const isSpace = (c: number) => c === 32 || c === 10 || c === 13 || c === 9;
const isIdent = (c: number) => isLetter(c) || isDigit(c) || c === UNDERSCORE;

/**
 * Reads a token starting exactly at `start`. With `final` false, running out of text anywhere the
 * token could still continue (more letters, more digits, a closing bracket) answers "partial"
 * instead of deciding.
 *
 * The shape: up to two "<", TYPE, "_", two letters or digits, "_", digits, up to two ">". White
 * space (at most `MAX_GAP` characters) may sit round each underscore, and inside the brackets when
 * the token opened with one. A doubled bracket must be doubled without a space, so "x <A_k7_1> > 5"
 * keeps its comparison.
 */
export function matchToken(text: string, start: number, final: boolean): MatchResult {
  const len = text.length;
  const ranOut: MatchResult = final ? null : "partial";
  let i = start;
  /** Skips a little white space; false when the text ends there. */
  const gap = (): boolean => {
    for (let n = 0; i < len && n < MAX_GAP && isSpace(text.charCodeAt(i)); n++) i++;
    return i < len;
  };

  let open = 0;
  while (i < len && open < 2 && text.charCodeAt(i) === LT) {
    i++;
    open++;
  }
  if (i >= len) return ranOut;
  if (open > 0 && !gap()) return ranOut;

  const typeStart = i;
  while (i < len && isLetter(text.charCodeAt(i))) {
    i++;
    if (i - typeStart > TYPE_MAX) return null;
  }
  if (i >= len) return ranOut;
  if (i - typeStart < 2) return null;
  const type = text.slice(typeStart, i).toUpperCase();

  for (let part = 0; part < 2; part++) {
    if (!gap()) return ranOut;
    if (text.charCodeAt(i) !== UNDERSCORE) return null;
    i++;
    if (i >= len || !gap()) return ranOut;
    if (part === 1) break;
    const prefixStart = i;
    while (i < len && i - prefixStart < 2 && (isLetter(text.charCodeAt(i)) || isDigit(text.charCodeAt(i)))) i++;
    if (i - prefixStart < 2) return i >= len ? ranOut : null;
    if (i >= len) return ranOut;
  }
  // The prefix is the two characters before the second underscore's gap; read it back from the text.
  const numStart = i;
  while (i < len && isDigit(text.charCodeAt(i))) {
    i++;
    if (i - numStart > NUMBER_MAX) return null;
  }
  if (i === numStart) return i >= len ? ranOut : null;
  const numEnd = i;
  if (i >= len && !final) return "partial";

  let closed = 0;
  if (i < len) {
    // The first ">" may follow a little white space, but only inside a token that opened with "<".
    let j = i;
    if (open > 0) for (let n = 0; j < len && n < MAX_GAP && isSpace(text.charCodeAt(j)); n++) j++;
    if (j >= len) {
      if (!final) return "partial";
    } else if (text.charCodeAt(j) === GT) {
      i = j + 1;
      closed = 1;
      if (i >= len) {
        if (!final) return "partial";
      } else if (text.charCodeAt(i) === GT) {
        i++;
        closed = 2;
      }
    }
  }
  // Without a closing bracket it must end where a word ends, or it is part of a longer identifier.
  if (closed === 0 && numEnd < len && isIdent(text.charCodeAt(numEnd))) return null;

  const head = text.slice(typeStart + type.length, numStart);
  const prefix = /[A-Za-z0-9]{2}/.exec(head)?.[0].toLowerCase() ?? "";
  return { start, end: i, type, prefix, n: Number(text.slice(numStart, numEnd)), bracketed: open > 0 || closed > 0 };
}

/** Whether a token could start at `i`: a "<", or a letter that begins a word. */
function candidate(text: string, i: number, before: number): boolean {
  const c = text.charCodeAt(i);
  if (c === LT) return true;
  if (!isLetter(c)) return false;
  const prev = i > 0 ? text.charCodeAt(i - 1) : before;
  return !isIdent(prev) && prev !== LT;
}

export interface TokenScan {
  matches: TokenMatch[];
  /** Everything before this index is decided; from here on the text could still become a token. */
  settled: number;
}

/**
 * Every token in `text`, left to right. `before` is the character just ahead of `text` (for a
 * stream, the last one already let through), which decides whether `text` starts mid-word.
 */
export function scanTokens(text: string, final: boolean, before = 32): TokenScan {
  const matches: TokenMatch[] = [];
  // A token needs two underscores; whole text without one (most text) is not walked at all.
  if (final && text.indexOf("_") === -1) return { matches, settled: text.length };
  let i = 0;
  while (i < text.length) {
    if (!candidate(text, i, before)) {
      i++;
      continue;
    }
    const m = matchToken(text, i, final);
    if (m === "partial") return { matches, settled: i };
    if (m === null) {
      i++;
      continue;
    }
    matches.push(m);
    i = m.end;
  }
  return { matches, settled: text.length };
}

/** What a token stands for: its value; `foreign` (not this chat's, leave it); `invented` (this chat's shape, never issued). */
export type TokenLookup = (match: TokenMatch) => { value: string } | "foreign" | "invented";

function applyMatches(text: string, matches: TokenMatch[], upTo: number, lookup: TokenLookup, onInvented?: (written: string) => void): string {
  if (matches.length === 0) return upTo === text.length ? text : text.slice(0, upTo);
  let out = "";
  let at = 0;
  for (const m of matches) {
    const found = lookup(m);
    if (typeof found === "object") {
      out += text.slice(at, m.start) + found.value;
      at = m.end;
    } else if (found === "invented") {
      onInvented?.(formatToken(m.type, m.prefix, m.n));
    }
  }
  return out + text.slice(at, upTo);
}

/** `text` with every token Rye issued replaced by its value. Tokens it didn't issue stay as written. */
export function restoreText(text: string, lookup: TokenLookup, onInvented?: (written: string) => void): string {
  const { matches } = scanTokens(text, true);
  return applyMatches(text, matches, text.length, lookup, onInvented);
}

/**
 * Restores text that arrives in pieces. `push` returns what can be let through; the end of the
 * buffer is held back while it could still be (part of) a token, and `flush` gives the rest when
 * the stream ends. Feeding the same text in any pieces gives the same output as `restoreText`.
 */
export class StreamRestorer {
  private held = "";
  private before = 32;

  constructor(
    private readonly lookup: TokenLookup,
    private readonly onInvented?: (written: string) => void,
  ) {}

  push(delta: string): string {
    if (!delta) return "";
    this.held += delta;
    const { matches, settled } = scanTokens(this.held, false, this.before);
    if (settled === 0) return "";
    const out = applyMatches(this.held, matches, settled, this.lookup, this.onInvented);
    this.before = this.held.charCodeAt(settled - 1);
    this.held = this.held.slice(settled);
    return out;
  }

  flush(): string {
    if (!this.held) return "";
    const { matches } = scanTokens(this.held, true, this.before);
    const out = applyMatches(this.held, matches, this.held.length, this.lookup, this.onInvented);
    this.before = this.held.charCodeAt(this.held.length - 1);
    this.held = "";
    return out;
  }
}

/** Whether `text` holds anything shaped like a token (strict form). */
export function hasToken(text: string): boolean {
  TOKEN_RE.lastIndex = 0;
  return TOKEN_RE.test(text);
}
