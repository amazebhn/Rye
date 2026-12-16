/**
 * A warm transcriber: one long-lived mlx_whisper process with the model loaded (mlx-worker.py), used instead of
 * starting `mlx_whisper` for every recording when the default transcriber is in use (no `speech.stt_command`).
 * A new process per call costs about 3 s for a 3 s clip on Apple silicon; the warm one about 0.5 s.
 *
 * - Started lazily, or ahead of time by `POST /speech/warm` (voice mode opening, dictation starting).
 * - Requests are served one at a time, in order.
 * - Stops after `idleMs` without a request, and when Rye exits (it also exits by itself when its stdin closes).
 * - If it can't start, crashes, or doesn't answer in time, `transcribe` resolves null and the caller uses the
 *   command as before; the next request starts a fresh process.
 *
 * The script is bundled as text and written to a temporary file when the process starts, so it works the same
 * from `src/` and from the built bundle. Tests inject `spawn`; nothing here starts Python in a test.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-ignore -- Bun bundles the script as a string (an import attribute TypeScript has no types for; a .d.ts shim under src/ is gitignored).
import WORKER_SCRIPT from "./mlx-worker.py" with { type: "text" };
import type { Transcription } from "./transcribe.js";

export type WarmState = "off" | "starting" | "ready" | "failed";

export interface SttWorker {
  /**
   * The transcript, or null when the worker couldn't do it (use the command instead). `prompt` is Whisper's initial
   * prompt (vocabulary.ts), sent only when there is one.
   */
  transcribe: (audio: Uint8Array, extension: string, prompt?: string) => Promise<Transcription | null>;
  /** Starts the worker if it isn't running; resolves whether it is ready. */
  warm: () => Promise<boolean>;
  state: () => WarmState;
  stop: () => void;
}

/** What the worker needs of a child process; Bun.spawn in production, a fake in tests. */
export interface WorkerProcess {
  write: (line: string) => void;
  /** stdout, line by line. */
  lines: AsyncIterable<string>;
  kill: () => void;
  exited: Promise<unknown>;
}
export type SpawnWorker = (argv: string[]) => WorkerProcess;

/** The interpreter a script's shebang names ("#!/…/python3.13", or "#!/usr/bin/env python3" → "python3"); null without one. */
export function shebangInterpreter(scriptPath: string, read: (path: string) => string = (p) => readFileSync(p, "utf8")): string | null {
  let first: string;
  try {
    first = read(scriptPath).split("\n", 1)[0];
  } catch {
    return null;
  }
  const m = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(first);
  if (!m) return null;
  if (/(?:^|\/)env$/.test(m[1])) return m[2] ?? null;
  return m[1];
}

async function* readLines(stream: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      yield buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
    }
  }
  if (buffer) yield buffer;
}

export const bunSpawnWorker: SpawnWorker = (argv) => {
  const proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  // Drained so a chatty library can't fill the pipe and stall the worker.
  void new Response(proc.stderr as ReadableStream).text().catch(() => undefined);
  return {
    write: (line) => {
      proc.stdin.write(line);
      proc.stdin.flush();
    },
    lines: readLines(proc.stdout as ReadableStream<Uint8Array>),
    kill: () => proc.kill(),
    exited: proc.exited,
  };
};

export interface WarmOptions {
  python: string;
  model: string;
  spawn?: SpawnWorker;
  /** Stop after this long without a request (default 10 minutes). */
  idleMs?: number;
  /** Give up waiting for the model to load after this long (default 90 s). */
  readyTimeoutMs?: number;
  /** Give up on one request after this long (default 30 s plus a second per 100 kB of audio). */
  requestTimeoutMs?: (bytes: number) => number;
}

interface Running {
  proc: WorkerProcess;
  ready: Promise<boolean>;
  pending: Map<number, (r: Transcription | null) => void>;
  dir: string;
}

