/**
 * Operations over stored results — paging, filtering, sorting and aggregation
 * run server-side so the agent pays context only for the answer, not the data.
 */

import { getResult, saveResult, saveTextResult, TEXT_COLUMN, INLINE_ROW_LIMIT, INLINE_CHAR_LIMIT } from "./store.js";
import type { StoredResult } from "./store.js";

export type FilterOp = "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains" | "not_contains" | "is_null" | "not_null";

export interface Filter {
  column: string;
  op: FilterOp;
  value?: unknown;
}

export interface Sort {
  column: string;
  direction?: "asc" | "desc";
}

/**
 * A stored table's reference shows its first rows: as many as fit this much text, between these counts. It
 * used to be five whatever their size, so a 30-row answer needed a second call to be seen at all.
 */
const PREVIEW_ROWS_MIN = 5;
const PREVIEW_ROWS_MAX = 50;
const PREVIEW_CHARS = 6_000;
/** The most lines of a stored text result (a tool's long output) one read returns. */
const TEXT_PAGE_LIMIT = 400;
const MAX_CELL = 120;

function cell(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (value instanceof Date) {
    return isNaN(value.getTime())
      ? "0000-00-00 00:00:00"
      : value.toISOString().replace(/\.\d{3}Z$/, "").replace("T", " ");
  }
  const raw = typeof value === "object" ? JSON.stringify(value) : String(value);
  const clipped = raw.length > MAX_CELL ? `${raw.slice(0, MAX_CELL)}…` : raw;
  return clipped.replace(/\|/g, "\\|");
}

export function formatTable(columns: string[], rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return "(no rows)";
  const header = `| ${columns.join(" | ")} |`;
  const sep = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map((r) => `| ${columns.map((c) => cell(r[c])).join(" | ")} |`);
  return [header, sep, ...body].join("\n");
}

function renderRows(result: StoredResult, rows: Record<string, unknown>[], columns: string[]): string {
  if (result.kind === "text") return rows.map((r) => String(r[TEXT_COLUMN] ?? "")).join("\n");
  return formatTable(columns, rows);
}

/** Should this output be stored by reference rather than inlined? */
export function shouldStore(rowCount: number, rendered: string): boolean {
  return rowCount > INLINE_ROW_LIMIT || rendered.length > INLINE_CHAR_LIMIT;
}

/** Compact summary the agent sees instead of the full data. */
export function formatReference(result: StoredResult): string {
  const total = result.rows.length;
  const unit = result.kind === "text" ? "line" : "row";

  // As many leading rows as fit the preview's room.
  let shown = Math.min(PREVIEW_ROWS_MIN, total);
  while (shown < Math.min(PREVIEW_ROWS_MAX, total) && renderRows(result, result.rows.slice(0, shown + 1), result.columns).length <= PREVIEW_CHARS) shown++;
  const preview = result.rows.slice(0, shown);
  const all = shown === total;

  const lines = [
    `${total.toLocaleString()} ${unit}${total === 1 ? "" : "s"} returned — stored as result \`${result.id}\`.`,
    all
      ? `The user sees it as a table. All of it is below.`
      : `The full data is held server-side and shown to the user as a table; only its first ${unit}s are in your context.`,
    "",
  ];

  if (result.kind === "table") {
    lines.push(`Columns: ${result.columns.join(", ")}`, "");
  }

  lines.push(
    all ? `All ${total.toLocaleString()} ${unit}s:` : `First ${shown} of ${total.toLocaleString()}:`,
    renderRows(result, preview, result.columns),
    "",
    all
      ? `To filter, sort or total it, call result_query_tool or result_aggregate_tool with result_id="${result.id}".`
      : `To work with the rest WITHOUT loading it all: call result_query_tool (filter/sort/select/page) or ` +
        `result_aggregate_tool (count/sum/avg/min/max, optionally grouped) with result_id="${result.id}". ` +
        `Only request the rows you actually need.`,
    `[rye:result:${result.id}]`
  );

  return lines.join("\n");
}

/** Store output and return a reference, or return it inline when it's small. */
export function storeOrInline(opts: {
  sessionId?: string;
  source: string;
  label: string;
  columns: string[];
  rows: Record<string, unknown>[];
}): string {
  const rendered = formatTable(opts.columns, opts.rows);
  if (!shouldStore(opts.rows.length, rendered)) return rendered;
  const stored = saveResult({ ...opts, kind: "table" });
  return formatReference(stored);
}

/** Same for plain-text tool output such as log dumps or search hits. */
export function storeOrInlineText(source: string, label: string, text: string, sessionId?: string): string {
  const lineCount = text.split("\n").length;
  if (!shouldStore(lineCount, text)) return text;
  return formatReference(saveTextResult(source, label, text, sessionId));
}

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
  return String(a).localeCompare(String(b));
}

function matches(row: Record<string, unknown>, filter: Filter): boolean {
  const value = row[filter.column];
  switch (filter.op) {
    case "eq": return String(value) === String(filter.value);
    case "ne": return String(value) !== String(filter.value);
    case "gt": return compare(value, filter.value) > 0;
    case "gte": return compare(value, filter.value) >= 0;
    case "lt": return compare(value, filter.value) < 0;
    case "lte": return compare(value, filter.value) <= 0;
    case "contains": return String(value ?? "").toLowerCase().includes(String(filter.value ?? "").toLowerCase());
    case "not_contains": return !String(value ?? "").toLowerCase().includes(String(filter.value ?? "").toLowerCase());
    case "is_null": return value === null || value === undefined;
    case "not_null": return value !== null && value !== undefined;
    default: return true;
  }
}

