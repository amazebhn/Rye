/**
 * Query result store — keeps large tool output on disk instead of in the
 * conversation, so a big result costs context once (as a small preview)
 * rather than on every subsequent LLM call in the session.
 *
 * Text output is stored as a single-column table so paging, filtering and
 * aggregation share one code path.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../config.js";
import { isSessionDeleted } from "../session/lifecycle.js";

let RESULTS_DIR = join(DATA_DIR, "results");

/** Tests point the store at a temp dir (DATA_DIR is fixed once config loads). */
export function setResultsRoot(dir: string): void {
  RESULTS_DIR = dir;
  summaryCache.clear();
}

export const RESULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const RETENTION_MS = RESULT_RETENTION_MS;
/**
 * Results kept per chat (session), newest first. Per chat, not across every chat: since every tool output too long
 * to show whole became a stored text result (fitResult), one busy chat made 200 in a day, and a store-wide cap of
 * 200 deleted every other chat's results, which then vanished from their Artifacts panels.
 */
export const MAX_RESULTS_PER_SESSION = 200;
/** A backstop on the whole store's size, far above what a week of use makes. */
const MAX_RESULTS_STORED = 5000;

/** Results at or below this size stay inline — a reference would cost more than it saves. */
export const INLINE_ROW_LIMIT = 20;
export const INLINE_CHAR_LIMIT = 2000;

export const TEXT_COLUMN = "line";

export interface StoredResult {
  id: string;
  createdAt: number;
  sessionId?: string;
  source: string;
  label: string;
  kind: "table" | "text";
  columns: string[];
  rows: Record<string, unknown>[];
}

export interface StoredResultSummary {
  id: string;
  createdAt: number;
  source: string;
  label: string;
  kind: "table" | "text";
  columns: string[];
  rowCount: number;
  /** When retention pruning removes it (it can go sooner if its chat stores MAX_RESULTS_PER_SESSION newer ones). */
  expiresAt: number;
}

/**
 * Parsed summaries by file, so listing a chat's results doesn't re-read every
 * stored payload each time. Result files are written once and never changed,
 * so mtime + size identify a version.
 */
const summaryCache = new Map<string, { mtimeMs: number; size: number; sessionId?: string; summary: StoredResultSummary | null }>();

function readSummary(file: string): { sessionId?: string; summary: StoredResultSummary | null } {
  const path = join(RESULTS_DIR, file);
  const stat = statSync(path);
  const cached = summaryCache.get(path);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
  let entry: { sessionId?: string; summary: StoredResultSummary | null };
  try {
    const result = JSON.parse(readFileSync(path, "utf8")) as Partial<StoredResult>;
    const valid =
      typeof result.id === "string" &&
      typeof result.createdAt === "number" &&
      typeof result.source === "string" &&
      typeof result.label === "string" &&
      (result.kind === "table" || result.kind === "text") &&
      Array.isArray(result.columns) &&
      Array.isArray(result.rows);
    entry = {
      sessionId: typeof result.sessionId === "string" ? result.sessionId : undefined,
      summary: valid
        ? {
            id: result.id!,
            createdAt: result.createdAt!,
            source: result.source!,
            label: result.label!,
            kind: result.kind!,
            columns: result.columns!.filter((column): column is string => typeof column === "string"),
            rowCount: result.rows!.length,
            expiresAt: stat.mtimeMs + RETENTION_MS,
          }
        : null,
    };
  } catch {
    entry = { summary: null };
  }
  summaryCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, ...entry });
  return entry;
}

function ensureDir() {
  if (!existsSync(RESULTS_DIR)) mkdirSync(RESULTS_DIR, { recursive: true });
}

function resultPath(id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(RESULTS_DIR, `${safe}.json`);
}

function prune() {
  try {
    const entries = readdirSync(RESULTS_DIR)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const p = join(RESULTS_DIR, f);
        return { file: f, path: p, mtime: statSync(p).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);

    const cutoff = Date.now() - RETENTION_MS;
    const perSession = new Map<string, number>();
    entries.forEach((entry, i) => {
      // The owner comes from the summary cache, so each file is parsed once, not on every prune.
      let owner = "";
      try {
        owner = readSummary(entry.file).sessionId ?? "";
      } catch {
        // Unreadable: counted with the results that have no chat.
      }
      const rank = perSession.get(owner) ?? 0;
      perSession.set(owner, rank + 1);
      if (entry.mtime < cutoff || rank >= MAX_RESULTS_PER_SESSION || i >= MAX_RESULTS_STORED) {
        rmSync(entry.path, { force: true });
        summaryCache.delete(entry.path);
      }
    });
  } catch {
    // Pruning is best-effort.
  }
}

export function saveResult(opts: {
  sessionId?: string;
  source: string;
  label: string;
  kind: "table" | "text";
  columns: string[];
  rows: Record<string, unknown>[];
}): StoredResult {
  const id = `res_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
  const record: StoredResult = { id, createdAt: Date.now(), ...opts };
  try {
    if (opts.sessionId && isSessionDeleted(opts.sessionId)) return record;
    ensureDir();
    writeFileSync(resultPath(id), JSON.stringify(record), "utf8");
    prune();
  } catch {
    // If persistence fails the caller still gets the record for this turn.
  }
  return record;
}

export function getResult(id: string, sessionId?: string): StoredResult | null {
  try {
    const p = resultPath(id);
    if (!existsSync(p)) return null;
    const result = JSON.parse(readFileSync(p, "utf8")) as StoredResult;
    if (sessionId !== undefined && result.sessionId !== sessionId) return null;
    return result;
  } catch {
    return null;
  }
}

/** List retained result metadata without sending potentially large row payloads. */
export function listResults(sessionId: string): StoredResultSummary[] {
  try {
    ensureDir();
    prune();
    const files = readdirSync(RESULTS_DIR).filter((file) => file.endsWith(".json"));
    const present = new Set(files.map((file) => join(RESULTS_DIR, file)));
    for (const path of summaryCache.keys()) if (!present.has(path)) summaryCache.delete(path);
    return files
      .map((file): StoredResultSummary | null => {
        try {
          const { sessionId: owner, summary } = readSummary(file);
          return owner === sessionId ? summary : null;
        } catch {
          return null;
        }
      })
      .filter((result): result is StoredResultSummary => result !== null)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_RESULTS_PER_SESSION);
  } catch {
    return [];
  }
}

/** Delete every retained result owned by a session. */
export function deleteResultsForSession(sessionId: string): number {
  let deleted = 0;
  try {
    ensureDir();
    for (const file of readdirSync(RESULTS_DIR).filter((entry) => entry.endsWith(".json"))) {
      const path = join(RESULTS_DIR, file);
      try {
        const result = JSON.parse(readFileSync(path, "utf8")) as Partial<StoredResult>;
        if (result.sessionId !== sessionId) continue;
        rmSync(path, { force: true });
        deleted++;
      } catch {
        // Leave malformed files for normal retention pruning.
      }
    }
  } catch {
    // Deletion is best-effort; the normal retention policy remains a backstop.
  }
  return deleted;
}

export function saveTextResult(source: string, label: string, text: string, sessionId?: string): StoredResult {
  const lines = text.split("\n");
  return saveResult({
    sessionId,
    source,
    label,
    kind: "text",
    columns: [TEXT_COLUMN],
    rows: lines.map((line) => ({ [TEXT_COLUMN]: line })),
  });
}
