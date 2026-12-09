/**
 * PII mode: database columns (docs/design/pii-mode.md §4.1).
 *
 * Patterns can't find a name or a street; a column can say it holds one. Each column is classified
 * once, from its name (and its type, when the schema tool shows it) or from what its values look
 * like, and the answer is kept in the vault file (`pii_columns`) so Settings → Privacy can list it
 * and the user can overrule it per connection ("`orders.reference` is not personal data").
 *
 * When a query's result has a classified column, every value in it is registered in the chat's
 * vault as a known value. Nothing is rewritten here: the result the user sees keeps its real
 * values, and the guard replaces known values wherever they appear in text on its way to a model
 * (the result itself, a later page of it, the model's own summary). A column the reader can't
 * place (an alias, an expression) is classified by its name and values alone, each time.
 *
 * Called from the SQL tools; does nothing outside PII mode and never fails a tool.
 */

import type { PiiColumnClass } from "@rye/shared";
import { parseSql } from "../relations/sql-parse.js";
import { wholeValueKind } from "./detectors.js";
import { columnOverride } from "./settings.js";
import { currentPiiScope, piiService } from "./service.js";
import type { ColumnRow } from "./vault.js";

/** The token type a column class is masked as. */
export const CLASS_TOKEN: Record<Exclude<PiiColumnClass, "none">, string> = {
  email: "EMAIL",
  phone: "PHONE",
  person: "PERSON",
  address: "ADDRESS",
  ssn: "SSN",
  birthdate: "BIRTHDATE",
  ip: "IP",
  card: "CARD",
  iban: "IBAN",
  other: "PII",
};

const words = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** Whose name a "…_name" column holds, when it is a person's. */
const PERSON_OWNERS = new Set([
  "first", "last", "full", "middle", "given", "family", "maiden", "display", "legal", "preferred", "nick", "customer", "client", "contact", "person", "employee",
  "patient", "member", "owner", "holder", "cardholder", "recipient", "sender", "billing", "shipping", "author", "driver", "passenger", "guest", "tenant",
  "applicant", "beneficiary", "payer", "payee", "buyer", "seller", "student", "teacher", "parent", "guardian", "spouse", "manager", "assignee", "reporter",
]);
/** Tables whose plain `name` column is a person's name. */
const PERSON_TABLE = /(^|_)(users?|customers?|persons?|people|employees?|contacts?|members?|patients?|clients?|leads?|subscribers?|students?|staff|authors?|owners?|passengers?|guests?|tenants?|applicants?|drivers?)$/;
const NOT_TEXT_TYPE = /^(bool|boolean|bit|tinyint\(1\)|int|integer|bigint|smallint|mediumint|tinyint|serial|bigserial|numeric|decimal|float|double|real|money|date|time|timestamp|datetime|year|json|jsonb|uuid|bytea|blob)/i;
const DATE_TYPE = /^(date|timestamp|datetime)/i;

/**
 * What a column holds, judged by its name (and its table's, and its type when known). Null: its
 * name says nothing; "none" is never returned from here.
 */
