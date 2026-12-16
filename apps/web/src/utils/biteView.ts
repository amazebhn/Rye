import {
  BITE_LIMITS,
  findBites,
  shapeLabel,
  type BiteBuiltinType,
  type BiteCell,
  type BiteContext,
  type BiteLookupError,
  type BiteLookupResult,
  type BiteSurface,
  type BiteView,
  type CompiledBites,
} from "@rye/shared";

/*
 * The pure parts of Bites in the web app (docs/design/bites.md §3, §4): marking values in a reply's Markdown, and what
 * the card shows. No React and no fetch, so they are tested in packages/agent-core/tests/bites-web.test.ts.
 */

// ── Marking values in Markdown ───────────────────────────────────────────────

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName?: string; hProperties?: Record<string, string>; hChildren?: MarkdownNode[] };
}

/** The attributes a marked value carries (`remarkBites`), read by `ANSWER_COMPONENTS.span` in MessageList. */
export const BITE_ATTR = "data-bite";
export const BITE_VALUE_ATTR = "data-bite-value";

export interface RemarkBitesOptions {
  compiled: CompiledBites;
  /** The bites allowed on this surface, by id. */
  allowed: (id: number) => boolean;
}

const SKIP = new Set(["link", "linkReference", "code", "html", "definition", "contextLink", "agentMention", "taskRef", "biteMark"]);

const mark = (id: number, value: string, children: MarkdownNode[]): MarkdownNode => ({
  type: "biteMark",
  data: { hName: "span", hProperties: { [BITE_ATTR]: String(id), [BITE_VALUE_ATTR]: value } },
  children,
});

/**
 * A remark plugin marking bite values in a reply: prose and table cells (text nodes, after the task, link and agent
 * plugins), and an inline code span whose whole text is one value. Never fenced code, a link or another plugin's
 * pill. IP addresses only in tables and inline code (§3.4). At most `BITE_LIMITS.marksPerReply` marks, and nothing
 * past the first `BITE_LIMITS.scanChars` characters of text.
 */
export function remarkBites(options?: RemarkBitesOptions) {
  return (tree: MarkdownNode) => {
    if (!options || options.compiled.bites.length === 0) return;
    const only = (b: { id: number }) => options.allowed(b.id);
    let marks = 0;
    let scanned = 0;
    const visit = (parent: MarkdownNode, context: BiteContext) => {
      const children = parent.children;
      if (!children) return;
      const next: MarkdownNode[] = [];
      for (const node of children) {
        if (marks >= BITE_LIMITS.marksPerReply || scanned >= BITE_LIMITS.scanChars || SKIP.has(node.type)) {
          next.push(node);
          continue;
        }
        if (node.type === "inlineCode" && node.value) {
          scanned += node.value.length;
          const [hit] = findBites(node.value, options.compiled, { context: "code", max: 1, only, maxChars: node.value.length });
          if (hit && hit.start === 0 && hit.end === node.value.length) {
            marks++;
            next.push(mark(hit.bite.id, hit.value, [node]));
          } else next.push(node);
          continue;
        }
        if (node.type !== "text" || !node.value) {
          visit(node, node.type === "tableCell" ? "table" : context);
          next.push(node);
          continue;
        }
        const text = node.value;
        const room = BITE_LIMITS.scanChars - scanned;
        scanned += text.length;
        const hits = findBites(text, options.compiled, { context, max: BITE_LIMITS.marksPerReply - marks, only, maxChars: Math.min(text.length, room) });
        if (hits.length === 0) {
          next.push(node);
          continue;
        }
        let last = 0;
        for (const hit of hits) {
          if (hit.start > last) next.push({ type: "text", value: text.slice(last, hit.start) });
          next.push(mark(hit.bite.id, hit.value, [{ type: "text", value: hit.value }]));
          last = hit.end;
          marks++;
        }
        if (last < text.length) next.push({ type: "text", value: text.slice(last) });
      }
      parent.children = next;
    };
    visit(tree, "prose");
  };
}

