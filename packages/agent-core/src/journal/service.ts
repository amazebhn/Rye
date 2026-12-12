/**
 * The journal (docs/design/journal.md §3.2): one line per chat for Rye and each agent whose "Remember recent chats"
 * switch is on, folded into a tree of summaries, and a short glimpse of it on the first message of a chat.
 *
 * **On by default** (the user, 2026-12-12, after the recall benchmark), for Rye and every agent that doesn't skip
 * Rye's base prompt; only turning a switch off is stored. **Turned off means nothing:** with every switch turned off
 * the sweep reads the settings and returns: no `journal.db`, no model call, nothing in any prompt. Only the server
 * turns the service on (`enableJournal`, started under `import.meta.main`); tests build their own (`new
 * JournalService`, `setJournalForTests`) with an injected model, a temporary data dir and their own clock.
 *
 * **A gentle backfill.** An existing install's first sweeps write lines for each owner's latest
 * `AUTO_BACKFILL_CHATS` (50); turning a switch on or Rebuild goes back `BACKFILL_CHATS` (200). Within that window
 * lines are written oldest first (sequence numbers fix the tree's blocks, so they must follow the chats' order), at
 * most `MAX_CALLS_PER_SWEEP` calls a sweep with a gap between. A labels model that can't be reached stops the sweep
 * and isn't asked again for a minute, doubling to half an hour (`MODEL_RETRY_MS`).
 *
 * **Never on a run's path.** Lines and summaries are written by a background sweep, one model call at a time with a
 * gap between, at most `maxCalls` a sweep. The glimpse only reads.
 *
 * **PII mode.** A line is written under its chat's own scope (`withPiiForSession`: the labels model sees tokens) and
 * stored masked with that scope, so `journal.db` holds no value the chat's session file doesn't already hold as a
 * token. Summaries are made from the stored lines, tokens and all. The glimpse brings each line into the reading
 * chat through `carryFromChat` (the other chat's tokens translated value by value into this chat's), or, for a chat
 * not in PII mode, with the values put back from the vault.
 */

import type { Message } from "@earendil-works/pi-ai";
import { firstTurnOf } from "../agent/turn-context.js";
import type { ChatHistoryRecord, ChatSummary } from "../chat/store.js";
import { carryFromChat } from "../chat/carry-pii.js";
import { shortDate } from "../chat/when.js";
import { PiiBlockedError } from "../pii/scope.js";
import { currentPiiScope, cutOutsideTokens, piiCut, piiService, withPiiForSession } from "../pii/service.js";
import { TOKEN_RE } from "../pii/tokens.js";
import { chatLines, shortChatId } from "../tools/chats.js";
import { LINE_CHARS, SUMMARY_CHARS, cleanLine, cleanSummary, labelsJournalModel, type JournalModel } from "./model.js";
import { JournalStore, type LineRow } from "./store.js";
import { BLOCK, cover, neededSummaries, type TreeLine, type TreeSummary } from "./tree.js";

/** The owner id of Rye's own journal (agents use their ids). */
export const RYE_OWNER = "rye";
/** A chat must have been quiet this long before its line is written. */
export const QUIET_MS = 10 * 60_000;
/** How often the sweep looks; the first one runs soon after start (the catch-up). */
export const SWEEP_MS = 2 * 60_000;
export const FIRST_SWEEP_MS = 20_000;
/** Pause between two model calls of a sweep, and most calls in one sweep. */
export const CALL_GAP_MS = 1_500;
export const MAX_CALLS_PER_SWEEP = 30;
/**
 * How far back an owner's chats get a line. The journal is on by default, so an existing install's first start
 * backfills by itself through the labels model (which may be hosted): that automatic backfill takes only an owner's
 * latest `AUTO_BACKFILL_CHATS`. Turning a switch on, or Rebuild, asks for the full `BACKFILL_CHATS` (kept in
 * journal.db, so it survives a restart).
 */
export const BACKFILL_CHATS = 200;
export const AUTO_BACKFILL_CHATS = 50;
/**
 * A labels model that can't be reached (stopped Ollama, a provider outage) isn't asked again for a minute, then two,
 * doubling to half an hour, like the decision model's `DECISION_RETRY_MS`; a call that works resets it.
 */
