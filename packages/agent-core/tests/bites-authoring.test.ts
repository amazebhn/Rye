// The bite authoring chat (bites/authoring.ts, tools/bites.ts): its tools save through the same checks as the routes,
// never run a query, its catalog tool is refused outside that chat, and its hidden group stays out of every other
// prompt. The ordinary `bites` group, in any chat, is tests/bites-tools.test.ts.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSettings, type Settings } from "../src/config.js";
import type { SqlDriver } from "../src/db/drivers.js";
import { BitesService, type BiteCatalogSource } from "../src/bites/service.js";
import { bitesRoutes } from "../src/bites/routes.js";
import { BITE_AUTHOR_ID, authoringAgentFor } from "../src/bites/authoring.js";
import { BITE_TOOL_NAMES, BITES_GROUP_TOOLS, biteTools, runBiteTool, setBiteToolService } from "../src/tools/bites.js";
import { TOOLS } from "../src/tools/index.js";
import { BITE_AUTHORING_GROUP, BITES_GROUP, HIDDEN_GROUPS, buildToolGroups, formatGroupList, getToolGroups, toolsForExactGroups, CORE_GROUP, LOAD_TOOLS_TOOL_NAME } from "../src/tools/groups.js";
import { toolTitle, groupTitle } from "../src/tools/titles.js";
import { readFileSync, writeFileSync } from "node:fs";