/** Pieces of plain text and bite values, for the user's own messages (no Markdown there). */
export function splitBites(text: string, compiled: CompiledBites, allowed: (id: number) => boolean): Array<string | { bite: number; value: string }> {
  if (compiled.bites.length === 0 || !text) return [text];
  const hits = findBites(text, compiled, { context: "message", max: BITE_LIMITS.marksPerReply, only: (b) => allowed(b.id) });
  if (hits.length === 0) return [text];
  const out: Array<string | { bite: number; value: string }> = [];
  let last = 0;
  for (const hit of hits) {
    if (hit.start > last) out.push(text.slice(last, hit.start));
    out.push({ bite: hit.bite.id, value: hit.value });
    last = hit.end;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Whether a bite underlines on a surface here: it is on, it lists the surface, and this environment can look it up. */
export const underlinesOn = (bite: BiteView, surface: BiteSurface) => bite.underline && bite.surfaces.includes(surface);

// ── The card ─────────────────────────────────────────────────────────────────

export type CardState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "found"; result: BiteLookupResult }
  | { kind: "empty"; result: BiteLookupResult }
  | { kind: "error"; error: BiteLookupError }
  | { kind: "ip" }
  | { kind: "none" };

/** What the card shows for a bite before, during and after its lookup. */
export function cardState(bite: Pick<BiteView, "recognizer" | "lookups">, lookup: { loading: boolean; result?: BiteLookupResult; error?: BiteLookupError } | null): CardState {
  if (bite.recognizer.kind === "builtin" && bite.recognizer.type === "ip") return { kind: "ip" };
  if (bite.lookups.length === 0) return { kind: "none" };
  if (!lookup) return { kind: "idle" };
  if (lookup.loading) return { kind: "loading" };
  if (lookup.error) return { kind: "error", error: lookup.error };
  if (lookup.result) return lookup.result.rows.length > 0 ? { kind: "found", result: lookup.result } : { kind: "empty", result: lookup.result };
  return { kind: "idle" };
}

/*
 * The card is a record's profile: its fields two to a row (one on a phone), each a small muted label over its value.
 * A field that holds long text (a name, an address, an email…) takes a whole row; which ones do is decided from the
 * field's column and label, never from the value, so the space the answer will take is known before it arrives and
 * reserved from the first frame (`reservedLayout`).
 */

/** Fields a card shows when its lookup names none: the answer's first columns, two rows' worth. */
export const DEFAULT_CARD_FIELDS = 4;

/** Column or label words that mean long text: such a field spans both columns. */
const WIDE_FIELD = /(^|[^a-z])(name|names|address|addr|email|e_?mail|description|desc|title|note|notes|comment|comments|url|link|reason|summary|message|street)([^a-z]|$)/i;

export interface CardField {
  column: string;
  label: string;
  /** Takes a whole row: long text, or a field left alone before one that does (so the grid has no hole). */
  wide: boolean;
}

/** Whether a field holds long text, from its column and label (`first_name`, "Shipping address"). */
export function isWideField(field: { column: string; label: string }): boolean {
  return WIDE_FIELD.test(field.column.replace(/([a-z])([A-Z])/g, "$1_$2")) || WIDE_FIELD.test(field.label);
}

/**
 * Lays fields out two to a row: wide ones take a row, the others pair up in order. A narrow field that would be
 * left alone before a wide one is stretched over its row. `allowWide: false` pairs everything (the answer's first
 * columns, whose names aren't known until it arrives). `rows` is the two-column row count.
 */
export function layoutFields(fields: Array<{ column: string; label: string }>, allowWide = true): { fields: CardField[]; rows: number } {
  const laid: CardField[] = [];
  let rows = 0;
  let half = false;
  for (const f of fields) {
    const wide = allowWide && isWideField(f);
    if (wide) {
      if (half) laid[laid.length - 1].wide = true;
      half = false;
      rows++;
    } else if (half) {
      half = false;
    } else {
      half = true;
      rows++;
    }
    laid.push({ column: f.column, label: f.label, wide });
  }
  return { fields: laid, rows };
}

/** What a lookup's card lays out before its answer: its configured fields, else placeholders for the first columns. */
function plannedFields(lookup: BiteView["lookups"][number]): { fields: CardField[]; rows: number } {
  if (lookup.fields.length > 0) return layoutFields(lookup.fields.slice(0, BITE_LIMITS.fields));
  return layoutFields(Array.from({ length: DEFAULT_CARD_FIELDS }, (_, i) => ({ column: `#${i}`, label: "" })), false);
}

/**
 * The space reserved for the answer, so the card doesn't grow when it arrives: the most any of its lookups can
 * fill, as two-column rows (`rows`) and as one-column rows on a phone (`fields`). Zero for a bite with no lookup.
 */
export function reservedLayout(bite: Pick<BiteView, "lookups">): { rows: number; fields: number } {
  let rows = 0;
  let fields = 0;
  for (const l of bite.lookups) {
    const planned = plannedFields(l);
    rows = Math.max(rows, planned.rows);
    fields = Math.max(fields, planned.fields.length);
  }
  return { rows, fields };
}

/** The fields shown while the first lookup runs: its labels with no values yet. */
export function waitingFields(bite: Pick<BiteView, "lookups">): CardField[] {
  return bite.lookups[0] ? plannedFields(bite.lookups[0]).fields : [];
}

/**
 * The fields a card shows for an answer: the lookup's configured ones, else the answer's first columns, as many as
 * were reserved for it (paired, so they never take more rows than the plan).
 */
export function cardFields(bite: Pick<BiteView, "lookups">, result: BiteLookupResult): CardField[] {
  const configured = bite.lookups[result.lookup]?.fields ?? [];
  const present = configured.filter((f) => result.columns.includes(f.column));
  if (present.length > 0) return layoutFields(present.slice(0, BITE_LIMITS.fields)).fields;
  const room = Math.min(BITE_LIMITS.fields, configured.length || DEFAULT_CARD_FIELDS);
  return layoutFields(result.columns.slice(0, room).map((c) => ({ column: c, label: c })), false).fields;
}

/** Words a status column holds, drawn as a small tag. */
const STATUS_WORDS = new Set([
  "active", "inactive", "enabled", "disabled", "open", "closed", "pending", "paid", "unpaid", "due", "overdue", "shipped",
  "delivered", "returned", "refunded", "cancelled", "canceled", "failed", "succeeded", "success", "complete", "completed",
  "draft", "archived", "deleted", "suspended", "blocked", "verified", "unverified", "approved", "rejected", "new", "processing",
  "true", "false", "yes", "no", "on", "off",
]);
const STATUS_FIELD = /(^|[^a-z])(status|state|stage|active|enabled|verified|is_[a-z]+|has_[a-z]+)([^a-z]|$)/i;

/** Whether a value reads as a status (shown as a tag): a boolean, or one status word, or a short value of a status column. */
export function isStatusValue(field: { column: string; label: string }, value: BiteCell | undefined): boolean {
  if (typeof value === "boolean") return true;
  if (typeof value !== "string") return false;
  const v = value.trim();
  if (!v || v.length > 20 || /\s{2,}|\d{3,}/.test(v)) return false;
  if (STATUS_WORDS.has(v.toLowerCase())) return true;
  return (STATUS_FIELD.test(field.column) || STATUS_FIELD.test(field.label)) && /^[A-Za-z][\w -]*$/.test(v) && v.split(/\s+/).length <= 2;
}

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A field as the card writes it: dates in the user's clock, numbers grouped, empty as "—", one line. */
export function formatCell(value: BiteCell | undefined, clock: Intl.DateTimeFormatOptions = {}, locale?: string): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return Number.isInteger(value) && Math.abs(value) >= 1e12 ? String(value) : value.toLocaleString(locale);
  if (ISO_DATE_TIME.test(value)) {
    const d = new Date(value.includes("T") || /Z|[+-]\d{2}:?\d{2}$/.test(value) ? value : value.replace(" ", "T"));
    if (!Number.isNaN(d.getTime())) return d.toLocaleString(locale, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", ...clock });
  }
  if (ISO_DATE.test(value)) {
    const d = new Date(`${value}T00:00:00Z`);
    if (!Number.isNaN(d.getTime())) return d.toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  }
  return value.replace(/\s+/g, " ");
}

/**
 * The table a lookup's SQL reads: the outer query's first `FROM` (`FROM orders o`, `from "shop"."orders"`), not a
 * subquery's; quotes dropped. Null when it names none (`FROM (SELECT …)`, no FROM). A reader, not a parser.
 */
export function sqlTable(sql: string): string | null {
  // Comments and string literals can't hold the FROM, and their brackets don't count.
  const text = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, (s) => " ".repeat(s.length));
  const from = /\bfrom\s+((?:[`"[]?[\w$-]+[`"\]]?\.){0,2}[`"[]?[\w$-]+[`"\]]?|\()/gi;
  for (let m = from.exec(text); m; m = from.exec(text)) {
    let depth = 0;
    for (let i = 0; i < m.index; i++) depth += text[i] === "(" ? 1 : text[i] === ")" ? -1 : 0;
    if (depth !== 0) continue;
    return m[1] === "(" ? null : m[1].replace(/[`"[\]]/g, "");
  }
  return null;
}

/** What a built-in type matches, in words (its label alone would repeat a bite named after it). */
const BUILTIN_LINES: Record<BiteBuiltinType, string> = {
  email: "Any email address",
  uuid: "Any UUID (8-4-4-4-12 hex digits)",
  ip: "Any IPv4 or IPv6 address",
  card: "Card numbers that pass the Luhn check",
  iban: "IBANs that pass the mod-97 check",
  phone: "Phone numbers written with + or separators",
};

/** What a bite recognises, in words: the shape ("C- + 4–5 digits"), or for a built-in type what it matches. */
export function kindLine(bite: Pick<BiteView, "recognizer">): string {
  const r = bite.recognizer;
  return r.kind === "builtin" ? (BUILTIN_LINES[r.type] ?? shapeLabel(r)) : shapeLabel(r);
}

/** The line under a bite's name in a list: its description when it says more than the name, else what it recognises. */
export function biteSummaryLine(bite: Pick<BiteView, "name" | "description" | "recognizer">): string {
  const d = (bite.description ?? "").trim();
  const same = (a: string, b: string) => a.toLowerCase().replace(/[^a-z0-9]+/g, "") === b.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return d && !same(d, bite.name) ? d : kindLine(bite);
}

/** The table a lookup reads: from its SQL, else the bite's column on that connection. */
export function lookupTable(bite: Pick<BiteView, "lookups" | "columns">, index: number): string | null {
  const lookup = bite.lookups[index];
  if (!lookup) return null;
  return sqlTable(lookup.sql) ?? bite.columns.find((c) => c.connection === lookup.connection)?.table ?? bite.columns[0]?.table ?? null;
}

/**
 * What the card's ⓘ says: the bite's type (its name and shape), where the answer came from (connection · database ·
 * table) and how long it took, how many rows matched, and the description. Moved out of the card's head and foot
 * (the user: "if anything just a little i icon or smth can show the table, time taken, and bite type").
 */
export function infoRows(
  bite: Pick<BiteView, "name" | "description" | "recognizer" | "lookups" | "columns">,
  state: CardState,
  checked?: { at: number; now: number; refreshing?: boolean },
): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [{ label: "Type", value: `${bite.name} · ${kindLine(bite)}` }];
  const result = state.kind === "found" || state.kind === "empty" ? state.result : null;
  if (result) {
    rows.push({ label: "From", value: [result.connection, result.database, lookupTable(bite, result.lookup)].filter(Boolean).join(" · ") });
    rows.push({ label: "Took", value: `${result.ms.toLocaleString()} ms` });
    if (checked) rows.push({ label: "Checked", value: `${checkedAgo(checked.at, checked.now)}${checked.refreshing ? " (checking again…)" : ""}` });
    if (result.rows.length > 1 || result.more) rows.push({ label: "Matches", value: result.more ? `More than ${result.rows.length}; the first ${result.rows.length} shown` : String(result.rows.length) });
  } else if (bite.lookups.length > 0 && state.kind !== "ip") {
    const first = bite.lookups[0];
    const where = [first.connection, first.database, lookupTable(bite, 0)].filter(Boolean).join(" · ");
    rows.push({ label: "From", value: state.kind === "loading" ? `${where} (looking up…)` : where });
    if (bite.lookups.length > 1) rows.push({ label: "Lookups", value: `${bite.lookups.length}, tried in order` });
  } else if (state.kind === "ip") {
    rows.push({ label: "Lookup", value: "None here; the link is opened only if you click it" });
  }
  if (bite.description) rows.push({ label: "About", value: bite.description });
  return rows;
}

/** How long ago an answer was looked up, for the ⓘ's "Checked" row. */
export function checkedAgo(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return `${h} h ago`;
}

// ── The tab's lookup cache ───────────────────────────────────────────────────

/*
 * Hovering a value shows its answer from the tab's cache whenever it has one (utils/bitesApi.ts). An answer is
 * "fresh" for 5 minutes: shown and nothing asked. After that it is "stale" until 30 minutes: shown at once, and asked
 * again in the background (stale-while-revalidate). Older than that it is a "miss": not shown, asked again.
 *
 * Why 5 minutes: a reply is read over minutes, and a value is hovered again and again while reading it; the record
 * behind an identifier (a customer, an order) changes on the scale of hours, the card says when it was checked (the
 * ⓘ), and "Look up again" always asks afresh. A minute (the server's own cache) would ask again on nearly every
 * re-read; much longer would keep a stale answer looking current. 30 minutes bounds how old an answer is ever shown
 * without saying so.
 *
 * A failure that may pass (timeout, a failed query) is kept 30 seconds and never shown stale: hovering again right
 * away doesn't hammer a slow database, and a minute later it is tried again. "Busy" (the server's own limit) is never
 * kept. An answer that won't change by asking again (no connection here, refused, unknown) is kept like a result.
 */
export const LOOKUP_FRESH_MS = 5 * 60_000;
export const LOOKUP_KEEP_MS = 30 * 60_000;
export const LOOKUP_ERROR_MS = 30_000;
/** Answers kept in a tab; the oldest written is dropped past it. */
export const LOOKUP_CACHE_MAX = 300;

export type LookupAnswer = { result: BiteLookupResult } | { error: BiteLookupError };

export interface LookupEntry {
  /** When the answer arrived. */
  at: number;
  /** When its request was made: a later request's answer replaces an earlier one's, never the other way round. */
  requestedAt: number;
  answer: LookupAnswer;
}

/**
 * The cache's key: the environment, the definitions version (an edited bite never shows an older definition's
 * answer, so nothing needs clearing when definitions change), the bite, which lookup ("*": the card's, the first
 * that finds a row; a number: that lookup alone, the expanded view's) and the value.
 */
export function lookupCacheKey(k: { env: string | null; version: number; bite: number; lookup?: number; value: string }): string {
  return [k.env ?? "", k.version, k.bite, k.lookup ?? "*", k.value].join("\u0000");
}

/** Errors that asking again won't change. */
export function isLastingError(code: BiteLookupError["code"]): boolean {
  return code === "no_connection" || code === "refused" || code === "unknown" || code === "no_lookup";
}

/** Whether an answer is kept at all: "busy" is the server's limit, not an answer. */
export function keepsAnswer(answer: LookupAnswer): boolean {
  return !("error" in answer) || answer.error.code !== "busy";
}

export type Freshness = "miss" | "fresh" | "stale";

/** How a cached answer stands now (see above). */
export function lookupFreshness(entry: Pick<LookupEntry, "at" | "answer"> | undefined, now: number): Freshness {
  if (!entry) return "miss";
  const age = now - entry.at;
  if ("error" in entry.answer && !isLastingError(entry.answer.error.code)) return age < LOOKUP_ERROR_MS ? "fresh" : "miss";
  if (age < LOOKUP_FRESH_MS) return "fresh";
  return age < LOOKUP_KEEP_MS ? "stale" : "miss";
}

/** What a card does with what the cache holds: show it, and whether to ask (a request already going counts). */
export function lookupPlan(freshness: Freshness, pending: boolean): { show: boolean; ask: boolean } {
  return { show: freshness !== "miss", ask: freshness !== "fresh" && !pending };
}

/** Whether an answer from a request made at `requestedAt` may replace what is cached (a forced, later one wins). */
export function replacesEntry(existing: Pick<LookupEntry, "requestedAt"> | undefined, requestedAt: number): boolean {
  return !existing || existing.requestedAt <= requestedAt;
}

/**
 * Which waiting request to drop when the queue is full: the oldest no open card or view is waiting for (it would
 * only have filled the cache), else the oldest.
 */
export function waitingToDrop(waiting: Array<{ watched: boolean }>): number {
  const i = waiting.findIndex((w) => !w.watched);
  return i === -1 ? 0 : i;
}

// ── The expanded view ────────────────────────────────────────────────────────

/**
 * Every field of an answer for the expanded view: the lookup's configured fields first, in their order and with
 * their labels, then every other column the answer has, by its name.
 */
export function allFields(bite: Pick<BiteView, "lookups">, result: Pick<BiteLookupResult, "lookup" | "columns">): CardField[] {
  const configured = (bite.lookups[result.lookup]?.fields ?? []).filter((f) => result.columns.includes(f.column));
  const named = new Set(configured.map((f) => f.column));
  const rest = result.columns.filter((c) => !named.has(c)).map((c) => ({ column: c, label: c }));
  return layoutFields([...configured, ...rest]).fields;
}

/**
 * The card's answer ("*": the first lookup that found a row) stands in for that one lookup's own answer in the
 * expanded view, so opening it doesn't ask again for what the card already shows.
 */
export function answerForLookup(any: LookupAnswer | undefined, index: number): LookupAnswer | undefined {
  return any && "result" in any && any.result.lookup === index && any.result.rows.length > 0 ? any : undefined;
}

/** The card's words for a lookup that found nothing, or failed. */
export function stateMessage(state: CardState, bite: Pick<BiteView, "name">, value: string, env: string | null): string {
  if (state.kind === "empty") return `No ${bite.name.toLowerCase()} ${value} in ${state.result.connection}${state.result.database ? ` / ${state.result.database}` : ""}.`;
  if (state.kind === "error") {
    const e = state.error;
    if (e.code === "no_connection") {
      const names = (e.connections ?? []).join(" or ");
      return `${bite.name}s are looked up in ${names || "a connection"}, which ${env && env !== "default" ? `the ${env} environment` : "this environment"} doesn't have.`;
    }
    return e.error;
  }
  return "";
}
