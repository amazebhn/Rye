/**
 * PII mode: chats from before it (Settings → Privacy, "Chats from before PII mode").
 *
 * A chat that was saved before PII mode existed (or while it was off) has real values in two places a model can
 * read: its session file, which is the history it is sent (masked on its next request, at the cost of a cache
 * miss), and its tool calls in the investigation log (`history.db`), which the `history` tools show as they are
 * (that group's policy is `none`) and which are kept after the session file changes. What the user reads is
 * `chats.db`, which nothing here touches.
 *
 * - **Scan** (`scan`) reads, for every chat in PII mode now (its own switch, else its environment's default), its
 *   session file and its logged tool calls, and counts the values found in clear text, with the vault the chat
 *   already has (so known values from database columns count too) and in a copy of it that is never written.
 *   Tokens already there are not counted. It writes nothing: no vault row, no token, no file.
 * - **Protect** (`startProtect`) runs in the background, one chat at a time: it scans again, then for each chat
 *   found masks its session file exactly as a save in PII mode would (`piiForStorage`) and its logged calls'
 *   arguments, question and output, keeping ids and everything else. Before anything is written it checks that
 *   putting the values back into the masked text gives what was there (`restore(mask(x)) === restore(x)`, which
 *   for text holding no tokens is `x` itself); a chat that fails is left exactly as it was and reported. A chat
 *   Rye is working in is left alone. Masking masked text changes nothing, so running it twice changes nothing.
 *
 * Nothing here calls a model or sends anything anywhere, and nothing it returns holds a value: counts, token
 * types, chat ids and titles only.
 */

import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import type { PiiChatRef, PiiChatSkipReason, PiiProtectStatus, PiiScanChat, PiiScanReport } from "@rye/shared";
import { argsText, type EventText, type InvestigationLog } from "../history/log.js";
import type { Masked, PiiScope } from "./scope.js";
import type { PiiService } from "./service.js";

/** A chat as the migration needs it (chats.db's summary rows, newest first). */
export interface MigrationChat {
  id: string;
  title: string;
  sessionId: string;
  env?: string;
  kind?: string;
}

export interface PiiMigrationDeps {
  service: () => PiiService | null;
  /** Where agent/loop.ts keeps one JSON file of messages per session. */
  sessionsDir: string;
  /** Every chat, newest first. */
  chats: () => MigrationChat[];
  /** The investigation log, or null when there is none yet (it is never created here). */
  log: () => InvestigationLog | null;
  /** Whether a run is working in a session now (session/lifecycle.ts). */
  isRunning: (sessionId: string) => boolean;
  /** Lets the server answer other requests between chats. Default: a macrotask. */
  pause?: () => Promise<void>;
}

/** A refusal the routes answer with its message (no service, a vault that won't open, a protect pass already going). */
export class PiiMigrationError extends Error {
  constructor(message: string, readonly code: "unavailable" | "vault" | "busy") {
    super(message);
    this.name = "PiiMigrationError";
  }
}

/** How a session that belongs to no chat in the list is named (an SOP or agent being written, a quick chat). */
export const OTHER_CONVERSATION = "A conversation not in the chat list";

/** Why a chat that was found was left as it was. */
const NOT_EXACT =
  "Some values in it are written in more than one way (an address in another case, a number with other separators), so the masked text would not give back exactly what was there. Left as it was.";

/** The session file's name, as agent/loop.ts makes it. */
const sessionFileName = (sessionId: string) => `${sessionId.replace(/[^a-zA-Z0-9-_]/g, "_")}.json`;

interface Candidate {
  ref: PiiChatRef;
  sessionId: string;
  env: string | null;
  kind?: string;
  /** The session file, when there is one. */
  file: string | null;
}

/** One chat's stored text, masked through a scope, with what was found. Nothing written. */
interface Analysis {
  found: Map<string, string>;
  session: { original: Message[]; masked: Message[] } | null;
  /** Logged calls that hold values, and their masked text. */
  events: Array<{ original: EventText; masked: EventText; parsedArgs: unknown; maskedArgs: unknown }>;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function readSession(file: string): Message[] | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as Message[]) : null;
  } catch {
    return null;
  }
}

function parseArgs(json: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(json) as unknown };
  } catch {
    return { ok: false };
  }
}

