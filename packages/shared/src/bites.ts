/**
 * Bites (docs/design/bites.md): named kinds of identifier Rye recognises in the chat, such as an order number with a
 * fixed prefix, an account UUID or an email. A recognised value is underlined; hovering it shows what the bite is
 * and the answer of a read-only lookup query (server: `bites/`).
 *
 * This module is what the browser and the server share: the types, how a recognizer is checked and compiled, and
 * `findBites`, which finds whole values in text. It is pure (no state, no I/O), so the same text always gives the
 * same marks, and the server can check that a value the browser sends is one the bite really recognises.
 *
 * Recognizers, safest first:
 * - **builtin**: email, UUID, IP, card, IBAN, phone, with PII mode's checks (checks.ts), so ordinary numbers don't match.
 * - **shape**: prefixes + character-class parts (+ an optional Luhn / mod-97 check). Rye writes the regular
 *   expression itself, so it can't be catastrophic. `ORD-` + upper{2} + digit{6} is `ORD-[A-Z]{2}[0-9]{6}`.
 * - **regex**: the escape hatch, checked like a PII custom pattern (`regexPatternProblem`) and refused when it
 *   repeats something that repeats (`(a+)+`): JavaScript can't interrupt a regular expression, and this one runs on
 *   every reply in the browser.
 *
 * Every match is a **whole value**: the character before and the one after are not letters or digits (`isWordChar`),
 * so `XORD-AB123456` and `ORD-AB1234567` don't match an `ORD-` + 2 letters + 6 digits bite.
 */

import { cardValid, emailValid, ibanValid, ipv4Valid, ipv6Valid, isWordChar, luhnValid, mod97Valid, phoneValid, regexPatternProblem } from "./checks";

// ── Types ────────────────────────────────────────────────────────────────────

export const BITE_BUILTIN_TYPES = ["email", "uuid", "ip", "card", "iban", "phone"] as const;
export type BiteBuiltinType = (typeof BITE_BUILTIN_TYPES)[number];
export const BITE_BUILTIN_LABELS: Record<BiteBuiltinType, string> = {
  email: "Email address",
  uuid: "UUID",
  ip: "IP address",
  card: "Card number",
  iban: "IBAN",
  phone: "Phone number",
};

export type BiteCheck = "luhn" | "mod97";
export const BITE_CHECK_LABELS: Record<BiteCheck, string> = { luhn: "Luhn check", mod97: "mod-97 check" };

export const SHAPE_CHARS = ["digit", "upper", "lower", "alpha", "alnum", "hex"] as const;
export type ShapeChars = (typeof SHAPE_CHARS)[number];
export const SHAPE_CHAR_LABELS: Record<ShapeChars, [one: string, many: string]> = {
  digit: ["digit", "digits"],
  upper: ["capital letter", "capital letters"],
  lower: ["lowercase letter", "lowercase letters"],
  alpha: ["letter", "letters"],
  alnum: ["letter or digit", "letters or digits"],
  hex: ["hex digit", "hex digits"],
};

export type ShapePart = { chars: ShapeChars; min: number; max: number } | { literal: string };

export type BiteRecognizer =
  | { kind: "builtin"; type: BiteBuiltinType }
  | { kind: "shape"; prefixes: string[]; parts: ShapePart[]; ignoreCase?: boolean; check?: BiteCheck }
  | { kind: "regex"; pattern: string; ignoreCase?: boolean; check?: BiteCheck };

/** Where a bite underlines: replies, the user's own messages, result tables (phase 2). */
export const BITE_SURFACES = ["replies", "messages", "tables"] as const;
export type BiteSurface = (typeof BITE_SURFACES)[number];

export type BiteSource = "user" | "note" | "suggestion" | "agent";

/** A column the bite's values live in. */
export interface BiteColumn {
  connection: string;
  database: string;
  table: string;
  column: string;
}

/** A column of a lookup's answer the card shows, and its label there. */
export interface BiteField {
  column: string;
  label: string;
}

/** A read-only SQL template run with the value bound to `:value`. */
export interface BiteLookup {
  connection: string;
  /** "" for the connection's default database. */
  database: string;
  sql: string;
  /** What the card shows, at most `BITE_LIMITS.fields`; none: the answer's first columns. */
  fields: BiteField[];
  timeoutMs: number;
}

/** What the user writes: everything but the id and the times. */
export interface BiteDraft {
  name: string;
  description: string;
  recognizer: BiteRecognizer;
  enabled: boolean;
  surfaces: BiteSurface[];
  columns: BiteColumn[];
  lookups: BiteLookup[];
}

export interface Bite extends BiteDraft {
  id: number;
  slug: string;
  source: BiteSource;
  sourceRef: string | null;
  createdAt: number;
  updatedAt: number;
}

/** A bite as `GET /bites/?env=` gives it: each lookup says whether the environment has its connection. */
export interface BiteView extends Omit<Bite, "lookups"> {
  lookups: Array<BiteLookup & { available: boolean }>;
  /** Whether it underlines in this environment: on, and a lookup's connection is here (or it needs none). */
  underline: boolean;
  /** For a bite the agent made in a chat (`source` "agent", `sourceRef` "session:<id>"): that chat, while it exists. */
  madeIn?: { chatId: string; title: string } | null;
}

export interface BitesConnection {
  name: string;
  engine: "mysql" | "postgres";
  database: string;
}

export interface BitesListResponse {
  bites: BiteView[];
  /** Bumped on every change to any bite: the web app recompiles when it changes. */
  definitionsVersion: number;
  env: string | null;
  /** The environment's usable connections, for the editor (never hosts or credentials). */
  connections: BitesConnection[];
}