export const MODEL_RETRY_MS = 60_000;
export const MODEL_RETRY_MAX_MS = 30 * 60_000;
/** A chat whose line the model failed to write is tried this many times until it changes. */
const MAX_TRIES = 3;
/** Lines shown word for word in the glimpse. */
export const GLIMPSE_RECENT = 15;
/** The glimpse's hard cap, in characters (about 700 tokens). */
export const GLIMPSE_MAX_CHARS = 2_800;
/** What the line-writer reads of a chat. */
const TRANSCRIPT_MESSAGES = 10;
const TRANSCRIPT_MESSAGE_CHARS = 600;
const TRANSCRIPT_OPENING_CHARS = 300;

/** What the service reads of the chat store. */
export interface JournalChats {
  summaries(): ChatSummary[];
  get(id: string): ChatHistoryRecord | null;
  answerers(ids?: readonly string[]): Map<string, Set<string>>;
}

export interface JournalServiceOptions {
  dataDir: string;
  chats: JournalChats;
  /** Whose journal is on now: `RYE_OWNER` and agent ids. Read at every sweep and glimpse. */
  owners: () => ReadonlySet<string>;
  /** Agent names for the transcript ("Marvin (an agent)"). */
  agentName?: (id: string) => string | undefined;
  model?: JournalModel;
  now?: () => number;
  timeZone?: () => string;
  isRunning?: (sessionId: string) => boolean;
  quietMs?: number;
  gapMs?: number;
  maxCalls?: number;
  /** The full backfill (an owner turned on by the user, or rebuilt) and the automatic one (on by default). */
  backfill?: number;
  autoBackfill?: number;
  /** Waits between model calls; tests pass one that doesn't. */
  sleep?: (ms: number) => Promise<void>;
}

export interface SweepReport {
  /** Lines written or rewritten. */
  lines: number;
  /** Summaries made (model calls) and copied (a block with one half). */
  summaries: number;
  /** Model calls made. */
  calls: number;
  /** Chats still waiting for a line when the sweep stopped (its call limit). */
  pending: number;
  /** Lines removed because their chat is gone. */
  removed: number;
}

export interface JournalStatus {
  on: boolean;
  /** Chats with a line in this owner's journal. */
  lines: number;
  summaries: number;
  /** Chats waiting for a line, as of the last sweep. */
  pending: number;
  /** A sweep is going now. */
  running: boolean;
  sweeps: number;
  /** The labels model couldn't be reached: not asked again before this time (epoch ms), else null. */
  pausedUntil: number | null;
}

const hasTokens = (text: string) => new RegExp(TOKEN_RE.source).test(text);

/** A chat's text with any token put back from whichever chat's vault holds it (for a reader not in PII mode). */
function restoreTokens(text: string, fromSession: string | null): string {
  const service = piiService();
  if (!service || !hasTokens(text)) return text;
  const resolve = service.foreignResolver(fromSession, null);
  return text.replace(new RegExp(TOKEN_RE.source, "g"), (token, _type: string, prefix: string, n: string) => resolve(prefix, Number(n))?.value ?? token);
}

/** Stored journal text as the reading run may see it (see the file's comment on PII mode). */
function readable(text: string, fromSession: string | null): string {
  if (currentPiiScope()) return carryFromChat(text, fromSession);
  return restoreTokens(text, fromSession);
}

export class JournalService {
  private readonly model: JournalModel;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private store: JournalStore | null = null;
  private running: Promise<SweepReport> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private sweeps = 0;
  private pendingByOwner = new Map<string, number>();
  /** The labels model couldn't be reached: no call before this time; and the current wait, doubling per failure. */
  private pausedUntil = 0;
  private retryMs = 0;

