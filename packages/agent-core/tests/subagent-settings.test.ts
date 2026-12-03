import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_AGENT_SETTINGS, readAgentSettings, subagentReminder, writeAgentSettings } from "../src/agents/settings.js";

describe("subagent settings", () => {
  test("on and preferred by default, as the prompt always was", () => {
    expect(DEFAULT_AGENT_SETTINGS.subagents).toBe(true);
    expect(DEFAULT_AGENT_SETTINGS.preferSubagents).toBe(true);
  });

  test("a settings file from before they existed reads as the defaults, and they save", () => {
    const dir = mkdtempSync(join(tmpdir(), "rye-subagent-settings-test-"));
    try {
      const file = join(dir, "agent-settings.json");
      writeFileSync(file, JSON.stringify({ autoRoute: true, allowAgentReplies: true, chattiness: "high" }));
      const before = readAgentSettings(file);
      expect(before).toMatchObject({ autoRoute: true, chattiness: "high", subagents: true, preferSubagents: true });
      const after = writeAgentSettings({ preferSubagents: false }, file);
      expect(after).toMatchObject({ autoRoute: true, subagents: true, preferSubagents: false });
      expect(readAgentSettings(file).preferSubagents).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the reminder is one short line, and only while subagents are on and preferred", () => {
    const line = subagentReminder({ subagents: true, preferSubagents: true });
    expect(line).toContain("spawn_subagents_tool");
    expect(line).not.toContain("\n");
    // The user is watching the prompt's size: this is all that subagents add to it.
    expect(line.length).toBeLessThan(360);
    expect(subagentReminder({ subagents: true, preferSubagents: false })).toBe("");
    expect(subagentReminder({ subagents: false, preferSubagents: true })).toBe("");
  });

  test("the base prompt no longer carries its own line about subagents", async () => {
    const source = await Bun.file(join(import.meta.dir, "../src/agent/loop.ts")).text();
    const base = /const BASE_SYSTEM_PROMPT = `([\s\S]*?)`;\n/.exec(source)![1];
    expect(base).not.toContain("spawn_subagents_tool");
    // And its numbered list is still in order after the line was taken out.
    const numbers = [...base.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
    expect(numbers.slice(0, 7)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});
