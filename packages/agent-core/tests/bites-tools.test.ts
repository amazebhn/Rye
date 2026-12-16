// The `bites` group (tools/bites.ts): any chat lists, reads, creates and edits bites through the same service and
// checks as Settings → Bites; saves are attributed to the agent and the chat's session; a low-context agent has them
// only when given the group; subagents never; PII mode restores tokens before anything is stored. The authoring chat
// and the real loop are tests/bites-authoring.test.ts.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSettings, type Settings } from "../src/config.js";
import type { SqlDriver } from "../src/db/drivers.js";
import { BitesService } from "../src/bites/service.js";
import { BITES_GROUP, BITES_GROUP_TOOLS, BITE_TOOL_NAMES, biteTools, runBiteTool, setBiteToolService } from "../src/tools/bites.js";
import { TOOLS, executeTool } from "../src/tools/index.js";
import {
  BITE_AUTHORING_GROUP,
  CORE_GROUP,
  LOAD_TOOLS_TOOL_NAME,
  buildToolGroups,
  defaultToolGroupSelector,
  formatGroupList,
  getToolGroups,
  groupOfTool,
} from "../src/tools/groups.js";
import { GUIDES, readGuide } from "../src/tools/guides.js";
import { groupTitle, toolTitle } from "../src/tools/titles.js";
import { PiiScope } from "../src/pii/scope.js";
import { ChatVault } from "../src/pii/vault.js";
import { BUILTIN_TOKEN_TYPES, parsePiiSettings } from "../src/pii/settings.js";
import { setPiiToolGroups, toolPolicy, withPiiScope } from "../src/pii/service.js";
import { savedBite, toolLabel } from "../../../apps/web/src/utils/toolLabel";
import type { ToolCall } from "../../../apps/web/src/utils/types";