function analyse(scope: PiiScope, candidate: Candidate, log: InvestigationLog | null): Analysis {
  const found = new Map<string, string>();
  const note = (list: Masked[]) => {
    for (const m of list) found.set(m.key, m.type);
  };
  let session: Analysis["session"] = null;
  const messages = candidate.file ? readSession(candidate.file) : null;
  if (messages) {
    const masked = scope.tokenizeMessagesFound(messages);
    note(masked.found);
    if (masked.found.length > 0) session = { original: messages, masked: masked.messages };
  }
  const events: Analysis["events"] = [];
  for (const ev of log?.sessionEventTexts(candidate.sessionId) ?? []) {
    const parsed = parseArgs(ev.args);
    const args = scope.tokenizeDeepFound(parsed.ok ? parsed.value : ev.args);
    const asked = scope.tokenizeDeepFound(ev.asked);
    const output = scope.tokenizeDeepFound(ev.output);
    if (args.found.length + asked.found.length + output.found.length === 0) continue;
    note(args.found);
    note(asked.found);
    note(output.found);
    const argsChanged = args.found.length > 0;
    events.push({
      original: ev,
      masked: {
        id: ev.id,
        args: !argsChanged ? ev.args : parsed.ok ? JSON.stringify(args.value) : (args.value as string),
        // The searchable line is made from the arguments, as when the call was indexed.
        argsText: !argsChanged ? ev.argsText : parsed.ok && isPlainObject(args.value) ? argsText(args.value) : scope.tokenize(ev.argsText),
        asked: asked.value,
        output: output.value,
      },
      parsedArgs: parsed.ok ? parsed.value : ev.args,
      maskedArgs: args.value,
    });
  }
  return { found, session, events };
}

/** Whether every masked text gives back, with the chat's values put in, exactly what the stored text does. */
function restoresExactly(scope: PiiScope, a: Analysis): boolean {
  if (a.session && JSON.stringify(scope.restoreMessages(a.session.masked)) !== JSON.stringify(scope.restoreMessages(a.session.original))) return false;
  for (const ev of a.events) {
    if (JSON.stringify(scope.restoreDeep(ev.maskedArgs)) !== JSON.stringify(scope.restoreDeep(ev.parsedArgs))) return false;
    if (scope.restore(ev.masked.asked) !== scope.restore(ev.original.asked)) return false;
    if (scope.restore(ev.masked.output) !== scope.restore(ev.original.output)) return false;
  }
  return true;
}

function typesOf(found: Map<string, string>): Record<string, number> {
  const types: Record<string, number> = {};
  for (const type of found.values()) types[type] = (types[type] ?? 0) + 1;
  return types;
}

const idleStatus = (): PiiProtectStatus => ({ state: "idle", startedAt: null, finishedAt: null, total: 0, done: 0, current: null, protected: [], skipped: [], failed: [] });

export class PiiMigration {
  private job: PiiProtectStatus = idleStatus();
  private running: Promise<void> | null = null;

  constructor(private readonly deps: PiiMigrationDeps) {}

  private serviceOrThrow(): PiiService {
    const service = this.deps.service();
    if (!service) throw new PiiMigrationError("PII mode is not available in this process.", "unavailable");
    const vault = service.status();
    if (vault.vault === "error") throw new PiiMigrationError(`The PII vault can't be opened (${vault.error ?? "unknown error"}), so no chat can be scanned or protected.`, "vault");
    return service;
  }

  private pause(): Promise<void> {
    return this.deps.pause ? this.deps.pause() : new Promise((resolve) => setTimeout(resolve, 0));
  }

  /** Every chat (newest first), then every session file no chat names. */
  private candidates(): Candidate[] {
    const dir = this.deps.sessionsDir;
    let files: Set<string>;
    try {
      files = new Set(existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : []);
    } catch {
      files = new Set();
    }
    const out: Candidate[] = [];
    const claimed = new Set<string>();
    for (const chat of this.deps.chats()) {
      if (!chat.sessionId) continue;
      const name = sessionFileName(chat.sessionId);
      // Two chats on one session (a quick chat saved twice): the newest names it.
      if (claimed.has(name)) continue;
      claimed.add(name);
      out.push({ ref: { chatId: chat.id, title: chat.title }, sessionId: chat.sessionId, env: chat.env ?? null, kind: chat.kind, file: files.has(name) ? join(dir, name) : null });
    }
    for (const name of [...files].sort()) {
      if (claimed.has(name)) continue;
      out.push({ ref: { chatId: null, title: OTHER_CONVERSATION }, sessionId: name.slice(0, -".json".length), env: null, file: join(dir, name) });
    }
    return out;
  }

  /** Why a chat is left out now, or null when it is to be looked at. */
  private skipReason(service: PiiService, c: Candidate): PiiChatSkipReason | null {
    if (c.kind === "code") return "code";
    if (!service.chatState(c.sessionId, c.env).enabled) return "off";
    if (this.deps.isRunning(c.sessionId)) return "running";
    return null;
  }

  /** Read-only: which chats in PII mode hold values in clear text. Writes nothing and issues no token. */
  async scan(): Promise<PiiScanReport> {
    return (await this.scanDetailed()).report;
  }

