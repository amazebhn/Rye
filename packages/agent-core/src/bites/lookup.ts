/**
 * Running a bite's lookup for the user's screen (docs/design/bites.md §4.3, §5).
 *
 * **No model, and nothing kept.** A lookup runs one stored template with the value as a bound parameter and answers
 * the browser. It never goes through `sqlQuery`, so it writes no session file (and so nothing reaches the
 * investigation log), touches no knowledge map (`relations.db`) and no PII vault, and it runs outside any run, so
 * no model is called. Only this process's memory holds an answer, for `CACHE_MS`.
 *
 * Every check of §5.2, in order:
 * - the value is a string of at most 200 characters that the bite's recognizer takes whole (so this route can't
 *   run a template against arbitrary text);
 * - the chat's environment picks the connection (`settingsForEnv`, then `pickConnection` by the lookup's name);
 * - the template is a read-only query on that engine with exactly the `:value` placeholder (`templateProblem`);
 * - it runs wrapped in `LIMIT 6`, with the value bound (`bindTemplate`), under the lookup's own timeout (5 s by
 *   default, 20 s at most);
 * - each field is clipped at 500 characters;
 * - at most 4 lookups at once and 60 a minute per connection (else `busy`), and a request for the same thing while
 *   one is running shares it.
 *
 * **Values are never logged**: a line names the bite, which lookup, the connection, the time and whether it found
 * anything.
 */

import { BITE_LIMITS, biteMatchesWhole, compileBites, type Bite, type BiteCell, type BiteLookupError, type BiteLookupResult } from "@rye/shared";
import { settingsForEnv, type Settings } from "../config.js";
import { pickConnection } from "../db/connections.js";
import { QueryTimeoutError, errorText, type Row, type SqlDriver } from "../db/drivers.js";
import type { DbConnection } from "../db/connections.js";
import { bindTemplate, placeholderStyle, templateProblem, wrapLookup } from "./template.js";

export type DriverLookup = (conn: DbConnection) => SqlDriver;

export type LookupOutcome = { ok: true; result: BiteLookupResult } | { ok: false; status: 400 | 404 | 409 | 429 | 502 | 504; error: BiteLookupError };

export interface LookupDeps {
  /** The base settings (every environment's overrides are applied from them). */
  settings: () => Settings;
  driver: DriverLookup;
  now?: () => number;
  procEnv?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

export const CACHE_MS = 60_000;
export const MAX_RUNNING_PER_CONNECTION = 4;
export const MAX_PER_MINUTE_PER_CONNECTION = 60;

/** A field as the card shows it: plain, and clipped. */
function cell(value: unknown): BiteCell {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "boolean") return value;
  const text = typeof value === "string" ? value : typeof value === "bigint" ? value.toString() : JSON.stringify(value) ?? String(value);
  return text.length > BITE_LIMITS.fieldChars ? `${text.slice(0, BITE_LIMITS.fieldChars - 1)}…` : text;
}

function shape(rows: Row[]): Pick<BiteLookupResult, "columns" | "rows" | "more"> {
  const columns = rows.length ? Object.keys(rows[0]) : [];
  return {
    columns,
    rows: rows.slice(0, BITE_LIMITS.rows).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, cell(v)]))),
    more: rows.length > BITE_LIMITS.rows,
  };
}

const fail = (status: Extract<LookupOutcome, { ok: false }>["status"], error: BiteLookupError): LookupOutcome => ({ ok: false, status, error });

export class BiteLookups {
  private readonly cache = new Map<string, { at: number; result: BiteLookupResult }>();
  private readonly inflight = new Map<string, Promise<LookupOutcome>>();
  private readonly running = new Map<string, number>();
  private readonly recent = new Map<string, number[]>();

