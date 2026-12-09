/**
 * PII mode: the process's state, and how any piece of code finds the scope it is running under.
 *
 * **Off until the server turns it on.** `enablePii(DATA_DIR)` is called by server.ts only, so tests
 * and scripts that call the agent's tools or a model never read or write a real data dir; tests use
 * `setPiiServiceForTests`. Without a service every lookup below answers "off" and Rye behaves
 * exactly as it did before PII mode existed: no file is read, none is made.
 *
 * **Whether a chat is in PII mode:** its own switch (`pii_sessions.enabled`, set from the chat's ⋯
 * menu), else its environment's default (Settings → Privacy). The vault file is created the first
 * time either says "on", or a switch is flipped.
 *
 * **Finding the scope.** A run carries it on its `RunContext` (`pii`), which subagents inherit;
 * a one-off call made for a chat outside a run (its title) is wrapped in `withPiiForSession`. A
 * hosted call with neither takes its environment's default, with a vault of its own that lasts
 * the call (`ambientScope`): it has no chat to keep tokens for, but nothing leaves unmasked.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { toolPolicyOf, type PiiChatState, type PiiColumnInfo, type PiiSettings, type PiiToolPolicy, type PiiTypeKey } from "@rye/shared";
import type { Message } from "@earendil-works/pi-ai";
import { getActiveEnv, getGlobalActiveEnv } from "../config.js";
import { getRunContext } from "../run-context.js";
import { compilePatterns, customTypeName } from "./detectors.js";
import { defaultKeySource, memoryKeySource, type KeySource } from "./key.js";
import { PiiScope, newScopeMemory, type ScopeConfig, type ScopeMemory } from "./scope.js";
import { BUILTIN_TOKEN_TYPES, PiiSettingsStore, columnOverride, envDefaultOn, patternsForEnv } from "./settings.js";
import { ChatVault, PiiVaultDb, randomPrefix, type ColumnRow, type VaultEntry } from "./vault.js";

/** Which tool group a tool belongs to; set by the tool registry (tools/groups.ts knows, this module must not import it). */
let toolGroupOf: (toolName: string) => string | null = () => null;
export function setPiiToolGroups(resolver: (toolName: string) => string | null): void {
  toolGroupOf = resolver;
}

const MCP_TOOL_RE = /^mcp__(.+?)__/;

/** A tool's policy: its group's, with the user's changes; an MCP tool's server's. */
export function toolPolicy(settings: PiiSettings, toolName: string): PiiToolPolicy {
  const group = toolGroupOf(toolName);
  if (group) return toolPolicyOf(settings, group);
  const mcp = MCP_TOOL_RE.exec(toolName);
  if (mcp) return toolPolicyOf(settings, `mcp:${mcp[1]}`);
  return "local";
}

export interface PiiServiceOptions {
  dataDir: string;
  /** Where the vault's key is kept. Default: the Keychain on macOS, else a 0600 file in the data dir (pii/key.ts). */
  keySource?: KeySource;
}

interface SessionState {
  vault: ChatVault;
  memory: ScopeMemory;
}

const MAX_OPEN_SESSIONS = 40;
const VAULT_RETRY_MS = 10_000;

export class PiiService {
  readonly vaultPath: string;
  private readonly settingsStore: PiiSettingsStore;
  private readonly keySource: KeySource;
  private vaultDb: PiiVaultDb | null = null;
  private vaultError: string | null = null;
  private vaultFailedAt = 0;
  private readonly sessions = new Map<string, SessionState>();

  constructor(opts: PiiServiceOptions) {
    this.vaultPath = join(opts.dataDir, "pii-vault.db");
    this.settingsStore = new PiiSettingsStore(join(opts.dataDir, "pii-settings.json"));
    this.keySource = opts.keySource ?? defaultKeySource(opts.dataDir);
  }

  settings(): PiiSettings {
    return this.settingsStore.read();
  }

  updateSettings(patch: unknown): PiiSettings {
    return this.settingsStore.update(patch);
  }

