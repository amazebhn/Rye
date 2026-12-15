/**
 * Model downloads (docs/design/onboarding.md §4.4): Ollama's `/api/pull`, run by the server, so a download goes on
 * when the page is left or closed. One job per model, at most two at once (the rest wait), each cancellable. Pages
 * follow a job through `subscribe` (GET /setup/pull/:model/events).
 *
 * `/api/pull` streams one JSON object a line: `{status}`, then `{status, digest, total, completed}` per layer, then
 * `{status: "success"}`, or `{error}`. `PullProgress` folds those lines into one total over every layer seen so far,
 * whatever way the stream is cut into chunks.
 */

import type { PullJob, PullPhase } from "@rye/shared";

export const MAX_PARALLEL_PULLS = 2;
/** How long a finished job stays listed (so a page that comes back sees "Downloaded"). */
export const FINISHED_KEEP_MS = 10 * 60_000;

/** Ollama's error text, in plain words where it is a known one. */
export function plainPullError(raw: string, model: string): string {
  const text = raw.trim();
  if (/file does not exist|not found|manifest unknown|pull model manifest/i.test(text)) {
    return `Ollama's library has no model called ${model}. Its name may have changed.`;
  }
  if (/no space left|disk full|not enough space/i.test(text)) return "There isn't enough free disk space for this model.";
  if (/requires a newer version|upgrade|newer version of ollama/i.test(text)) return "This model needs a newer Ollama. Update Ollama, then try again.";
  if (/connection refused|ECONNREFUSED|fetch failed|unable to connect/i.test(text)) return "Ollama stopped answering. Start it again, then retry.";
  if (/timeout|timed out|i\/o timeout|dial tcp|lookup /i.test(text)) return "The download couldn't reach Ollama's library. Check the connection, then retry.";
  return "The download stopped.";
}

/** Folds `/api/pull`'s lines into one progress. Feed it raw chunks in any sizes. */
export class PullProgress {
  private buffer = "";
  private layers = new Map<string, { total: number; completed: number }>();
  phase: PullPhase = "starting";
  error: string | null = null;
  status = "";

  push(chunk: string): void {
    this.buffer += chunk;
    let at = this.buffer.indexOf("\n");
    while (at >= 0) {
      this.line(this.buffer.slice(0, at));
      this.buffer = this.buffer.slice(at + 1);
      at = this.buffer.indexOf("\n");
    }
  }

  /** The stream ended: a last line without a newline counts. */
  end(): void {
    if (this.buffer.trim()) this.line(this.buffer);
    this.buffer = "";
  }

  private line(raw: string): void {
    const text = raw.trim();
    if (!text) return;
    let o: { status?: unknown; digest?: unknown; total?: unknown; completed?: unknown; error?: unknown };
    try {
      o = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof o.error === "string") {
      this.error = o.error;
      this.phase = "failed";
      return;
    }
    const status = typeof o.status === "string" ? o.status : "";
    if (status) this.status = status;
    if (typeof o.digest === "string" && typeof o.total === "number" && o.total > 0) {
      const completed = typeof o.completed === "number" ? Math.min(o.completed, o.total) : this.layers.get(o.digest)?.completed ?? 0;
      this.layers.set(o.digest, { total: o.total, completed });
      if (this.phase === "starting") this.phase = "downloading";
    }
    if (status === "success") this.phase = "done";
    else if (/verifying|writing manifest|removing/i.test(status) && this.phase !== "failed") this.phase = "verifying";
  }

  get total(): number | null {
    if (this.layers.size === 0) return null;
    let sum = 0;
    for (const l of this.layers.values()) sum += l.total;
    return sum;
  }

  get completed(): number {
    let sum = 0;
    for (const l of this.layers.values()) sum += l.completed;
    return sum;
  }
}

export interface PullManagerDeps {
  baseUrl: () => string;
  fetch: typeof fetch;
  now?: () => number;
  /** After a model arrives (the caches of every Ollama model list are dropped, setup/ollama.ts). */
  onDone?: (model: string) => void;
}

interface Job {
  view: PullJob;
  abort: AbortController;
  listeners: Set<(job: PullJob) => void>;
}

export class PullManager {
  private jobs = new Map<string, Job>();
  private waiting: string[] = [];
  private now: () => number;

