/**
 * PII mode: finding personal data in text by its shape (docs/design/pii-mode.md §4.2).
 *
 * Every pattern is checked before it counts, because a bare regular expression masks far too much:
 * a card must pass the Luhn check and look like a card a network issues, an IBAN must pass mod 97,
 * an SSN must be in the ranges that are issued, an IP must parse. What can't be checked (a name, a
 * street) is not looked for here at all: in phase 1 those come only from database columns
 * (pii/columns.ts), and names in free text are phase 2's model.
 *
 * Pure functions, no state: the same text always gives the same spans, which is what keeps a
 * chat's tokenized history byte-stable from turn to turn.
 */

import type { PiiCustomPattern, PiiDateMode, PiiTypeKey } from "@rye/shared";

/** A stretch of text to replace with a token. */
export interface Span {
  start: number;
  end: number;
  /** The token type: "EMAIL", "CARD", a custom pattern's name. */
  type: string;
  /** The text found. */
  value: string;
  /** Not matched elsewhere as a known value: a date's month and day would turn up everywhere. */
  local?: boolean;
}

export interface CompiledPattern {
  type: string;
  regex: RegExp;
}

export interface DetectConfig {
  /** The built-in kinds that are on. */
  types: ReadonlySet<PiiTypeKey>;
  dates: PiiDateMode;
  custom: readonly CompiledPattern[];
}

const isDigit = (c: number) => c >= 48 && c <= 57;
const isAsciiAlnum = (c: number) => isDigit(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const digitsOf = (s: string) => s.replace(/\D/g, "");

/** Letters and digits of any script; what a value must not run into on either side. */
export function isWordChar(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const c = text.charCodeAt(index);
  if (c < 128) return isAsciiAlnum(c);
  return /[\p{L}\p{N}]/u.test(text[index]);
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return digits.length > 0 && sum % 10 === 0;
}

/** Whether the digits start like a card of a real network, at a length that network uses. */
function cardNetwork(digits: string): boolean {
  const n = digits.length;
  const p2 = Number(digits.slice(0, 2));
  const p4 = Number(digits.slice(0, 4));
  if (digits[0] === "4") return n === 13 || n === 16 || n === 19; // Visa
  if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return n === 16; // Mastercard
  if (p2 === 34 || p2 === 37) return n === 15; // American Express
  if (p4 === 6011 || p2 === 65 || (Number(digits.slice(0, 3)) >= 644 && Number(digits.slice(0, 3)) <= 649)) return n >= 16 && n <= 19; // Discover
  if (p4 >= 3528 && p4 <= 3589) return n >= 16 && n <= 19; // JCB
  if (p2 === 36 || p2 === 38 || (Number(digits.slice(0, 3)) >= 300 && Number(digits.slice(0, 3)) <= 305)) return n >= 14 && n <= 19; // Diners
  if (p2 === 62) return n >= 16 && n <= 19; // UnionPay
  return false;
}

export function cardValid(text: string): boolean {
  const digits = digitsOf(text);
  return digits.length >= 13 && digits.length <= 19 && !/^(\d)\1+$/.test(digits) && cardNetwork(digits) && luhnValid(digits);
}

/**
 * The card number in a run of digit groups. The run is usually the card itself; when other numbers
 * sit right beside it ("ref 004211 4111 1111 1111 1111 123"), it is the longest stretch of whole
 * groups that checks out.
 */
function cardsWithin(run: string): Array<{ start: number; value: string }> {
  if (cardValid(run)) return [{ start: 0, value: run }];
  const groups: Array<{ start: number; end: number }> = [];
  for (const g of run.matchAll(/\d+/g)) groups.push({ start: g.index, end: g.index + g[0].length });
  const out: Array<{ start: number; value: string }> = [];
  for (let i = 0; i < groups.length; i++) {
    // From each group, the longest stretch of 13 to 19 digits that is a card; then on from its end.
    let digits = 0;
    let found = -1;
    for (let j = i; j < groups.length; j++) {
      digits += groups[j].end - groups[j].start;
      if (digits > 19) break;
      if (digits >= 13 && cardValid(run.slice(groups[i].start, groups[j].end))) found = j;
    }
    if (found === -1) continue;
    out.push({ start: groups[i].start, value: run.slice(groups[i].start, groups[found].end) });
    i = found;
  }
  return out;
}

/** ISO 13616: move the first four characters to the end, letters become 10–35, and the number mod 97 is 1. */
export function ibanValid(text: string): boolean {
  const iban = text.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const moved = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < moved.length; i++) {
    const c = moved.charCodeAt(i);
    const value = c >= 65 ? c - 55 : c - 48;
    remainder = (value > 9 ? remainder * 100 + value : remainder * 10 + value) % 97;
  }
  return remainder === 1;
}