  /** The vault, opened if its file exists, or made when `create` says PII mode is now in use. Null when there is none (or it can't be opened). */
  private db(create: boolean): PiiVaultDb | null {
    if (this.vaultDb) return this.vaultDb;
    if (!create && !PiiVaultDb.exists(this.vaultPath)) return null;
    // A vault that wouldn't open is tried again, but not on every call.
    if (this.vaultError !== null && Date.now() - this.vaultFailedAt < VAULT_RETRY_MS) return null;
    try {
      this.vaultDb = PiiVaultDb.open(this.vaultPath, this.keySource);
      this.vaultError = null;
    } catch (err) {
      this.vaultError = err instanceof Error ? err.message : String(err);
      this.vaultFailedAt = Date.now();
      console.warn(`[pii] the vault can't be opened: ${this.vaultError}`);
      return null;
    }
    return this.vaultDb;
  }

  /** There is a vault file, and it can't be opened: which chats are in PII mode is then unknown. */
  private vaultBroken(): boolean {
    return PiiVaultDb.exists(this.vaultPath) && this.db(false) === null;
  }

  /** For Settings → Privacy: whether there is a vault, where its key is, and what is wrong if anything. */
  status(): { vault: "none" | "ready" | "error"; key: KeySource["kind"] | null; error?: string } {
    if (!PiiVaultDb.exists(this.vaultPath) && !this.vaultDb) return { vault: "none", key: null };
    const db = this.db(false);
    return db ? { vault: "ready", key: db.keyKind } : { vault: "error", key: null, error: this.vaultError ?? "unknown" };
  }

  /** A chat's switch as it stands: its own, else its environment's default. */
  chatState(sessionId: string, envKey: string | null | undefined): PiiChatState {
    // Fail closed: a vault that exists but won't open may hold this chat's "on", so every chat counts as on.
    if (this.vaultBroken()) return { enabled: true, source: "chat" };
    const own = this.db(false)?.session(sessionId)?.enabled ?? null;
    if (own !== null) return { enabled: own, source: "chat" };
    return { enabled: envDefaultOn(this.settings(), envKey), source: "environment" };
  }

  /** Sets a chat's own switch; null puts it back on its environment's default. */
  setChat(sessionId: string, enabled: boolean | null): void {
    // A chat going back to the default when there is no vault has nothing to undo.
    if (enabled === null && !PiiVaultDb.exists(this.vaultPath) && !this.vaultDb) return;
    const db = this.db(true);
    if (!db) throw new Error(`PII mode can't be changed: ${this.vaultError ?? "the vault can't be opened"}`);
    db.setEnabled(sessionId, enabled);
  }

  private scopeConfig(settings: PiiSettings, envKey: string | null | undefined): ScopeConfig {
    const custom = compilePatterns(patternsForEnv(settings, envKey), BUILTIN_TOKEN_TYPES);
    return {
      types: new Set((Object.keys(settings.types) as PiiTypeKey[]).filter((k) => settings.types[k])),
      emailForm: settings.emailForm,
      dates: settings.dates,
      custom,
      strictness: settings.strictness,
      maskLocalModels: settings.maskLocalModels,
      toolPolicy: (name) => toolPolicy(settings, name),
      knownTypes: new Set([...BUILTIN_TOKEN_TYPES, ...custom.map((p) => p.type)]),
    };
  }