  private async scanDetailed(): Promise<{ report: PiiScanReport; found: Candidate[] }> {
    const service = this.serviceOrThrow();
    const log = this.deps.log();
    const report: PiiScanReport = { scannedAt: Date.now(), chats: [], totals: { chats: 0, events: 0, values: 0, types: {} }, clean: 0, skipped: [] };
    const found: Candidate[] = [];
    for (const c of this.candidates()) {
      const reason = this.skipReason(service, c);
      if (reason) {
        // A chat out of PII mode with nothing stored has nothing a model could read back: not worth a line.
        if (reason !== "off" || c.file) report.skipped.push({ ...c.ref, reason });
        continue;
      }
      // The chat's vault as it stands, in a copy that is never written (nothing is committed).
      const { scope } = service.detachedScope(c.sessionId, c.env);
      const a = analyse(scope, c, log);
      if (a.found.size === 0) {
        if (c.file || a.events.length > 0) report.clean++;
        await this.pause();
        continue;
      }
      const types = typesOf(a.found);
      report.chats.push({ ...c.ref, types, values: a.found.size, inHistory: a.session !== null, events: a.events.length });
      report.totals.chats++;
      report.totals.events += a.events.length;
      report.totals.values += a.found.size;
      for (const [type, n] of Object.entries(types)) report.totals.types[type] = (report.totals.types[type] ?? 0) + n;
      found.push(c);
      await this.pause();
    }
    return { report, found };
  }

  /** Where the protect pass stands (or how the last one ended). */
  status(): PiiProtectStatus {
    return structuredClone(this.job);
  }

  /** Starts protecting every chat a fresh scan finds; returns at once. Throws while one is going. */
  startProtect(): PiiProtectStatus {
    if (this.running) throw new PiiMigrationError("Chats are already being protected.", "busy");
    this.serviceOrThrow();
    this.job = { ...idleStatus(), state: "running", startedAt: Date.now() };
    this.running = this.protectAll()
      .catch((err) => {
        this.job.failed.push({ chatId: null, title: "All chats", reason: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        this.job.state = "done";
        this.job.current = null;
        this.job.finishedAt = Date.now();
        this.running = null;
      });
    return this.status();
  }

  /** Resolves when the protect pass going now (if any) has finished. */
  async settled(): Promise<void> {
    await this.running;
  }

  private async protectAll(): Promise<void> {
    const { found } = await this.scanDetailed();
    this.job.total = found.length;
    for (const c of found) {
      this.job.current = c.ref;
      this.protectOne(c);
      this.job.done++;
      await this.pause();
    }
  }

  /**
   * One chat, start to finish without yielding, so no run can start in it or save it in between: decided again
   * (its switch, a run), masked, checked, then written: the vault's new tokens first (so whatever is written can
   * always be read back), then the session file, then the log.
   */
  private protectOne(c: Candidate): void {
    const service = this.deps.service();
    if (!service) throw new PiiMigrationError("PII mode is not available in this process.", "unavailable");
    const reason = this.skipReason(service, c);
    if (reason) {
      this.job.skipped.push({ ...c.ref, reason });
      return;
    }
    const log = this.deps.log();
    const { scope, commit } = service.detachedScope(c.sessionId, c.env);
    const a = analyse(scope, c, log);
    if (a.found.size === 0) return; // Nothing left in clear text (masked since the scan, or by a run).
    if (!restoresExactly(scope, a)) {
      this.job.failed.push({ ...c.ref, reason: NOT_EXACT });
      return;
    }
    try {
      commit();
    } catch (err) {
      this.job.failed.push({ ...c.ref, reason: `Its tokens couldn't be saved (${err instanceof Error ? err.message : String(err)}). Left as it was.` });
      return;
    }
    if (a.session && c.file) {
      try {
        const tmp = `${c.file}.pii-${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(a.session.masked), "utf8");
        renameSync(tmp, c.file);
        service.markTokenized(c.sessionId, true);
      } catch (err) {
        this.job.failed.push({ ...c.ref, reason: `Its history couldn't be written (${err instanceof Error ? err.message : String(err)}). Left as it was.` });
        return;
      }
    }
    if (a.events.length > 0 && log) {
      try {
        log.replaceEventTexts(a.events.map((e) => e.masked));
      } catch (err) {
        this.job.failed.push({
          ...c.ref,
          reason: `Its history was protected, but its logged tool calls couldn't be updated (${err instanceof Error ? err.message : String(err)}). Run it again.`,
        });
        return;
      }
    }
    this.job.protected.push({ ...c.ref, values: a.found.size, events: a.events.length });
  }
}