export function classifyByName(column: string, table?: string, dataType?: string): Exclude<PiiColumnClass, "none"> | null {
  const w = words(column);
  if (w.length === 0) return null;
  const joined = w.join("_");
  const last = w[w.length - 1];
  const has = (word: string) => w.includes(word);
  const textual = !dataType || !NOT_TEXT_TYPE.test(dataType.trim());
  if (has("dob") || /(^|_)(date_of_birth|birth_?date|birth_?day|born)(_|$)/.test(joined)) return !dataType || DATE_TYPE.test(dataType.trim()) || textual ? "birthdate" : null;
  // Flags, counts, keys and timestamps about a thing are not the thing.
  if (/_(id|ids|count|cnt|num|flag|verified|confirmed|enabled|status|type|hash|hashed|token|length|len|at|on|ts|template|domain|provider|opt_in|optin|last4|last_4|brand|exp|expiry|country|code_id)$/.test(`_${joined}`)) {
    return null;
  }
  if (/^is_|^has_/.test(joined)) return null;
  if (!textual && !/(^|_)(ssn|phone|mobile|card|pan|zip|postal)/.test(joined)) return null;

  if (has("email") || joined === "mail" || /(^|_)e_?mail(_address|_addr)?$/.test(joined)) return "email";
  if (has("ssn") || /social_security/.test(joined)) return "ssn";
  if (has("iban")) return "iban";
  if (/(^|_)(card_?(number|no|num)|cc_?(number|no|num)|credit_?card|pan)$/.test(joined)) return "card";
  if (last === "ip" || /(^|_)ip_?(address|addr|v4|v6)$/.test(joined)) return "ip";
  if (["phone", "mobile", "telephone", "tel", "fax", "msisdn", "cellphone"].includes(last) || /(^|_)(phone|mobile|cell|tel|fax)_?(number|no|num)$/.test(joined) || /phonenumber$/.test(joined)) return "phone";
  if (/(^|_)(address|addr)(_?(line)?_?\d)?$/.test(joined) || has("street") || /^(postal_?code|postcode|zip|zip_?code)$/.test(joined) || /(^|_)(address|addr)_(line|street|full|text)/.test(joined)) {
    // An email, IP or MAC "address" was handled above or is not a postal one.
    return /(mac|wallet|contract|web|url|host)/.test(joined) ? null : "address";
  }
  if (["surname", "forename", "firstname", "lastname", "fullname", "middlename", "nickname"].includes(last)) return "person";
  if (last === "name" && w.length >= 2 && PERSON_OWNERS.has(w[w.length - 2])) return "person";
  if (joined === "name" && table && PERSON_TABLE.test(words(table.split(".").pop() ?? "").join("_"))) return "person";
  if (["username", "login", "handle"].includes(last) || joined === "user_name") return "other";
  if (/(^|_)(passport|national_id|tax_id|tin|drivers?_licen[cs]e|licen[cs]e_(number|no)|nin|nino)(_|$)/.test(joined)) return "other";
  if (/(^|_)(bank_account|account_number|routing_number|sort_code)(_|$)/.test(joined)) return "other";
  return null;
}

const SAMPLE_ROWS = 50;
const SAMPLE_MIN = 3;
const SAMPLE_SHARE = 0.6;

