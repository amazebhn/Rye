import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "../src/agents/store.js";
import { findAgent, listAgentsTool, readAgentTool, saveAgentTool } from "../src/tools/agents.js";
import { defaultToolGroupSelector, getToolGroups } from "../src/tools/groups.js";

let dir: string;
let store: AgentStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rye-agent-tools-test-"));
  store = new AgentStore(join(dir, "agents.db"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("finding an agent the way a model names it", () => {
  test("by id, by tag with or without @, and by name in any case", () => {
    const marvin = store.create({ name: "Marvin", slug: "marv", instructions: "be gloomy" });
    store.create({ name: "Database Specialist", instructions: "sql" });
    expect(findAgent(store, marvin.id)?.id).toBe(marvin.id);
    expect(findAgent(store, "@marv")?.id).toBe(marvin.id);
    expect(findAgent(store, "marv")?.id).toBe(marvin.id);
    expect(findAgent(store, "  MARVIN ")?.id).toBe(marvin.id);
    expect(findAgent(store, "database specialist")?.slug).toBe("database-specialist");
    expect(findAgent(store, "nobody")).toBeNull();
    expect(findAgent(store, "")).toBeNull();
  });

  test("a tag wins over another agent's name", () => {
    const a = store.create({ name: "Ops", slug: "db", instructions: "x" });
    store.create({ name: "db", slug: "data", instructions: "y" });
    expect(findAgent(store, "db")?.id).toBe(a.id);
  });
});

describe("list_agents_tool and read_agent_tool", () => {
  test("the list gives every agent's id and tag", () => {
    expect(listAgentsTool(store)).toBe("There are no custom agents yet.");
    const a = store.create({ name: "Marvin", description: "The gloomy one", instructions: "be gloomy", tool_groups: ["sql"] });
    const out = listAgentsTool(store);
    expect(out).toContain(`id=${a.id}`);
    expect(out).toContain("@marvin");
    expect(out).toContain("The gloomy one");
    expect(out).toContain("tools sql");
  });

  test("reading by name returns the whole instructions; a miss lists who there is", () => {
    const a = store.create({ name: "Marvin", instructions: "Line one.\n\nLine two." });
    const out = readAgentTool(store, { agent: "marvin" });
    expect(out).toContain(`id: ${a.id}`);
    expect(out).toContain("Line one.\n\nLine two.");
    const miss = readAgentTool(store, { agent: "zaphod" });
    expect(miss).toContain('No single agent matches "zaphod"');
    expect(miss).toContain(a.id);
  });
});

describe("save_agent_tool", () => {
  test("an agent can update itself by name, sending only what changes", () => {
    const a = store.create({ name: "Marvin", description: "gloomy", instructions: "old", tool_groups: ["sql"] });
    const out = saveAgentTool(store, { id: "@marvin", instructions: "new and improved" });
    expect(out).toBe(`Agent saved with id=${a.id} (@marvin)`);
    const after = store.get(a.id)!;
    expect(after.instructions).toBe("new and improved");
    expect(after.name).toBe("Marvin");
    expect(after.description).toBe("gloomy");
    expect(after.tool_groups).toEqual(["sql"]);
    expect(store.list()).toHaveLength(1);
  });

  test("an update never replaces a profile image with a gradient", () => {
    const image = { kind: "image" as const, value: "data:image/png;base64,AAAA" };
    const a = store.create({ name: "Jibbles", instructions: "x", avatar: image });
    const out = saveAgentTool(store, { id: a.id, name: "Jibbles", instructions: "y", avatar_gradient: "ocean" });
    expect(out).toContain(`Agent saved with id=${a.id}`);
    expect(out).toContain("profile image was kept");
    expect(store.get(a.id)!.avatar).toEqual(image);
    expect(store.get(a.id)!.instructions).toBe("y");
  });

  test("a gradient avatar can still be recoloured, and is left alone when no colour is given", () => {
    const a = store.create({ name: "Gleep", instructions: "x", avatar: { kind: "gradient", value: "rose" } });
    saveAgentTool(store, { id: a.id, description: "d" });
    expect(store.get(a.id)!.avatar).toEqual({ kind: "gradient", value: "rose" });
    saveAgentTool(store, { id: a.id, avatar_gradient: "cyan" });
    expect(store.get(a.id)!.avatar).toEqual({ kind: "gradient", value: "cyan" });
  });

  test("an unknown id is an error that lists the agents, never a new agent", () => {
    const a = store.create({ name: "Marvin", instructions: "x" });
    const out = saveAgentTool(store, { id: "agt_nope", name: "Marvin", instructions: "y" });
    expect(out).toContain("No single agent matches");
    expect(out).toContain(a.id);
    expect(store.list()).toHaveLength(1);
    expect(store.get(a.id)!.instructions).toBe("x");
  });

  test("creating needs a name and instructions, and refuses a name that is taken", () => {
    expect(saveAgentTool(store, { name: "Solo" })).toContain("needs both");
    const out = saveAgentTool(store, { name: "Marvin", instructions: "x", avatar_gradient: "violet" });
    const id = /Agent saved with id=([a-zA-Z0-9_-]+)/.exec(out)?.[1];
    expect(id).toBeTruthy();
    expect(store.get(id!)!.avatar).toEqual({ kind: "gradient", value: "violet" });
    const again = saveAgentTool(store, { name: "marvin", instructions: "z" });
    expect(again).toContain("already exists");
    expect(again).toContain(id!);
    expect(store.list()).toHaveLength(1);
  });
});

describe("the agents tool group", () => {
  const groups = getToolGroups();
  const pick = (userMessage: string) =>
    defaultToolGroupSelector({ userMessage, history: [], availableGroups: groups, previouslyEnabled: [] });

  test("holds the three agent tools", () => {
    expect(groups.find((g) => g.id === "agents")?.tools.map((t) => t.name).sort()).toEqual(["list_agents_tool", "read_agent_tool", "save_agent_tool"]);
  });

  test("loads when the user asks an agent to change itself", async () => {
    expect(await pick("update your instructions so you always check the staging db first")).toContain("agents");
    expect(await pick("please improve yourself based on that")).toContain("agents");
    expect(await pick("which agents do we have?")).toContain("agents");
    expect(await pick("what time is it")).not.toContain("agents");
  });
});
