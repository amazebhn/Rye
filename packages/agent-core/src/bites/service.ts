/**
 * Bites (docs/design/bites.md): the one object the `/bites/` routes and the agent's references use.
 *
 * **Off until used.** `bites.db` is opened only once it exists, and created only by the first save: before that every
 * read answers empty and nothing is written, so a Rye whose user never defines a bite behaves exactly as before.
 */

import { existsSync } from "node:fs";
import {
  biteMatchesWhole,
  compileBites,
  ordinaryMatches,
  parseBiteDraft,
  parseBiteLookup,
  recognizerProblem,
  normalizeRecognizer,
  type Bite,
  type BiteCatalogResponse,
  type BiteCatalogTable,
  type BiteDraft,
  type BiteSource,
  type BiteRecognizer,
  type BitesConnection,
  type BitesListResponse,
  type BiteView,
} from "@rye/shared";
import { getSettings, settingsForEnv, type DatabaseType, type Settings } from "../config.js";
import { listConnections } from "../db/connections.js";
import { BiteStore } from "./store.js";
import { BiteLookups, type DriverLookup, type LookupOutcome } from "./lookup.js";
import { templateProblem } from "./template.js";

export class BiteError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
    readonly code: string = "invalid",
  ) {
    super(message);
  }
}

export interface BitesServiceOptions {
  dbPath: string;
  /** Base settings; every environment's overrides are applied on top. */
  settings?: () => Settings;
  driver: DriverLookup;
  now?: () => number;
  procEnv?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /**
   * The knowledge map's catalog, for the editor's column picker and the authoring chat, or null when there is none
   * (the map is off, or `relations.db` doesn't exist yet). Only read: nothing here builds the catalog, so looking
   * for a column never connects to a database.
   */
  catalog?: () => BiteCatalogSource | null;
  /**
   * The chat a session belongs to, so a bite the agent made in a chat (`sourceRef` "session:<id>") is listed with
   * that chat ("Made by Rye in …"). Absent, or a session with no stored chat: nothing is shown.
   */
  chatForSession?: (sessionId: string) => { id: string; title?: string } | undefined;
}

/** What the column picker needs of the knowledge map (relations/map.ts `KnowledgeMap`). */
export interface BiteCatalogSource {
  searchTables(query: string, opts?: { scopePrefix?: string; limit?: number }): Array<{ scope: string; table: string; columns: Array<{ name: string; type: string }> }>;
}

/** At most this many tables an answer. */
export const CATALOG_TABLES = 8;

/** "" and "default" are the default environment. */
export const envKeyOf = (raw: unknown): string | null => (typeof raw === "string" && raw && raw !== "default" ? raw : null);

export class BitesService {
  private db: BiteStore | null = null;
  private readonly lookups: BiteLookups;

  constructor(private readonly options: BitesServiceOptions) {
    this.lookups = new BiteLookups({
      settings: () => this.settings(),
      driver: options.driver,
      now: options.now,
      procEnv: options.procEnv,
      log: options.log,
    });
  }