  constructor(private readonly deps: LookupDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private log(line: string): void {
    (this.deps.log ?? ((l: string) => console.log(l)))(`[${new Date(this.now()).toISOString()}] [bites] ${line}`);
  }

  /** Forget cached answers (a bite was edited; the definitions version in the key covers that too). */
  clear(): void {
    this.cache.clear();
  }

  /**
   * The bite's answer for `value` in environment `env`: its lookups in order, the first that returns a row wins.
   * `lookup` runs only that one. `cache: false` (the editor's Try) neither reads nor fills the cache. `version` is
   * the definitions version, so an edited bite never gets an older definition's answer.
   */
  async lookup(bite: Bite, value: unknown, env: string | null, options: { lookup?: number; cache?: boolean; version: number }): Promise<LookupOutcome> {
    if (typeof value !== "string" || !value || value.length > BITE_LIMITS.valueChars) {
      return fail(400, { error: `A value is 1 to ${BITE_LIMITS.valueChars} characters.`, code: "refused" });
    }
    const compiled = compileBites([{ ...bite, enabled: true }]).bites[0];
    if (!compiled || !biteMatchesWhole(compiled, value)) {
      return fail(400, { error: `That isn't a value this bite recognises (${bite.name}).`, code: "refused" });
    }
    if (options.lookup !== undefined && !bite.lookups[options.lookup]) return fail(404, { error: "There is no such lookup.", code: "no_lookup" });
    if (bite.lookups.length === 0) return fail(404, { error: `${bite.name} has no lookup.`, code: "no_lookup" });

    const useCache = options.cache !== false;
    const key = [env ?? "", bite.id, options.lookup ?? "*", options.version, value].join("\u0000");
    if (useCache) {
      const hit = this.cache.get(key);
      if (hit && this.now() - hit.at < CACHE_MS) return { ok: true, result: { ...hit.result, cached: true } };
      if (hit) this.cache.delete(key);
      const shared = this.inflight.get(key);
      if (shared) return shared;
    }
    const run = this.run(bite, value, env, options.lookup).then((outcome) => {
      if (useCache && outcome.ok) this.cache.set(key, { at: this.now(), result: outcome.result });
      return outcome;
    });
    if (!useCache) return run;
    this.inflight.set(key, run);
    try {
      return await run;
    } finally {
      this.inflight.delete(key);
    }
  }

  private async run(bite: Bite, value: string, env: string | null, only: number | undefined): Promise<LookupOutcome> {
    const envSettings = settingsForEnv(this.deps.settings(), env);
    const indexes = only !== undefined ? [only] : bite.lookups.map((_, i) => i);
    const missing: string[] = [];
    let last: BiteLookupResult | null = null;
    for (const i of indexes) {
      const lookup = bite.lookups[i];
      const conn = pickConnection(lookup.connection, envSettings, this.deps.procEnv ?? process.env);
      if ("error" in conn) {
        missing.push(lookup.connection);
        continue;
      }
      const problem = templateProblem(conn.type, lookup.sql);
      if (problem) return fail(400, { error: `Lookup ${i + 1}: ${problem}`, code: "refused" });
      const connKey = `${env ?? ""}|${conn.name}`;
      const busy = this.claim(connKey);
      if (busy) return fail(429, { error: busy, code: "busy", connection: conn.name });
      const bound = bindTemplate(wrapLookup(lookup.sql), placeholderStyle(conn.type), value);
      const started = performance.now();
      let rows: Row[];
      try {
        rows = await this.deps.driver(conn).query(conn, bound.sql, lookup.database || undefined, { params: bound.params, timeoutMs: lookup.timeoutMs });
      } catch (err) {
        const ms = Math.round(performance.now() - started);
        if (err instanceof QueryTimeoutError) {
          this.log(`lookup "${bite.slug}" #${i + 1} on ${conn.name}: timed out after ${ms} ms`);
          return fail(504, { error: `${conn.name} didn't answer within ${Math.round(lookup.timeoutMs / 100) / 10} s.`, code: "timeout", connection: conn.name, timeoutMs: lookup.timeoutMs });
        }
        this.log(`lookup "${bite.slug}" #${i + 1} on ${conn.name}: failed after ${ms} ms`);
        const text = errorText(err);
        return fail(502, { error: text.length > 300 ? `${text.slice(0, 299)}…` : text, code: "failed", connection: conn.name });
      } finally {
        this.release(connKey);
      }
      const ms = Math.round(performance.now() - started);
      const result: BiteLookupResult = { lookup: i, connection: conn.name, database: lookup.database || conn.database, ...shape(rows), ms };
      this.log(`lookup "${bite.slug}" #${i + 1} on ${conn.name}${env ? ` (${env})` : ""}: ${rows.length ? "found" : "nothing"} in ${ms} ms`);
      if (rows.length > 0) return { ok: true, result };
      last = result;
    }
    if (last) return { ok: true, result: last };
    const names = [...new Set(missing)];
    return fail(409, { error: `This environment has no connection named ${names.map((n) => `"${n}"`).join(" or ")}.`, code: "no_connection", connections: names });
  }

  /** Takes a slot on a connection, or says why not. */
  private claim(connKey: string): string | null {
    const now = this.now();
    const recent = (this.recent.get(connKey) ?? []).filter((t) => now - t < 60_000);
    if ((this.running.get(connKey) ?? 0) >= MAX_RUNNING_PER_CONNECTION) return "Too many lookups are running on this connection. Try again in a moment.";
    if (recent.length >= MAX_PER_MINUTE_PER_CONNECTION) return "Too many lookups on this connection in the last minute. Try again shortly.";
    recent.push(now);
    this.recent.set(connKey, recent);
    this.running.set(connKey, (this.running.get(connKey) ?? 0) + 1);
    return null;
  }

  private release(connKey: string): void {
    const n = (this.running.get(connKey) ?? 1) - 1;
    if (n <= 0) this.running.delete(connKey);
    else this.running.set(connKey, n);
  }
}
