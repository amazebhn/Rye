/**
 * Typing a note on the board, Wren's way, on Rye's Markdown source (plain functions, tested from packages/agent-core/
 * tests/boards-web.test.ts): ⌘B, ⌘I and ⌘⇧X wrap the selection (`wrapSelection`), Enter carries a list on and an
 * empty item ends it (`continueList`), Tab and Shift+Tab indent list lines (`indentLines`), and a task's box on a
 * note's face ticks without opening it (`toggleTask`). Each returns the new text and selection, or null to leave the
 * key to the text box.
 */

export interface TextEdit {
  value: string;
  start: number;
  end: number;
}

/** A list item's start: indent, marker (`-`, `*`, `+`, `1.`, `1)`), space, and a task's box. */
const ITEM = /^(\s*)([-*+]|\d+[.)])(\s+)(\[[ xX]\]\s+)?/;
/** Fenced code: no lists or tasks inside. */
const FENCE = /^\s*(```|~~~)/;

/**
 * The text with its `index`th task box (0-based, in reading order, outside fenced code) ticked or unticked; null when
 * there is no such task.
 */
export function toggleTask(text: string, index: number): string | null {
  const lines = text.split("\n");
  let n = 0;
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (FENCE.test(lines[i])) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])/.exec(lines[i]);
    if (!m) continue;
    if (n++ === index) {
      lines[i] = `${m[1]}${m[2] === " " ? "x" : " "}${m[3]}${lines[i].slice(m[0].length)}`;
      return lines.join("\n");
    }
  }
  return null;
}

/** `mark` round the selection (or taken off it, when it is already round it); with nothing selected, an empty pair. */
export function wrapSelection(value: string, start: number, end: number, mark: string): TextEdit {
  const k = mark.length;
  const inside = value.slice(start, end);
  if (inside.length >= 2 * k && inside.startsWith(mark) && inside.endsWith(mark)) {
    const bare = inside.slice(k, inside.length - k);
    return { value: value.slice(0, start) + bare + value.slice(end), start, end: start + bare.length };
  }
  if (value.slice(start - k, start) === mark && value.slice(end, end + k) === mark) {
    return { value: value.slice(0, start - k) + inside + value.slice(end + k), start: start - k, end: end - k };
  }
  return { value: value.slice(0, start) + mark + inside + mark + value.slice(end), start: start + k, end: end + k };
}

/**
 * Enter at the end of a list item: a new item with the same marker (the next number, an empty box); on an item with
 * nothing written, the marker is taken off and the list ends. Null anywhere else (the text box's own new line).
 */
export function continueList(value: string, caret: number): TextEdit | null {
  const lineStart = value.lastIndexOf("\n", caret - 1) + 1;
  const nl = value.indexOf("\n", caret);
  const lineEnd = nl === -1 ? value.length : nl;
  if (value.slice(caret, lineEnd).trim()) return null;
  const line = value.slice(lineStart, lineEnd);
  const m = ITEM.exec(line);
  if (!m) return null;
  if (!line.slice(m[0].length).trim()) {
    // An empty item: end the list here.
    const next = value.slice(0, lineStart) + value.slice(lineEnd);
    return { value: next, start: lineStart, end: lineStart };
  }
  const num = /^(\d+)([.)])$/.exec(m[2]);
  const marker = num ? `${Number(num[1]) + 1}${num[2]}` : m[2];
  const insert = `\n${m[1]}${marker}${m[3]}${m[4] ? "[ ] " : ""}`;
  const next = value.slice(0, caret) + insert + value.slice(caret);
  const at = caret + insert.length;
  return { value: next, start: at, end: at };
}

/**
 * The keys a note's text box takes: ⌘B, ⌘I and ⌘⇧X wrap the selection, Enter carries a list on (an empty item ends
 * it), Tab and Shift+Tab indent list lines. Null: the key is the text box's own.
 */
export function noteKeyEdit(e: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }, value: string, start: number, end: number): TextEdit | null {
  const mod = (e.metaKey || e.ctrlKey) && !e.altKey;
  const key = e.key.toLowerCase();
  if (mod && !e.shiftKey && key === "b") return wrapSelection(value, start, end, "**");
  if (mod && !e.shiftKey && key === "i") return wrapSelection(value, start, end, "*");
  if (mod && e.shiftKey && key === "x") return wrapSelection(value, start, end, "~~");
  if (e.key === "Enter" && !mod && !e.shiftKey && !e.altKey && start === end) return continueList(value, start);
  if (e.key === "Tab" && !mod && !e.altKey) return indentLines(value, start, end, e.shiftKey);
  return null;
}

/** Tab (or Shift+Tab) on list lines: every line the selection touches moved in (out) two spaces. Null off a list. */
export function indentLines(value: string, start: number, end: number, out: boolean): TextEdit | null {
  const first = value.lastIndexOf("\n", start - 1) + 1;
  const nl = value.indexOf("\n", end > start && value[end - 1] === "\n" ? end - 1 : end);
  const last = nl === -1 ? value.length : nl;
  const lines = value.slice(first, last).split("\n");
  if (!lines.every((l) => ITEM.test(l) || !l.trim())) return null;
  let shiftStart = 0;
  let shift = 0;
  const moved = lines.map((l, i) => {
    if (!l.trim()) return l;
    const by = out ? -Math.min(2, l.length - l.trimStart().length) : 2;
    if (i === 0) shiftStart = by;
    shift += by;
    return by >= 0 ? " ".repeat(by) + l : l.slice(-by);
  });
  if (!shift) return null;
  const next = value.slice(0, first) + moved.join("\n") + value.slice(last);
  return { value: next, start: Math.max(first, start + shiftStart), end: Math.max(first, end + shift) };
}
