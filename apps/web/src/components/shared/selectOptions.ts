/**
 * The plain parts of SelectMenu (`SelectMenu.tsx`): which options a find field keeps and in what order, type-ahead on
 * a short list, and the rows a menu draws (group headings, rules before a "custom…" entry). No React, no DOM: tested
 * in `packages/agent-core/tests/select-menu.test.ts`. (Not `selectMenu.ts`: on a case-insensitive disk that is the
 * component's own name.)
 */

export interface SelectOption<T extends string = string> {
  value: T;
  /** The row's text in the menu, and on the trigger unless `triggerLabel` is given. */
  label: string;
  /** What the trigger shows when it differs from the row ("Europe/London" for a row "London" under "Europe"). */
  triggerLabel?: string;
  /** Quiet text at the row's right end: a model's size, "downloaded". */
  detail?: string;
  /** A second line under the label. */
  description?: string;
  /** The heading it sits under. Options of one group must be next to each other. */
  group?: string;
  disabled?: boolean;
  /** Why it is disabled: the row's second line and its tooltip. */
  reason?: string;
  /** A rule before it: a "custom…" entry ("Other model…") after the list. */
  separated?: boolean;
  /** More text the find field matches ("America/New_York" for a row "New York"). */
  keywords?: string;
}

export type SelectRow<T extends string = string> =
  | { kind: "heading"; label: string }
  | { kind: "separator" }
  | { kind: "option"; option: SelectOption<T> };

/** Past this many options the menu starts with a find field (time zones, Ollama models). */
export const FIND_FROM = 10;

/** Whether a list of `count` options gets a find field (`findAt`: the most a list may have without one). */
export function hasFindField(count: number, findAt = FIND_FROM): boolean {
  return count > findAt;
}

function fold(text: string): string {
  return text.toLowerCase().replace(/_/g, " ");
}

/** The words a find query is split into: lower case, an underscore read as a space. */
function queryWords(query: string): string[] {
  return fold(query).split(/\s+/).filter(Boolean);
}

/** Where the words of a label start ("Europe/London" → "europe", "london"). */
function wordStarts(text: string): string[] {
  return fold(text).split(/[\s/\-.:·()_]+/).filter(Boolean);
}

/**
 * The options a find query keeps: every word of the query somewhere in the label, the trigger's text, the detail, the
 * group or the keywords (case aside, `_` read as a space). Options with a word starting with the query's first word
 * come first, then the rest, each in the list's order. An empty query keeps everything as it is.
 */
export function filterOptions<T extends string>(options: ReadonlyArray<SelectOption<T>>, query: string): SelectOption<T>[] {
  const words = queryWords(query);
  if (words.length === 0) return [...options];
  const first = words[0];
  const starts: SelectOption<T>[] = [];
  const rest: SelectOption<T>[] = [];
  for (const o of options) {
    const hay = fold([o.label, o.triggerLabel, o.detail, o.group, o.keywords].filter(Boolean).join(" "));
    if (!words.every((w) => hay.includes(w))) continue;
    const begins = wordStarts([o.label, o.triggerLabel].filter(Boolean).join(" ")).some((w) => w.startsWith(first));
    (begins ? starts : rest).push(o);
  }
  return [...starts, ...rest];
}

/** The option Enter in the find field picks: the first one kept that isn't disabled. */
export function firstMatch<T extends string>(kept: ReadonlyArray<SelectOption<T>>): SelectOption<T> | null {
  return kept.find((o) => !o.disabled) ?? null;
}

/**
 * Type-ahead in a short list, as a native select does it: the next option (after `current`, wrapping) whose label
 * starts with what was typed in the last moment. A buffer of one letter typed again ("ss") steps through the options
 * starting with that letter. Disabled options are skipped. -1 when nothing starts with it.
 */
export function typeAheadIndex(
  options: ReadonlyArray<Pick<SelectOption, "label" | "disabled">>,
  buffer: string,
  current: number,
): number {
  const typed = buffer.toLowerCase();
  if (!typed || options.length === 0) return -1;
  const repeated = typed.length > 1 && [...typed].every((c) => c === typed[0]);
  const needle = repeated ? typed[0] : typed;
  // A longer buffer is still matching the option it found, so the search starts there; one letter moves on.
  const startAt = needle.length > 1 ? Math.max(current, 0) : current + 1;
  for (let step = 0; step < options.length; step++) {
    const i = (((startAt + step) % options.length) + options.length) % options.length;
    const o = options[i];
    if (!o.disabled && o.label.toLowerCase().startsWith(needle)) return i;
  }
  return -1;
}

/** The menu's rows: a heading where the group changes, a rule before a separated option (never first). */
export function selectRows<T extends string>(options: ReadonlyArray<SelectOption<T>>): SelectRow<T>[] {
  const rows: SelectRow<T>[] = [];
  let group: string | undefined;
  for (const option of options) {
    if (option.separated && rows.length > 0) rows.push({ kind: "separator" });
    if (option.group && option.group !== group) rows.push({ kind: "heading", label: option.group });
    group = option.group;
    rows.push({ kind: "option", option });
  }
  return rows;
}

/** What the trigger shows for a value: its option's trigger text, else its label, else the value itself. */
export function triggerText<T extends string>(options: ReadonlyArray<SelectOption<T>>, value: T): string {
  const o = options.find((x) => x.value === value);
  return o ? o.triggerLabel ?? o.label : value;
}
