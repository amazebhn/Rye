/**
 * Pure checks for values that have a checkable shape: card numbers (Luhn and a real network's prefix and length),
 * IBANs (mod 97), US SSNs, IP addresses, email addresses and phone numbers, and the word boundary a whole value
 * stands between.
 *
 * Shared by PII mode (`pii/detectors.ts`, which masks such values on their way to a model) and Bites
 * (`bites.ts`, which underlines them on the user's screen), so the browser and the server recognise exactly the
 * same things. No state: the same text always gives the same answer.
 */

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
 * ISO 7064 mod 97-10 over letters and digits (letters count as 10–35): the number the characters spell, mod 97, is 1.
 * Characters other than letters and digits (spaces, hyphens) are skipped. False when there is nothing to check.
 */
export function mod97Valid(text: string): boolean {
  const chars = text.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (chars.length < 2) return false;
  let remainder = 0;
  for (let i = 0; i < chars.length; i++) {
    const c = chars.charCodeAt(i);
    const value = c >= 65 ? c - 55 : c - 48;
    remainder = (value > 9 ? remainder * 100 + value : remainder * 10 + value) % 97;
  }
  return remainder === 1;
}

/** ISO 13616: move the first four characters to the end, letters become 10–35, and the number mod 97 is 1. */
export function ibanValid(text: string): boolean {
  const iban = text.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  return mod97Valid(iban.slice(4) + iban.slice(0, 4));
}

/** Areas 000, 666 and 900–999, group 00 and serial 0000 are never issued. */
export function ssnValid(text: string): boolean {
  const m = /^(\d{3})[- ](\d{2})[- ](\d{4})$/.exec(text.trim());
  if (!m) return false;
  const area = Number(m[1]);
  return area !== 0 && area !== 666 && area < 900 && m[2] !== "00" && m[3] !== "0000";
}

export function ipv4Octets(text: string): number[] | null {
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

export function emailValid(text: string): boolean {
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

/** The longest pattern a user may write (a PII custom pattern, a bite's regex). */
export const PATTERN_MAX_CHARS = 500;

/**
 * Why a regular expression the user wrote can't be used, or null when it can: it must compile, stay under
 * `PATTERN_MAX_CHARS` and not match empty text (it would match everywhere). PII mode's custom patterns and a bite's
 * regex recognizer both use this; a bite adds its own refusals on top (`regexRecognizerProblem` in bites.ts).
 */
export function regexPatternProblem(pattern: unknown, ignoreCase = false): string | null {
  if (typeof pattern !== "string" || !pattern.trim()) return "Write a pattern.";
  if (pattern.length > PATTERN_MAX_CHARS) return `Keep the pattern under ${PATTERN_MAX_CHARS} characters.`;
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, ignoreCase ? "gi" : "g");
  } catch (err) {
    return `Not a valid regular expression: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (regex.test("")) return "The pattern matches nothing at all (empty text), so it would match everywhere.";
  return null;
}
