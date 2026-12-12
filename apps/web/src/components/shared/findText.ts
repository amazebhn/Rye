/*
 * Find in a chat (FindBar.tsx, components/chat/ChatFind.tsx): the parts with no React and no DOM, so they are tested on
 * their own (packages/agent-core/tests/find-text.test.ts).
 *
 * A long chat draws only a window of its messages (MessageList), so a chat is searched as data: each message's text as
 * it reads (`findableText`), not what happens to be on screen. The page then highlights the same occurrences in what
 * is drawn, counting them the same way (`occurrences`, a case-insensitive literal match).
 */

import { plainContextLinks } from "@rye/shared";

/** One occurrence of the query in a message: the message's index, the n-th time in that message, and where. */
export interface FindMatch {
  index: number;
  occurrence: number;
  start: number;
  end: number;
}

/** More than this many matches are not counted: the bar says "999+". */
export const FIND_MAX_MATCHES = 999;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The query as a case-insensitive literal pattern, or null for nothing to find (empty or only spaces). */
export function findPattern(query: string): RegExp | null {
  if (!query.trim()) return null;
  return new RegExp(escapeRegExp(query), "giu");
}

/** Every non-overlapping occurrence of `pattern` in `text`, as [start, end) offsets, at most `limit`. */
export function occurrences(text: string, pattern: RegExp, limit = Infinity): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  pattern.lastIndex = 0;
  for (let m = pattern.exec(text); m && out.length < limit; m = pattern.exec(text)) {
    if (m[0].length === 0) {
      pattern.lastIndex++;
      continue;
    }
    out.push([m.index, m.index + m[0].length]);
  }
  return out;
}

/**
 * A message's Markdown as close to how it reads as is cheap to get, so a count agrees with what is drawn: a note or
 * chat link is its label (drawn as a pill), a link's address is dropped (only its text shows), and a block drawn as a
 * picture (```chart, ```ui, ```mermaid) is left out.
 */
export function findableText(markdown: string): string {
  return plainContextLinks(markdown)
    .replace(/^(`{3,}|~{3,})[ \t]*(chart|ui|mermaid)\b[^\n]*\n[\s\S]*?(?:^\1[ \t]*$\n?|(?![\s\S]))/gm, "")
    .replace(/(!?\[[^\]\n]*\])\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"\n]*")?\)/g, "$1");
}

/**
 * Every occurrence of `query` in `texts` (one per message, null for a message that isn't searched), in reading order,
 * at most `limit`. `capped` says some were left out.
 */
export function findMatches(texts: readonly (string | null | undefined)[], query: string, limit = FIND_MAX_MATCHES): { matches: FindMatch[]; capped: boolean } {
  const pattern = findPattern(query);
  const matches: FindMatch[] = [];
  if (!pattern) return { matches, capped: false };
  for (let index = 0; index < texts.length; index++) {
    const text = texts[index];
    if (!text) continue;
    const found = occurrences(text, pattern, limit - matches.length + 1);
    for (let k = 0; k < found.length; k++) {
      if (matches.length >= limit) return { matches, capped: true };
      matches.push({ index, occurrence: k, start: found[k][0], end: found[k][1] });
    }
  }
  return { matches, capped: false };
}

/** The first match in message `index` or after it, else the last one before it; -1 with no matches. */
export function firstMatchFrom(matches: readonly FindMatch[], index: number): number {
  if (matches.length === 0) return -1;
  const at = matches.findIndex((m) => m.index >= index);
  return at === -1 ? matches.length - 1 : at;
}

/** The next (`dir` 1) or previous (-1) match after `current`, wrapping round; -1 with no matches. */
export function stepMatch(count: number, current: number | null, dir: 1 | -1): number {
  if (count <= 0) return -1;
  if (current === null || current < 0 || current >= count) return dir === 1 ? 0 : count - 1;
  return (current + dir + count) % count;
}

/** "3 of 12", "12 found" with none chosen yet, "No results", or nothing while the field is empty. */
export function findCountLabel(query: string, count: number, current: number | null, capped = false): string {
  if (!query.trim()) return "";
  if (count === 0) return "No results";
  const total = capped ? `${count}+` : String(count);
  return current === null || current < 0 ? `${total} found` : `${current + 1} of ${total}`;
}

/** The keys a find bar's field answers. */
export interface FindKey {
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  isComposing?: boolean;
}

/**
 * What a key does in a find bar's field: Enter and ⌘G / Ctrl+G go to the next match, with Shift the previous one;
 * Escape closes. Anything else is the field's (null), and so is every key during an IME composition.
 */
export function findBarKey(key: FindKey, mac: boolean): "next" | "prev" | "close" | null {
  if (key.isComposing) return null;
  const mod = mac ? key.metaKey : key.ctrlKey;
  if (key.key === "Escape" && !key.metaKey && !key.ctrlKey && !key.altKey) return "close";
  if (key.key === "Enter" && !key.metaKey && !key.ctrlKey && !key.altKey) return key.shiftKey ? "prev" : "next";
  if (key.key.toLowerCase() === "g" && mod && !key.altKey) return key.shiftKey ? "prev" : "next";
  return null;
}

/** ⌘F (Ctrl+F elsewhere), with no other modifier: the keys that open a find bar. */
export function isFindShortcut(key: FindKey, mac: boolean): boolean {
  const mod = mac ? key.metaKey && !key.ctrlKey : key.ctrlKey && !key.metaKey;
  return Boolean(mod && !key.altKey && !key.shiftKey && key.key.toLowerCase() === "f");
}