  constructor(private readonly opts: JournalServiceOptions) {
    this.model = opts.model ?? labelsJournalModel;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** The journal's store, opened (and made, with `create`) only when needed. */
  private db(create = false): JournalStore | null {
    if (!this.store) this.store = JournalStore.open(this.opts.dataDir, { create });
    return this.store;
  }

  close(): void {
    this.stop();
    this.store?.close();
    this.store = null;
  }

  // ── Timers ───────────────────────────────────────────────────────────────

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(FIRST_SWEEP_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Sweep soon: a switch was turned on (its backfill) or the user asked for a rebuild. */
  kick(delayMs = 2_000): void {
    if (this.stopped) return;
    this.schedule(delayMs);
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.sweep()
        .catch((err) => console.error(`[${new Date().toISOString()}] [journal] sweep failed:`, err))
        .finally(() => {
          if (!this.stopped && !this.timer) this.schedule(SWEEP_MS);
        });
    }, ms);
    (this.timer as { unref?: () => void }).unref?.();
  }

  // ── The sweep ────────────────────────────────────────────────────────────

  /** One pass: lines for chats that went quiet, then the tree. One at a time; a second call waits for the first. */
  sweep(): Promise<SweepReport> {
    if (this.running) return this.running;
    this.running = this.sweepOnce().finally(() => {
      this.running = null;
      this.sweeps++;
    });
    return this.running;
  }

  private async sweepOnce(): Promise<SweepReport> {
    const report: SweepReport = { lines: 0, summaries: 0, calls: 0, pending: 0, removed: 0 };
    const on = this.opts.owners();
    // Off for everyone: nothing is read beyond the settings, nothing is made.
    if (on.size === 0) {
      this.pendingByOwner.clear();
      return report;
    }
    // The labels model was unreachable a moment ago: not asked again until its wait is over.
    if (this.now() < this.pausedUntil) return { ...report, pending: [...this.pendingByOwner.values()].reduce((a, b) => Math.max(a, b), 0) };
    const maxCalls = this.opts.maxCalls ?? MAX_CALLS_PER_SWEEP;
    const summaries = this.opts.chats.summaries();
    const existing = this.db(false);
    // Lines whose chat is gone (deleted while the server was down, or by a path that didn't tell us).
    if (existing) {
      const ids = new Set(summaries.map((s) => s.id));
      for (const id of existing.lineChatIds()) if (!ids.has(id) && existing.forget(id)) report.removed++;
    }
    const candidates = this.candidates(summaries, on);
    const pendingFrom = (from: number) => new Map([...on].map((o) => [o, candidates.slice(from).filter((c) => c.who.has(o)).length]));
    this.pendingByOwner = pendingFrom(0);
    let calls = 0;
    let done = 0;
    for (const c of candidates) {
      if (calls >= maxCalls) break;
      const result = await this.writeLine(c.summary, c.who);
      if (result === "down") {
        calls++;
        break;
      }
      done++;
      this.pendingByOwner = pendingFrom(done);
      if (result === "called" || result === "written") {
        calls++;
        if (result === "written") report.lines++;
        if (calls < maxCalls && done < candidates.length) await this.sleep(this.opts.gapMs ?? CALL_GAP_MS);
      }
    }
    report.pending = candidates.length - done;
    report.calls = calls;
    if (this.now() < this.pausedUntil) return report;
    const folded = await this.fold(on, maxCalls - calls);
    report.summaries = folded.summaries;
    report.calls += folded.calls;
    return report;
  }