/** Areas 000, 666 and 900–999, group 00 and serial 0000 are never issued. */
export function ssnValid(text: string): boolean {
  const m = /^(\d{3})[- ](\d{2})[- ](\d{4})$/.exec(text.trim());
  if (!m) return false;
  const area = Number(m[1]);
  return area !== 0 && area !== 666 && area < 900 && m[2] !== "00" && m[3] !== "0000";
}

function ipv4Octets(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || (p.length > 1 && p[0] === "0")) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** A dotted quad, leaving out what names no one: loopback, 0.0.0.0, broadcast. */
export function ipv4Valid(text: string): boolean {
  const o = ipv4Octets(text);
  if (!o) return false;
  if (o[0] === 127 || o[0] === 0) return false;
  return !o.every((n) => n === 255);
}

/** Eight groups, or fewer with one "::"; an IPv4 tail is allowed. "::" and "::1" name no one. */
export function ipv6Valid(text: string): boolean {
  if (!text.includes(":") || /[^0-9a-fA-F:.]/.test(text)) return false;
  if (text === "::" || text === "::1") return false;
  const halves = text.split("::");
  if (halves.length > 2) return false;
  const groups = (part: string): string[] | null => {
    if (part === "") return [];
    const gs = part.split(":");
    return gs.some((g) => g === "") ? null : gs;
  };
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  if (!head || !tail) return false;
  const all = [...head, ...tail];
  let count = 0;
  for (let i = 0; i < all.length; i++) {
    const g = all[i];
    if (g.includes(".")) {
      if (i !== all.length - 1 || !ipv4Octets(g)) return false;
      count += 2;
    } else {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return false;
      count += 1;
    }
  }
  if (halves.length === 2) return count <= 7 && count >= 1;
  return count === 8;
}

function emailValid(text: string): boolean {
  const at = text.lastIndexOf("@");
  if (at < 1 || at > 64) return false;
  const local = text.slice(0, at);
  const domain = text.slice(at + 1);
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  if (labels.some((l) => l.length === 0 || l.length > 63 || l.startsWith("-") || l.endsWith("-"))) return false;
  return /^[A-Za-z]{2,}$/.test(labels[labels.length - 1]);
}

/**
 * Mail providers shared by millions of people: their name says nothing about whose address it is,
 * so an address there keeps its domain in view when emails are masked in parts. Any other domain
 * (a company's, or someone's own `janedoe.com`) is a token.
 */
const PUBLIC_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "rocketmail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "pm.me", "gmx.com", "gmx.net", "gmx.de", "web.de",
  "mail.com", "zoho.com", "yandex.com", "yandex.ru", "mail.ru", "qq.com", "163.com", "126.com", "fastmail.com", "hey.com", "tutanota.com",
  "comcast.net", "verizon.net", "att.net", "sbcglobal.net", "btinternet.com", "orange.fr", "free.fr", "laposte.net", "libero.it",
  "yahoo.co.uk", "yahoo.co.jp", "yahoo.fr", "hotmail.co.uk", "hotmail.fr", "outlook.fr", "live.co.uk", "naver.com", "daum.net",
]);

export function isPublicMailDomain(domain: string): boolean {
  return PUBLIC_MAIL_DOMAINS.has(domain.toLowerCase());
}

/** One piece of an email address: a token-worthy `part` of the name, the `domain`, or literal text (a separator, the @, a public domain). */
export type EmailPiece = { kind: "part" | "domain" | "literal"; text: string };

/**
 * An email address cut into the pieces it is masked as: the name before the @ split at `.`, `_`,
 * `-` and `+` (kept as written, between the parts), the @, and the domain. Joining the pieces gives
 * the address back exactly.
 */
export function emailPieces(email: string): EmailPiece[] {
  const at = email.lastIndexOf("@");
  const out: EmailPiece[] = [];
  for (const piece of email.slice(0, at).split(/([._+-]+)/)) {
    if (piece === "") continue;
    out.push({ kind: /^[._+-]+$/.test(piece) ? "literal" : "part", text: piece });
  }
  const domain = email.slice(at + 1);
  out.push({ kind: "literal", text: "@" });
  out.push({ kind: isPublicMailDomain(domain) ? "literal" : "domain", text: domain });
  return out;
}

/**
 * A phone number written so that it can only be one: a "+" and 8 to 15 digits, or a North American
 * number with separators ((202) 555-0143, 202-555-0143, 202.555.0143), whose area code and exchange
 * start with 2–9. Ten bare digits are not read as a phone: they are as often an id or a timestamp.
 */
