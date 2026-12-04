import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GOAL_MAX_ROUNDS, GoalStore, goalCheckPrompt, goalNote, goalPrompt, goalStatusText, parseGoalCheck, parseGoalCommand } from "../src/agent/goal.js";

const dir = mkdtempSync(join(tmpdir(), "rye-goal-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("/goal commands", () => {
  test("set, show and clear are read from the message; anything else isn't a command", () => {
    expect(parseGoalCommand("/goal every region has a revenue figure")).toEqual({ kind: "set", condition: "every region has a revenue figure" });
    expect(parseGoalCommand("  /goal\n  find the slow query\n and explain it ")).toEqual({ kind: "set", condition: "find the slow query\n and explain it" });
    expect(parseGoalCommand("/goal")).toEqual({ kind: "show" });
    expect(parseGoalCommand("/GOAL   ")).toEqual({ kind: "show" });
    for (const word of ["clear", "off", "stop", "Cancel"]) expect(parseGoalCommand(`/goal ${word}`)).toEqual({ kind: "clear" });
    expect(parseGoalCommand("what is my /goal?")).toBeNull();
    expect(parseGoalCommand("/goals list")).toBeNull();
  });

  test("what the model and the user are told", () => {
    expect(goalPrompt("tests pass")).toStartWith("Work on this until it is done: tests pass");
    const goal = { condition: "tests pass", status: "active" as const, rounds: 2, maxRounds: GOAL_MAX_ROUNDS, setAt: 1, lastReason: "two still fail" };
    expect(goalNote(goal)).toContain("**Active goal**");
    expect(goalStatusText(goal)).toContain("Active, 2 extra rounds so far; last check: two still fail");
    expect(goalStatusText(null)).toContain("No goal is set");
    expect(goalStatusText(goal, true)).toBe("Goal cleared: tests pass");
    expect(goalStatusText(null, true)).toBe("There was no goal to clear.");
  });
});

describe("goal store", () => {
  test("keeps a goal per session in one file, and only an active one counts as active", () => {
    const path = join(dir, "goals.json");
    const store = new GoalStore(path);
    expect(store.get("s1")).toBeNull();
    store.set("s1", { condition: "a", status: "active", rounds: 0, maxRounds: 8, setAt: 1 });
    store.set("s2", { condition: "b", status: "met", rounds: 1, maxRounds: 8, setAt: 2 });
    const again = new GoalStore(path);
    expect(again.active("s1")?.condition).toBe("a");
    expect(again.get("s2")?.status).toBe("met");
    expect(again.active("s2")).toBeNull();
    expect(again.clear("s1")?.condition).toBe("a");
    expect(again.get("s1")).toBeNull();
    expect(again.clear("nope")).toBeNull();
  });
});

describe("goal check", () => {
  test("reads the checker's JSON, with or without text round it; anything else is no answer", () => {
    expect(parseGoalCheck('{"met": true, "reason": "All four regions have figures."}')).toEqual({ met: true, reason: "All four regions have figures." });
    expect(parseGoalCheck('Sure:\n```json\n{"met": false, "reason": "APAC is missing"}\n```')).toEqual({ met: false, reason: "APAC is missing" });
    expect(parseGoalCheck('{"met": false, "impossible": true, "reason": "there is no sports category"}')).toEqual({ met: false, impossible: true, reason: "there is no sports category" });
    // Met wins over a stray "impossible".
    expect(parseGoalCheck('{"met": true, "impossible": true, "reason": "done"}')).toEqual({ met: true, reason: "done" });
    expect(parseGoalCheck('{"met": "yes"}')).toBeNull();
    expect(parseGoalCheck("It is met.")).toBeNull();
  });

  test("the prompt gives the goal, the run's steps and the reply, keeping a long reply's start and end", () => {
    const long = `${"a".repeat(3000)}MIDDLE${"b".repeat(5000)}`;
    const p = goalCheckPrompt({ condition: "all regions", reply: long, steps: ["- sql_query_tool(query=SELECT 1) → 1"] });
    expect(p).toStartWith("Goal: all regions");
    expect(p).toContain("- sql_query_tool(query=SELECT 1) → 1");
    expect(p).not.toContain("MIDDLE");
    expect(p).toContain('{"met": true|false');
    expect(goalCheckPrompt({ condition: "x", reply: "", steps: [] })).toContain("(no tool calls this run)");
  });
});