  /** Chats that need a line (new or substantially changed), newest first, within each owner's backfill. */
  private candidates(summaries: ChatSummary[], on: ReadonlySet<string>): Array<{ summary: ChatSummary; who: Set<string> }> {
    const store = this.db(false);
    const seen = store?.allSeen() ?? new Map();
    const answerers = this.opts.chats.answerers();
    const counted = new Map<string, number>();
    const full = store?.fullBackfillOwners() ?? new Set<string>();
    const capOf = (owner: string) => (full.has(owner) ? (this.opts.backfill ?? BACKFILL_CHATS) : (this.opts.autoBackfill ?? AUTO_BACKFILL_CHATS));
    const quiet = this.opts.quietMs ?? QUIET_MS;
    const now = this.now();
    const out: Array<{ summary: ChatSummary; who: Set<string> }> = [];
    for (const s of summaries) {
      // Plain chats only: not a code session's, not a background (task) run's (docs/design/journal.md §3.2).
      if (s.kind !== undefined) continue;
      const who = answerers.get(s.id) ?? new Set<string>();
      const mine = [...who].filter((o) => on.has(o));
      if (mine.length === 0) continue;
      let within = false;
      for (const o of mine) {
        const n = counted.get(o) ?? 0;
        counted.set(o, n + 1);
        if (n < capOf(o)) within = true;
      }
      if (!within) continue;
      if (now - s.updatedAt < quiet || this.opts.isRunning?.(s.sessionId)) continue;
      const known = seen.get(s.id);
      if (known && known.chatAt === s.updatedAt && known.messages === s.messageCount) {
        if (known.status !== "failed" || known.tries >= MAX_TRIES) continue;
      }
      out.push({ summary: s, who });
    }
    // Written oldest first, so the journal's order (its sequence numbers, which the tree's blocks follow) is the
    // order the chats happened in, during a backfill as well.
    return out.sort((a, b) => a.summary.updatedAt - b.summary.updatedAt);
  }

  /**
   * Writes (or keeps) one chat's line. "written": a model call made and a line stored; "called": a call made that
   * gave nothing; "kept": no call needed (no real exchange, or not changed enough).
   */
  private async writeLine(summary: ChatSummary, who: Set<string>): Promise<"written" | "called" | "kept" | "down"> {
    const chat = this.opts.chats.get(summary.id);
    if (!chat) return "kept";
    const lines = chatLines(chat.messages, this.opts.agentName);
    const store = this.db(true)!;
    const seenBase = { chatId: chat.id, chatAt: chat.updatedAt, messages: chat.messages.length };
    // A real exchange: something the user said and a reply with words.
    if (!lines.some((l) => l.role === "user") || !lines.some((l) => l.role === "assistant" && l.text.trim())) {
      store.markSeen({ ...seenBase, status: "empty", tries: 0 });
      return "kept";
    }
    const chars = lines.reduce((n, l) => n + l.text.length, 0);
    const existing = store.line(chat.id);
    if (existing && !changedSubstantially(existing, chat.messages.length, chars)) {
      store.addOwners(chat.id, [...who]);
      store.markSeen({ ...seenBase, status: "line", tries: 0 });
      return "kept";
    }

    let down = false;
    const written = await withPiiForSession(chat.sessionId, async () => {
      const scope = currentPiiScope();
      // In PII mode with a vault that can't be opened, the call would be masked with a vault of its own: its tokens
      // couldn't be stored for this chat, so no line is written (fail closed).
      if (scope && scope.sessionId !== chat.sessionId) return null;
      // Mask, then cut (piiCut): no cut leaves half a value.
      const opening = lines.find((l) => l.role === "user");
      const recent = lines.slice(-TRANSCRIPT_MESSAGES);
      const parts = [
        ...(opening && !recent.includes(opening) ? [`${opening.by} (first message): ${piiCut(opening.text, TRANSCRIPT_OPENING_CHARS)}`, "…"] : []),
        ...recent.map((l) => `${l.by}: ${piiCut(l.text, TRANSCRIPT_MESSAGE_CHARS)}${l.tools ? `\n(tools used: ${l.tools})` : ""}`),
      ];
      let raw: string | null = null;
      try {
        raw = await this.model.line({ title: chat.title, transcript: parts.join("\n\n") });
        this.modelAnswered();
      } catch (err) {
        // PII mode refusing this chat's text is about the chat; anything else is the model being unreachable.
        if (err instanceof PiiBlockedError) console.warn(`[${new Date().toISOString()}] [journal] line for chat ${chat.id} refused by PII mode: ${err.message}`);
        else {
          down = true;
          this.modelDown(err);
        }
      }
      if (!raw) return null;
      const text = cleanLine(scope ? scope.tokenize(raw) : raw, LINE_CHARS, scope ? cutOutsideTokens : undefined);
      return text ? { text, title: scope ? scope.tokenize(chat.title) : chat.title } : null;
    });
    // The model couldn't be reached: the chat isn't counted as tried (it is asked for again once the wait is over).
    if (down) return "down";
    if (!written) {
      const tries = (store.seen(chat.id)?.tries ?? 0) + 1;
      store.markSeen({ ...seenBase, status: "failed", tries });
      return "called";
    }
    const row: LineRow = { chatId: chat.id, sessionId: chat.sessionId, title: written.title, text: written.text, chatAt: chat.updatedAt, messages: chat.messages.length, chars, writtenAt: this.now() };
    // New or rewritten: it moves to the end of each owner's sequence (it is recent again).
    store.putLine(row, [...who], true);
    store.markSeen({ ...seenBase, status: "line", tries: 0 });
    return "written";
  }

