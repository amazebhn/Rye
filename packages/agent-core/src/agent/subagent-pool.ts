/**
 * Subagents that run in the background of one agent run (one `runAgent` call). `spawn_subagents_tool` starts
 * them and returns at once with their ids; the agent keeps working and collects their findings with
 * `subagent_results_tool`, or is given them before it finishes (the loop's end-of-turn check). Every update is
 * queued for the loop to yield as a `subagent` event, so the chat shows each subagent as it works.
 *
 * Limits: at most PER_RUN_LIMIT running per run and GLOBAL_LIMIT across all runs; more wait in a queue (they
 * used to be skipped). Each subagent has its own time limit, so one slow subagent never costs the others'
 * findings. The pool belongs to its run: when the run ends, whatever is still going is stopped.
 */

import type { PromptPiiMark, SubagentUpdate } from "@rye/shared";
import type { SubagentProgress } from "./subagent.js";
import { subagentUpdate } from "./subagent.js";

export const PER_RUN_LIMIT = 3;
export const GLOBAL_LIMIT = 6;
export const SUBAGENT_TIME_LIMIT_MS = 4 * 60_000;
/** The longest one `subagent_results_tool` call (or the end-of-turn check) waits. */
export const MAX_WAIT_MS = 5 * 60_000;

/** How long before a subagent's time runs out its unanswered approval is withdrawn, so it can still report. */
export const APPROVAL_MARGIN_MS = 45_000;

/** A question a subagent puts to the user (an MCP tool's approval), as the chat's approval card shows it. */
export interface SubagentQuestion {
  question: string;
  options: string[];
  tool?: string;
  pii?: PromptPiiMark;
  /** Checked again before the question is shown, after others queued ahead of it were answered. */
  stillNeeded?: () => boolean;
}

/** How a subagent's question ended. */
export type SubagentAnswer = { answer: string } | { skipped: true } | { timedOut: true } | { stopped: true };

/** Asks the user, through the run's chat, and waits for the answer (see `SubagentPool.ask`). */
export type SubagentAsk = (q: SubagentQuestion) => Promise<SubagentAnswer>;

export type SubagentRunner = (
  task: string,
  onProgress: (p: SubagentProgress) => void,
  index: number,
  sessionId: string | undefined,
  signal: AbortSignal,
  ask?: SubagentAsk,
) => Promise<string>;

/** What the loop yields for a subagent's question: a live prompt, then its closing. Shaped like the loop's events. */
export type SubagentPromptEvent =
  | {
      type: "prompt";
      prompt_id: string;
      prompt_type: "choice";
      question: string;
      options: string[];
      live: true;
      subagent: { id: string; task: string };
      tool?: string;
      pii?: PromptPiiMark;
    }
  | { type: "prompt_closed"; prompt_id: string; reason: string };

interface Asking {
  promptId: string;
  entry: Entry;
  q: SubagentQuestion;
  shown: boolean;
  settle: (a: SubagentAnswer) => void;
}

/** Every subagent question waiting in any run, by prompt id: what `POST /chat/approvals/:id` answers. */
const asking = new Map<string, { sessionId: string | undefined; answer: (text: string) => void }>();

/**
 * Answers a subagent's question (`POST /chat/approvals/:id`). `unknown`: no such question is waiting (answered
 * already, withdrawn, its run over, or another chat's).
 */
export function answerSubagentPrompt(promptId: string, sessionId: string | undefined, answer: string): "ok" | "unknown" {
  const waiting = asking.get(promptId);
  if (!waiting || (sessionId !== undefined && waiting.sessionId !== undefined && waiting.sessionId !== sessionId)) return "unknown";
  waiting.answer(answer);
  return "ok";
}

type Status = "queued" | "running" | "done" | "error";

interface Entry {
  id: string;
  index: number;
  task: string;
  status: Status;
  report?: string;
  /** Its findings went to the agent (subagent_results_tool or the end-of-turn check). */
  delivered: boolean;
  calls: number;
  controller: AbortController;
  /** When it started running (its time limit counts from here). */
  startedAt?: number;
}

// Across every run, so a busy server doesn't flood the model provider.
let globalRunning = 0;
const globalWaiters: Array<() => void> = [];
function acquireGlobal(signal: AbortSignal): Promise<void> {
  if (globalRunning < GLOBAL_LIMIT) {
    globalRunning++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const go = () => {
      signal.removeEventListener("abort", stop);
      globalRunning++;
      resolve();
    };
    const stop = () => {
      const i = globalWaiters.indexOf(go);
      if (i !== -1) globalWaiters.splice(i, 1);
      reject(new Error("stopped"));
    };
    globalWaiters.push(go);
    signal.addEventListener("abort", stop, { once: true });
  });
}
function releaseGlobal(): void {
  globalRunning = Math.max(0, globalRunning - 1);
  globalWaiters.shift()?.();
}

