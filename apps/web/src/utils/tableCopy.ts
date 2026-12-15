/**
 * A table as text for the clipboard, in the format chosen in Settings → General ("Copy tables as", utils/tablePrefs.ts).
 * Every "copy table" button goes through `tableText`: a reply's table, a stored query result in a tool row and in the
 * Artifacts panel. Pure, so it is tested from packages/agent-core/tests/table-copy.test.ts.
 */

export type TableCopyFormat = "tsv" | "csv" | "markdown" | "json";

/** `label` is the segmented control's; `name` says it in full (a button's tooltip: "Copy as tab-separated"). */
export const TABLE_COPY_FORMATS: ReadonlyArray<{ value: TableCopyFormat; label: string; name: string }> = [
  { value: "tsv", label: "Tabs", name: "tab-separated" },
  { value: "csv", label: "CSV", name: "CSV" },
  { value: "markdown", label: "Markdown", name: "Markdown" },
  { value: "json", label: "JSON", name: "JSON" },
];

/** Tab-separated: what a spreadsheet pastes into cells, and what copying a range from one gives. */
export const DEFAULT_TABLE_COPY_FORMAT: TableCopyFormat = "tsv";

export function isTableCopyFormat(value: unknown): value is TableCopyFormat {
  return TABLE_COPY_FORMATS.some((f) => f.value === value);
}

/** "Copy as CSV", for a button's tooltip and accessible name. */
export function copyTableLabel(format: TableCopyFormat): string {
  return `Copy as ${TABLE_COPY_FORMATS.find((f) => f.value === format)?.name ?? format}`;
}

/** A value as one line of text: nothing for null, ISO for a date, JSON for an object. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/**
 * A spreadsheet runs a pasted cell starting with = + - @ as a formula (and one starting with a tab or a carriage
 * return can be read as one), so such a cell is written with a leading ' that keeps it text. Numbers ("-3.5") are
 * left alone.
 */
function spreadsheetSafe(text: string): string {
  return /^[=+\-@\t\r]/.test(text) && !/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text) ? `'${text}` : text;
}

/** RFC 4180: a field holding a comma, quote or line break is quoted, quotes doubled. */
function csvField(value: unknown): string {
  const text = spreadsheetSafe(cellText(value));
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** As spreadsheets copy it: a field holding a tab, quote or line break is quoted, quotes doubled. */
function tsvField(value: unknown): string {
  const text = spreadsheetSafe(cellText(value));
  return /["\t\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One Markdown table cell: pipes escaped, line breaks as <br> (a cell is one line). */
function markdownField(value: unknown): string {
  return cellText(value)
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r\n?|\n/g, "<br>")
    .trim();
}

/** Column names as object keys: a blank one is named by its place, a repeat numbered ("total (2)"). */
export function uniqueColumnNames(columns: string[]): string[] {
  const seen = new Map<string, number>();
  return columns.map((name, index) => {
    const base = name.trim() || `Column ${index + 1}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base} (${count + 1})`;
  });
}

/**
 * The table as text. `rows` are arrays in the columns' order (use `rowsOf` for records). JSON keeps each value's own
 * type (null stays null, a number a number); the other formats write null as an empty cell.
 */
export function tableText(format: TableCopyFormat, columns: string[], rows: unknown[][]): string {
  const width = Math.max(columns.length, ...rows.map((r) => r.length));
  const pad = (row: unknown[]) => Array.from({ length: width }, (_, i) => row[i]);
  const header = pad(columns).map((c) => c ?? "");
  switch (format) {
    case "csv":
      return [header, ...rows.map(pad)].map((row) => row.map(csvField).join(",")).join("\r\n") + "\r\n";
    case "tsv":
      return [header, ...rows.map(pad)].map((row) => row.map(tsvField).join("\t")).join("\n");
    case "markdown": {
      if (width === 0) return "";
      const line = (row: unknown[]) => `| ${row.map(markdownField).join(" | ")} |`;
      return [line(header), `| ${header.map(() => "---").join(" | ")} |`, ...rows.map((r) => line(pad(r)))].join("\n");
    }
    case "json": {
      const keys = uniqueColumnNames(header.map((c) => cellText(c)));
      const objects = rows.map((row) => Object.fromEntries(keys.map((key, i) => [key, jsonValue(row[i])])));
      return JSON.stringify(objects, null, 2);
    }
  }
}

function jsonValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "bigint") return value.toString();
  return value;
}

/** Records (a stored result's rows) as arrays in the columns' order. */
export function rowsOf(columns: string[], rows: Record<string, unknown>[]): unknown[][] {
  return rows.map((row) => columns.map((column) => row[column]));
}

/** A drawn table's cells as text, header row first (a reply's table, in the order it is sorted on screen). */
export function domTableCells(table: HTMLTableElement | null): { columns: string[]; rows: string[][] } | null {
  if (!table || table.rows.length === 0) return null;
  const cells = Array.from(table.rows).map((row) => Array.from(row.cells).map((cell) => cell.textContent?.trim() ?? ""));
  return { columns: cells[0], rows: cells.slice(1) };
}