  /** Builds missing and stale summaries for the owners that are on, lowest level first, within `budget` calls. */
  private async fold(on: ReadonlySet<string>, budget: number): Promise<{ summaries: number; calls: number }> {
    const store = this.db(false);
    const out = { summaries: 0, calls: 0 };
    if (!store) return out;
    const zone = this.opts.timeZone?.() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const now = this.now();
    for (const owner of on) {
      const lines = store.ownerLines(owner);
      const needed = neededSummaries(lines, store.nextSeq(owner));
      const have = new Map(store.summaries(owner).map((s) => [`${s.level}:${s.start}`, s]));
      const wanted = new Set(needed.map((n) => `${n.level}:${n.start}`));
      for (const [key, s] of have) {
        if (!wanted.has(key)) {
          store.deleteSummary(owner, s.level, s.start);
          have.delete(key);
        }
      }
      for (const need of needed) {
        const key = `${need.level}:${need.start}`;
        if (have.get(key)?.inputHash === need.inputHash) continue;
        let text: string | null = null;
        if (need.level > 0) {
          const halves = need.children.map(([l, s]) => have.get(`${l}:${s}`)).filter((h): h is TreeSummary => Boolean(h));
          // A half not made yet (or failed): this one waits for the next sweep.
          if (halves.length !== need.children.length) continue;
          if (halves.length === 1) text = halves[0].text;
          else {
            if (out.calls >= budget) break;
            if (out.calls > 0) await this.sleep(this.opts.gapMs ?? CALL_GAP_MS);
            out.calls++;
            text = await this.summarise(halves.map((h) => `${dateRange(h.firstAt, h.lastAt, now, zone)} (${h.lines} chats): ${h.text}`));
          }
        } else {
          if (out.calls >= budget) break;
          if (out.calls > 0) await this.sleep(this.opts.gapMs ?? CALL_GAP_MS);
          out.calls++;
          text = await this.summarise(need.lines.map((l) => `${shortDate(l.at, now, zone)} · ${l.text}`));
        }
        if (!text) {
          // The model can't be reached: the rest waits for the next sweep after the pause.
          if (this.now() < this.pausedUntil) return out;
          continue;
        }
        const summary: TreeSummary = { level: need.level, start: need.start, text, inputHash: need.inputHash, lines: need.count, firstAt: need.firstAt, lastAt: need.lastAt };
        store.putSummary(owner, summary, now);
        have.set(key, summary);
        out.summaries++;
      }
    }
    return out;
  }

  /** One summary from stored lines (their tokens stay tokens; the call takes its environment's default scope). */
  private async summarise(lines: string[]): Promise<string | null> {
    try {
      const raw = await this.model.summary({ lines });
      this.modelAnswered();
      return raw ? cleanSummary(raw, SUMMARY_CHARS, hasTokens(raw) ? cutOutsideTokens : undefined) || null : null;
    } catch (err) {
      if (err instanceof PiiBlockedError) console.warn(`[${new Date().toISOString()}] [journal] summary refused by PII mode: ${err.message}`);
      else this.modelDown(err);
      return null;
    }
  }