export type BiteCell = string | number | boolean | null;

/** `POST /bites/lookup` → the first lookup that found something, or the last one tried when none did. */
export interface BiteLookupResult {
  /** The index of the lookup that answered. */
  lookup: number;
  connection: string;
  database: string;
  columns: string[];
  /** At most `BITE_LIMITS.rows`, each field clipped at `BITE_LIMITS.fieldChars`. */
  rows: Array<Record<string, BiteCell>>;
  /** More rows than `rows` holds. */
  more: boolean;
  ms: number;
  cached?: boolean;
}

export type BiteLookupErrorCode = "unknown" | "refused" | "no_lookup" | "no_connection" | "timeout" | "busy" | "failed";

export interface BiteLookupError {
  error: string;
  code: BiteLookupErrorCode;
  /** no_connection: the connections the lookups use, none of which this environment has. */
  connections?: string[];
  /** timeout: the connection and the limit. */
  connection?: string;
  timeoutMs?: number;
}

export const BITE_LIMITS = {
  /** Longest value a lookup takes. */
  valueChars: 200,
  /** Each field of an answer is clipped here. */
  fieldChars: 500,
  /** Rows a card shows; the query asks for one more to know there are more. */
  rows: 5,
  defaultTimeoutMs: 5_000,
  minTimeoutMs: 500,
  maxTimeoutMs: 20_000,
  lookups: 5,
  /** Fields a card shows: a record's profile, about 10 in practice (two to a row). */
  fields: 12,
  columns: 20,
  nameChars: 60,
  descriptionChars: 1_000,
  /** Marks per reply; anything after stays plain text. */
  marksPerReply: 40,
  /** Characters of a reply scanned; nothing past them is. */
  scanChars: 50_000,
} as const;

// ── Checking recognizers ─────────────────────────────────────────────────────

const CLASS: Record<ShapeChars, string> = {
  digit: "[0-9]",
  upper: "[A-Z]",
  lower: "[a-z]",
  alpha: "[A-Za-z]",
  alnum: "[A-Za-z0-9]",
  hex: "[0-9A-Fa-f]",
};
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

const MAX_PREFIXES = 8;
const MAX_PREFIX_CHARS = 24;
const MAX_PARTS = 12;
const MAX_PART_LENGTH = 64;
const MAX_LITERAL_CHARS = 16;

function shapeLengths(parts: ShapePart[]): { min: number; max: number } {
  let min = 0;
  let max = 0;
  for (const p of parts) {
    if ("literal" in p) {
      min += p.literal.length;
      max += p.literal.length;
    } else {
      min += p.min;
      max += p.max;
    }
  }
  return { min, max };
}

/**
 * Whether a regular expression repeats something that itself repeats (`(a+)+`, `(\w*)*`, `(x{2,})+`): the shape of
 * catastrophic backtracking. A reader of the pattern, not a full parser: escapes and character classes are skipped,
 * and a group followed by `*`, `+` or `{n,}` / `{n,m>1}` that holds such a quantifier counts.
 */
