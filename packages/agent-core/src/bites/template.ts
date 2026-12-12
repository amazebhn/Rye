/**
 * A bite lookup's SQL template (docs/design/bites.md §5.2): checked when saved and again when run, and turned into a
 * statement whose value is always a bound parameter.
 *
 * - **Exactly one placeholder name, `:value`**, used one or more times, outside string literals, quoted identifiers
 *   and comments. Any other `:name`, a `?` or a `$1` is refused: the driver binds the value, and nothing else.
 *   Postgres casts (`::text`) are not placeholders.
 * - `:value` inside a string literal is refused (a literal can't be a parameter, and the value would be pasted in).
 * - **A query, read-only** (`readOnlyViolation`), starting with SELECT or WITH, since it is wrapped as
 *   `SELECT * FROM (<template>) AS bite_lookup LIMIT 6` (`wrapLookup`), which both engines accept and which tells
 *   "one row" from "several".
 */

import type { DatabaseType } from "../config.js";
import { readOnlyViolation } from "../tools/sql.js";

export type PlaceholderStyle = "dollar" | "question";

/** `$1` for Postgres; `?` for MySQL (and SQLite, the benchmark's fixture). */
export const placeholderStyle = (type: DatabaseType): PlaceholderStyle => (type === "postgres" ? "dollar" : "question");

export interface BoundTemplate {
  sql: string;
  /** The value once per `?` (MySQL), or once for every `$1` (Postgres). */
  params: string[];
}

type Token = { kind: "code" | "skip"; text: string };

/**
 * The template cut into code and what is left alone: '…' strings (with '' and backslash escapes), "…" and `…` quoted
 * identifiers, -- and /* … *\/ comments, and Postgres's $tag$ … $tag$ strings.
 */
function tokens(sql: string): Token[] {
  const out: Token[] = [];
  let code = "";
  const flush = () => {
    if (code) out.push({ kind: "code", text: code });
    code = "";
  };
  for (let i = 0; i < sql.length; ) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    let end = -1;
    if (c === "'" || c === '"' || c === "`") {
      end = i + 1;
      while (end < sql.length) {
        if (sql[end] === "\\" && c === "'") end += 2;
        else if (sql[end] === c && sql[end + 1] === c) end += 2;
        else if (sql[end] === c) {
          end++;
          break;
        } else end++;
      }
      end = Math.min(end, sql.length);
    } else if (two === "--") {
      const nl = sql.indexOf("\n", i);
      end = nl === -1 ? sql.length : nl;
    } else if (two === "/*") {
      const close = sql.indexOf("*/", i + 2);
      end = close === -1 ? sql.length : close + 2;
    } else if (c === "$") {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (tag && !/^\$\d/.test(sql.slice(i))) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        end = close === -1 ? sql.length : close + tag[0].length;
      }
    }
    if (end > i) {
      flush();
      out.push({ kind: "skip", text: sql.slice(i, end) });
      i = end;
    } else {
      code += c;
      i++;
    }
  }
  flush();
  return out;
}

const PLACEHOLDER_RE = /(^|[^:A-Za-z0-9_]):([A-Za-z_][A-Za-z0-9_]*)/g;

/** Why the template's placeholders are wrong, or null. */
export function placeholderProblem(sql: string): string | null {
  let uses = 0;
  for (const t of tokens(sql)) {
    if (t.kind === "skip") {
      if (/(^|[^:A-Za-z0-9_]):value\b/.test(t.text) && /^['$]/.test(t.text)) {
        return "`:value` is inside a string literal there. Write it bare (`WHERE order_no = :value`): Rye passes the value separately.";
      }
      continue;
    }
    for (const m of t.text.matchAll(PLACEHOLDER_RE)) {
      if (m[2] === "value") uses++;
      else return `Only \`:value\` can be a placeholder; \`:${m[2]}\` isn't one.`;
    }
    if (/\?/.test(t.text)) return "Use `:value` for the value, not `?`.";
    if (/\$\d/.test(t.text)) return "Use `:value` for the value, not `$1`.";
  }
  if (uses === 0) return "Put `:value` where the value goes (`WHERE order_no = :value`).";
  return null;
}

/** Why a template may not run on this engine, or null. */
export function templateProblem(type: DatabaseType, sql: string): string | null {
  const trimmed = sql.trim().replace(/;\s*$/, "");
  if (!/^\s*(?:\(\s*)*(select|with)\b/i.test(trimmed)) return "A lookup is a query: start it with SELECT (or WITH … SELECT).";
  const readOnly = readOnlyViolation(type, trimmed);
  if (readOnly) return readOnly;
  return placeholderProblem(trimmed);
}

/** The template with `:value` turned into the engine's placeholder, and the parameters to bind. */
export function bindTemplate(sql: string, style: PlaceholderStyle, value: string): BoundTemplate {
  const params: string[] = [];
  let out = "";
  for (const t of tokens(sql)) {
    if (t.kind === "skip") {
      out += t.text;
      continue;
    }
    out += t.text.replace(PLACEHOLDER_RE, (whole, before: string, name: string) => {
      if (name !== "value") return whole;
      if (style === "dollar") {
        if (params.length === 0) params.push(value);
        return `${before}$1`;
      }
      params.push(value);
      return `${before}?`;
    });
  }
  return { sql: out, params };
}

/** Rows a lookup asks for: one more than a card shows, to know there are more. */
export const LOOKUP_ROWS = 6;

/** The template as a subquery with a row limit. Line breaks keep a trailing `-- comment` from eating the close. */
export function wrapLookup(sql: string): string {
  return `SELECT * FROM (\n${sql.trim().replace(/;\s*$/, "")}\n) AS bite_lookup LIMIT ${LOOKUP_ROWS}`;
}