  /** The labels model couldn't be reached: wait a minute, then two, doubling to half an hour, before asking again. */
  private modelDown(err: unknown): void {
    this.retryMs = this.retryMs ? Math.min(MODEL_RETRY_MAX_MS, this.retryMs * 2) : MODEL_RETRY_MS;
    this.pausedUntil = this.now() + this.retryMs;
    console.warn(
      `[${new Date().toISOString()}] [journal] the labels model couldn't be reached (not asked again for ${Math.round(this.retryMs / 1000)}s): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  private modelAnswered(): void {
    this.retryMs = 0;
    this.pausedUntil = 0;
  }

  // ── Reading ──────────────────────────────────────────────────────────────

  /** Whether `owner`'s journal is on. */
  isOn(owner: string): boolean {
    return this.opts.owners().has(owner);
  }

  /**
   * The glimpse for `owner` starting to answer in the chat `sessionId`: "" when its journal is off or empty. Must be
   * called inside the reading run (its PII scope decides how other chats' lines are shown).
   */
  glimpse(owner: string, sessionId: string): string {
    if (!this.isOn(owner)) return "";
    const store = this.db(false);
    if (!store) return "";
    const all = store.ownerLines(owner);
    const lines = all.filter((l) => l.sessionId !== sessionId);
    if (lines.length === 0) return "";
    const zone = this.opts.timeZone?.() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const now = this.now();
    const fresh = freshSummaries(all, store.nextSeq(owner), store.summaries(owner));
    const recent = lines.slice(-GLIMPSE_RECENT);
    // The block the recent lines start inside: when it is summarised, its summary stands for its older lines (and
    // repeats a few recent ones), rather than those lines being listed one by one.
    const boundary = Math.floor(recent[0].seq / BLOCK) * BLOCK;
    const cut = boundary < recent[0].seq && fresh.has(`0:${boundary}`) ? boundary + BLOCK : recent[0].seq;
    const older = cover(lines.filter((l) => l.seq < recent[0].seq), fresh, cut);
    const ids = this.opts.chats.summaries().map((s) => s.id);
    const items = [...older.map((i) => (i.kind === "line" ? { line: i.line } : { summary: i.summary })), ...recent.map((line) => ({ line }))].map((item) => {
      if ("line" in item && item.line) {
        const l = item.line as TreeLine;
        return { text: `- ${shortDate(l.at, now, zone)} · ${readable(l.text, l.sessionId)} (id ${shortChatId(l.chatId, ids)})`, chats: 1, firstAt: l.at };
      }
      const s = (item as { summary: TreeSummary }).summary;
      return { text: `- ${dateRange(s.firstAt, s.lastAt, now, zone)}, ${s.lines} chats: ${readable(s.text, null)}`, chats: s.lines, firstAt: s.firstAt };
    });
    return renderGlimpse(items, now, zone);
  }

  // ── Changes from outside ─────────────────────────────────────────────────

  /** A chat was deleted: its line goes now (its blocks' summaries are made again at the next sweep). */
  forget(chatId: string): void {
    const store = this.db(false);
    if (store?.forget(chatId)) this.kick();
  }

  /**
   * "Rebuild": the owner's summaries are dropped and made again from its lines at the next sweep, and its backfill
   * becomes the full one. Also asks the labels model again now, if it was being left alone after a failure.
   */
  rebuild(owner: string): number {
    const store = this.db(true)!;
    const dropped = store.dropSummaries(owner);
    store.setFullBackfill(owner);
    this.modelAnswered();
    this.kick(500);
    return dropped;
  }

  /** The user turned an owner's switch on: its full backfill (`BACKFILL_CHATS`), starting soon. */
  turnedOn(owner: string): void {
    this.db(true)!.setFullBackfill(owner);
    this.kick();
  }

  status(owner: string): JournalStatus {
    const store = this.db(false);
    return {
      on: this.isOn(owner),
      lines: store?.countLines(owner) ?? 0,
      summaries: store?.summaries(owner).length ?? 0,
      pending: this.pendingByOwner.get(owner) ?? 0,
      running: this.running !== null,
      sweeps: this.sweeps,
      pausedUntil: this.pausedUntil > this.now() ? this.pausedUntil : null,
    };
  }
}

/** A chat changed enough since its line was written that the line is written again. */
export function changedSubstantially(line: Pick<LineRow, "messages" | "chars">, messages: number, chars: number): boolean {
  return messages >= line.messages + 4 || chars >= line.chars * 1.5;
}

/** Summaries whose hash matches what their block holds now, by "level:start". */
export function freshSummaries(lines: readonly TreeLine[], nextSeq: number, stored: readonly TreeSummary[]): Map<string, TreeSummary> {
  const want = new Map(neededSummaries(lines, nextSeq).map((n) => [`${n.level}:${n.start}`, n.inputHash]));
  return new Map(stored.filter((s) => want.get(`${s.level}:${s.start}`) === s.inputHash).map((s) => [`${s.level}:${s.start}`, s]));
}

function dateRange(from: number, to: number, now: number, zone: string): string {
  const a = shortDate(from, now, zone);
  const b = shortDate(to, now, zone);
  return a === b ? a : `${a} – ${b}`;
}

/** The tool group given with the glimpse, for that turn: the head tells the agent to open the chats it lists. */
export const JOURNAL_TOOL_GROUP = "chats";

export const GLIMPSE_HEAD =
  "**Your journal** (one line per earlier chat you answered in, oldest first; older ones summarised). " +
  "When the user refers to an earlier conversation, open that chat with read_chat_tool(chat_id=id) (search_chats_tool finds others) and answer from what it says; don't redo the investigation unless they ask you to.";

/**
 * The glimpse's text: the head, then the items (oldest first), dropping the oldest until it fits
 * `GLIMPSE_MAX_CHARS`, with a line saying how many chats were left out and how to find them.
 */
export function renderGlimpse(items: ReadonlyArray<{ text: string; chats: number; firstAt: number }>, now: number, zone: string): string {
  const kept = [...items];
  let dropped = 0;
  let droppedUntil = 0;
  const size = () => GLIMPSE_HEAD.length + kept.reduce((n, i) => n + i.text.length + 1, 0) + (dropped ? 120 : 0);
  while (kept.length > 1 && size() > GLIMPSE_MAX_CHARS) {
    const first = kept.shift()!;
    dropped += first.chats;
    droppedUntil = kept[0].firstAt;
  }
  if (kept.length === 0) return "";
  const note = dropped ? `- (${dropped} earlier chat${dropped === 1 ? "" : "s"} left out: search_chats_tool(until="${new Date(droppedUntil).toISOString().slice(0, 10)}") lists them)` : "";
  return [GLIMPSE_HEAD, ...(note ? [note] : []), ...kept.map((i) => i.text)].join("\n");
}

// ── The server's instance ────────────────────────────────────────────────────

let instance: JournalService | null = null;

/**
 * Makes the journal available to this process (server.ts only). Its sweep starts with `start()`, which the server
 * calls only when it runs (`import.meta.main`), so a test importing the server starts no timer.
 */
export function enableJournal(opts: JournalServiceOptions): JournalService {
  instance?.close();
  instance = new JournalService(opts);
  return instance;
}

export function journalService(): JournalService | null {
  return instance;
}

export function setJournalForTests(next: JournalService | null): void {
  instance = next;
}

/**
 * What the agent loop adds for the journal on a turn: the glimpse for its `<rye_context>` and the tool groups to load
 * with it for that turn only (`chats`, so read_chat_tool is offered: under the Claude harness an unloaded tool can't be
 * called). Nothing for a low-context agent, an authoring chat, or a speaker who has answered in this chat before.
 */
export function journalForTurn(opts: { lean: boolean; authoring: boolean; history: Message[]; speaker: string; owner: string; sessionId: string }): { note: string; groups: string[] } {
  if (opts.lean || opts.authoring || !firstTurnOf(opts.history, opts.speaker)) return { note: "", groups: [] };
  const note = journalGlimpse(opts.owner, opts.sessionId);
  return note ? { note, groups: [JOURNAL_TOOL_GROUP] } : { note: "", groups: [] };
}

/** The glimpse for the agent loop: "" when the journal isn't running or the owner's is off. */
export function journalGlimpse(owner: string, sessionId: string): string {
  try {
    return instance?.glimpse(owner, sessionId) ?? "";
  } catch (err) {
    console.warn(`[${new Date().toISOString()}] [journal] glimpse failed: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
}