const dirs: string[] = [];
afterEach(() => {
  setBiteToolService(null);
  setPiiToolGroups(() => null);
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const SETTINGS: Settings = {
  ...getSettings(),
  databases: { shop: { type: "postgres", host: "pg.example", database: "shop" } },
  environments: {},
};

function setup(chats: Record<string, { id: string; title?: string }> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rye-bite-tools-"));
  dirs.push(dir);
  let queries = 0;
  const count = async () => {
    queries++;
    return [] as never;
  };
  const driver = { query: count, tables: count, describe: count, databases: count, ping: async () => {} } as unknown as SqlDriver;
  const service = new BitesService({
    dbPath: join(dir, "bites.db"),
    settings: () => SETTINGS,
    driver: () => driver,
    procEnv: {},
    log: () => {},
    chatForSession: (s) => chats[s],
  });
  setBiteToolService(service);
  return { service, queries: () => queries };
}

/** Rye in an ordinary chat: no agent id, the chat's session. */
const rye = (name: string, args: Record<string, unknown>) => runBiteTool(name, args, { sessionId: "sess-1" });

const ORDER = {
  name: "Order number",
  description: "An order in the shop.",
  recognizer: { kind: "shape", prefixes: ["ORD-"], parts: [{ chars: "upper", min: 2, max: 2 }, { chars: "digit", min: 6, max: 6 }] },
  columns: [{ connection: "shop", database: "shop", table: "orders", column: "order_no" }],
  lookups: [{ connection: "shop", sql: "SELECT status, total FROM orders WHERE order_no = :value", fields: [{ column: "status", label: "Status" }] }],
  samples: ["ORD-AB123456"],
};

describe("in an ordinary chat", () => {
  test("lists, reads, creates and updates, attributed to the agent and the chat", () => {
    const { service, queries } = setup({ "sess-1": { id: "chat-9", title: "Late orders" } });
    expect(rye("list_bites_tool", {})).toBe("No bites yet.");
    const created = rye("save_bite_tool", ORDER);
    expect(created.split("\n")[0]).toBe("Bite created: 1");
    expect(created).toContain("✓ ORD-AB123456");
    const bite = service.get(1)!;
    expect(bite.source).toBe("agent");
    expect(bite.sourceRef).toBe("session:sess-1");
    // Settings → Bites lists it with the chat it was made in.
    expect(service.list(null).bites[0].madeIn).toEqual({ chatId: "chat-9", title: "Late orders" });

    expect(rye("list_bites_tool", {})).toBe("Order number (id 1): ORD- + 2 capital letters + 6 digits · in shop / shop.orders.order_no · 1 lookup");
    expect(rye("read_bite_tool", { bite: "Order number" })).toContain("SELECT status, total FROM orders WHERE order_no = :value");

    const updated = rye("save_bite_tool", { id: 1, lookups: [...ORDER.lookups, { connection: "shop", sql: "SELECT * FROM orders_archive WHERE order_no = :value" }] });
    expect(updated.split("\n")[0]).toBe("Bite updated: 1");
    expect(service.get(1)!.lookups).toHaveLength(2);
    expect(service.get(1)!.name).toBe("Order number");
    expect(rye("save_bite_tool", { id: 1, enabled: false })).toContain("· off");
    expect(service.get(1)!.enabled).toBe(false);
    expect(rye("list_bites_tool", {})).toEndWith("· 2 lookups · off");
    expect(service.definitionsVersion()).toBe(3);
    expect(queries()).toBe(0);
  });

  test("refusals save nothing; a user's bite keeps its source when the agent edits it", () => {
    const { service } = setup();
    expect(rye("save_bite_tool", { ...ORDER, lookups: [{ connection: "shop", sql: "DELETE FROM orders WHERE order_no = :value" }] })).toContain("Nothing was saved.");
    expect(service.all()).toEqual([]);
    const mine = service.create({ name: "Customer ref", recognizer: { kind: "shape", prefixes: ["C-"], parts: [{ chars: "digit", min: 4, max: 5 }] } });
    rye("save_bite_tool", { id: mine.id, description: "A customer." });
    expect(service.get(mine.id)!.source).toBe("user");
    expect(service.get(mine.id)!.sourceRef).toBeNull();
    expect(service.list(null).bites[0].madeIn).toBeNull();
  });

  test("a bite made where no chat is stored (the authoring chat) names no chat", () => {
    const { service } = setup();
    rye("save_bite_tool", ORDER);
    expect(service.list(null).bites[0].madeIn).toBeNull();
  });

  test("a low-context agent has them only when its groups include bites; the catalog stays the authoring chat's", () => {
    const { service } = setup();
    expect(runBiteTool("save_bite_tool", ORDER, { agentId: "agt_1", exactGroups: ["sql"] })).toBe("Error: this agent doesn't have the bites tools.");
    expect(runBiteTool("list_bites_tool", {}, { agentId: "agt_1", exactGroups: [] })).toBe("Error: this agent doesn't have the bites tools.");
    expect(service.all()).toEqual([]);
    expect(runBiteTool("save_bite_tool", ORDER, { agentId: "agt_1", exactGroups: [BITES_GROUP] })).toStartWith("Bite created: 1");
    expect(runBiteTool("bite_catalog_tool", { query: "orders" }, { agentId: "agt_1", exactGroups: [BITES_GROUP] })).toStartWith("Error: bite_catalog_tool is only");
  });
});

describe("the group", () => {
  test("is listed in every prompt, with a short line, and has titles", () => {
    const groups = buildToolGroups(TOOLS);
    const bites = groups.find((g) => g.id === BITES_GROUP)!;
    expect(bites.tools.map((t) => t.name)).toEqual([...BITES_GROUP_TOOLS]);
    expect(getToolGroups().map((g) => g.id)).toContain(BITES_GROUP);
    const line = formatGroupList(groups).match(/\bbites \([^)]*\)/)?.[0];
    expect(line).toBe("bites (identifiers Rye underlines in chats: list, read, create, edit)");
    expect(line!.length).toBeLessThanOrEqual(70);
    const load = groups.find((g) => g.id === CORE_GROUP)!.tools.find((t) => t.name === LOAD_TOOLS_TOOL_NAME)!;
    expect(load.description).toContain(line!);
    // The authoring chat's catalog stays hidden.
    expect(groupOfTool(groups, "bite_catalog_tool")).toBe(BITE_AUTHORING_GROUP);
    expect(getToolGroups().map((g) => g.id)).not.toContain(BITE_AUTHORING_GROUP);
    expect(groupTitle(BITES_GROUP)).toBe("Bites");
    expect(toolTitle("list_bites_tool")).toBe("List bites");
  });

  test("loads on bites, underlines and lookup cards, not on ordinary words", async () => {
    const availableGroups = buildToolGroups(TOOLS).filter((g) => g.id !== CORE_GROUP);
    const pick = (userMessage: string) => defaultToolGroupSelector({ userMessage, history: [], availableGroups, previouslyEnabled: [] });
    for (const m of ["make order numbers a bite", "Which bites do we have?", "stop underlining these refs", "add a lookup card for customer refs", "the hover card should show the status"]) {
      expect(await pick(m)).toContain(BITES_GROUP);
    }
    for (const m of ["hello there", "how many orders shipped in March", "what's the biggest table"]) expect(await pick(m)).not.toContain(BITES_GROUP);
  });

  test("never offered to subagents", () => {
    const subagent = readFileSync(join(import.meta.dir, "../src/agent/subagent.ts"), "utf8");
    const list = subagent.match(/const NOT_FOR_SUBAGENTS = new Set\(\[([^\]]*)\]\)/)![1];
    for (const name of BITE_TOOL_NAMES) expect(list).toContain(`"${name}"`);
  });

  test("sizes: descriptions short, the group's tool JSON and the guide held", () => {
    for (const t of biteTools) expect(t.description.length).toBeLessThanOrEqual(160);
    const groupJson = JSON.stringify(buildToolGroups(TOOLS).find((g) => g.id === BITES_GROUP)!.tools).length;
    expect(groupJson).toBeLessThanOrEqual(2_700);
    // guide_tool is in core: its line for this guide is paid on every call.
    expect(GUIDES.bites.when.length).toBeLessThanOrEqual(25);
    expect(GUIDES.bites.text.length).toBeLessThanOrEqual(3_200);
    expect(biteTools.find((t) => t.name === "save_bite_tool")!.description).toContain('guide_tool("bites")');
    const guide = readGuide({ name: "bites" });
    for (const word of [":value", "samples", "fields", "shape", "only when the user asked"]) expect(guide).toContain(word);
  });
});

