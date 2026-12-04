import { describe, expect, test } from "bun:test";
import type { SubagentUpdate } from "@rye/shared";
import { subagentUpdate, type SubagentProgress } from "../src/agent/subagent.js";
import { SubagentPool, type SubagentRunner } from "../src/agent/subagent-pool.js";

describe("subagent progress for the chat", () => {
  test("each phase becomes an update; model calls are not shown", () => {
    const base = { agentIndex: 1, task: "Check the orders table" };
    expect(subagentUpdate({ ...base, type: "start", model: "claude-haiku-4-5" })).toEqual({ index: 1, task: base.task, phase: "start", model: "claude-haiku-4-5" });
    expect(subagentUpdate({ ...base, type: "iter_start" })).toBeNull();
    expect(subagentUpdate({ ...base, type: "tool_start", toolName: "sql_query_tool", toolArgs: { query: "SELECT 1" } })).toEqual({
      index: 1, task: base.task, phase: "tool_start", name: "sql_query_tool", title: "Run SQL query", args: { query: "SELECT 1" },
    });
    expect(subagentUpdate({ ...base, type: "tool_result", toolName: "sql_query_tool", content: "error: boom", failed: true })).toMatchObject({ phase: "tool_result", content: "error: boom", failed: true });
  });
});

/** A runner whose subagents finish when the test says so. */
function controlledRunner() {
  const pending = new Map<string, { resolve: (r: string) => void; reject: (e: Error) => void; progress: (p: SubagentProgress) => void; signal: AbortSignal }>();
  const run: SubagentRunner = (task, onProgress, index, _session, signal) =>
    new Promise((resolve, reject) => {
      onProgress({ agentIndex: index, task, type: "start", model: "m" });
      pending.set(task, { resolve, reject, progress: onProgress, signal });
    });
  return { run, pending };
}

const tick = () => new Promise((r) => setTimeout(r, 5));
const phases = (us: SubagentUpdate[], id: string) => us.filter((u) => u.id === id).map((u) => u.phase);

describe("subagent pool", () => {
  test("spawn returns at once; findings are collected once; ids are named in every update", async () => {
    const { run, pending } = controlledRunner();
    const pool = new SubagentPool({ run });
    const [a, b] = pool.spawn(["task A", "task B"]);
    expect(a.id).toMatch(/^sa_[a-z0-9]{4}$/);
    expect(pool.outstanding()).toBe(true);
    await tick();
    pending.get("task A")!.progress({ agentIndex: 0, task: "task A", type: "tool_start", toolName: "sql_query_tool", toolArgs: {} });
    pending.get("task A")!.resolve("A found 3 rows.");
    await tick();
    let collected = pool.collect(null);
    expect(collected).toContain(`### ${a.id}: task A\nA found 3 rows.`);
    expect(collected).toContain(`### ${b.id}: task B\nStill working (0 tool calls so far).`);
    expect(collected).toContain("1 still running");
    // Given once: asking again says so instead of repeating it.
    expect(pool.collect([a.id])).toContain("(Findings given earlier.)");
    pending.get("task B")!.resolve("[subagent error: 500]");
    await tick();
    collected = pool.collect([b.id]);
    expect(collected).toContain("Failed: [subagent error: 500]");
    expect(pool.outstanding()).toBe(false);
    const updates = pool.take();
    expect(phases(updates, a.id)).toEqual(["queued", "start", "tool_start", "done"]);
    expect(phases(updates, b.id)).toEqual(["queued", "start", "error"]);
    expect(pool.collect(["sa_nope"])).toContain("No subagent with id sa_nope");
  });

  test("more than the per-run limit wait in a queue instead of being skipped", async () => {
    const { run, pending } = controlledRunner();
    const pool = new SubagentPool({ run, perRun: 2 });
    pool.spawn(["one", "two", "three"]);
    await tick();
    expect([...pending.keys()]).toEqual(["one", "two"]);
    pending.get("one")!.resolve("done 1");
    await tick();
    expect([...pending.keys()]).toEqual(["one", "two", "three"]);
  });

  test("each subagent has its own time limit, so a slow one doesn't cost the others' findings", async () => {
    const { run, pending } = controlledRunner();
    const pool = new SubagentPool({ run, timeLimitMs: 30 });
    const [fast, slow] = pool.spawn(["fast", "slow"]);
    await tick();
    pending.get("fast")!.resolve("fast findings");
    await pool.wait(null, "all", 1_000);
    const out = pool.collect(null);
    expect(out).toContain(`### ${fast.id}: fast\nfast findings`);
    expect(out).toMatch(new RegExp(`### ${slow.id}: slow\\nFailed: timed out`));
    expect(pending.get("slow")!.signal.aborted).toBe(true);
  });

  test("wait any returns when one more finishes; cancelAll stops the rest (the run ended)", async () => {
    const { run, pending } = controlledRunner();
    const pool = new SubagentPool({ run });
    const [a, b] = pool.spawn(["a", "b"]);
    await tick();
    setTimeout(() => pending.get("a")!.resolve("a done"), 10);
    const t = Date.now();
    await pool.wait(null, "any", 2_000);
    expect(Date.now() - t).toBeLessThan(1_000);
    expect(pool.collect([a.id])).toContain("a done");
    pool.cancelAll("Stopped: the run ended.");
    expect(pending.get("b")!.signal.aborted).toBe(true);
    expect(pool.collect([b.id])).toContain("Failed: Stopped: the run ended.");
    // Its result arriving later changes nothing.
    pending.get("b")!.resolve("too late");
    await tick();
    expect(pool.take().filter((u) => u.id === b.id && u.phase === "done")).toHaveLength(0);
  });
});
