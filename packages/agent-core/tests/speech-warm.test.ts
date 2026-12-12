import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { speechRoutes } from "../src/speech/routes.js";
import { shebangInterpreter, warmTranscriber, type SpawnWorker, type SttWorker, type WorkerProcess } from "../src/speech/warm.js";

type Reply = { text: string } | { error: string } | "hang" | "crash";

/** A stand-in for the Python worker: speaks the same JSON-lines protocol. Never starts a process. */
function fakeSpawn(opts: { ready?: boolean | "never"; reply?: (path: string, n: number) => Reply } = {}) {
  const spawned: string[][] = [];
  const seen: string[] = [];
  let live = 0;
  const spawn: SpawnWorker = (argv) => {
    spawned.push(argv);
    live += 1;
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    let exit: (code: number) => void = () => undefined;
    const exited = new Promise<number>((resolve) => {
      exit = resolve;
    });
    const push = (line: string) => {
      queue.push(line);
      wake?.();
    };
    const close = (code: number) => {
      if (closed) return;
      closed = true;
      live -= 1;
      wake?.();
      exit(code);
    };
    if (opts.ready !== "never") setTimeout(() => push(JSON.stringify(opts.ready === false ? { ready: false, error: "no mlx" } : { ready: true })), 5);
    if (opts.ready === false) setTimeout(() => close(1), 10);
    const proc: WorkerProcess = {
      write: (line) => {
        const req = JSON.parse(line) as { id: number; path: string };
        // The audio is written for the worker to read.
        seen.push(existsSync(req.path) ? readFileSync(req.path, "utf8") : "(missing)");
        const reply = opts.reply?.(req.path, seen.length) ?? { text: `heard ${seen.length}` };
        if (reply === "hang") return;
        if (reply === "crash") return void setTimeout(() => close(1), 5);
        setTimeout(() => push(JSON.stringify({ id: req.id, ...reply })), 5);
      },
      lines: (async function* () {
        for (;;) {
          while (queue.length) yield queue.shift()!;
          if (closed) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
      })(),
      kill: () => close(143),
      exited,
    };
    return proc;
  };
  return { spawn, spawned, seen, live: () => live };
}

const audio = (s: string) => new TextEncoder().encode(s);

describe("warm transcriber", () => {
  test("starts once, keeps the model loaded and serves requests in order", async () => {
    const fake = fakeSpawn();
    const w = warmTranscriber({ python: "/py/python3.13", model: "m", spawn: fake.spawn });
    expect(w.state()).toBe("off");
    const results = await Promise.all([w.transcribe(audio("one"), "wav"), w.transcribe(audio("two"), "wav"), w.transcribe(audio("three"), "webm")]);
    expect(results).toEqual([{ text: "heard 1" }, { text: "heard 2" }, { text: "heard 3" }]);
    expect(fake.seen).toEqual(["one", "two", "three"]);
    expect(fake.spawned).toHaveLength(1);
    expect(fake.spawned[0][0]).toBe("/py/python3.13");
    expect(fake.spawned[0].at(-1)).toBe("m");
    expect(w.state()).toBe("ready");
    w.stop();
    expect(fake.live()).toBe(0);
  });

  test("warming ahead starts the process before the first recording", async () => {
    const fake = fakeSpawn();
    const w = warmTranscriber({ python: "py", model: "m", spawn: fake.spawn });
    expect(await w.warm()).toBe(true);
    expect(w.state()).toBe("ready");
    expect(await w.transcribe(audio("x"), "wav")).toEqual({ text: "heard 1" });
    expect(fake.spawned).toHaveLength(1);
    w.stop();
  });

  test("a worker that can't load gives way to the command, and isn't retried straight away", async () => {
    const fake = fakeSpawn({ ready: false });
    const w = warmTranscriber({ python: "py", model: "m", spawn: fake.spawn });
    expect(await w.transcribe(audio("x"), "wav")).toBeNull();
    expect(w.state()).toBe("failed");
    expect(await w.transcribe(audio("y"), "wav")).toBeNull();
    expect(fake.spawned).toHaveLength(1);
  });

  test("a request that hangs times out to the command, and the next one starts a fresh worker", async () => {
    const fake = fakeSpawn({ reply: (_p, n) => (n === 1 ? "hang" : { text: "fresh" }) });
    const w = warmTranscriber({ python: "py", model: "m", spawn: fake.spawn, requestTimeoutMs: () => 40 });
    expect(await w.transcribe(audio("x"), "wav")).toBeNull();
    expect(fake.live()).toBe(0);
    expect(await w.transcribe(audio("y"), "wav")).toEqual({ text: "fresh" });
    expect(fake.spawned).toHaveLength(2);
    w.stop();
  });

  test("a crash mid-request gives way to the command", async () => {
    const fake = fakeSpawn({ reply: (_p, n) => (n === 1 ? "crash" : { text: "ok" }) });
    const w = warmTranscriber({ python: "py", model: "m", spawn: fake.spawn });
    expect(await w.transcribe(audio("x"), "wav")).toBeNull();
    expect(await w.transcribe(audio("y"), "wav")).toEqual({ text: "ok" });
    expect(fake.spawned).toHaveLength(2);
    w.stop();
  });

  test("the prompt goes to the worker with the request, and only when there is one", async () => {
    const lines: string[] = [];
    const fake = fakeSpawn();
    const spawn: SpawnWorker = (argv) => {
      const proc = fake.spawn(argv);
      return { ...proc, write: (line) => (lines.push(line), proc.write(line)) };
    };
    const w = warmTranscriber({ python: "py", model: "m", spawn });
    await w.transcribe(audio("x"), "wav", "SQL, Marvin. the SQL query");
    await w.transcribe(audio("y"), "wav", "");
    await w.transcribe(audio("z"), "wav");
    const sent = lines.map((l) => JSON.parse(l) as { prompt?: string });
    expect(sent[0].prompt).toBe("SQL, Marvin. the SQL query");
    expect("prompt" in sent[1]).toBe(false);
    expect("prompt" in sent[2]).toBe(false);
    w.stop();
  });

  test("model errors come back as errors", async () => {
    const fake = fakeSpawn({ reply: () => ({ error: "bad audio" }) });
    const w = warmTranscriber({ python: "py", model: "m", spawn: fake.spawn });
    expect(await w.transcribe(audio("x"), "wav")).toEqual({ error: "Transcription failed: bad audio" });
    w.stop();
  });

  test("stops when idle", async () => {
    const fake = fakeSpawn();
    const w = warmTranscriber({ python: "py", model: "m", spawn: fake.spawn, idleMs: 30 });
    await w.transcribe(audio("x"), "wav");
    expect(fake.live()).toBe(1);
    await new Promise((r) => setTimeout(r, 80));
    expect(fake.live()).toBe(0);
    expect(w.state()).toBe("off");
  });

  test("reads the interpreter from the mlx_whisper script's shebang", () => {
    const files: Record<string, string> = {
      a: "#!/Users/me/.pyenv/versions/3.13.1/envs/slop/bin/python3.13\n# -*- coding: utf-8 -*-",
      b: "#!/usr/bin/env python3\nimport sys",
      c: "import sys",
    };
    const read = (p: string) => {
      if (!(p in files)) throw new Error("missing");
      return files[p];
    };
    expect(shebangInterpreter("a", read)).toBe("/Users/me/.pyenv/versions/3.13.1/envs/slop/bin/python3.13");
    expect(shebangInterpreter("b", read)).toBe("python3");
    expect(shebangInterpreter("c", read)).toBeNull();
    expect(shebangInterpreter("nope", read)).toBeNull();
  });
});

describe("speech routes with a warm worker", () => {
  const post = (app: ReturnType<typeof speechRoutes>, path: string, body?: BodyInit, type = "audio/wav") =>
    app.request(path, { method: "POST", headers: { "Content-Type": type }, body });

  test("transcribes through the worker, and falls back to the command when it can't", async () => {
    const commandRuns: string[] = [];
    let answer: Awaited<ReturnType<SttWorker["transcribe"]>> = { text: "warm words" };
    const warmed: string[] = [];
    const worker: SttWorker = {
      transcribe: async () => answer,
      warm: async () => {
        warmed.push("warm");
        return true;
      },
      state: () => "ready",
      stop: () => undefined,
    };
    const app = speechRoutes({
      command: () => "stt",
      run: async (_c, _a, ext) => {
        commandRuns.push(ext);
        return { text: "command words" };
      },
      worker: () => worker,
    });
    expect(await (await post(app, "/warm")).json()).toEqual({ warm: true, state: "ready" });
    expect(warmed).toEqual(["warm"]);
    expect(await (await post(app, "/transcribe", new Uint8Array([1]))).json()).toEqual({ text: "warm words" });
    expect(commandRuns).toEqual([]);
    answer = null;
    expect(await (await post(app, "/transcribe", new Uint8Array([1]))).json()).toEqual({ text: "command words" });
    answer = { error: "boom" };
    expect(await (await post(app, "/transcribe", new Uint8Array([1]))).json()).toEqual({ text: "command words" });
    expect(commandRuns).toEqual(["wav", "wav"]);
  });

  test("a partial that hasn't started is dropped when a final arrives; the final waits only for the running one", async () => {
    const calls: string[] = [];
    const pending: Array<(text: string) => void> = [];
    const worker: SttWorker = {
      transcribe: (audio) => {
        const label = new TextDecoder().decode(audio);
        calls.push(label);
        return new Promise((resolve) => pending.push((text) => resolve({ text })));
      },
      warm: async () => true,
      state: () => "ready",
      stop: () => undefined,
    };
    const app = speechRoutes({ command: () => "stt", run: async () => ({ text: "command" }), worker: () => worker });
    const send = (label: string, partial: boolean) =>
      app.request(`/transcribe${partial ? "?partial=1" : ""}`, { method: "POST", headers: { "Content-Type": "audio/wav" }, body: label }).then((r) => r.json());
    const tick = () => new Promise((r) => setTimeout(r, 5));

    const first = send("partial 1", true);
    await tick();
    const second = send("partial 2", true);
    const third = send("partial 3", true);
    // A newer partial replaces one still waiting.
    expect(await second).toEqual({ text: null, skipped: true });
    await tick();
    const final = send("final", false);
    expect(await third).toEqual({ text: null, skipped: true });
    // Only the running partial is ahead of the final.
    expect(calls).toEqual(["partial 1"]);
    pending.shift()!("one");
    expect(await first).toEqual({ text: "one" });
    await tick();
    expect(calls).toEqual(["partial 1", "final"]);
    pending.shift()!("the whole thing");
    expect(await final).toEqual({ text: "the whole thing" });

    // Finals are never dropped, and run in order.
    const a = send("final a", false);
    const b = send("final b", false);
    await tick();
    pending.shift()!("a");
    await tick();
    pending.shift()!("b");
    expect([await a, await b]).toEqual([{ text: "a" }, { text: "b" }]);
  });

  test("nothing to warm without a transcriber or a worker", async () => {
    expect(await (await post(speechRoutes({ command: () => null, worker: () => null }), "/warm")).json()).toEqual({ warm: false });
    expect(await (await post(speechRoutes({ command: () => "stt" }), "/warm")).json()).toEqual({ warm: false });
  });
});
