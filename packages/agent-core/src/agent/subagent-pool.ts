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

import type { SubagentUpdate } from "@rye/shared";
import type { SubagentProgress } from "./subagent.js";
import { subagentUpdate } from "./subagent.js";

export const PER_RUN_LIMIT = 3;
export const GLOBAL_LIMIT = 6;
export const SUBAGENT_TIME_LIMIT_MS = 4 * 60_000;
/** The longest one `subagent_results_tool` call (or the end-of-turn check) waits. */
export const MAX_WAIT_MS = 5 * 60_000;

export type SubagentRunner = (
  task: string,
  onProgress: (p: SubagentProgress) => void,
  index: number,
  sessionId: string | undefined,
  signal: AbortSignal,
) => Promise<string>;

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
          this.opts.run(entry.task, (p) => this.progress(entry, p), entry.index, this.opts.sessionId, signal),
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