/** What a column holds, judged by its values: most of a sample being whole emails, phones, cards… */
export function classifyByValues(values: readonly unknown[]): Exclude<PiiColumnClass, "none"> | null {
  const counts = new Map<string, number>();
  let seen = 0;
  for (const v of values) {
    if (seen >= SAMPLE_ROWS) break;
    if (typeof v !== "string" || !v.trim()) continue;
    seen++;
    const kind = wholeValueKind(v);
    if (kind) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  if (seen < SAMPLE_MIN) return null;
  for (const [kind, n] of counts) if (n / seen >= SAMPLE_SHARE) return kind as Exclude<PiiColumnClass, "none">;
  return null;
}

const CELL_CLIP = 120;

/**
 * The ways one cell's value can reach a model: as the result table prints it (clipped at 120
 * characters, "|" escaped), as a stored result reads it back (a date as ISO text), and whole.
 */
export function cellSurfaces(value: unknown): string[] {
  if (value === null || value === undefined || typeof value === "boolean") return [];
  if (value instanceof Date) {
    if (isNaN(value.getTime())) return [];
    const iso = value.toISOString();
    const printed = iso.replace(/\.\d{3}Z$/, "").replace("T", " ");
    return [...new Set([printed, iso, iso.slice(0, 10)])];
  }
  if (typeof value === "object") return [];
  const raw = String(value);
  const out = [raw];
  if (raw.length > CELL_CLIP) out.push(raw.slice(0, CELL_CLIP));
  if (raw.includes("|")) out.push(...out.map((s) => s.replace(/\|/g, "\\|")));
  return out;
}

interface Place {
  connection: string;
  database: string;
}

/** The class to act on for a column of a table: the user's, else what was recorded, else worked out now. */
function classOf(place: Place, table: string, column: string, dataType: string | undefined, sample: (() => unknown[]) | null): { cls: PiiColumnClass; record: ColumnRow | null } {
  const service = piiService()!;
  const settings = service.settings();
  const override = columnOverride(settings, place.connection, place.database, table, column);
  const stored = service.columnClass(place.connection, place.database, table, column);
  let record: ColumnRow | null = null;
  let detected: PiiColumnClass;
  if (stored) detected = stored.class;
  else {
    const byName = classifyByName(column, table, dataType);
    const byValues = byName === null && sample ? classifyByValues(sample()) : null;
    detected = byName ?? byValues ?? "none";
    // Only a column with a verdict is worth a row, and "none" only once its values were looked at.
    if (detected !== "none" || sample) record = { ...place, table, column, class: detected, reason: byName ? "name" : "values" };
  }
  return { cls: override ?? detected, record };
}

/** `sql_schema_tool` showed a table: its columns are classified by name and type, once. */
export function piiOnSqlDescribe(info: { connection: string; database: string | null; table: string; columns: ReadonlyArray<{ name: string; type: string }> }): void {
  if (!currentPiiScope() || !piiService()) return;
  try {
    const place = { connection: info.connection, database: info.database ?? "" };
    const records: ColumnRow[] = [];
    for (const col of info.columns) {
      const { record } = classOf(place, info.table, col.name, col.type, null);
      if (record) records.push(record);
    }
    piiService()!.recordColumns(records);
  } catch (err) {
    console.warn(`[pii] classifying ${info.table} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * `sql_query_tool` returned rows: the values of every column that holds personal data are
 * registered in the chat's vault, so they are masked wherever they go next.
 */
export function piiOnSqlRows(info: { connection: string; database: string | null; query: string; rows: ReadonlyArray<Record<string, unknown>> }): void {
  const scope = currentPiiScope();
  const service = piiService();
  if (!scope || !service || info.rows.length === 0) return;
  try {
    const tables = parseSql(info.query).tables;
    const records: ColumnRow[] = [];
    for (const column of Object.keys(info.rows[0])) {
      const sample = () => info.rows.slice(0, SAMPLE_ROWS).map((r) => r[column]);
      let cls: PiiColumnClass = "none";
      let placed = false;
      for (const t of tables) {
        const place = { connection: info.connection, database: t.database ?? info.database ?? "" };
        // With one table the column is its own; with several, only a column already known for one of them is placed.
        const known = service.columnClass(place.connection, place.database, t.table, column) !== null || columnOverride(service.settings(), place.connection, place.database, t.table, column) !== undefined;
        if (tables.length > 1 && !known) continue;
        const found = classOf(place, t.table, column, undefined, sample);
        if (found.record) records.push(found.record);
        cls = found.cls;
        placed = true;
        if (cls !== "none") break;
      }
      if (!placed) {
        // An alias, an expression, a join's column nobody has described: judged by its name and values, not recorded.
        cls = classifyByName(column) ?? classifyByValues(sample()) ?? "none";
      }
      if (cls === "none") continue;
      const type = CLASS_TOKEN[cls];
      for (const row of info.rows) for (const surface of cellSurfaces(row[column])) scope.registerKnown(type, surface, "column");
    }
    service.recordColumns(records);
    scope.flush();
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    console.warn(`[pii] masking a query's columns failed: ${why}`);
    // The rows can't go to a model with their columns unchecked: refuse the result, or say so on the reply.
    if (scope.config.strictness === "block") throw new Error(`PII mode couldn't check this result's columns for personal data (${why}), so the result was withheld.`);
    scope.warn("A query result's columns couldn't be checked for personal data; only pattern matching was applied to it.");
  }
}