export function warmTranscriber(opts: WarmOptions): SttWorker {
  const spawn = opts.spawn ?? bunSpawnWorker;
  const idleMs = opts.idleMs ?? 10 * 60_000;
  const readyTimeoutMs = opts.readyTimeoutMs ?? 90_000;
  const requestTimeoutMs = opts.requestTimeoutMs ?? ((bytes: number) => 30_000 + bytes / 100);
  let running: Running | null = null;
  let state: WarmState = "off";
  let nextId = 1;
  let tail: Promise<unknown> = Promise.resolve();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let failedAt = 0;
  const RETRY_AFTER_MS = 60_000;
  const recentlyFailed = () => state === "failed" && Date.now() - failedAt < RETRY_AFTER_MS;

  const shutdown = (proc?: WorkerProcess) => {
    const r = running;
    if (!r || (proc && r.proc !== proc)) return;
    running = null;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    for (const resolve of r.pending.values()) resolve(null);
    r.pending.clear();
    try {
      r.proc.kill();
    } catch {
      // Already gone.
    }
    rmSync(r.dir, { recursive: true, force: true });
  };

  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      shutdown();
      state = "off";
    }, idleMs);
    // An idle timer never keeps Rye's process alive on its own.
    (idleTimer as { unref?: () => void }).unref?.();
  };

  const start = (): Running => {
    if (running) return running;
    const dir = mkdtempSync(join(tmpdir(), "rye-stt-worker-"));
    const script = join(dir, "mlx-worker.py");
    writeFileSync(script, WORKER_SCRIPT);
    const pending = new Map<number, (r: Transcription | null) => void>();
    state = "starting";
    let proc: WorkerProcess;
    try {
      proc = spawn([opts.python, "-u", script, opts.model]);
    } catch {
      rmSync(dir, { recursive: true, force: true });
      state = "failed";
      failedAt = Date.now();
      return { proc: { write: () => undefined, lines: (async function* () {})(), kill: () => undefined, exited: Promise.resolve(1) }, ready: Promise.resolve(false), pending, dir };
    }
    let markReady: (ok: boolean) => void = () => undefined;
    const ready = new Promise<boolean>((resolve) => {
      markReady = resolve;
    });
    const readyTimer = setTimeout(() => markReady(false), readyTimeoutMs);
    (readyTimer as { unref?: () => void }).unref?.();
    const r: Running = { proc, ready, pending, dir };
    running = r;
    void (async () => {
      try {
        for await (const line of proc.lines) {
          let msg: { ready?: boolean; id?: number; text?: string; error?: string };
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (typeof msg.ready === "boolean") {
            clearTimeout(readyTimer);
            markReady(msg.ready);
          } else if (typeof msg.id === "number") {
            const resolve = pending.get(msg.id);
            pending.delete(msg.id);
            resolve?.(typeof msg.error === "string" ? { error: `Transcription failed: ${msg.error}` } : { text: (msg.text ?? "").replace(/\s+/g, " ").trim() });
          }
        }
      } catch {
        // The stream broke: same as the process ending.
      }
    })();
    void proc.exited.then(() => {
      clearTimeout(readyTimer);
      markReady(false);
      if (running === r) {
        shutdown(proc);
        if (state !== "failed") state = "off";
      }
    });
    void ready.then((ok) => {
      if (running !== r) return;
      if (ok) {
        state = "ready";
        armIdle();
      } else {
        state = "failed";
        failedAt = Date.now();
        shutdown(proc);
      }
    });
    return r;
  };

  const serve = async (audio: Uint8Array, extension: string, prompt?: string): Promise<Transcription | null> => {
    if (idleTimer) clearTimeout(idleTimer);
    // A worker that just failed to start (mlx_whisper broken, say) isn't retried on every recording.
    if (recentlyFailed()) return null;
    const r = start();
    if (!(await r.ready) || running !== r) return null;
    const id = nextId++;
    const path = join(r.dir, `${id}.${extension}`);
    writeFileSync(path, audio);
    try {
      return await new Promise<Transcription | null>((resolve) => {
        const timer = setTimeout(() => {
          r.pending.delete(id);
          resolve(null);
          // Stuck: let it go, and start a fresh one next time.
          shutdown(r.proc);
          state = "off";
        }, requestTimeoutMs(audio.length));
        r.pending.set(id, (result) => {
          clearTimeout(timer);
          resolve(result);
        });
        try {
          r.proc.write(`${JSON.stringify(prompt ? { id, path, prompt } : { id, path })}\n`);
        } catch {
          r.pending.delete(id);
          clearTimeout(timer);
          resolve(null);
        }
      });
    } finally {
      rmSync(path, { force: true });
      if (running === r) armIdle();
    }
  };

  return {
    transcribe: (audio, extension, prompt) => {
      const result = tail.then(() => serve(audio, extension, prompt));
      tail = result.catch(() => undefined);
      return result.catch(() => null);
    },
    warm: () => {
      if (recentlyFailed()) return Promise.resolve(false);
      if (state === "ready" && running) armIdle();
      return start().ready;
    },
    state: () => state,
    stop: () => {
      shutdown();
      state = "off";
    },
  };
}