  private sessionState(sessionId: string): SessionState {
    const open = this.sessions.get(sessionId);
    if (open) {
      // Most recently used last, so the one dropped when there are too many is the one longest idle.
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, open);
      return open;
    }
    const db = this.db(true);
    let state: SessionState;
    if (db) {
      const row = db.ensureSession(sessionId);
      state = {
        vault: new ChatVault(row.prefix, db.entries(sessionId), row.nextN, { append: (entries, nextN) => db.append(sessionId, entries, nextN) }),
        memory: newScopeMemory(),
      };
    } else {
      // The vault can't be opened. Under "send and warn" the chat still gets tokens, kept only in this process.
      state = { vault: new ChatVault(randomPrefix()), memory: newScopeMemory() };
    }
    this.sessions.set(sessionId, state);
    if (this.sessions.size > MAX_OPEN_SESSIONS) this.sessions.delete(this.sessions.keys().next().value as string);
    return state;
  }

  /**
   * The scope a run of this chat works under; null when the chat isn't in PII mode. Throws when it
   * is but the vault can't be opened and strictness is `block`.
   */
  scopeForSession(sessionId: string, envKey: string | null | undefined): PiiScope | null {
    if (!this.chatState(sessionId, envKey).enabled) return null;
    const settings = this.settings();
    const state = this.sessionState(sessionId);
    const scope = new PiiScope(sessionId, state.vault, this.scopeConfig(settings, envKey), state.memory);
    if (!this.vaultDb) {
      if (settings.strictness === "block") {
        this.sessions.delete(sessionId);
        throw new Error(`PII mode is on for this chat, but its vault can't be opened (${this.vaultError ?? "unknown error"}), so nothing can be masked. Fix the vault, or choose "Send and warn" in Settings → Privacy.`);
      }
      scope.warn("The PII vault couldn't be opened, so this chat's tokens are kept only until Rye restarts.");
    }
    return scope;
  }

  /**
   * A chat's scope that writes nothing until told to: its vault starts as the chat's stored one (or empty, with a
   * new prefix, for a chat that has none), and the tokens it issues are held in memory. `commit` writes them to the
   * vault (creating the chat's row with that prefix) and drops any copy of the chat's vault this process had open,
   * so its next run reads them. For PII mode's scan (never committed) and protect pass (pii/migrate.ts).
   */
  detachedScope(sessionId: string, envKey: string | null | undefined): { scope: PiiScope; commit: () => void } {
    const db = this.db(false);
    const row = db?.session(sessionId) ?? null;
    const prefix = row?.prefix ?? randomPrefix();
    const held: VaultEntry[] = [];
    let nextN = row?.nextN ?? 1;
    const vault = new ChatVault(prefix, row && db ? db.entries(sessionId) : [], row?.nextN ?? 1, {
      append: (entries, next) => {
        held.push(...entries);
        nextN = Math.max(nextN, next);
      },
    });
    const scope = new PiiScope(sessionId, vault, this.scopeConfig(this.settings(), envKey));
    const commit = () => {
      vault.flush();
      const target = this.db(true);
      if (!target) throw new Error(`the vault can't be opened (${this.vaultError ?? "unknown error"})`);
      const stored = target.ensureSession(sessionId, prefix);
      // Nothing else writes a chat's row between reading it and this (the caller works synchronously), but a
      // prefix that differs would make every token in the masked text mean nothing: refuse rather than write.
      if (stored.prefix !== prefix || stored.nextN > (row?.nextN ?? 1)) throw new Error("the chat's vault changed while it was being masked");
      target.append(sessionId, held, nextN);
      this.sessions.delete(sessionId);
    };
    return { scope, commit };
  }

  /** A scope with a vault of its own, for one hosted call that belongs to no chat. */
  ephemeralScope(envKey: string | null | undefined): PiiScope {
    return new PiiScope(null, new ChatVault(randomPrefix()), this.scopeConfig(this.settings(), envKey));
  }

  /** Whether the chat's session file holds tokens (it was last saved in PII mode). */
  sessionTokenized(sessionId: string): boolean {
    return this.db(false)?.session(sessionId)?.tokenized === true;
  }

  markTokenized(sessionId: string, tokenized: boolean): void {
    const db = this.db(tokenized);
    if (!db) return;
    if (db.session(sessionId)?.tokenized === tokenized) return;
    db.setTokenized(sessionId, tokenized);
  }

  /** A scope for reading a chat's tokens back whatever its switch says now (a chat that has left PII mode). */
  restorerForSession(sessionId: string): PiiScope | null {
    const db = this.db(false);
    if (!db?.session(sessionId)) return null;
    return new PiiScope(sessionId, this.sessionState(sessionId).vault, this.scopeConfig(this.settings(), null));
  }

  /** A deleted chat: its switch, its tokens and its values go with it. */
  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.db(false)?.forget(sessionId);
  }

  // --- columns ---

  /** What a column was classified as, if it has been. */
  columnClass(connection: string, database: string, table: string, column: string): ColumnRow | null {
    return this.db(false)?.column(connection, database, table, column) ?? null;
  }

  recordColumns(rows: ColumnRow[]): void {
    if (rows.length > 0) this.db(true)?.recordColumns(rows);
  }

  /** Every classified column, with what the user set instead, plus the user's settings for columns Rye hasn't seen. */
  columnList(): PiiColumnInfo[] {
    const settings = this.settings();
    const seen = new Set<string>();
    const out: PiiColumnInfo[] = [];
    for (const row of this.db(false)?.columns() ?? []) {
      const override = columnOverride(settings, row.connection, row.database, row.table, row.column);
      seen.add(`${row.connection}\0${row.table}.${row.column}`);
      seen.add(`${row.connection}\0${row.database}.${row.table}.${row.column}`);
      if (row.class === "none" && override === undefined) continue;
      out.push({ connection: row.connection, database: row.database, table: row.table, column: row.column, detected: row.class, reason: row.reason, ...(override !== undefined ? { override } : {}) });
    }
    for (const [connection, cols] of Object.entries(settings.columns)) {
      for (const [path, cls] of Object.entries(cols)) {
        if (seen.has(`${connection}\0${path}`)) continue;
        const parts = path.split(".");
        const column = parts.pop()!;
        const table = parts.pop()!;
        out.push({ connection, database: parts.join("."), table, column, detected: "none", reason: "name", override: cls });
      }
    }
    return out;
  }

  close(): void {
    this.vaultDb?.close();
    this.vaultDb = null;
    this.sessions.clear();
  }
}