  private settings(): Settings {
    // The base settings, read afresh (getSettings), so a connection added to the config counts at once.
    return (this.options.settings ?? getSettings)();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** The store when `bites.db` exists, else null: reading never creates it. */
  private store(): BiteStore | null {
    if (this.db) return this.db;
    if (!existsSync(this.options.dbPath)) return null;
    return this.open();
  }

  private open(): BiteStore {
    this.db ??= new BiteStore(this.options.dbPath);
    return this.db;
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  all(): Bite[] {
    return this.store()?.list() ?? [];
  }

  get(id: number): Bite | null {
    return this.store()?.get(id) ?? null;
  }

  definitionsVersion(): number {
    return this.store()?.definitionsVersion() ?? 0;
  }

  /** The bites, with what this environment can look up, and its connections for the editor. */
  list(env: string | null): BitesListResponse {
    const { connections } = listConnections(settingsForEnv(this.settings(), env), this.options.procEnv ?? process.env);
    const here = new Set(connections.map((c) => c.name.toLowerCase()));
    const bites: BiteView[] = this.all().map((b) => {
      const lookups = b.lookups.map((l) => ({ ...l, available: here.has(l.connection.toLowerCase()) }));
      return { ...b, lookups, underline: b.enabled && (lookups.length === 0 || lookups.some((l) => l.available)), madeIn: this.madeIn(b) };
    });
    const listed: BitesConnection[] = connections.map((c) => ({ name: c.name, engine: c.type, database: c.database }));
    return { bites, definitionsVersion: this.definitionsVersion(), env, connections: listed };
  }

  /** The chat an agent-made bite came from, when its session's chat is still there. */
  private madeIn(b: Bite): { chatId: string; title: string } | null {
    const session = b.source === "agent" && b.sourceRef?.startsWith("session:") ? b.sourceRef.slice("session:".length) : "";
    if (!session || !this.options.chatForSession) return null;
    try {
      const chat = this.options.chatForSession(session);
      return chat ? { chatId: chat.id, title: chat.title?.trim() || "a chat" } : null;
    } catch {
      return null;
    }
  }

  /** The engine of a connection name in any environment (the default first), or null when none has it. */
  private engineOf(name: string): DatabaseType | null {
    const base = this.settings();
    for (const env of [null, ...Object.keys(base.environments ?? {})]) {
      const { connections } = listConnections(settingsForEnv(base, env), this.options.procEnv ?? process.env);
      const found = connections.find((c) => c.name.toLowerCase() === name.toLowerCase());
      if (found) return found.type;
    }
    return null;
  }

  /** The draft, or why the whole bite is refused: the recognizer and each template. */
  private draftOf(raw: unknown): BiteDraft {
    const parsed = parseBiteDraft(raw);
    if ("error" in parsed) throw new BiteError(parsed.error);
    parsed.draft.lookups.forEach((l, i) => this.checkTemplate(l.connection, l.sql, i));
    return parsed.draft;
  }

  private checkTemplate(connection: string, sql: string, index: number): void {
    const engine = this.engineOf(connection);
    if (!engine) throw new BiteError(`Lookup ${index + 1}: no environment has a connection named "${connection}".`);
    const problem = templateProblem(engine, sql);
    if (problem) throw new BiteError(`Lookup ${index + 1}: ${problem}`);
  }

  /**
   * `source` "agent": made by save_bite_tool (in a chat, or the AI authoring chat), through the same checks as the
   * routes; `sourceRef` is then the chat's session ("session:<id>").
   */
  create(raw: unknown, source: BiteSource = "user", sourceRef: string | null = null): Bite {
    const draft = this.draftOf(raw);
    const bite = this.open().create(draft, this.now(), source, sourceRef);
    this.lookups.clear();
    return bite;
  }

  update(id: number, raw: unknown): Bite {
    const store = this.store();
    const existing = store?.get(id);
    if (!store || !existing) throw new BiteError("There is no such bite.", 404, "not_found");
    // A partial body changes only what it names (the card's "Don't underline this bite" sends {enabled: false}).
    const merged = { ...existing, ...(raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) };
    const bite = store.update(id, this.draftOf(merged), this.now());
    this.lookups.clear();
    return bite!;
  }

  remove(id: number): void {
    const store = this.store();
    if (!store || !store.remove(id)) throw new BiteError("There is no such bite.", 404, "not_found");
    this.lookups.clear();
  }

  /** The editor's live check: which samples the recognizer takes, and which ordinary strings it would. No database. */
  test(raw: unknown): { problem: string | null; samples: Array<{ text: string; matches: boolean }>; ordinary: string[] } {
    const body = (raw ?? {}) as { recognizer?: unknown; samples?: unknown };
    const samples = Array.isArray(body.samples) ? body.samples.filter((s): s is string => typeof s === "string").slice(0, 50).map((s) => s.trim().slice(0, 200)).filter(Boolean) : [];
    const problem = recognizerProblem(body.recognizer);
    if (problem) return { problem, samples: samples.map((text) => ({ text, matches: false })), ordinary: [] };
    const recognizer = normalizeRecognizer(body.recognizer as BiteRecognizer);
    const compiled = compileBites([{ id: 0, name: "test", recognizer }]).bites[0];
    return {
      problem: null,
      samples: samples.map((text) => ({ text, matches: biteMatchesWhole(compiled, text) })),
      ordinary: ordinaryMatches(recognizer),
    };
  }

  /** `POST /bites/lookup`: a stored bite's answer for a value, cached for a minute per environment. */
  lookup(raw: unknown): Promise<LookupOutcome> {
    const body = (raw ?? {}) as { bite?: unknown; value?: unknown; env?: unknown; lookup?: unknown };
    const bite = this.find(body.bite);
    if (!bite) return Promise.resolve({ ok: false, status: 404, error: { error: "There is no such bite.", code: "unknown" } });
    const lookup = Number.isInteger(body.lookup) ? (body.lookup as number) : undefined;
    return this.lookups.lookup(bite, body.value, envKeyOf(body.env), { lookup, version: this.definitionsVersion() });
  }

  /**
   * `POST /bites/:id/lookups/try` (the editor's Try): one lookup as written in the editor, never cached. `id` "new" is
   * a bite not saved yet, whose recognizer comes with the request; a saved bite's own recognizer is used otherwise,
   * unless the request brings the one being edited.
   */
  tryLookup(id: string, raw: unknown): Promise<LookupOutcome> {
    const body = (raw ?? {}) as { lookup?: unknown; value?: unknown; env?: unknown; recognizer?: unknown; name?: unknown };
    const saved = id === "new" ? null : this.find(Number(id));
    if (id !== "new" && !saved) return Promise.resolve({ ok: false, status: 404, error: { error: "There is no such bite.", code: "unknown" } });
    const recognizerRaw = body.recognizer ?? saved?.recognizer;
    const problem = recognizerProblem(recognizerRaw);
    if (problem) return Promise.resolve({ ok: false, status: 400, error: { error: problem, code: "refused" } });
    const parsed = parseBiteLookup(body.lookup as Record<string, unknown>);
    if ("error" in parsed) return Promise.resolve({ ok: false, status: 400, error: { error: parsed.error, code: "refused" } });
    const bite: Bite = {
      id: saved?.id ?? 0,
      slug: saved?.slug ?? "new",
      name: typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : saved?.name ?? "New bite",
      description: "",
      recognizer: normalizeRecognizer(recognizerRaw as BiteRecognizer),
      enabled: true,
      surfaces: [],
      columns: [],
      lookups: [parsed.lookup],
      source: "user",
      sourceRef: null,
      createdAt: 0,
      updatedAt: 0,
    };
    return this.lookups.lookup(bite, body.value, envKeyOf(body.env), { lookup: 0, cache: false, version: -1 });
  }

  /**
   * `GET /bites/catalog?q=&connection=` and `bite_catalog_tool`: tables whose name or columns match, with their
   * columns (names and types only). Reads the catalog as it is; never builds it, so nothing touches a database.
   */
  catalog(query: string, connection?: string): BiteCatalogResponse {
    const source = this.options.catalog?.() ?? null;
    if (!source) {
      return {
        available: false,
        reason: "No catalog yet: Rye lists tables once the knowledge map is on and the agent has looked through a database.",
        tables: [],
      };
    }
    const q = query.trim().slice(0, 200);
    if (!q) return { available: true, tables: [] };
    let hits: ReturnType<BiteCatalogSource["searchTables"]>;
    try {
      hits = source.searchTables(q, { scopePrefix: connection || undefined, limit: CATALOG_TABLES });
    } catch (err) {
      // A catalog that can't be read is treated as none: the editor keeps its typed fields.
      (this.options.log ?? console.warn)(`[bites] catalog search failed: ${err instanceof Error ? err.message : String(err)}`);
      return { available: false, reason: "The table catalog couldn't be read.", tables: [] };
    }
    const tables: BiteCatalogTable[] = hits.map((h) => {
      const [conn, ...rest] = h.scope.split("/");
      return {
        connection: conn,
        database: rest.join("/"),
        table: h.table,
        columns: h.columns.slice(0, 200).map((c) => ({ name: c.name, type: c.type })),
      };
    });
    return { available: true, tables };
  }

  /** A bite by id (a number, or digits) or slug. */
  find(ref: unknown): Bite | null {
    const store = this.store();
    if (!store) return null;
    if (typeof ref === "number" && Number.isSafeInteger(ref)) return store.get(ref);
    if (typeof ref === "string" && /^\d+$/.test(ref)) return store.get(Number(ref));
    if (typeof ref === "string" && ref) return store.bySlug(ref);
    return null;
  }
}
