import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_SETUP_STATE, finishBlockedReason, firstOpenStep, pullLine, setupSteps, stepsDoneLine, type SetupOverview, type SetupState } from "@rye/shared";
import type { Settings } from "../src/config.js";
import { buildChecks, canChat, recommendedModels, SetupService, type SetupDeps } from "../src/setup/checks.js";
import { chatModelPick } from "../src/setup/models.js";
import { compareVersions, hasOllamaModel, isLocalOllama, probeOllama, versionShortfall, type OllamaProbe } from "../src/setup/ollama.js";
import { detectClaudeSignIn } from "../src/setup/providers.js";
import { PullManager } from "../src/setup/pull.js";
import { firstRunState, inUseSignals, parseSetupState, SetupStateStore } from "../src/setup/state.js";
import { backgroundLine, userPromptLine } from "../src/profile/store.js";
import { setupNote } from "../src/setup/intro.js";

const GIB = 1024 ** 3;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "rye-setup-"));
  dirs.push(d);
  return d;
};

/** Only the fields setup reads; never the real config. */
function settings(over: Partial<{ harness: "pi" | "claude"; llm_provider: ("ollama" | "copilot")[]; model: string; embedding: string; decision: "off" | "ollama"; decisionModel: string; base: string }> = {}): Settings {
  return {
    harness: over.harness ?? "pi",
    llm_provider: over.llm_provider ?? ["ollama"],
    ollama: { base_url: over.base ?? "http://localhost:11434", model: over.model ?? "llama3.1", embedding_model: over.embedding ?? "nomic-embed-text" },
    decision: { provider: over.decision ?? "off", model: over.decisionModel ?? "" },
  } as unknown as Settings;
}