// ---------------------------------------------------------------------------
// The process's service, and the scope of the code that is running
// ---------------------------------------------------------------------------

let service: PiiService | null = null;

/** Turns PII mode's machinery on for this process. Only the server calls it. */
export function enablePii(dataDir: string, opts: Omit<PiiServiceOptions, "dataDir"> = {}): PiiService {
  service = new PiiService({ dataDir, ...opts });
  return service;
}

export function piiService(): PiiService | null {
  return service;
}

export function setPiiServiceForTests(next: PiiService | null): void {
  service?.close();
  service = next;
}

/** A service on a throwaway data dir whose key never leaves the process. */
export function testPiiService(dataDir: string): PiiService {
  return new PiiService({ dataDir, keySource: memoryKeySource() });
}

const explicit = new AsyncLocalStorage<{ scope: PiiScope | null }>();

/** Runs `fn` with the scope decided: a `PiiScope`, or null for "not in PII mode". */
export function withPiiScope<T>(scope: PiiScope | null, fn: () => T): T {
  return explicit.run({ scope }, fn);
}

/** Runs `fn` under a chat's scope: for a call made for that chat outside one of its runs (its title). */
export function withPiiForSession<T>(sessionId: string | undefined, fn: () => T): T {
  if (!service || !sessionId) return fn();
  let scope: PiiScope | null;
  try {
    scope = service.scopeForSession(sessionId, getActiveEnv());
  } catch {
    // The chat is in PII mode and can't be masked: the call is still made masked, with a vault of its own.
    scope = service.ephemeralScope(getActiveEnv());
  }
  return withPiiScope(scope, fn);
}

/** `undefined`: nobody decided for the code that is running. */
function decidedScope(): PiiScope | null | undefined {
  const store = explicit.getStore();
  if (store) return store.scope;
  const pii = getRunContext()?.pii;
  return pii === undefined ? undefined : pii || null;
}

/** The scope of the run or call that is executing; null when it isn't in PII mode (or nothing says it is). */
export function currentPiiScope(): PiiScope | null {
  return decidedScope() ?? null;
}

/**
 * The scope for a hosted call. Where nothing was decided (a call that belongs to no chat), the
 * environment's default decides, and "on" gets a vault that lasts the call.
 */
export function ambientScope(): PiiScope | null {
  const decided = decidedScope();
  if (decided !== undefined) return decided;
  if (!service) return null;
  const env = getActiveEnv();
  return envDefaultOn(service.settings(), env) ? service.ephemeralScope(env) : null;
}

/**
 * Whether the code that is running is in PII mode. For the paths that send text somewhere without
 * a model call to guard (Copilot embeddings, a remote rerank server): in PII mode they stay local.
 */
export function piiActive(): boolean {
  return ambientScope() !== null;
}

/**
 * Decides a run's scope from its chat and puts it on the run's context, where everything the run
 * calls finds it. A scope already decided (the server did, before routing) is kept. `requested`:
 * the switch as the request carried it, for a chat that has no session yet.
 */
export function beginRunPii(sessionId: string, requested?: boolean): PiiScope | null {
  const already = decidedScope();
  if (already !== undefined) return already;
  const ctx = getRunContext();
  if (!service) {
    if (ctx) ctx.pii = false;
    return null;
  }
  if (typeof requested === "boolean") service.setChat(sessionId, requested);
  const scope = service.scopeForSession(sessionId, ctx ? ctx.envKey : getGlobalActiveEnv());
  if (ctx) ctx.pii = scope ?? false;
  return scope;
}