/** Bracketed results are the runner's own failures ("[subagent error: …]", "[subagent cancelled]"). */
const FAILED_REPORT = /^\[subagent (error|cancelled|hit iteration limit|returned no text)/;

export class SubagentPool {
  private entries: Entry[] = [];
  private queue: Entry[] = [];
  private running = 0;
  private updates: SubagentUpdate[] = [];
  private prompts: SubagentPromptEvent[] = [];
  /** Subagents' questions, oldest first; the first is the one on screen (the chat shows one question at a time). */
  private questions: Asking[] = [];
  private waiters: Array<() => void> = [];

  constructor(
    private readonly opts: {
      sessionId?: string;
      run: SubagentRunner;
      perRun?: number;
      timeLimitMs?: number;
    },
  ) {}

  /** Starts (or queues) one subagent per task; returns their ids in order. */
  spawn(tasks: string[]): Array<{ id: string; task: string }> {
    const started = tasks.map((task) => {
      const entry: Entry = { id: this.newId(), index: this.entries.length, task, status: "queued", delivered: false, calls: 0, controller: new AbortController() };
      this.entries.push(entry);
      this.queue.push(entry);
      this.emit(entry, { phase: "queued" });
      return { id: entry.id, task };
    });
    this.pump();
    return started;
  }

  /** Some subagent is queued or working (so updates may come at any moment). */
  active(): boolean {
    return this.entries.some((e) => e.status === "queued" || e.status === "running");
  }

  /** Anything the agent hasn't been given yet: running, queued, or finished but not collected. */
  outstanding(): boolean {
    return this.entries.some((e) => !e.delivered);
  }

  /** Updates since the last call, for the loop to yield. */
  take(): SubagentUpdate[] {
    const out = this.updates;
    this.updates = [];
    return out;
  }

  /** Subagents' questions shown or taken off screen since the last call, for the loop to yield. */
  takePrompts(): SubagentPromptEvent[] {
    const out = this.prompts;
    this.prompts = [];
    return out;
  }

  /**
   * A subagent's question to the user. It goes to the chat as a live prompt (the run goes on: other subagents and
   * the agent keep working, and only this subagent waits), one at a time in the order asked. It ends with the
   * answer; `skipped` when an earlier answer settled it first (`stillNeeded`); `timedOut` when it is still
   * unanswered `APPROVAL_MARGIN_MS` before the subagent's time runs out (withdrawn, so the subagent can still
   * report what it found); `stopped` when the subagent or the run ends.
   */
  private ask(entry: Entry, q: SubagentQuestion): Promise<SubagentAnswer> {
    if (entry.controller.signal.aborted) return Promise.resolve({ stopped: true });
    return new Promise((resolve) => {
      const limit = this.opts.timeLimitMs ?? SUBAGENT_TIME_LIMIT_MS;
      const left = (entry.startedAt ?? Date.now()) + limit - APPROVAL_MARGIN_MS - Date.now();
      const item: Asking = {
        promptId: crypto.randomUUID(),
        entry,
        q,
        shown: false,
        settle: (a) => {
          clearTimeout(timer);
          entry.controller.signal.removeEventListener("abort", onAbort);
          asking.delete(item.promptId);
          const at = this.questions.indexOf(item);
          if (at === -1) return;
          this.questions.splice(at, 1);
          if (item.shown) {
            const reason = "answer" in a ? "answered" : "timedOut" in a ? "Withdrawn: not answered before the subagent's time ran out." : "The subagent stopped.";
            this.prompts.push({ type: "prompt_closed", prompt_id: item.promptId, reason });
          }
          resolve(a);
          this.showNext();
          this.poke();
        },
      };
      const timer = setTimeout(() => item.settle({ timedOut: true }), Math.max(left, 0));
      const onAbort = () => item.settle({ stopped: true });
      entry.controller.signal.addEventListener("abort", onAbort, { once: true });
      asking.set(item.promptId, { sessionId: this.opts.sessionId, answer: (text) => item.settle({ answer: text }) });
      this.questions.push(item);
      this.showNext();
    });
  }

  private showNext(): void {
    while (this.questions.length > 0 && !this.questions[0].shown) {
      const head = this.questions[0];
      if (head.q.stillNeeded && !head.q.stillNeeded()) {
        head.settle({ skipped: true });
        continue;
      }
      head.shown = true;
      const task = head.entry.task.replace(/\s+/g, " ").trim();
      this.prompts.push({
        type: "prompt",
        prompt_id: head.promptId,
        prompt_type: "choice",
        question: head.q.question,
        options: head.q.options,
        live: true,
        subagent: { id: head.entry.id, task: task.length > 200 ? `${task.slice(0, 200)}…` : task },
        ...(head.q.tool ? { tool: head.q.tool } : {}),
        ...(head.q.pii ? { pii: head.q.pii } : {}),
      });
      this.poke();
      return;
    }
  }

  /** Resolves at the next update or `poke()`. */
  next(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  poke(): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }

  /**
   * Waits until the subagents `ids` (all when null) have all finished (`all`) or one more of them has finished
   * that the agent hasn't seen (`any`), or `timeoutMs` passes.
   */
  async wait(ids: string[] | null, mode: "all" | "any" | "none", timeoutMs: number): Promise<void> {
    if (mode === "none") return;
    const deadline = Date.now() + Math.min(Math.max(timeoutMs, 0), MAX_WAIT_MS);
    const targets = () => this.select(ids);
    const met = () => {
      const t = targets();
      if (t.length === 0) return true;
      const settled = t.filter((e) => e.status === "done" || e.status === "error");
      return mode === "all" ? settled.length === t.length : settled.some((e) => !e.delivered) || settled.length === t.length;
    };
    while (!met()) {
      const left = deadline - Date.now();
      if (left <= 0) return;
      await Promise.race([this.next(), new Promise((r) => setTimeout(r, left))]);
    }
  }

  /**
   * The findings of the subagents `ids` (all when null) as text for the agent: each finished one's report
   * (marked as given, so the end-of-turn check doesn't give it again), and where the others are.
   */
  collect(ids: string[] | null): string {
    const unknown = (ids ?? []).filter((id) => !this.entries.some((e) => e.id === id));
    const picked = this.select(ids);
    if (picked.length === 0) {
      return unknown.length > 0 ? `No subagent with id ${unknown.join(", ")}. ${this.listIds()}` : "No subagents have been started in this run.";
    }
    const parts = picked.map((e) => {
      // The task on one line: the model wrote it, often over several, and the report starts on the next line.
      const task = e.task.replace(/\s+/g, " ").trim();
      const head = `### ${e.id}: ${task.length > 160 ? `${task.slice(0, 160)}…` : task}`;
      if (e.status === "queued") return `${head}\nWaiting for a free slot.`;
      if (e.status === "running") return `${head}\nStill working (${e.calls} tool call${e.calls === 1 ? "" : "s"} so far).`;
      if (e.delivered) return `${head}\n(${e.status === "done" ? "Findings" : "Failure"} given earlier.)`;
      e.delivered = true;
      return `${head}\n${e.status === "error" ? `Failed: ${e.report ?? "unknown error"}` : (e.report ?? "(no report)")}`;
    });
    const waiting = picked.filter((e) => e.status === "queued" || e.status === "running").length;
    const tail = waiting > 0 ? `\n\n${waiting} still running: call subagent_results_tool again (wait="all" or "any") when you need them.` : "";
    return `${parts.join("\n\n")}${unknown.length > 0 ? `\n\nNo subagent with id ${unknown.join(", ")}.` : ""}${tail}`;
  }

  /** Stops everything still queued or running (the run ended). */
  cancelAll(reason: string): void {
    for (const e of this.entries) {
      if (e.status !== "queued" && e.status !== "running") continue;
      e.controller.abort();
      this.settle(e, "error", reason);
    }
    this.queue = [];
  }

  private select(ids: string[] | null): Entry[] {
    return ids && ids.length > 0 ? this.entries.filter((e) => ids.includes(e.id)) : this.entries;
  }

  private listIds(): string {
    return this.entries.length > 0 ? `Subagents in this run: ${this.entries.map((e) => e.id).join(", ")}.` : "";
  }

  private newId(): string {
    for (;;) {
      const id = `sa_${Math.random().toString(36).slice(2, 6)}`;
      if (!this.entries.some((e) => e.id === id)) return id;
    }
  }

  private pump(): void {
    const limit = this.opts.perRun ?? PER_RUN_LIMIT;
    while (this.running < limit && this.queue.length > 0) {
      const entry = this.queue.shift()!;
      this.running++;
      void this.start(entry).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private async start(entry: Entry): Promise<void> {
    const signal = entry.controller.signal;
    try {
      await acquireGlobal(signal);
    } catch {
      return; // stopped while waiting for a slot
    }
    try {
      if (signal.aborted) return;
      entry.status = "running";
      entry.startedAt = Date.now();
      const limit = this.opts.timeLimitMs ?? SUBAGENT_TIME_LIMIT_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          entry.controller.abort();
          reject(new Error(`timed out after ${Math.round(limit / 60_000)} minutes`));
        }, limit);
      });
      try {
        const report = await Promise.race([
          this.opts.run(entry.task, (p) => this.progress(entry, p), entry.index, this.opts.sessionId, signal, (q) => this.ask(entry, q)),
          timedOut,
        ]);
        this.settle(entry, FAILED_REPORT.test(report) ? "error" : "done", report);
      } catch (err) {
        this.settle(entry, "error", err instanceof Error ? err.message : String(err));
      } finally {
        clearTimeout(timer);
      }
    } finally {
      releaseGlobal();
    }
  }

  private progress(entry: Entry, p: SubagentProgress): void {
    if (entry.status !== "running") return; // already settled (timed out, stopped)
    if (p.type === "tool_start") entry.calls++;
    const u = subagentUpdate(p);
    if (u) this.push({ ...u, id: entry.id, index: entry.index });
  }

  private settle(entry: Entry, status: "done" | "error", report: string): void {
    if (entry.status === "done" || entry.status === "error") return;
    entry.status = status;
    entry.report = report;
    this.emit(entry, { phase: status, content: report });
  }

  private emit(entry: Entry, u: Pick<SubagentUpdate, "phase" | "content">): void {
    this.push({ id: entry.id, index: entry.index, task: entry.task, ...u });
  }

  private push(u: SubagentUpdate): void {
    this.updates.push(u);
    this.poke();
  }
}