export function phoneValid(text: string): boolean {
  const t = text.trim();
  const digits = digitsOf(t);
  if (t.startsWith("+")) return digits.length >= 8 && digits.length <= 15 && digits[0] !== "0";
  const national = digits.length === 11 && digits[0] === "1" ? digits.slice(1) : digits;
  return national.length === 10 && /[2-9]/.test(national[0]) && /[2-9]/.test(national[3]);
}

// ---------------------------------------------------------------------------
// Finding
// ---------------------------------------------------------------------------

const EMAIL_RE = /[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const PHONE_PLUS_RE = /\+\d[\d ().-]{6,22}\d/g;
const PHONE_NANP_RE = /(?:\b1[ .-])?(?:\(\d{3}\)[ ]?|\b\d{3}[ .-])\d{3}[ .-]\d{4}\b/g;
/** A whole run of digit groups (at least 13 digits); the card, if there is one, is looked for inside it. */
const CARD_RE = /\b\d(?:[ -]?\d){12,}\b/g;
const IBAN_RE = /\b[A-Za-z]{2}\d{2}(?:[ ]?[A-Za-z0-9]){11,30}\b/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const IPV4_RE = /\d{1,3}(?:\.\d{1,3}){3}/g;
/** A character an IPv6 address is written with; dots only after the first colon (an IPv4 tail). */
const isIpv6Char = (c: number, dots: boolean) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102) || c === 58 || (dots && c === 46);
const ISO_DATE_RE = /\b(\d{4})-(\d{2}-\d{2})(?!\d)/g;
const SLASH_DATE_RE = /\b(\d{1,2}[/.]\d{1,2})[/.](\d{4})\b/g;

function each(text: string, regex: RegExp, found: (match: RegExpExecArray) => void): void {
  regex.lastIndex = 0;
  for (let m = regex.exec(text); m !== null; m = regex.exec(text)) {
    if (m[0].length === 0) {
      regex.lastIndex++;
      continue;
    }
    found(m);
  }
}

/** Trailing sentence punctuation is not part of what was found ("…reach me at a@b.example."). */
function trimEnd(value: string): string {
  return value.replace(/[.,;:!?)\]}'"]+$/, "");
}

function validDay(monthDay: string, sep: string): boolean {
  const [a, b] = monthDay.split(sep).map(Number);
  return a >= 1 && b >= 1 && ((a <= 12 && b <= 31) || (a <= 31 && b <= 12));
}

/** Every span the patterns find, in no particular order and possibly overlapping (see `resolveSpans`). */
export function detect(text: string, cfg: DetectConfig): Span[] {
  const spans: Span[] = [];
  const add = (type: string, start: number, value: string, local?: boolean) => {
    if (value.length > 0) spans.push({ type, start, end: start + value.length, value, ...(local ? { local } : {}) });
  };
  // Cheap gates: most text has none of these characters, and most of these patterns never run.
  const hasDigit = /\d/.test(text);

  for (const p of cfg.custom) {
    each(text, p.regex, (m) => add(p.type, m.index, m[0]));
  }
  if (cfg.types.has("email") && text.includes("@")) {
    each(text, EMAIL_RE, (m) => {
      const value = trimEnd(m[0]);
      if (emailValid(value)) add("EMAIL", m.index, value);
    });
  }
  if (hasDigit) {
    if (cfg.types.has("iban")) {
      each(text, IBAN_RE, (m) => {
        // The pattern is greedy about spaces; take the longest prefix that checks out.
        const words = m[0].split(" ");
        for (let n = words.length; n > 0; n--) {
          const value = words.slice(0, n).join(" ");
          if (ibanValid(value)) {
            add("IBAN", m.index, value);
            break;
          }
        }
      });
    }
    if (cfg.types.has("card")) {
      each(text, CARD_RE, (m) => {
        for (const card of cardsWithin(m[0])) add("CARD", m.index + card.start, card.value);
      });
    }
    if (cfg.types.has("ssn")) {
      each(text, SSN_RE, (m) => {
        if (ssnValid(m[0])) add("SSN", m.index, m[0]);
      });
    }
    if (cfg.types.has("phone")) {
      each(text, PHONE_PLUS_RE, (m) => {
        const value = m[0].replace(/[ ().-]+$/, "");
        if (phoneValid(value) && !isWordChar(text, m.index - 1)) add("PHONE", m.index, value);
      });
      each(text, PHONE_NANP_RE, (m) => {
        if (phoneValid(m[0]) && !isDigit(text.charCodeAt(m.index - 1))) add("PHONE", m.index, m[0]);
      });
    }
    if (cfg.types.has("ip")) {
      if (text.includes(".")) {
        each(text, IPV4_RE, (m) => {
          const before = text.charCodeAt(m.index - 1);
          const after = text.charCodeAt(m.index + m[0].length);
          // Not the middle of a longer dotted number (a version, an OID) or of a word.
          if (isAsciiAlnum(before) || before === 46 || isAsciiAlnum(after)) return;
          if (after === 46 && isDigit(text.charCodeAt(m.index + m[0].length + 1))) return;
          if (ipv4Valid(m[0])) add("IP", m.index, m[0]);
        });
      }
      // By hand rather than by pattern: each run of address characters round a colon is looked at once.
      for (let colon = text.indexOf(":"); colon !== -1; ) {
        let start = colon;
        while (start > 0 && isIpv6Char(text.charCodeAt(start - 1), false)) start--;
        let end = colon + 1;
        while (end < text.length && isIpv6Char(text.charCodeAt(end), true)) end++;
        const value = text.slice(start, end).replace(/\.+$/, "");
        if (value.length >= 3 && value.length <= 45 && value.indexOf(":") !== value.lastIndexOf(":")) {
          if (!isWordChar(text, start - 1) && !isWordChar(text, start + value.length) && ipv6Valid(value)) add("IP", start, value);
        }
        colon = text.indexOf(":", end);
      }
    }
    if (cfg.dates === "all") {
      // The year stays readable; the month and day are what is masked ("2024-<DATE_k7_5>").
      each(text, ISO_DATE_RE, (m) => {
        if (validDay(m[2], "-")) add("DATE", m.index + 5, m[2], true);
      });
      each(text, SLASH_DATE_RE, (m) => {
        const sep = m[1].includes("/") ? "/" : ".";
        if (validDay(m[1], sep)) add("DATE", m.index, m[1], true);
      });
    }
  }
  return spans;
}