describe("the web app's reading of a save", () => {
  test("savedBite reads the result's first two lines, and the row is labelled by the bite's name", () => {
    const { service } = setup();
    const created = rye("save_bite_tool", ORDER);
    expect(savedBite(created)).toEqual({ id: 1, created: true, name: "Order number" });
    const updated = rye("save_bite_tool", { id: 1, description: "Online orders." });
    expect(savedBite(updated)).toEqual({ id: 1, created: false, name: "Order number" });
    expect(savedBite(rye("save_bite_tool", { id: 9, name: "x" }))).toBeNull();
    expect(savedBite(undefined)).toBeNull();
    const call = (args: Record<string, unknown>, result?: string) => toolLabel({ name: "save_bite_tool", args, result } as ToolCall);
    expect(call({ id: 1, description: "x" }, updated)).toBe("Updated bite `Order number`");
    expect(call({ name: "Order number" })).toBe("Create bite `Order number`");
    expect(call({ id: 1 })).toBe("Update bite #1");
    expect(service.all()).toHaveLength(1);
  });
});

describe("PII mode", () => {
  test("the group's policy is local, and a token the model wrote is stored as its value", async () => {
    const { service } = setup();
    setPiiToolGroups((name) => groupOfTool(getToolGroups(), name) ?? null);
    const settings = parsePiiSettings({});
    for (const name of BITES_GROUP_TOOLS) expect(toolPolicy(settings, name)).toBe("local");
    const scope = new PiiScope("sess-1", new ChatVault("k7"), {
      types: new Set(["email", "phone", "card", "iban", "ssn", "ip", "person", "address"]),
      emailForm: "parts",
      dates: "off",
      custom: [],
      strictness: "block",
      maskLocalModels: false,
      toolPolicy: (name) => toolPolicy(settings, name),
      knownTypes: BUILTIN_TOKEN_TYPES,
    });
    expect(scope.tokenize("jane.doe@acme.invalid")).toBe("<EMAILPART_k7_1>.<EMAILPART_k7_2>@<DOMAIN_k7_3>");
    const out = await withPiiScope(scope, () =>
      executeTool(
        "save_bite_tool",
        {
          name: "Contact email",
          description: "Like <EMAILPART_k7_1>.<EMAILPART_k7_2>@<DOMAIN_k7_3>",
          recognizer: { kind: "builtin", type: "email" },
          samples: ["<EMAILPART_k7_1>.<EMAILPART_k7_2>@<DOMAIN_k7_3>"],
        },
        { sessionId: "sess-1" },
      ),
    );
    expect(out).toContain("✓ jane.doe@acme.invalid");
    expect(service.get(1)!.description).toBe("Like jane.doe@acme.invalid");
  });
});