export function queryResult(args: {
  result_id: string;
  columns?: string[];
  filters?: Filter[];
  sort?: Sort;
  offset?: number;
  limit?: number;
}, sessionId?: string): string {
  const result = getResult(args.result_id, sessionId);
  if (!result) return `No stored result with id "${args.result_id}". It may have expired.`;

  // Each row with its place in the stored output: a text result's lines are found (a filter) and then read
  // around (an offset), which needs the line's number.
  let rows = result.rows.map((row, i) => ({ row, n: i + 1 }));
  const filtered = (args.filters ?? []).length > 0;
  for (const filter of args.filters ?? []) {
    if (!result.columns.includes(filter.column)) {
      return `Unknown column "${filter.column}". Available: ${result.columns.join(", ")}.`;
    }
    rows = rows.filter((r) => matches(r.row, filter));
  }

  if (args.sort) {
    if (!result.columns.includes(args.sort.column)) {
      return `Unknown sort column "${args.sort.column}". Available: ${result.columns.join(", ")}.`;
    }
    const dir = args.sort.direction === "desc" ? -1 : 1;
    rows = [...rows].sort((a, b) => dir * compare(a.row[args.sort!.column], b.row[args.sort!.column]));
  }

  const text = result.kind === "text";
  const matched = rows.length;
  const offset = Math.max(args.offset ?? 0, 0);
  // Lines are short next to table rows: a text result (a tool's long output) reads in bigger pages.
  const limit = Math.min(Math.max(args.limit ?? (text ? 100 : 20), 1), text ? TEXT_PAGE_LIMIT : 200);
  const page = rows.slice(offset, offset + limit);
  const end = offset + page.length;
  const more = end < matched ? ` (call again with offset=${end} for more)` : "";

  if (text) {
    // Found lines carry their number in the stored output ("532: …"); a plain read is the output as it was.
    const body = page.map((r) => (filtered ? `${r.n}: ` : "") + String(r.row[TEXT_COLUMN] ?? "")).join("\n");
    const header = filtered
      ? `${matched.toLocaleString()} line(s) matched; showing ${offset + 1}–${end}${more}. Each starts with its line number: to read around one, call again without filters and offset = that number minus a few.`
      : `Lines ${offset + 1}–${end} of ${matched.toLocaleString()}${more}`;
    return `${header}\n\n${body}`;
  }

  const columns = args.columns?.length
    ? args.columns.filter((c) => result.columns.includes(c))
    : result.columns;
  if (columns.length === 0) return `None of the requested columns exist. Available: ${result.columns.join(", ")}.`;

  const shown = page.map((r) => Object.fromEntries(columns.map((c) => [c, r.row[c]])));
  const header = `${matched.toLocaleString()} row(s) matched; showing ${offset + 1}–${end}${more}`;

  return `${header}\n\n${renderRows(result, shown, columns)}`;
}

export type AggregateOp = "count" | "sum" | "avg" | "min" | "max";

export function aggregateResult(args: {
  result_id: string;
  op: AggregateOp;
  column?: string;
  group_by?: string;
  filters?: Filter[];
  limit?: number;
}, sessionId?: string): string {
  const result = getResult(args.result_id, sessionId);
  if (!result) return `No stored result with id "${args.result_id}". It may have expired.`;

  if (args.op !== "count" && !args.column) return `Column is required for op "${args.op}".`;
  for (const col of [args.column, args.group_by]) {
    if (col && !result.columns.includes(col)) {
      return `Unknown column "${col}". Available: ${result.columns.join(", ")}.`;
    }
  }

  let rows = result.rows;
  for (const filter of args.filters ?? []) {
    rows = rows.filter((r) => matches(r, filter));
  }

  const compute = (group: Record<string, unknown>[]): string => {
    if (args.op === "count") return String(group.length);
    const nums = group
      .map((r) => Number(r[args.column!]))
      .filter((n) => !Number.isNaN(n));
    if (nums.length === 0) return "n/a";
    switch (args.op) {
      case "sum": return String(nums.reduce((a, b) => a + b, 0));
      case "avg": return (nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(4).replace(/\.?0+$/, "");
      case "min": return String(Math.min(...nums));
      case "max": return String(Math.max(...nums));
    }
  };

  const label = args.op === "count" ? "count" : `${args.op}(${args.column})`;

  if (!args.group_by) {
    return `${label} over ${rows.length.toLocaleString()} row(s): ${compute(rows)}`;
  }

  const groups = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const key = cell(row[args.group_by]);
    const bucket = groups.get(key) ?? [];
    bucket.push(row);
    groups.set(key, bucket);
  }

  const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
  const entries = [...groups.entries()]
    .map(([key, group]) => ({ key, value: compute(group) }))
    .sort((a, b) => compare(b.value, a.value))
    .slice(0, limit);

  const body = formatTable(
    [args.group_by, label],
    entries.map((e) => ({ [args.group_by!]: e.key, [label]: e.value }))
  );
  return `${groups.size.toLocaleString()} group(s)${groups.size > limit ? `, showing top ${limit}` : ""}:\n\n${body}`;
}