  constructor(private deps: PullManagerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Every job still going, and those finished in the last ten minutes. */
  list(): PullJob[] {
    const cutoff = this.now() - FINISHED_KEEP_MS;
    return [...this.jobs.values()].map((j) => j.view).filter((v) => !v.endedAt || v.endedAt >= cutoff).map((v) => ({ ...v }));
  }

  get(model: string): PullJob | null {
    const job = this.jobs.get(model);
    return job ? { ...job.view } : null;
  }

  private running(): number {
    let n = 0;
    for (const j of this.jobs.values()) if (j.view.phase === "starting" || j.view.phase === "downloading" || j.view.phase === "verifying") n++;
    return n;
  }

  /** Starts (or queues) a download; a model already downloading keeps its job. */
  start(model: string): PullJob {
    const existing = this.jobs.get(model);
    if (existing && !existing.view.endedAt) return { ...existing.view };
    const job: Job = {
      view: { model, phase: "queued", total: null, completed: 0, startedAt: this.now() },
      abort: new AbortController(),
      listeners: existing?.listeners ?? new Set(),
    };
    this.jobs.set(model, job);
    this.waiting.push(model);
    this.emit(job);
    this.next();
    return { ...job.view };
  }

  /** Stops a download (Ollama keeps the parts it has, so starting again resumes). */
  cancel(model: string): PullJob | null {
    const job = this.jobs.get(model);
    if (!job || job.view.endedAt) return job ? { ...job.view } : null;
    this.waiting = this.waiting.filter((m) => m !== model);
    job.abort.abort();
    this.finish(job, "cancelled");
    return { ...job.view };
  }

  /** Calls `listener` with the job now and on every change; returns the way to stop. */
  subscribe(model: string, listener: (job: PullJob) => void): () => void {
    let job = this.jobs.get(model);
    if (!job) return () => {};
    job.listeners.add(listener);
    listener({ ...job.view });
    return () => {
      job = this.jobs.get(model);
      job?.listeners.delete(listener);
    };
  }

  /** Waits for every download to end (tests). */
  async idle(): Promise<void> {
    while ([...this.jobs.values()].some((j) => !j.view.endedAt)) await new Promise((r) => setTimeout(r, 5));
  }

  private emit(job: Job): void {
    for (const l of job.listeners) l({ ...job.view });
  }

  private finish(job: Job, phase: PullPhase, error?: string, details?: string): void {
    if (job.view.endedAt) return;
    job.view = { ...job.view, phase, endedAt: this.now(), ...(error ? { error } : {}), ...(details ? { details } : {}) };
    this.emit(job);
    this.next();
  }

  private next(): void {
    while (this.running() < MAX_PARALLEL_PULLS && this.waiting.length > 0) {
      const model = this.waiting.shift()!;
      const job = this.jobs.get(model);
      if (job && job.view.phase === "queued") void this.run(job);
    }
  }

  private async run(job: Job): Promise<void> {
    const model = job.view.model;
    job.view = { ...job.view, phase: "starting" };
    this.emit(job);
    const progress = new PullProgress();
    let lastEmit = 0;
    try {
      const res = await this.deps.fetch(`${this.deps.baseUrl().replace(/\/+$/, "")}/api/pull`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, stream: true }),
        signal: job.abort.signal,
      });
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => "");
        let message = text;
        try {
          message = (JSON.parse(text) as { error?: string }).error ?? text;
        } catch {
          // Plain text.
        }
        return this.finish(job, "failed", plainPullError(message || `HTTP ${res.status}`, model), message || `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        progress.push(decoder.decode(value, { stream: true }));
        if (job.view.endedAt) return;
        job.view = { ...job.view, phase: progress.phase === "starting" ? "starting" : progress.phase === "done" ? "verifying" : progress.phase, total: progress.total, completed: progress.completed };
        // Progress at most every 250 ms; a change of phase at once.
        const now = this.now();
        if (now - lastEmit >= 250 || progress.phase !== "downloading") {
          lastEmit = now;
          this.emit(job);
        }
        if (progress.phase === "failed") break;
      }
      progress.end();
      if (job.view.endedAt) return;
      if (progress.phase === "failed") return this.finish(job, "failed", plainPullError(progress.error ?? "", model), progress.error ?? undefined);
      if (progress.phase !== "done") return this.finish(job, "failed", "The download ended before Ollama said it was complete.", progress.status);
      job.view = { ...job.view, total: progress.total, completed: progress.total ?? progress.completed };
      this.deps.onDone?.(model);
      this.finish(job, "done");
    } catch (err) {
      if (job.abort.signal.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      this.finish(job, "failed", plainPullError(message, model), message);
    }
  }
}