/** A recorded Ollama: version, installed models (with capabilities), or down. */
function ollamaFetch(opts: { down?: boolean; version?: string; models?: { name: string; size?: number; capabilities?: string[] }[]; noCapabilities?: boolean } = {}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (opts.down) throw new TypeError("fetch failed: ECONNREFUSED");
    if (url.endsWith("/api/version")) return Response.json({ version: opts.version ?? "0.40.4" });
    if (url.endsWith("/api/tags")) return Response.json({ models: (opts.models ?? []).map((m) => ({ name: m.name, size: m.size ?? 1e9 })) });
    if (url.endsWith("/api/show")) {
      const name = JSON.parse(String(init?.body)).model;
      const m = (opts.models ?? []).find((x) => x.name === name);
      return Response.json(opts.noCapabilities ? {} : { capabilities: m?.capabilities ?? ["completion"] });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const probeOf = async (opts: Parameters<typeof ollamaFetch>[0] = {}) => probeOllama("http://localhost:11434", ollamaFetch(opts));

describe("first_run (onboarding.md §5.1)", () => {
  const base = { chatCount: 0, state: { ...EMPTY_SETUP_STATE }, signals: [] as string[], configFile: false };
  test("nothing here: new", () => expect(firstRunState(base)).toBe("new"));
  test("only a config.toml: restored", () => expect(firstRunState({ ...base, configFile: true })).toBe("restored"));
  test("an install with chats is never new", () => {
    expect(firstRunState({ ...base, chatCount: 1 })).toBe(false);
    expect(firstRunState({ ...base, chatCount: 3, configFile: true })).toBe(false);
  });
  test("any in-use file means an install in use", () => {
    for (const f of ["model-settings.json", "user-profile.json", "tasks.db", "sessions/"]) expect(firstRunState({ ...base, signals: [f] })).toBe(false);
  });
  test("finished or put off: never again", () => {
    expect(firstRunState({ ...base, state: { ...EMPTY_SETUP_STATE, finishedAt: 1 } })).toBe(false);
    expect(firstRunState({ ...base, state: { ...EMPTY_SETUP_STATE, dismissedAt: 1 } })).toBe(false);
  });
  test("started: a reload carries on even after setup wrote settings, until a chat exists", () => {
    const started: SetupState = { ...EMPTY_SETUP_STATE, startedAt: 1, startedAs: "new" };
    expect(firstRunState({ ...base, state: started, signals: ["model-settings.json"] })).toBe("new");
    expect(firstRunState({ ...base, state: { ...started, startedAs: "restored" }, configFile: true })).toBe("restored");
    expect(firstRunState({ ...base, state: started, chatCount: 1 })).toBe(false);
  });

  test("inUseSignals reads names only, and an empty folder isn't a signal", () => {
    const d = tempDir();
    expect(inUseSignals(d)).toEqual([]);
    mkdirSync(join(d, "sessions"));
    writeFileSync(join(d, "chats.db"), "");
    writeFileSync(join(d, "memory.db"), "");
    // What a fresh server writes at start (found by starting one on an empty data dir) isn't use.
    mkdirSync(join(d, "attachments"));
    for (const f of ["attachments.db", "attachments.db-wal", "attachments.db-shm"]) writeFileSync(join(d, "attachments", f), "");
    mkdirSync(join(d, "skills"));
    writeFileSync(join(d, "skills", ".migrated-from-db.json"), "{}");
    expect(inUseSignals(d)).toEqual([]);
    writeFileSync(join(d, "sessions", "abc.json"), "{}");
    writeFileSync(join(d, "user-profile.json"), "{}");
    expect(inUseSignals(d).sort()).toEqual(["sessions/", "user-profile.json"]);
  });

  test("the state file: nothing written by reading, every field checked", () => {
    const d = tempDir();
    const store = new SetupStateStore(join(d, "setup-state.json"));
    expect(store.read()).toEqual(EMPTY_SETUP_STATE);
    expect(inUseSignals(d)).toEqual([]);
    store.update((s) => ({ ...s, finishedAt: 5, skipped: ["ollama", "ollama", "bogus" as never] }));
    expect(store.read().skipped).toEqual(["ollama"]);
    expect(parseSetupState({ startedAt: "x", kits: [1, "notes"] })).toEqual({ ...EMPTY_SETUP_STATE, kits: ["notes"] });
  });
});

describe("Ollama", () => {
  test("versions compare by number, and a minimum names the feature", () => {
    expect(compareVersions("0.4.0", "0.35.1")).toBe(-1);
    expect(compareVersions("0.40.4", "0.35.1")).toBe(1);
    expect(compareVersions("v0.35.1-rc1", "0.35.1")).toBe(0);
    expect(versionShortfall("0.31.0", ["decision"])?.needs).toBe("0.35.1");
    expect(versionShortfall("0.31.0", [])).toBeNull();
  });

  test("probe: down, up with models, and no capabilities", async () => {
    expect((await probeOf({ down: true })).reachable).toBe(false);
    const up = await probeOf({ models: [{ name: "nomic-embed-text:latest", capabilities: ["embedding"] }] });
    expect(up).toMatchObject({ reachable: true, version: "0.40.4", noCapabilities: false });
    expect(hasOllamaModel(up.models, "nomic-embed-text")).toBe(true);
    expect(hasOllamaModel([{ name: "clef-flash:9b", size: 1, capabilities: [] }], "clef-flash")).toBe(true);
    expect(hasOllamaModel([{ name: "clef-flash:9b", size: 1, capabilities: [] }], "clef-flash:2b")).toBe(false);
    expect((await probeOf({ models: [{ name: "x" }], noCapabilities: true })).noCapabilities).toBe(true);
  });

  test("only this computer's Ollama counts as local", () => {
    expect(isLocalOllama("http://localhost:11434")).toBe(true);
    expect(isLocalOllama("http://127.0.0.1:11434")).toBe(true);
    expect(isLocalOllama("http://10.0.0.5:11434")).toBe(false);
  });
});

describe("the chat model for this computer's memory (§4.3)", () => {
  test("under 16 GB: nothing recommended, the 9B only 'anyway', and the sentence says why", () => {
    const pick = chatModelPick(8 * GIB, []);
    expect(pick.options).toEqual([]);
    expect(pick.tooSmall).toBe(true);
    expect(pick.anyway?.model).toBe("ornith-1.5:9b");
    expect(pick.note).toContain("8 GB");
  });
  test("16 GB: the 9B alone; 32 GB: 9B picked, 27B listed; 48 GB: 27B picked", () => {
    expect(chatModelPick(16 * GIB, []).options.map((o) => [o.model, !!o.preselected])).toEqual([["ornith-1.5:9b", true]]);
    expect(chatModelPick(32 * GIB, []).options.map((o) => [o.model, !!o.preselected])).toEqual([["ornith-1.5:9b", true], ["qwen3.8:27b", false]]);
    expect(chatModelPick(64 * GIB, []).options.map((o) => [o.model, !!o.preselected])).toEqual([["qwen3.8:27b", true], ["ornith-1.5:9b", false]]);
  });
  test("never anything smaller than the 9B", () => {
    for (const gb of [4, 8, 16, 24, 32, 48, 96]) {
      const pick = chatModelPick(gb * GIB, []);
      for (const o of [...pick.options, ...(pick.anyway ? [pick.anyway] : [])]) expect(["ornith-1.5:9b", "qwen3.8:27b"]).toContain(o.model);
    }
  });
});

describe("checks (§4.1)", () => {
  const input = async (over: { s?: Settings; probe?: OllamaProbe; claude?: ReturnType<typeof detectClaudeSignIn>; copilot?: boolean; app?: string | null; platform?: NodeJS.Platform; configExists?: boolean; onPath?: boolean; dbs?: { name: string; ok: boolean; error?: string }[] } = {}) => {
    const s = over.s ?? settings();
    const probe = over.probe ?? (await probeOf({ down: true }));
    return buildChecks({
      settings: s,
      probe,
      models: recommendedModels(s, probe, 32 * GIB),
      claude: over.claude ?? null,
      copilot: over.copilot ?? false,
      configFile: "/tmp/cfg/config.toml",
      configExists: over.configExists ?? true,
      databases: over.dbs ?? [],
      ollamaApp: over.app === undefined ? "/Applications/Ollama.app" : over.app,
      ollamaOnPath: over.onPath ?? false,
      platform: over.platform ?? "darwin",
    });
  };
  const byId = (checks: Awaited<ReturnType<typeof input>>, id: string) => checks.find((c) => c.id === id)!;

  test("a Mac with the app, Ollama down: Start Ollama in the row, `ollama serve` beside it", async () => {
    const c = byId(await input(), "ollama.running");
    expect(c.status).toBe("fail");
    expect(c.fix).toEqual({ kind: "action", label: "Start Ollama", action: "start-ollama" });
    expect(c.also).toMatchObject({ kind: "command", command: "ollama serve" });
  });
  test("Ollama elsewhere is never started", async () => {
    const c = byId(await input({ s: settings({ base: "http://10.0.0.5:11434" }) }), "ollama.running");
    expect(c.fix).toBeUndefined();
    expect(c.reason).toContain("can't start it from here");
  });
  test("on Linux the fix is a command to copy", async () => {
    const c = byId(await input({ platform: "linux", app: null, onPath: true }), "ollama.running");
    expect(c.fix).toMatchObject({ kind: "command", command: "ollama serve" });
  });
  test("not installed: the download page, and brew on a Mac", async () => {
    const checks = await input({ app: null });
    expect(byId(checks, "ollama.installed").fix).toMatchObject({ kind: "link", external: true });
    expect(byId(checks, "ollama.installed").also).toMatchObject({ command: "brew install ollama" });
    expect(byId(checks, "ollama.running").status).toBe("off");
  });
  test("a version too old for routing in use names the feature", async () => {
    const probe = await probeOf({ version: "0.31.0" });
    const c = byId(await input({ s: settings({ decision: "ollama" }), probe }), "ollama.version");
    expect(c.status).toBe("fail");
    expect(c.reason).toContain("0.35.1");
    expect(c.reason).toContain("fast routing");
    // Not in use: not a failure.
    expect(byId(await input({ probe }), "ollama.version").status).toBe("ok");
  });
  test("missing models are downloads; with Copilot the chat model isn't required", async () => {
    const probe = await probeOf({ models: [] });
    const checks = await input({ s: settings({ llm_provider: ["ollama", "copilot"] }), probe, copilot: true });
    expect(byId(checks, "ollama.embedding-model").fix).toMatchObject({ kind: "pull", model: "nomic-embed-text", size: 274e6 });
    expect(byId(checks, "ollama.decision-model").fix).toMatchObject({ kind: "pull", model: "clef-flash" });
    expect(checks.find((c) => c.id === "ollama.chat-model")).toBeUndefined();
    expect(byId(checks, "provider.chosen").status).toBe("ok");
  });
  test("nothing can answer: provider.chosen fails and is required", async () => {
    const c = byId(await input({ probe: await probeOf({ models: [] }) }), "provider.chosen");
    expect(c).toMatchObject({ status: "fail", required: true });
  });
  test("sign-ins found but not used: Use it", async () => {
    const checks = await input({ claude: { via: "claude-code", account: { label: "me@example.com", source: "Claude Code", kind: "account" } }, copilot: true });
    expect(byId(checks, "claude.signed-in")).toMatchObject({ status: "warn", fix: { kind: "action", action: "use-claude" } });
    expect(byId(checks, "claude.signed-in").reason).toContain("me@example.com");
    expect(byId(checks, "copilot.signed-in")).toMatchObject({ status: "warn", fix: { kind: "action", action: "use-copilot" } });
  });
  test("databases: one row each, the error folded", async () => {
    const checks = await input({ dbs: [{ name: "Postgres · shop", ok: true }, { name: "MySQL", ok: false, error: "ECONNREFUSED" }] });
    expect(byId(checks, "databases.Postgres · shop").status).toBe("ok");
    expect(byId(checks, "databases.MySQL")).toMatchObject({ status: "warn", details: "ECONNREFUSED" });
  });
  test("no config.toml is listed, not written", async () => {
    expect(byId(await input({ configExists: false }), "config.file").status).toBe("off");
  });
  test("canChat: Claude on and signed in, Copilot listed and found, or Ollama's model installed", async () => {
    const down = await probeOf({ down: true });
    expect(canChat(settings({ harness: "claude" }), down, { via: "claude-code" }, false)).toBe(true);
    expect(canChat(settings({ harness: "claude" }), down, null, false)).toBe(false);
    expect(canChat(settings({ llm_provider: ["copilot"] }), down, null, true)).toBe(true);
    expect(canChat(settings(), await probeOf({ models: [{ name: "llama3.1:latest" }] }), null, false)).toBe(true);
  });
});

describe("Claude sign-in detection never starts anything", () => {
  test("from the environment or Claude Code's own file", () => {
    expect(detectClaudeSignIn({ ANTHROPIC_API_KEY: "x" }, () => "{}", "/h")?.via).toBe("api-key");
    expect(detectClaudeSignIn({ CLAUDE_CODE_OAUTH_TOKEN: "x" }, () => "{}", "/h")?.via).toBe("token");
    expect(detectClaudeSignIn({}, (p) => (p === "/h/.claude.json" ? JSON.stringify({ oauthAccount: { emailAddress: "a@b.c" } }) : ""), "/h")).toEqual({
      via: "claude-code",
      account: { label: "a@b.c", source: "Claude Code", kind: "account" },
    });
    expect(detectClaudeSignIn({}, () => { throw new Error("ENOENT"); }, "/h")).toBeNull();
    expect(detectClaudeSignIn({}, () => "{}", "/h")).toBeNull();
  });
});

describe("the overview and the page's rules", () => {
  function service(over: Partial<SetupDeps> = {}) {
    const d = tempDir();
    return new SetupService({
      settings: () => settings(),
      fetch: ollamaFetch({ down: true }),
      configFile: join(d, "config.toml"),
      configExists: () => false,
      databases: async () => [],
      totalMemory: () => 32 * GIB,
      platform: "darwin",
      ollamaApp: () => "/Applications/Ollama.app",
      ollamaOnPath: () => false,
      claude: () => null,
      copilot: () => false,
      state: new SetupStateStore(join(d, "setup-state.json")),
      chatCount: () => 0,
      signals: () => [],
      pulls: new PullManager({ baseUrl: () => "http://localhost:11434", fetch: ollamaFetch({ down: true }) }),
      ...over,
    });
  }

  test("a new install, Ollama stopped: Start Ollama offered, Finish blocked with its reason", async () => {
    const o = await service().overview();
    expect(o.first_run).toBe("new");
    expect(o.ollama).toMatchObject({ reachable: false, canStart: true, local: true });
    expect(o.can_chat).toBe(false);
    expect(finishBlockedReason(o)).toContain("signed in");
    const steps = setupSteps(o);
    expect(steps.map((s) => s.id)).toEqual(["provider", "ollama", "models", "database", "about", "addons"]);
    expect(firstOpenStep(steps)).toBe("provider");
    expect(stepsDoneLine(steps)).toBe("None of six done");
  });

  test("Copilot found and listed, Ollama up with models: steps done, Finish enabled", async () => {
    const o = await service({
      settings: () => settings({ llm_provider: ["ollama", "copilot"] }),
      copilot: () => true,
      fetch: ollamaFetch({ models: [{ name: "nomic-embed-text:latest" }, { name: "clef-flash:9b", capabilities: ["decision"] }] }),
    }).overview();
    expect(o.can_chat).toBe(true);
    expect(finishBlockedReason(o)).toBeNull();
    const steps = setupSteps(o);
    expect(steps.slice(0, 3).map((s) => s.state)).toEqual(["done", "done", "done"]);
    expect(firstOpenStep(steps)).toBe("database");
  });

  test("an install with chats: first_run false, whatever else", async () => {
    expect((await service({ chatCount: () => 4 }).overview()).first_run).toBe(false);
  });

  test("a skipped Ollama skips its models when a provider answers", async () => {
    const s = service({ settings: () => settings({ llm_provider: ["copilot"] }), copilot: () => true });
    s.deps.state.update((st) => ({ ...st, skipped: ["ollama"] }));
    const steps = setupSteps(await s.overview());
    expect(steps[1].state).toBe("skipped");
    expect(steps[2].state).toBe("done");
  });

  test("pullLine says where a download is", () => {
    const job = { model: "m", phase: "downloading" as const, total: 6.6e9, completed: 2.7e9, startedAt: 0 };
    expect(pullLine(job)).toBe("2.7 GB of 6.6 GB · 40%");
    expect(pullLine({ ...job, phase: "verifying" })).toBe("Verifying…");
    expect(pullLine({ ...job, total: null })).toBe("Starting…");
  });
});

describe("about you and the first chat", () => {
  test("one sentence for role and background, nothing when unset", () => {
    expect(backgroundLine({ role: "Data analyst", background: "sql" })).toBe("The user is a data analyst who knows some SQL.");
    expect(backgroundLine({ role: "Engineer", background: "code" })).toBe("The user is an engineer and writes code.");
    expect(backgroundLine({ role: "Support", background: "none" })).toContain("The user is in support and isn't technical");
    expect(backgroundLine({ role: "Data analyst", background: "" })).toBe("The user works as a data analyst.");
    expect(backgroundLine({ role: "", background: "" })).toBe("");
    expect(userPromptLine({ name: "Sam", role: "Engineer", background: "code" })).toBe("The user's name is Sam. The user is an engineer and writes code.");
    // A profile saved before these fields existed reads as before.
    expect(userPromptLine({ name: "Sam" })).toBe("The user's name is Sam.");
  });

  test("the setup note names what is set up and asks for no tools", () => {
    const note = setupNote({
      name: "Sam",
      role: "Data analyst",
      background: "none",
      answerer: "GitHub Copilot",
      searchByMeaning: true,
      fastRouting: false,
      databases: [{ name: "shop", engine: "Postgres", description: "Orders and customers" }],
      starters: { tasks: ["T-1 Revenue by region, last week"], agents: ["@checker"], notes: true },
      skipped: ["a database"],
    });
    expect(note).toContain("GitHub Copilot");
    expect(note).toContain("shop (Postgres: Orders and customers)");
    expect(note).toContain("@checker");
    expect(note).toContain("Don't run tools");
    expect(note).toContain("Plain words");
    expect(note.length).toBeLessThan(1600);
  });
});

// The overview's type is the shared one (the web app and the CLI read it).
const _typed: (o: SetupOverview) => void = () => {};
void _typed;