export function hasNestedQuantifier(pattern: string): boolean {
  const stack: boolean[] = [];
  const quantifierAt = (i: number): number => {
    const c = pattern[i];
    if (c === "*" || c === "+") return 1;
    if (c === "{") {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
      if (!m) return 0;
      const many = m[2] !== undefined && (m[3] === "" || Number(m[3]) > 1);
      return many || Number(m[1]) > 1 ? m[0].length : 0;
    }
    return 0;
  };
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "[") {
      i++;
      if (pattern[i] === "^") i++;
      if (pattern[i] === "]") i++;
      while (i < pattern.length && pattern[i] !== "]") {
        if (pattern[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (c === "(") {
      stack.push(false);
      if (pattern[i + 1] === "?") {
        // (?:  (?=  (?!  (?<=  (?<!  (?<name>
        if (pattern[i + 2] === "<" && pattern[i + 3] !== "=" && pattern[i + 3] !== "!") {
          const close = pattern.indexOf(">", i);
          i = close === -1 ? pattern.length : close;
        } else i += pattern[i + 2] === "<" ? 3 : 2;
      }
      continue;
    }
    if (c === ")") {
      const inner = stack.pop() ?? false;
      const q = quantifierAt(i + 1);
      if (q && inner) return true;
      if (stack.length) stack[stack.length - 1] = stack[stack.length - 1] || inner || q > 0;
      continue;
    }
    if (stack.length && quantifierAt(i) > 0) stack[stack.length - 1] = true;
  }
  return false;
}

/** Why a shape can't be saved, or null. Generic shapes (bare short numbers, plain words) are refused. */
export function shapeProblem(r: Extract<BiteRecognizer, { kind: "shape" }>): string | null {
  if (!Array.isArray(r.prefixes) || r.prefixes.length > MAX_PREFIXES) return `Give at most ${MAX_PREFIXES} prefixes.`;
  for (const p of r.prefixes) {
    if (typeof p !== "string" || !p || p.length > MAX_PREFIX_CHARS || /\s/.test(p)) return `A prefix is 1 to ${MAX_PREFIX_CHARS} characters without spaces.`;
  }
  if (!Array.isArray(r.parts) || r.parts.length === 0) return "Add at least one part after the prefix.";
  if (r.parts.length > MAX_PARTS) return `Use at most ${MAX_PARTS} parts.`;
  for (const p of r.parts) {
    if (p && typeof p === "object" && "literal" in p) {
      if (typeof p.literal !== "string" || !p.literal || p.literal.length > MAX_LITERAL_CHARS || /\s/.test(p.literal)) return `Fixed text in the middle is 1 to ${MAX_LITERAL_CHARS} characters without spaces.`;
    } else if (p && typeof p === "object" && SHAPE_CHARS.includes((p as { chars: ShapeChars }).chars)) {
      const { min, max } = p as { min: number; max: number };
      if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min || max > MAX_PART_LENGTH) return `A part's length is 1 to ${MAX_PART_LENGTH}, and its most at least its least.`;
    } else return "Each part is a kind of character with a length, or fixed text.";
  }
  if (r.check !== undefined && r.check !== "luhn" && r.check !== "mod97") return "The check is Luhn or mod 97.";
  const { min, max } = shapeLengths(r.parts);
  if (max > 128) return "Keep the whole value under 128 characters.";
  if (r.prefixes.length === 0 && !r.check) {
    const charParts = r.parts.filter((p): p is Extract<ShapePart, { chars: ShapeChars }> => "chars" in p);
    const literals = r.parts.some((p) => "literal" in p);
    if (charParts.every((p) => p.chars === "digit") && max < 10) {
      return "Bare digits shorter than 10 would underline years, counts and prices. Add a prefix or a check.";
    }
    if (min + r.prefixes.join("").length < 6) return "That is too short to recognise on its own. Add a prefix or a check.";
    if (!literals && charParts.every((p) => p.chars === "upper" || p.chars === "lower" || p.chars === "alpha")) {
      return "A run of letters is just a word. Add a prefix, digits or a check.";
    }
  }
  return null;
}

/** Why a raw regular expression can't be a recognizer, or null. */
export function regexRecognizerProblem(pattern: unknown, ignoreCase = false): string | null {
  const basic = regexPatternProblem(pattern, ignoreCase);
  if (basic) return basic;
  if (hasNestedQuantifier(pattern as string)) {
    return "This pattern repeats something that itself repeats (like (a+)+), which can take forever on some text. Write it without the nested repeat, or use a shape.";
  }
  return null;
}

/** Why a recognizer can't be saved, or null. */
export function recognizerProblem(raw: unknown): string | null {
  const r = raw as BiteRecognizer | null;
  if (!r || typeof r !== "object") return "Say what the value looks like.";
  if (r.kind === "builtin") return BITE_BUILTIN_TYPES.includes(r.type) ? null : "Pick one of the built-in types.";
  if (r.kind === "shape") return shapeProblem(r);
  if (r.kind === "regex") {
    if (r.check !== undefined && r.check !== "luhn" && r.check !== "mod97") return "The check is Luhn or mod 97.";
    return regexRecognizerProblem(r.pattern, Boolean(r.ignoreCase));
  }
  return "Say what the value looks like: a built-in type, a shape or a pattern.";
}

/** The regular expression a shape compiles to (unanchored; whole values are checked by `findBites`). */
export function shapeSource(r: Extract<BiteRecognizer, { kind: "shape" }>): string {
  const prefixes = [...r.prefixes].sort((a, b) => b.length - a.length).map(escapeRegex);
  const head = prefixes.length === 0 ? "" : prefixes.length === 1 ? prefixes[0] : `(?:${prefixes.join("|")})`;
  const body = r.parts
    .map((p) => ("literal" in p ? escapeRegex(p.literal) : `${CLASS[p.chars]}${p.min === p.max ? `{${p.min}}` : `{${p.min},${p.max}}`}`))
    .join("");
  return head + body;
}

// ── Words ────────────────────────────────────────────────────────────────────

const count = (min: number, max: number) => (min === max ? String(min) : `${min}–${max}`);

/** A recognizer in words: "ORD- + 2 capital letters + 6 digits", "Email address", "Pattern /…/". */
export function shapeLabel(r: BiteRecognizer): string {
  if (r.kind === "builtin") return BITE_BUILTIN_LABELS[r.type] ?? r.type;
  const check = r.check ? ` + ${BITE_CHECK_LABELS[r.check]}` : "";
  const anyCase = r.ignoreCase ? " (any case)" : "";
  if (r.kind === "regex") {
    const p = r.pattern.length > 40 ? `${r.pattern.slice(0, 39)}…` : r.pattern;
    return `Pattern /${p}/${check}${anyCase}`;
  }
  const words: string[] = [];
  if (r.prefixes.length) words.push(r.prefixes.join(" or "));
  for (const p of r.parts) {
    if ("literal" in p) words.push(`"${p.literal}"`);
    else words.push(`${count(p.min, p.max)} ${SHAPE_CHAR_LABELS[p.chars][p.min === 1 && p.max === 1 ? 0 : 1]}`);
  }
  return `${words.join(" + ")}${check}${anyCase}`;
}

/** An example of a shape, written as a pattern a person reads: `ORD-AA000000`. */
export function shapeExample(r: Extract<BiteRecognizer, { kind: "shape" }>): string {
  const sample: Record<ShapeChars, string> = { digit: "0", upper: "A", lower: "a", alpha: "A", alnum: "A", hex: "F" };
  return (r.prefixes[0] ?? "") + r.parts.map((p) => ("literal" in p ? p.literal : sample[p.chars].repeat(p.min))).join("");
}

/** "Order number" → "order-number". */
export function biteSlug(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "bite";
}

// ── Compiling and finding ────────────────────────────────────────────────────

export interface CompiledBite {
  id: number;
  slug: string;
  name: string;
  recognizer: BiteRecognizer;
  /** Overlaps go to the longer match, then the higher of these, then the older bite. */
  specificity: number;
  /** Cheap test of a text node before any regex runs. */
  gate: (text: string) => boolean;
  /** Candidate [start, end) spans; whole-value and check tests come after. */
  find: (text: string, limit: number) => Array<[number, number]>;
  check?: BiteCheck;
}

export interface CompiledBites {
  bites: CompiledBite[];
}

export interface BiteMatch {
  start: number;
  end: number;
  value: string;
  bite: CompiledBite;
}

/** Where the text is, for the rules that depend on it: IP addresses are never underlined in a reply's prose. */
export type BiteContext = "prose" | "code" | "message" | "table";

type Finder = (text: string, limit: number) => Array<[number, number]>;

/** Every match of a global regex inside text[0, limit), retrying one character on when a match isn't whole. */
function regexFinder(regex: RegExp, accept?: (value: string) => boolean): Finder {
  return (text, limit) => {
    const out: Array<[number, number]> = [];
    regex.lastIndex = 0;
    const scan = text.length > limit ? text.slice(0, limit) : text;
    for (let m = regex.exec(scan); m !== null; m = regex.exec(scan)) {
      if (m[0].length === 0) {
        regex.lastIndex++;
        continue;
      }
      const start = m.index;
      const end = start + m[0].length;
      if (!isWordChar(text, start - 1) && !isWordChar(text, end) && (!accept || accept(m[0]))) out.push([start, end]);
      else regex.lastIndex = start + 1;
    }
    return out;
  };
}

const EMAIL_RE = /[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const UUID_RE = /[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/g;
const IPV4_RE = /\d{1,3}(?:\.\d{1,3}){3}/g;
const CARD_RE = /\d(?:[ -]?\d){12,18}/g;
const IBAN_RE = /[A-Za-z]{2}\d{2}(?:[ ]?[A-Za-z0-9]){11,30}/g;
const PHONE_PLUS_RE = /\+\d[\d ().-]{6,22}\d/g;
const PHONE_NANP_RE = /(?:1[ .-])?(?:\(\d{3}\)[ ]?|\d{3}[ .-])\d{3}[ .-]\d{4}/g;
const isDigitAt = (text: string, i: number) => i >= 0 && i < text.length && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57;
const isIpv6Char = (c: number, dots: boolean) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102) || c === 58 || (dots && c === 46);

const BUILTIN_FINDERS: Record<BiteBuiltinType, { gate: (t: string) => boolean; find: Finder }> = {
  email: {
    gate: (t) => t.includes("@"),
    find: (text, limit) => {
      const out: Array<[number, number]> = [];
      EMAIL_RE.lastIndex = 0;
      const scan = text.slice(0, limit);
      for (let m = EMAIL_RE.exec(scan); m !== null; m = EMAIL_RE.exec(scan)) {
        // Trailing sentence punctuation is not part of the address ("…write to a@b.example.").
        const value = m[0].replace(/[.\-_%+]+$/, "");
        const end = m.index + value.length;
        if (!isWordChar(text, m.index - 1) && text[m.index - 1] !== "@" && !isWordChar(text, end) && emailValid(value)) out.push([m.index, end]);
      }
      return out;
    },
  },
  uuid: { gate: (t) => t.includes("-"), find: regexFinder(UUID_RE) },
  ip: {
    gate: (t) => t.includes(".") || t.includes(":"),
    find: (text, limit) => {
      const out: Array<[number, number]> = [];
      const scan = text.slice(0, limit);
      IPV4_RE.lastIndex = 0;
      for (let m = IPV4_RE.exec(scan); m !== null; m = IPV4_RE.exec(scan)) {
        const start = m.index;
        const end = start + m[0].length;
        // Not the middle of a longer dotted number (a version, an OID) or of a word.
        if (isWordChar(text, start - 1) || text[start - 1] === "." || isWordChar(text, end)) continue;
        if (text[end] === "." && isDigitAt(text, end + 1)) continue;
        if (ipv4Valid(m[0])) out.push([start, end]);
      }
      for (let colon = scan.indexOf(":"); colon !== -1; ) {
        let start = colon;
        while (start > 0 && isIpv6Char(text.charCodeAt(start - 1), false)) start--;
        let end = colon + 1;
        while (end < scan.length && isIpv6Char(text.charCodeAt(end), true)) end++;
        const value = text.slice(start, end).replace(/\.+$/, "");
        if (value.length >= 3 && value.length <= 45 && value.indexOf(":") !== value.lastIndexOf(":")) {
          if (!isWordChar(text, start - 1) && !isWordChar(text, start + value.length) && ipv6Valid(value)) out.push([start, start + value.length]);
        }
        colon = scan.indexOf(":", Math.max(end, colon + 1));
      }
      return out;
    },
  },
  card: { gate: (t) => /\d/.test(t), find: regexFinder(CARD_RE, cardValid) },
  iban: {
    gate: (t) => /\d/.test(t),
    find: (text, limit) => {
      const out: Array<[number, number]> = [];
      const scan = text.slice(0, limit);
      IBAN_RE.lastIndex = 0;
      for (let m = IBAN_RE.exec(scan); m !== null; m = IBAN_RE.exec(scan)) {
        if (isWordChar(text, m.index - 1)) continue;
        // The pattern is greedy about spaces; take the longest run of words that checks out.
        const words = m[0].split(" ");
        for (let n = words.length; n > 0; n--) {
          const value = words.slice(0, n).join(" ");
          const end = m.index + value.length;
          if (!isWordChar(text, end) && ibanValid(value)) {
            out.push([m.index, end]);
            break;
          }
        }
      }
      return out;
    },
  },
  phone: {
    gate: (t) => /\d/.test(t),
    find: (text, limit) => {
      const out: Array<[number, number]> = [];
      const scan = text.slice(0, limit);
      PHONE_PLUS_RE.lastIndex = 0;
      for (let m = PHONE_PLUS_RE.exec(scan); m !== null; m = PHONE_PLUS_RE.exec(scan)) {
        const value = m[0].replace(/[ ().-]+$/, "");
        const end = m.index + value.length;
        if (!isWordChar(text, m.index - 1) && !isWordChar(text, end) && phoneValid(value)) out.push([m.index, end]);
      }
      PHONE_NANP_RE.lastIndex = 0;
      for (let m = PHONE_NANP_RE.exec(scan); m !== null; m = PHONE_NANP_RE.exec(scan)) {
        const end = m.index + m[0].length;
        const startsWithParen = m[0].startsWith("(");
        if ((startsWithParen ? isDigitAt(text, m.index - 1) : isWordChar(text, m.index - 1)) || isWordChar(text, end)) continue;
        if (text[m.index - 1] === "+") continue;
        if (phoneValid(m[0])) out.push([m.index, end]);
      }
      return out;
    },
  },
};

function checkPasses(check: BiteCheck | undefined, value: string): boolean {
  if (!check) return true;
  if (check === "luhn") {
    const digits = value.replace(/\D/g, "");
    return digits.length >= 2 && luhnValid(digits);
  }
  return mod97Valid(value);
}

function compileOne(b: { id: number; slug?: string; name: string; recognizer: BiteRecognizer }): CompiledBite | null {
  const r = b.recognizer;
  if (recognizerProblem(r) !== null) return null;
  const base = { id: b.id, slug: b.slug ?? biteSlug(b.name), name: b.name, recognizer: r };
  if (r.kind === "builtin") {
    const f = BUILTIN_FINDERS[r.type];
    return { ...base, specificity: 3, gate: f.gate, find: f.find };
  }
  const flags = r.ignoreCase ? "gi" : "g";
  if (r.kind === "shape") {
    const regex = new RegExp(shapeSource(r), flags);
    const prefixes = r.ignoreCase ? r.prefixes.map((p) => p.toLowerCase()) : r.prefixes;
    const first = r.parts[0];
    const gate =
      prefixes.length > 0
        ? (t: string) => {
            const text = r.ignoreCase ? t.toLowerCase() : t;
            return prefixes.some((p) => text.includes(p));
          }
        : "literal" in first
          ? (t: string) => (r.ignoreCase ? t.toLowerCase().includes(first.literal.toLowerCase()) : t.includes(first.literal))
          : first.chars === "digit"
            ? (t: string) => /\d/.test(t)
            : () => true;
    const specificity = prefixes.length > 0 ? 5 : r.check ? 4 : 2;
    return { ...base, specificity, gate, find: regexFinder(regex), check: r.check };
  }
  const regex = new RegExp(r.pattern, flags);
  return { ...base, specificity: r.check ? 4 : 1, gate: () => true, find: regexFinder(regex), check: r.check };
}

/** The enabled bites with a usable recognizer, compiled once (per definitions version, in the web app). */
export function compileBites(list: ReadonlyArray<{ id: number; slug?: string; name: string; recognizer: BiteRecognizer; enabled?: boolean }>): CompiledBites {
  const bites: CompiledBite[] = [];
  for (const b of list) {
    if (b.enabled === false) continue;
    const c = compileOne(b);
    if (c) bites.push(c);
  }
  return { bites };
}

export interface FindBitesOptions {
  /** At most this many matches (the per-reply cap left over). */
  max?: number;
  /** Nothing is scanned past this many characters; a value crossing it isn't matched. */
  maxChars?: number;
  /** Where the text is (`BiteContext`); IP addresses are left out of `prose`. */
  context?: BiteContext;
  /** Only these bites. */
  only?: (bite: CompiledBite) => boolean;
}

/**
 * The bite values in `text`, left to right, none overlapping. Where two bites match overlapping text the longer match
 * wins, then the more specific bite (a fixed prefix, then a check, then a built-in type, then a regex), then the
 * older one (the lower id).
 */
export function findBites(text: string, compiled: CompiledBites, options: FindBitesOptions = {}): BiteMatch[] {
  const max = options.max ?? Infinity;
  if (!text || max <= 0 || compiled.bites.length === 0) return [];
  const limit = Math.min(text.length, options.maxChars ?? BITE_LIMITS.scanChars);
  const head = text.length > limit ? text.slice(0, limit) : text;
  const candidates: BiteMatch[] = [];
  for (const bite of compiled.bites) {
    if (options.only && !options.only(bite)) continue;
    if (options.context === "prose" && bite.recognizer.kind === "builtin" && bite.recognizer.type === "ip") continue;
    if (!bite.gate(head)) continue;
    for (const [start, end] of bite.find(text, limit)) {
      // A value crossing the limit is cut there: it isn't one.
      if (end > limit) continue;
      const value = text.slice(start, end);
      if (!checkPasses(bite.check, value)) continue;
      candidates.push({ start, end, value, bite });
    }
  }
  if (candidates.length === 0) return [];
  candidates.sort((a, b) => b.end - b.start - (a.end - a.start) || b.bite.specificity - a.bite.specificity || a.bite.id - b.bite.id || a.start - b.start);
  const taken: BiteMatch[] = [];
  for (const c of candidates) {
    if (taken.some((t) => c.start < t.end && t.start < c.end)) continue;
    taken.push(c);
  }
  taken.sort((a, b) => a.start - b.start);
  return taken.length > max ? taken.slice(0, max) : taken;
}

/** Whether the whole of `value` is one value of `bite`: what the server checks before it runs a lookup. */
export function biteMatchesWhole(bite: CompiledBite, value: string): boolean {
  if (!value || value !== value.trim()) return false;
  const found = findBites(value, { bites: [bite] }, { maxChars: value.length });
  return found.length === 1 && found[0].start === 0 && found[0].end === value.length;
}

/** Whether a recognizer takes `value` whole. */
export function recognizes(recognizer: BiteRecognizer, value: string): boolean {
  const compiled = compileOne({ id: 0, name: "test", recognizer });
  return compiled !== null && biteMatchesWhole(compiled, value);
}

/**
 * Ordinary strings a recognizer must not take, or the editor warns: dates, times, years, versions, prices,
 * phone-like digits, hex colours, git hashes, counts.
 */
export const ORDINARY_STRINGS: readonly string[] = [
  "2024-12-11", "11/12/2024", "2024", "14:02", "14:02:33", "1.2.3", "v2.10.4", "10.0.19045", "$1,284.00", "1284.00", "42",
  "1234567", "12345678", "555-0143", "100%", "#ff8800", "ff8800", "a1b2c3d", "3f9e1c2a7b4d", "e83c5163316f89bfbde7d9ab23ca2e25604af290",
  "1700000000", "20241211", "OK", "ID", "TODO", "localhost", "README",
];

/** Which of `ORDINARY_STRINGS` a recognizer would take whole. */
export function ordinaryMatches(recognizer: BiteRecognizer): string[] {
  const compiled = compileOne({ id: 0, name: "test", recognizer });
  if (!compiled) return [];
  return ORDINARY_STRINGS.filter((s) => biteMatchesWhole(compiled, s));
}

// ── Inferring a shape from examples ──────────────────────────────────────────

type CharClass = "digit" | "upper" | "lower" | "other";
const classOf = (c: string): CharClass => (c >= "0" && c <= "9" ? "digit" : c >= "A" && c <= "Z" ? "upper" : c >= "a" && c <= "z" ? "lower" : "other");

interface Run {
  cls: ShapeChars | "literal";
  len: number;
  text: string;
}

/** A value as runs of one class: "AB123456-x" → upper 2, digit 6, literal "-", lower 1. Upper then lower is a word (alpha). */
function runsOf(value: string): Run[] {
  const runs: Run[] = [];
  for (const ch of value) {
    const c = classOf(ch);
    const last = runs[runs.length - 1];
    if (c === "other") {
      if (last && last.cls === "literal") {
        last.len++;
        last.text += ch;
      } else runs.push({ cls: "literal", len: 1, text: ch });
      continue;
    }
    const cls: ShapeChars = c;
    if (last && (last.cls === cls || (last.cls === "alpha" && (cls === "upper" || cls === "lower")) || (last.cls === "upper" && cls === "lower"))) {
      if (last.cls === "upper" && cls === "lower") last.cls = "alpha";
      last.len++;
      last.text += ch;
    } else runs.push({ cls, len: 1, text: ch });
  }
  return runs;
}

const LETTERS = new Set<ShapeChars | "literal">(["upper", "lower", "alpha"]);

function mergeClass(a: ShapeChars, b: ShapeChars): ShapeChars {
  if (a === b) return a;
  if (LETTERS.has(a) && LETTERS.has(b)) return "alpha";
  return "alnum";
}

export interface InferredShape {
  recognizer: BiteRecognizer;
  /** Distinct values the recognizer takes whole. */
  matching: number;
  distinct: number;
  /** Specific enough to save (`recognizerProblem` is null). */
  specific: boolean;
  /** Enough evidence to offer as a suggestion: 20 distinct values or more, 95% of them in shape, and specific. */
  suggestable: boolean;
}

/** The fixed start the values share, ending where a run of one class ends (never in the middle of one). */
function sharedPrefix(values: string[]): string {
  let prefix = values[0];
  for (const v of values) {
    let i = 0;
    while (i < prefix.length && i < v.length && prefix[i] === v[i]) i++;
    prefix = prefix.slice(0, i);
  }
  if (values.length === 1) {
    // One example: only a leading word of 1–6 capital letters, with what separates it, reads as a prefix ("ORD-", "INV").
    const m = /^([A-Z]{1,6})([-_/.:#]*)(?=[0-9A-Za-z])/.exec(prefix);
    if (!m) return "";
    const rest = prefix.slice(m[0].length);
    // "ABC" followed by more capitals is a word, not a prefix: only take it when the next part is another class or a separator.
    if (!m[2] && /^[A-Z]/.test(rest)) return "";
    return m[0];
  }
  // Back off while the run the prefix ends in carries on in any value ("INV0001", "INV0420" share "INV0", whose
  // digits go on: the prefix is "INV").
  while (prefix.length > 0) {
    const last = classOf(prefix[prefix.length - 1]);
    if (last === "other") break;
    if (values.some((v) => v.length > prefix.length && classOf(v[prefix.length]) === last)) prefix = prefix.slice(0, -1);
    else break;
  }
  // Fixed digits alone aren't a prefix (a year, a count).
  return /[^0-9]/.test(prefix) ? prefix : "";
}

/**
 * A shape that fits example values: their shared prefix, then runs of one kind of character with the lengths seen
 * (`ORD-AB123456`, `ORD-CD000001` → `ORD-` + 2 capital letters + 6 digits). Values that are all one built-in type
 * (email, UUID, card…) give that type. Used by "Make this a bite" (one value) and, later, by suggestions.
 */
export function inferShape(values: readonly string[]): InferredShape | null {
  const distinctValues = [...new Set(values.map((v) => v.trim()).filter((v) => v.length > 0 && v.length <= 128))].slice(0, 2_000);
  if (distinctValues.length === 0) return null;
  const distinct = distinctValues.length;
  const result = (recognizer: BiteRecognizer): InferredShape => {
    const compiled = compileOne({ id: 0, name: "inferred", recognizer });
    const matching = compiled ? distinctValues.filter((v) => biteMatchesWhole(compiled, v)).length : 0;
    const specific = recognizerProblem(recognizer) === null;
    return { recognizer, matching, distinct, specific, suggestable: specific && distinct >= 20 && matching / distinct >= 0.95 };
  };

  // A built-in type, when (nearly) every value is one.
  for (const type of ["uuid", "email", "card", "iban", "phone", "ip"] as const) {
    const r: BiteRecognizer = { kind: "builtin", type };
    const inferred = result(r);
    if (inferred.matching / distinct >= 0.95) return inferred;
  }

  // The shape comes from the largest group of values built alike (letters, digits and separators in the same order),
  // so a few odd values don't change it; they only count against how well it fits.
  const groups = new Map<string, string[]>();
  for (const v of distinctValues) {
    const signature = runsOf(v)
      .map((r) => (r.cls === "literal" ? `'${r.text}` : r.cls === "digit" ? "d" : "a"))
      .join("|");
    groups.set(signature, [...(groups.get(signature) ?? []), v]);
  }
  const group = [...groups.values()].sort((a, b) => b.length - a.length)[0];
  const prefix = sharedPrefix(group);
  if (group.some((v) => v.length === prefix.length)) return null;
  const rests = group.map((v) => runsOf(v.slice(prefix.length)));
  const shapeOf = (runs: Run[][]): ShapePart[] | null => {
    const n = runs[0].length;
    if (n === 0 || runs.some((r) => r.length !== n)) return null;
    const parts: ShapePart[] = [];
    for (let i = 0; i < n; i++) {
      const column = runs.map((r) => r[i]);
      if (column.some((r) => r.cls === "literal")) {
        if (!column.every((r) => r.cls === "literal" && r.text === column[0].text)) return null;
        parts.push({ literal: column[0].text });
        continue;
      }
      let chars = column[0].cls as ShapeChars;
      for (const r of column) chars = mergeClass(chars, r.cls as ShapeChars);
      parts.push({ chars, min: Math.min(...column.map((r) => r.len)), max: Math.max(...column.map((r) => r.len)) });
    }
    return parts;
  };
  let parts = shapeOf(rests);
  if (!parts) {
    // Runs that differ from value to value: one part over the rest, of the kinds of character seen.
    const rest = group.map((v) => v.slice(prefix.length));
    if (rest.some((r) => !/^[A-Za-z0-9]+$/.test(r))) return null;
    const all = rest.join("");
    const chars: ShapeChars = /^[0-9]+$/.test(all) ? "digit" : /^[A-Z]+$/.test(all) ? "upper" : /^[a-z]+$/.test(all) ? "lower" : /^[A-Za-z]+$/.test(all) ? "alpha" : "alnum";
    parts = [{ chars, min: Math.min(...rest.map((r) => r.length)), max: Math.max(...rest.map((r) => r.length)) }];
  }
  if (parts.length > MAX_PARTS) return null;
  // Long digit strings that all pass Luhn (account numbers, IMEIs) get the check, which also makes them specific.
  const allDigits = group.length >= 2 && group.every((v) => /^[0-9]{12,}$/.test(v));
  const check: BiteCheck | undefined = allDigits && group.every((v) => luhnValid(v)) ? "luhn" : undefined;
  return result({ kind: "shape", prefixes: prefix ? [prefix] : [], parts, ...(check ? { check } : {}) });
}

/**
 * Whether a selection could be one value to make a bite from: one token-like string (no spaces, 3 to 64 characters,
 * with a digit or a separator), so "Make this a bite" isn't offered for ordinary prose.
 */
export function looksLikeIdentifier(text: string): boolean {
  const t = text.trim();
  return t.length >= 3 && t.length <= 64 && !/\s/.test(t) && /[0-9]|[A-Za-z][-_.@:/#][A-Za-z0-9]/.test(t);
}

// ── Validating a bite ────────────────────────────────────────────────────────

const oneLine = (s: unknown, max: number): string | null => {
  if (typeof s !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return t && t.length <= max ? t : null;
};

/**
 * A draft from a request body, checked: the whole bite is refused with the first reason, so nothing half-valid is
 * saved. Templates are checked by the server too (`bites/template.ts`), which knows the engines.
 */
export function parseBiteDraft(raw: unknown): { draft: BiteDraft } | { error: string } {
  const b = raw as Partial<Record<keyof BiteDraft, unknown>> | null;
  if (!b || typeof b !== "object" || Array.isArray(b)) return { error: "Send the bite as a JSON object." };
  const name = oneLine(b.name, BITE_LIMITS.nameChars);
  if (!name) return { error: `Give it a name of up to ${BITE_LIMITS.nameChars} characters.` };
  const description = b.description === undefined ? "" : typeof b.description === "string" ? b.description.trim() : null;
  if (description === null || description.length > BITE_LIMITS.descriptionChars) return { error: `Keep the description under ${BITE_LIMITS.descriptionChars} characters.` };
  const problem = recognizerProblem(b.recognizer);
  if (problem) return { error: problem };
  const recognizer = normalizeRecognizer(b.recognizer as BiteRecognizer);
  const enabled = b.enabled === undefined ? true : b.enabled === true;
  if (b.enabled !== undefined && typeof b.enabled !== "boolean") return { error: "enabled is true or false." };
  const surfaces = b.surfaces === undefined ? [...BITE_SURFACES] : b.surfaces;
  if (!Array.isArray(surfaces) || surfaces.some((s) => !BITE_SURFACES.includes(s as BiteSurface))) return { error: `surfaces are some of ${BITE_SURFACES.join(", ")}.` };
  const columnsRaw = b.columns === undefined ? [] : b.columns;
  if (!Array.isArray(columnsRaw) || columnsRaw.length > BITE_LIMITS.columns) return { error: `Name at most ${BITE_LIMITS.columns} columns.` };
  const columns: BiteColumn[] = [];
  for (const c of columnsRaw as Array<Record<string, unknown>>) {
    const connection = oneLine(c?.connection, 128);
    const table = oneLine(c?.table, 128);
    const column = oneLine(c?.column, 128);
    const database = c?.database === undefined || c?.database === "" ? "" : oneLine(c?.database, 128);
    if (!connection || !table || !column || database === null) return { error: "A column needs its connection, table and column." };
    columns.push({ connection, database, table, column });
  }
  const lookupsRaw = b.lookups === undefined ? [] : b.lookups;
  if (!Array.isArray(lookupsRaw) || lookupsRaw.length > BITE_LIMITS.lookups) return { error: `Give at most ${BITE_LIMITS.lookups} lookups.` };
  if (recognizer.kind === "builtin" && recognizer.type === "ip" && lookupsRaw.length > 0) {
    return { error: "An IP address isn't looked up in a database: its card links out to an IP lookup site instead." };
  }
  const lookups: BiteLookup[] = [];
  for (const [i, l] of (lookupsRaw as Array<Record<string, unknown>>).entries()) {
    const parsed = parseBiteLookup(l, i);
    if ("error" in parsed) return parsed;
    lookups.push(parsed.lookup);
  }
  return { draft: { name, description: description ?? "", recognizer, enabled, surfaces: [...new Set(surfaces as BiteSurface[])], columns, lookups } };
}

/** One lookup from a request body (the editor's Try sends one alone). */
export function parseBiteLookup(l: Record<string, unknown> | null | undefined, index = 0): { lookup: BiteLookup } | { error: string } {
  const which = `Lookup ${index + 1}`;
  const connection = oneLine(l?.connection, 128);
  if (!connection) return { error: `${which}: pick a connection.` };
  const database = l?.database === undefined || l?.database === "" ? "" : oneLine(l?.database, 128);
  if (database === null) return { error: `${which}: the database name is one line.` };
  const sql = typeof l?.sql === "string" ? l.sql.trim().replace(/;\s*$/, "") : "";
  if (!sql) return { error: `${which}: write the query.` };
  if (sql.length > 4_000) return { error: `${which}: keep the query under 4,000 characters.` };
  const fieldsRaw = l?.fields === undefined ? [] : l.fields;
  if (!Array.isArray(fieldsRaw) || fieldsRaw.length > BITE_LIMITS.fields) return { error: `${which}: show at most ${BITE_LIMITS.fields} fields.` };
  const fields: BiteField[] = [];
  for (const f of fieldsRaw as Array<Record<string, unknown>>) {
    const column = oneLine(f?.column, 128);
    if (!column) return { error: `${which}: each field names a column.` };
    const label = oneLine(f?.label, 60) ?? column;
    fields.push({ column, label });
  }
  const t = l?.timeoutMs === undefined ? BITE_LIMITS.defaultTimeoutMs : l.timeoutMs;
  if (typeof t !== "number" || !Number.isInteger(t) || t < BITE_LIMITS.minTimeoutMs || t > BITE_LIMITS.maxTimeoutMs) {
    return { error: `${which}: the timeout is ${BITE_LIMITS.minTimeoutMs / 1000}–${BITE_LIMITS.maxTimeoutMs / 1000} seconds.` };
  }
  return { lookup: { connection, database: database ?? "", sql, fields, timeoutMs: t } };
}

/** A recognizer with only the fields its kind has. */
export function normalizeRecognizer(r: BiteRecognizer): BiteRecognizer {
  if (r.kind === "builtin") return { kind: "builtin", type: r.type };
  const extra = { ...(r.ignoreCase ? { ignoreCase: true } : {}), ...(r.check ? { check: r.check } : {}) };
  if (r.kind === "regex") return { kind: "regex", pattern: r.pattern, ...extra };
  return {
    kind: "shape",
    prefixes: [...r.prefixes],
    parts: r.parts.map((p) => ("literal" in p ? { literal: p.literal } : { chars: p.chars, min: p.min, max: p.max })),
    ...extra,
  };
}

/** The site an IP address's card links out to (the user's choice), opened only when the user clicks it. */
export const IP_LOOKUP_SITE = "whatismyipaddress.com";

/** Where an IP address's card links out to, opened only when the user clicks it. */
export function ipLookupUrl(ip: string): string {
  return `https://${IP_LOOKUP_SITE}/ip/${encodeURIComponent(ip)}`;
}

// ── The catalog (Settings → Bites' column picker, and the authoring chat) ───

/** A table the knowledge map's catalog knows, with its columns: names and types only, never a value. */
export interface BiteCatalogTable {
  connection: string;
  database: string;
  table: string;
  columns: Array<{ name: string; type: string }>;
}

export interface BiteCatalogResponse {
  /** False when there is no catalog to search: the knowledge map is off, or nothing has been catalogued yet. */
  available: boolean;
  /** Why not, in one line, when `available` is false. */
  reason?: string;
  tables: BiteCatalogTable[];
}