/**
 * The spans to act on: left to right, none overlapping. Where two overlap, the one that starts
 * first wins, then the longer, then the earlier in `spans` (callers put the surest finds first).
 */
export function resolveSpans(spans: Span[]): Span[] {
  const order = spans.map((s, i) => ({ s, i })).sort((a, b) => a.s.start - b.s.start || b.s.end - a.s.end || a.i - b.i);
  const out: Span[] = [];
  let end = -1;
  for (const { s } of order) {
    if (s.start < end) continue;
    out.push(s);
    end = s.end;
  }
  return out;
}

/** Whether the whole of `value` is one find of a pattern kind; which kind. Used to classify a column by its values. */
export function wholeValueKind(value: string): "email" | "phone" | "card" | "iban" | "ssn" | "ip" | null {
  const v = value.trim();
  if (!v || v.length > 80) return null;
  if (v.includes("@") && new RegExp(`^${EMAIL_RE.source}$`).test(v) && emailValid(v)) return "email";
  if (ssnValid(v)) return "ssn";
  if (/^\d(?:[ -]?\d){12,18}$/.test(v) && cardValid(v)) return "card";
  if (/^[A-Za-z]{2}\d{2}/.test(v) && ibanValid(v)) return "iban";
  if (ipv4Valid(v) || ipv6Valid(v)) return "ip";
  if (/^[+\d(][\d ().-]{6,22}\d$/.test(v) && phoneValid(v) && (v.startsWith("+") || /[ ().-]/.test(v))) return "phone";
  return null;
}

const CUSTOM_PATTERN_MAX = 500;

/** A custom pattern's token type: its name's letters, upper case ("Customer id" → CUSTOMERID). */
export function customTypeName(name: string): string {
  return name.replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 20);
}

/** Why a custom pattern can't be used, or null when it can. */
export function customPatternProblem(p: PiiCustomPattern, reserved: ReadonlySet<string>): string | null {
  const type = customTypeName(p.name ?? "");
  if (type.length < 2) return "Give it a name with at least two letters.";
  if (reserved.has(type)) return `"${type}" is the name of a built-in type. Choose another name.`;
  if (typeof p.pattern !== "string" || !p.pattern.trim()) return "Write a pattern.";
  if (p.pattern.length > CUSTOM_PATTERN_MAX) return `Keep the pattern under ${CUSTOM_PATTERN_MAX} characters.`;
  let regex: RegExp;
  try {
    regex = new RegExp(p.pattern, p.ignoreCase ? "gi" : "g");
  } catch (err) {
    return `Not a valid regular expression: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (regex.test("")) return "The pattern matches nothing at all (empty text), so it would match everywhere.";
  return null;
}

/** The usable ones of a list of custom patterns, compiled. Broken ones are left out. */
export function compilePatterns(patterns: readonly PiiCustomPattern[], reserved: ReadonlySet<string>): CompiledPattern[] {
  const out: CompiledPattern[] = [];
  for (const p of patterns) {
    if (customPatternProblem(p, reserved) !== null) continue;
    out.push({ type: customTypeName(p.name), regex: new RegExp(p.pattern, p.ignoreCase ? "gi" : "g") });
  }
  return out;
}