/** Runs each step of a generator under a scope: for a run that has no `RunContext` to carry it. */
export async function* iterateWithPiiScope<T>(scope: PiiScope | null, source: AsyncGenerator<T>): AsyncGenerator<T> {
  try {
    for (;;) {
      const next = await withPiiScope(scope, () => source.next());
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await withPiiScope(scope, async () => {
      await source.return?.(undefined);
    }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// The session file
// ---------------------------------------------------------------------------

function storageScope(sessionId: string): PiiScope | null {
  // Inside a run of this chat, what the run decided stands (a switch flipped mid-run takes effect on the next).
  const decided = decidedScope();
  if (decided !== undefined && (decided === null || decided.sessionId === sessionId)) return decided;
  if (!service) return null;
  try {
    return service.scopeForSession(sessionId, getActiveEnv());
  } catch {
    return null;
  }
}

/**
 * A chat's messages as its session file should hold them: tokenized while the chat is in PII mode
 * (design §3: the session file is the model's history, so it holds what the model saw), untouched
 * otherwise.
 */
export function piiForStorage(sessionId: string, messages: Message[]): Message[] {
  if (!service) return messages;
  const scope = storageScope(sessionId);
  if (!scope) return messages;
  const out = scope.tokenizeMessages(messages);
  service.markTokenized(sessionId, true);
  return out;
}

/**
 * A chat's history as a run should start from it. In PII mode: as stored (tokens), noted as
 * already sent. Not in PII mode but stored with tokens (the chat just left PII mode): its values
 * put back, once; `save` writes that down.
 */
export function piiHistory(sessionId: string, history: Message[], save: (messages: Message[]) => void): Message[] {
  if (!service) return history;
  const scope = currentPiiScope();
  if (scope?.sessionId === sessionId) {
    if (service.sessionTokenized(sessionId)) scope.adoptHistory(history);
    return history;
  }
  if (!service.sessionTokenized(sessionId)) return history;
  const restorer = service.restorerForSession(sessionId);
  if (!restorer) return history;
  const restored = restorer.restoreMessages(history);
  service.markTokenized(sessionId, false);
  save(restored);
  return restored;
}

/** A value as the user should see it: this run's tokens swapped back. Unchanged outside PII mode. */
export function piiShown<T>(value: T): T {
  const scope = currentPiiScope();
  return scope ? scope.restoreDeep(value) : value;
}

/** A value as Rye's log may print it: tokens, never the values behind them. Unchanged outside PII mode. */
export function piiLogged<T>(value: T): T {
  const scope = currentPiiScope();
  return scope ? scope.tokenizeDeep(value) : value;
}

/**
 * Text (or anything holding text) that is about to be shortened on its way to a model, masked first.
 * Rye cuts text in many places (a step label's arguments, a title's first 300 characters, an old
 * tool result); a cut through a value would leave a piece of it that no detector recognises, so in
 * PII mode the order is always mask, then cut. Tokenizing is idempotent, so the guard's own pass
 * over the result changes nothing. Unchanged outside PII mode.
 */
export const piiMasked: <T>(value: T) => T = piiLogged;

/**
 * `text` cut to `max` characters for something the user also sees, never through a masked value:
 * masked, cut, and the whole tokens that are left put back. Outside PII mode a plain cut.
 */
export function piiCut(text: string, max: number, ellipsis = "…"): string {
  const scope = currentPiiScope();
  if (!scope) return text.length > max ? `${text.slice(0, max)}${ellipsis}` : text;
  const masked = scope.tokenize(text);
  return masked.length > max ? `${scope.restore(masked.slice(0, max))}${ellipsis}` : text;
}

/**
 * What to add to the result of a tool that was given tokens instead of values, so the model and
 * the user both know why it may have found nothing. "" when the tool got no tokens.
 */
export function outboundToolNote(toolName: string, args: unknown): string {
  const scope = currentPiiScope();
  if (!scope || scope.config.toolPolicy(toolName) !== "outbound" || !scope.holdsTokens(args)) return "";
  return "\n\n[PII mode] This tool reaches outside this machine, so it was given the tokens in its arguments, not the values they stand for. If it found nothing, that may be why. The user can let this tool have real values in Settings → Tools.";
}

export { customTypeName };