const dirs: string[] = [];
afterEach(() => {
  setBiteToolService(null);
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const SETTINGS: Settings = {
  ...getSettings(),
  databases: { shop: { type: "postgres", host: "pg.example", database: "shop" } },
  environments: {},
};

function setup(catalog?: BiteCatalogSource | null) {
  const dir = mkdtempSync(join(tmpdir(), "rye-bite-author-"));
  dirs.push(dir);
  let queries = 0;
  const driver: SqlDriver = {
    query: async () => {
      queries++;
      return [];
    },
    tables: async () => {
      queries++;
      return [];
    },
    describe: async () => {
      queries++;
      return null;
    },
    databases: async () => {
      queries++;
      return [];
    },
    ping: async () => {},
  };
  const service = new BitesService({ dbPath: join(dir, "bites.db"), settings: () => SETTINGS, driver: () => driver, procEnv: {}, log: () => {}, catalog: catalog === undefined ? undefined : () => catalog });
  setBiteToolService(service);
  return { service, queries: () => queries };
}

const run = (name: string, args: Record<string, unknown>) => runBiteTool(name, args, { agentId: BITE_AUTHOR_ID, exactGroups: [BITE_AUTHORING_GROUP, BITES_GROUP] });

const ORDER = {
  name: "Order number",
  description: "An order in the shop.",
  recognizer: { kind: "shape", prefixes: ["ORD-"], parts: [{ chars: "upper", min: 2, max: 2 }, { chars: "digit", min: 6, max: 6 }] },
  columns: [{ connection: "shop", database: "shop", table: "orders", column: "order_no" }],
  lookups: [{ connection: "shop", sql: "SELECT status, total FROM orders WHERE order_no = :value", fields: [{ column: "status", label: "Status" }] }],
  samples: ["ORD-AB123456", "ORD-12"],
};

describe("save_bite_tool", () => {
  test("creates a bite, says what it recognises and which samples match, and runs no query", () => {
    const { service, queries } = setup();
    const out = run("save_bite_tool", ORDER);
    expect(out.split("\n")[0]).toBe("Bite created: 1");
    expect(out).toContain("ORD- + 2 capital letters + 6 digits");
    expect(out).toContain("✓ ORD-AB123456");
    expect(out).toContain("✗ ORD-12");
    const bite = service.get(1)!;
    expect(bite.source).toBe("agent");
    expect(bite.lookups[0].sql).toContain(":value");
    expect(service.definitionsVersion()).toBe(1);
    expect(queries()).toBe(0);
  });

  test("with an id, changes only what it is given", () => {
    const { service } = setup();
    run("save_bite_tool", ORDER);
    const out = run("save_bite_tool", { id: 1, description: "Orders placed online." });
    expect(out.split("\n")[0]).toBe("Bite updated: 1");
    const bite = service.get(1)!;
    expect(bite.description).toBe("Orders placed online.");
    expect(bite.name).toBe("Order number");
    expect(bite.lookups).toHaveLength(1);
    expect(service.definitionsVersion()).toBe(2);
  });

  test("refuses a regex that repeats a repeat, a generic shape, a write and a template without :value; nothing is saved", () => {
    const { service } = setup();
    const refusals = [
      { ...ORDER, recognizer: { kind: "regex", pattern: "x(\\w+)+y" } },
      { ...ORDER, recognizer: { kind: "shape", prefixes: [], parts: [{ chars: "digit", min: 4, max: 4 }] } },
      { ...ORDER, lookups: [{ connection: "shop", sql: "UPDATE orders SET status = 'x' WHERE order_no = :value" }] },
      { ...ORDER, lookups: [{ connection: "shop", sql: "SELECT * FROM orders" }] },
      { ...ORDER, lookups: [{ connection: "nowhere", sql: "SELECT * FROM orders WHERE order_no = :value" }] },
      { ...ORDER, name: "" },
    ];
    for (const args of refusals) {
      const out = run("save_bite_tool", args);
      expect(out).toStartWith("Error: ");
      expect(out).toContain("Nothing was saved.");
    }
    expect(service.all()).toEqual([]);
    expect(run("save_bite_tool", { id: 7, name: "x" })).toContain("There is no such bite.");
  });

  test("an IP bite gets no lookups", () => {
    setup();
    const out = run("save_bite_tool", { name: "IP", recognizer: { kind: "builtin", type: "ip" }, lookups: ORDER.lookups });
    expect(out).toStartWith("Error: An IP address isn't looked up");
  });
});

describe("read_bite_tool and bite_catalog_tool", () => {
  test("lists, then reads one by id or name", () => {
    setup();
    expect(run("read_bite_tool", {})).toBe("No bites yet.");
    run("save_bite_tool", ORDER);
    expect(run("read_bite_tool", {})).toBe("Order number (id 1): ORD- + 2 capital letters + 6 digits · in shop / shop.orders.order_no · 1 lookup");
    const one = run("read_bite_tool", { bite: "order number" });
    expect(one).toContain("Column: shop / shop.orders.order_no");
    expect(one).toContain("SELECT status, total FROM orders WHERE order_no = :value");
    expect(run("read_bite_tool", { bite: 99 })).toContain('No bite "99"');
  });

  test("the catalog: names and types from the map as it is, without touching a database", () => {
    const asked: string[] = [];
    const { queries } = setup({
      searchTables: (q, opts) => {
        asked.push(`${q}|${opts?.scopePrefix ?? ""}`);
        return [{ scope: "shop/shop_v2", table: "orders_v2", columns: [{ name: "order_no", type: "text" }, { name: "total", type: "numeric" }] }];
      },
    });
    expect(run("bite_catalog_tool", { query: "order number", connection: "shop" })).toBe("1. shop / shop_v2.orders_v2: order_no text, total numeric");
    expect(asked).toEqual(["order number|shop"]);
    expect(queries()).toBe(0);
  });

  test("without a catalog, or one that can't be read, it says so and asks the user", () => {
    const broken = setup({
      searchTables: () => {
        throw new Error("disk I/O error");
      },
    });
    expect(broken.service.catalog("orders")).toEqual({ available: false, reason: "The table catalog couldn't be read.", tables: [] });
    setup(null);
    expect(run("bite_catalog_tool", { query: "orders" })).toContain("No catalog yet");
    setup();
    expect(run("bite_catalog_tool", { query: "orders" })).toContain("Ask the user which table");
  });
});

describe("only the bite authoring chat", () => {
  test("the catalog tool refuses any other run, even one that names it", () => {
    setup({ searchTables: () => [] });
    for (const agentId of [undefined, "agt_12345678", "rye"]) {
      expect(runBiteTool("bite_catalog_tool", { query: "orders" }, { agentId })).toStartWith("Error: bite_catalog_tool is only for the bite authoring chat.");
    }
  });

  test("the persona: a low-context run with exactly its hidden group and the bites group, for the authoring suffix only", () => {
    const agent = authoringAgentFor("You are in BITE CREATION MODE.\n\nRules…")!;
    expect(agent.id).toBe(BITE_AUTHOR_ID);
    expect(agent.skip_base_prompt).toBe(true);
    expect(agent.tool_groups).toEqual([BITE_AUTHORING_GROUP, BITES_GROUP]);
    expect(authoringAgentFor("You are in BITE EDITING MODE.\nBite id: 3")).not.toBeNull();
    expect(authoringAgentFor("You are in SKILL CREATION MODE.")).toBeNull();
    expect(authoringAgentFor(undefined)).toBeNull();
    // What that run is sent: the four bite tools and nothing else (no SQL, no core, no load_tools_tool).
    const groups = buildToolGroups(TOOLS);
    expect(toolsForExactGroups(groups, agent.tool_groups).map((t) => t.name).sort()).toEqual([...BITE_TOOL_NAMES].sort());
  });

  test("the hidden group is in no other prompt: not listed, not offered, not in load_tools_tool", () => {
    expect(HIDDEN_GROUPS.has(BITE_AUTHORING_GROUP)).toBe(true);
    expect(getToolGroups().map((g) => g.id)).not.toContain(BITE_AUTHORING_GROUP);
    expect(getToolGroups({ hidden: true }).map((g) => g.id)).toContain(BITE_AUTHORING_GROUP);
    const groups = buildToolGroups(TOOLS);
    expect(formatGroupList(groups)).not.toContain(BITE_AUTHORING_GROUP);
    const load = groups.find((g) => g.id === CORE_GROUP)!.tools.find((t) => t.name === LOAD_TOOLS_TOOL_NAME)!;
    expect(load.description).not.toContain(BITE_AUTHORING_GROUP);
    expect(load.description).not.toContain("bite_catalog_tool");
    // Subagents are given every tool but a few: these are among the few.
    const subagent = readFileSync(join(import.meta.dir, "../src/agent/subagent.ts"), "utf8");
    for (const name of BITE_TOOL_NAMES) expect(subagent).toContain(`"${name}"`);
  });

  test("descriptions stay short, and every tool and the group have titles", () => {
    for (const t of biteTools) expect(t.description.length).toBeLessThanOrEqual(220);
    for (const name of BITE_TOOL_NAMES) expect(toolTitle(name)).not.toMatch(/_tool/);
    expect(groupTitle(BITE_AUTHORING_GROUP)).toBe("Bite authoring");
  });
});

describe("the authoring run through the real loop (a process of its own)", () => {
  test("is sent only the bite tools and the environment's connections; an ordinary run is sent neither, until asked for a bite", () => {
    const root = mkdtempSync(join(tmpdir(), "rye-bite-author-run-"));
    dirs.push(root);
    const data = join(root, "data");
    const cfg = join(root, "config");
    Bun.spawnSync(["mkdir", "-p", data, cfg]);
    writeFileSync(
      join(cfg, "config.toml"),
      ['[decision]', 'provider = "off"', '', '[databases.shop]', 'type = "postgres"', 'host = "pg.internal.example"', 'user = "shop_reader"', 'database = "shop_v2"', 'description = "The web shop"', ''].join("\n"),
    );
    const outFile = join(root, "result.json");
    const proc = Bun.spawnSync(["bun", join(import.meta.dir, "fixtures", "bite-author-run.ts")], {
      cwd: join(import.meta.dir, ".."),
      env: { PATH: process.env.PATH ?? "", HOME: root, TMPDIR: process.env.TMPDIR ?? "", RYE_DATA_DIR: data, RYE_CONFIG_DIR: cfg, RYE_PII_KEYCHAIN: "0", NODE_ENV: "test", BITE_AUTHOR_OUT: outFile },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) throw new Error(`the run failed (exit ${proc.exitCode}):\n${`${proc.stdout.toString()}\n${proc.stderr.toString()}`.slice(-4000)}`);
    const r = JSON.parse(readFileSync(outFile, "utf8")) as {
      author: Array<{ system: string; tools: string[] }>;
      ordinary: Array<{ system: string; tools: string[] }>;
      asked: Array<{ system: string; tools: string[] }>;
      saved: Array<{ name: string; source: string; sourceRef: string | null }>;
      results: string[];
      queries: number;
    };
    expect(r.author.length).toBeGreaterThan(0);
    for (const call of r.author) {
      expect([...call.tools].sort()).toEqual([...BITE_TOOL_NAMES].sort());
      expect(call.system).toContain("- shop: PostgreSQL; default database shop_v2; The web shop");
      expect(call.system).toContain("in a bite's columns and lookups");
      expect(call.system).not.toContain("pg.internal.example");
      expect(call.system).not.toContain("shop_reader");
    }
    expect(r.ordinary.length).toBeGreaterThan(0);
    for (const call of r.ordinary) {
      for (const name of BITE_TOOL_NAMES) expect(call.tools).not.toContain(name);
      expect(call.system).not.toContain("bite_authoring");
      expect(call.system).not.toContain("in a bite's columns");
    }
    // An ordinary chat whose user asks for a bite: `bites` loads by keyword (not the catalog), and Rye's save lands,
    // attributed to the agent and that chat's session.
    expect(r.asked.length).toBeGreaterThan(0);
    for (const call of r.asked) {
      for (const name of BITES_GROUP_TOOLS) expect(call.tools).toContain(name);
      expect(call.tools).not.toContain("bite_catalog_tool");
    }
    expect(r.results.some((t) => t.startsWith("Bite created: 1"))).toBe(true);
    expect(r.saved).toEqual([{ name: "Order number", source: "agent", sourceRef: "session:bite-chat-session" }]);
    expect(r.queries).toBe(0);
  }, 60_000);
});

describe("GET /bites/catalog", () => {
  test("answers from the catalog, or says there is none", async () => {
    const { service } = setup({ searchTables: () => [{ scope: "shop/shop", table: "customers", columns: [{ name: "ext_ref", type: "text" }] }] });
    const app = bitesRoutes(() => service);
    const res = await app.request("/catalog?q=customer");
    expect(await res.json()).toEqual({ available: true, tables: [{ connection: "shop", database: "shop", table: "customers", columns: [{ name: "ext_ref", type: "text" }] }] });
    const none = setup(null);
    const off = await bitesRoutes(() => none.service).request("/catalog?q=customer");
    const body = (await off.json()) as { available: boolean; reason: string };
    expect(body.available).toBe(false);
    expect(body.reason).toContain("No catalog yet");
  });
});
