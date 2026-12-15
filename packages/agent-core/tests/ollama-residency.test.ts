/**
 * Ollama helper models' residency (src/ollama/residency.ts, src/ollama/models.ts): the keep_alive each helper call
 * sends, the chat model left alone, when idle helpers are unloaded and which never are, the rate limit, the decision
 * model skipped and its warm-up held while memory is tight, and the off switch.
 *
 * Never a real Ollama and never the real system memory: `fetch` and the memory reader are injected, and the settings
 * half runs in a process of its own on temporary folders (tests/fixtures/ollama-keep-alive-run.ts).
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Context, Model, MutableModels } from "@earendil-works/pi-ai";
import type { Settings } from "../src/config.js";
import { createDecisionToolGroupSelector } from "../src/decision/tool-groups.js";
import { ollamaDecisionWarming, warmOllamaDecisionModel } from "../src/decision/ollama.js";
import { callRole, withOllamaResidency } from "../src/ollama/models.js";
import {
  beginOllamaCall,
  chatModelKeys,
  decisionKeepAlive,
  decisionModelKey,
  describeKeepAlive,
  helperKeepAlive,
  helperModelKeys,
  isInFlight,
  keepAliveFor,
  modelKey,
  noteChatModel,
  noteHelperModel,
  OllamaResidency,
  parseMacPressureLevel,
  parseMeminfo,
  parseVmStat,
  planUnloads,
  pressureLevel,
  resetOllamaTrackingForTests,
  setOllamaResidencyForTests,
  UNLOAD_COOLDOWN_MS,
  UNLOAD_PASS_GAP_MS,
  type LoadedModel,
  type MemorySnapshot,
} from "../src/ollama/residency.js";

const GB = 1e9;
const GiB = 1024 ** 3;

/** Settings as the server would have them: qwen to chat with, Clef deciding and reranking, nomic, a vision model, labels on a small low tier. */
function makeSettings(ollama: Partial<Settings["ollama"]> = {}, extra: Partial<Settings> = {}): Settings {
  return {
    ollama: { base_url: "http://ollama.test", model: "qwen3.8:27b", embedding_model: "nomic-embed-text", context_window: 32768, helper_keep_alive: "3m", manage_memory: true, ...ollama },
    decision: { provider: "ollama", model: "clef-flash", timeout_ms: 2500, tool_threshold: 0.5 },
    rerank: { provider: "ollama", model: "clef-flash", url: "" },
    attachments: { vision_model: "gemma3:4b" },
    models: { low: "llama3.2:3b", medium: "", high: "", tasks: { chat: "medium", subagent: "medium", compaction: "medium", extraction: "medium", doc_review: "low", labels: "low" } },
    llm_provider: ["ollama"],
    ...extra,
  } as unknown as Settings;
}

const loaded = (name: string, gb: number): LoadedModel => ({ name, size: gb * GB, sizeVram: gb * GB, expiresAt: null });

/** A stand-in for Ollama: `/api/ps` lists `ps`, `/api/tags` sizes `tags`, and every request is recorded. */
function fakeOllama(ps: () => LoadedModel[], tags: Record<string, number> = {}) {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchFn = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    requests.push({ url, body });
    if (url.endsWith("/api/ps")) return Response.json({ models: ps().map((m) => ({ name: m.name, model: m.name, size: m.size, size_vram: m.sizeVram, expires_at: "2026-12-11T12:00:00Z" })) });
    if (url.endsWith("/api/tags")) return Response.json({ models: Object.entries(tags).map(([name, size]) => ({ name, size })) });
    if (url.endsWith("/api/generate")) return Response.json({ done: true });
    return new Response("not found", { status: 404 });
  });
  const unloads = () => requests.filter((r) => r.url.endsWith("/api/generate") && r.body.keep_alive === 0).map((r) => r.body.model);
  return { fetchFn: fetchFn as unknown as typeof fetch, requests, unloads };
}

function residency(opts: { settings?: Settings; ps: () => LoadedModel[]; tags?: Record<string, number>; memory: () => MemorySnapshot | null; warm?: (s: Settings) => void }) {
  let clock = Date.now();
  const lines: string[] = [];
  const ollama = fakeOllama(opts.ps, opts.tags);
  const timers: Array<{ fn: () => void; ms: number; stopped: boolean }> = [];
  const settings = opts.settings ?? makeSettings();
  const readMemory = mock(async () => opts.memory());
  const r = new OllamaResidency({
    fetch: ollama.fetchFn,
    readMemory,
    now: () => clock,
    settings: () => settings,
    log: (line) => lines.push(line),
    warm: opts.warm,
    every: (fn, ms) => {
      const timer = { fn, ms, stopped: false };
      timers.push(timer);
      return { stop: () => (timer.stopped = true) };
    },
  });
  return { r, ollama, lines, timers, readMemory, settings, advance: (ms: number) => (clock += ms) };
}

const mem = (totalGb: number, availableGb: number, osLevel?: MemorySnapshot["osLevel"]): MemorySnapshot => ({ total: totalGb * GB, available: availableGb * GB, osLevel });

beforeEach(() => resetOllamaTrackingForTests());
afterEach(() => setOllamaResidencyForTests(null));

describe("keep-alive", () => {
  test("helpers get the helper keep-alive; the decision model, by any of its names, 30 minutes; the chat model none", () => {
    const s = makeSettings();
    expect(keepAliveFor(s, "clef-flash")).toEqual({ keep_alive: "30m" });
    expect(keepAliveFor(s, "clef-flash:latest")).toEqual({ keep_alive: "30m" });
    expect(keepAliveFor(s, "nomic-embed-text:latest")).toEqual({ keep_alive: "3m" });
    expect(keepAliveFor(s, "gemma3:4b")).toEqual({ keep_alive: "3m" });
    expect(keepAliveFor(s, "qwen3.8:27b")).toEqual({});
    expect(keepAliveFor(makeSettings({ model: "qwen3" }), "qwen3:latest")).toEqual({});
    // A decision model that is also the chat model is a chat model.
    expect(keepAliveFor(makeSettings({ model: "clef-flash" }), "clef-flash")).toEqual({});
  });

  test("the decision keep-alive: its own setting, durations as Ollama takes them, anything else 30 minutes", () => {
    expect(decisionKeepAlive(makeSettings())).toBe("30m");
    expect(decisionKeepAlive(makeSettings({ decision_keep_alive: "45m" }))).toBe("45m");
    expect(decisionKeepAlive(makeSettings({ decision_keep_alive: "600" }))).toBe(600);
    expect(decisionKeepAlive(makeSettings({ decision_keep_alive: "forever" }))).toBe("30m");
    expect(keepAliveFor(makeSettings({ decision_keep_alive: "1h", helper_keep_alive: "90s" }), "clef-flash")).toEqual({ keep_alive: "1h" });
    expect(keepAliveFor(makeSettings({ decision_keep_alive: "1h", helper_keep_alive: "90s" }), "nomic-embed-text")).toEqual({ keep_alive: "90s" });
  });

  test("a blank decision model counts once resolved (or asked); before that nothing is guessed", () => {
    const s = makeSettings({}, { decision: { provider: "ollama", model: "", timeout_ms: 2500, tool_threshold: 0.5 } } as never);
    expect(decisionModelKey(s)).toBe("");
    expect(keepAliveFor(s, "clef-flash")).toEqual({ keep_alive: "3m" });
    noteHelperModel("clef-flash", "decision");
    expect(decisionModelKey(s)).toBe("clef-flash:latest");
    expect(keepAliveFor(s, "clef-flash:latest")).toEqual({ keep_alive: "30m" });
    // A named model is compared as named, whatever was resolved before.
    expect(keepAliveFor(makeSettings({}, { decision: { provider: "ollama", model: "clef:9b", timeout_ms: 2500, tool_threshold: 0.5 } } as never), "clef-flash")).toEqual({ keep_alive: "3m" });
    resetOllamaTrackingForTests();
    beginOllamaCall("clef-flash", "decision")();
    expect(decisionModelKey(s)).toBe("clef-flash:latest");
  });

  test("the chat decision provider: its named model, else the low tier's explicit one; none for other providers", () => {
    const chat = (model: string) => makeSettings({}, { decision: { provider: "chat", model, timeout_ms: 2500, tool_threshold: 0.5 } } as never);
    expect(keepAliveFor(chat("gemma3:4b"), "gemma3:4b")).toEqual({ keep_alive: "30m" });
    expect(decisionModelKey(chat(""))).toBe("llama3.2:3b");
    expect(keepAliveFor(chat(""), "llama3.2:3b")).toEqual({ keep_alive: "30m" });
    expect(keepAliveFor(chat("clef-flash"), "clef-flash")).toEqual({ keep_alive: "3m" });
    expect(decisionModelKey(makeSettings({}, { decision: { provider: "clef", model: "clef-flash", timeout_ms: 2500, tool_threshold: 0.5 } } as never))).toBe("");
  });

  test("the follow-up keep_alive after an OpenAI-endpoint call: the decision keep-alive for the decision model", async () => {
    const settings = makeSettings({}, { decision: { provider: "chat", model: "llama3.2:3b", timeout_ms: 2500, tool_threshold: 0.5 } } as never);
    const { r, ollama } = residency({ settings, ps: () => [], memory: () => mem(32, 16) });
    await r.touch("llama3.2:3b");
    await r.touch("gemma3:4b");
    await r.touch("qwen3.8:27b");
    expect(ollama.requests.map((q) => [q.url, q.body])).toEqual([
      ["http://ollama.test/api/generate", { model: "llama3.2:3b", keep_alive: "30m" }],
      ["http://ollama.test/api/generate", { model: "gemma3:4b", keep_alive: "3m" }],
    ]);
  });

  test("a model the agent loop ran (an agent's own, the picker's) is a chat model for half an hour", () => {
    const s = makeSettings();
    const now = Date.now();
    noteChatModel("llama3.2:3b", now);
    expect(keepAliveFor(s, "llama3.2:3b")).toEqual({});
    expect(helperModelKeys(s, now).has("llama3.2:3b")).toBe(false);
    expect(chatModelKeys(s, now + 31 * 60_000).has("llama3.2:3b")).toBe(false);
  });

  test("the chat tier's explicit model is a chat model; the labels tier's is a helper", () => {
    const s = makeSettings({}, { models: { low: "llama3.2:3b", medium: "mistral-small:24b", high: "", tasks: { chat: "medium", subagent: "medium", labels: "low" } } } as never);
    expect(chatModelKeys(s).has("mistral-small:24b")).toBe(true);
    expect(helperModelKeys(s).has("llama3.2:3b")).toBe(true);
    expect(callRole(s, "llama3.2:3b")).toBe("labels");
    expect(callRole(s, "mistral-small:24b")).toBe("chat");
  });

  test("the setting: durations as Ollama takes them, seconds as a number, anything else the default", () => {
    expect(helperKeepAlive(makeSettings({ helper_keep_alive: "90s" }))).toBe("90s");
    expect(helperKeepAlive(makeSettings({ helper_keep_alive: "1h30m" }))).toBe("1h30m");
    expect(helperKeepAlive(makeSettings({ helper_keep_alive: "120" }))).toBe(120);
    expect(helperKeepAlive(makeSettings({ helper_keep_alive: "soon" }))).toBe("3m");
    expect(describeKeepAlive("3m")).toBe("3 min");
    expect(describeKeepAlive(120)).toBe("2 min");
    expect(describeKeepAlive("90s")).toBe("90 s");
  });

  describe("every helper call sends it, read from config.toml (its own process)", () => {
    const roots: string[] = [];
    afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

    function run(config: string, env: Record<string, string> = {}): Record<string, unknown> {
      const root = mkdtempSync(join(tmpdir(), "rye-keep-alive-"));
      roots.push(root);
      mkdirSync(join(root, "data"));
      mkdirSync(join(root, "config"));
      writeFileSync(join(root, "config", "config.toml"), config);
      const outFile = join(root, "out.json");
      const proc = Bun.spawnSync(["bun", join(import.meta.dir, "fixtures", "ollama-keep-alive-run.ts")], {
        cwd: join(import.meta.dir, ".."),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: root,
          TMPDIR: process.env.TMPDIR ?? "",
          RYE_DATA_DIR: join(root, "data"),
          RYE_CONFIG_DIR: join(root, "config"),
          RYE_PII_KEYCHAIN: "0",
          RYE_TASKS_NATIVE_NOTIFICATIONS: "0",
          NODE_ENV: "test",
          KEEP_ALIVE_OUT: outFile,
          ...env,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) throw new Error(`the keep-alive run failed (exit ${proc.exitCode}):\n${`${proc.stdout.toString()}\n${proc.stderr.toString()}`.slice(-4000)}`);
      return JSON.parse(readFileSync(outFile, "utf8")) as Record<string, unknown>;
    }

    const CONFIG = (ollamaExtra: string, vision = "gemma3:4b", { decisionModel = "clef-flash", rerankModel = "clef-flash" } = {}) => `
[ollama]
base_url = "http://ollama.test"
model = "qwen3"
embedding_model = "nomic-embed-text"
${ollamaExtra}

[decision]
provider = "ollama"
model = "${decisionModel}"

[rerank]
provider = "ollama"
model = "${rerankModel}"

[attachments]
vision_model = "${vision}"
`;

    test("helpers: the configured value; the decision model (call, warm-up, the reranker on it): 30 min; the chat model: none", () => {
      const result = run(CONFIG(`helper_keep_alive = "2m"`));
      expect(result).toMatchObject({ setting: "2m", decision_setting: "30m", manage_memory: true, decision: "30m", warm_up: "30m", rerank: "30m", embedding: "2m", probe: "2m", vision: "2m", chat_model: null, chat_model_latest: null });
    });

    test("a reranker on another model gets the helper keep-alive", () => {
      expect(run(CONFIG("", "gemma3:4b", { rerankModel: "llama3.2:3b" }))).toMatchObject({ rerank: "3m", decision: "30m", warm_up: "30m" });
    });

    test("a blank decision model is resolved before the reranker's first call, so the reranker on it already sends 30 min", () => {
      expect(run(CONFIG("", "gemma3:4b", { decisionModel: "" }))).toMatchObject({ rerank: "30m", decision: "30m", warm_up: "30m" });
    });

    test("defaults 3 and 30 minutes; config and env override each; anything else is the default; a vision model that is the chat model keeps Ollama's own", () => {
      expect(run(CONFIG(""))).toMatchObject({ setting: "3m", decision_setting: "30m", decision: "30m", vision: "3m" });
      expect(run(CONFIG(`decision_keep_alive = "45m"`))).toMatchObject({ decision_setting: "45m", decision: "45m", warm_up: "45m", rerank: "45m", embedding: "3m" });
      expect(run(CONFIG(""), { RYE_OLLAMA_HELPER_KEEP_ALIVE: "90s", RYE_OLLAMA_MANAGE_MEMORY: "false" })).toMatchObject({ setting: "90s", manage_memory: false, embedding: "90s", decision: "30m" });
      expect(run(CONFIG(`decision_keep_alive = "45m"`), { RYE_OLLAMA_DECISION_KEEP_ALIVE: "1h" })).toMatchObject({ decision_setting: "1h", decision: "1h", rerank: "1h", embedding: "3m" });
      expect(run(CONFIG(`helper_keep_alive = "whenever"`, "gemma3:4b", { rerankModel: "llama3.2:3b" }))).toMatchObject({ setting: "3m", rerank: "3m" });
      expect(run(CONFIG(`decision_keep_alive = "whenever"`))).toMatchObject({ decision_setting: "30m", decision: "30m", rerank: "30m" });
      expect(run(CONFIG("", "qwen3"))).toMatchObject({ vision: null, decision: "30m" });
    });
  });
});

describe("system memory", () => {
  const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               80543.
Pages active:                            809467.
Pages inactive:                          591191.
Pages speculative:                       228067.
Pages throttled:                              0.
Pages wired down:                       1063035.
Pages purgeable:                          80440.
"Translation faults":                1223137575.
File-backed pages:                       645771.
Anonymous pages:                         982954.
Pages stored in compressor:             1760705.
Pages occupied by compressor:            314351.
`;

  test("vm_stat: total less app memory, wired and compressed, as Activity Monitor counts it", () => {
    const total = 48 * GiB;
    const used = (982954 - 80440 + 1063035 + 314351) * 16384;
    expect(parseVmStat(VM_STAT, total)).toBe(total - used);
    // An older vm_stat without anonymous pages: free, inactive, speculative and purgeable.
    const old = VM_STAT.split("\n").filter((l) => !/Anonymous|wired/.test(l)).join("\n");
    expect(parseVmStat(old, total)).toBe((80543 + 591191 + 228067 + 80440) * 16384);
    expect(parseVmStat("nonsense", total)).toBeNull();
    expect(parseMacPressureLevel("4\n")).toBe("critical");
    expect(parseMacPressureLevel("2")).toBe("tight");
    expect(parseMacPressureLevel("")).toBeUndefined();
  });

  test("/proc/meminfo: MemAvailable, in bytes", () => {
    expect(parseMeminfo("MemTotal:       32768000 kB\nMemFree:  100 kB\nMemAvailable:    8192000 kB\n")).toEqual({ total: 32768000 * 1024, available: 8192000 * 1024 });
    expect(parseMeminfo("MemTotal: 1 kB\n")).toBeNull();
  });

  test("pressure: share of the total, capped for large machines, or worse when the system says so", () => {
    expect(pressureLevel(mem(32, 10))).toBe("normal");
    expect(pressureLevel(mem(32, 4))).toBe("tight");
    expect(pressureLevel(mem(32, 2))).toBe("critical");
    // 128 GB with 10 GB free isn't tight (the 6 GiB cap), however small a share it is.
    expect(pressureLevel(mem(128, 10))).toBe("normal");
    expect(pressureLevel(mem(32, 10, "critical"))).toBe("critical");
    expect(pressureLevel(mem(32, 2, "normal"))).toBe("critical");
    expect(pressureLevel(null)).toBe("unknown");
  });
});

describe("what to unload", () => {
  const helpers = new Set(["clef-flash:latest", "nomic-embed-text:latest", "gemma3:4b"]);
  const base = {
    isHelper: (k: string) => helpers.has(k),
    isProtected: () => false,
    level: "normal" as const,
  };
  const all = [loaded("clef-flash:latest", 2.1), loaded("nomic-embed-text:latest", 0.3), loaded("gemma3:4b", 3.3), loaded("someone-elses:7b", 4.7)];

  test("an incoming chat model that won't fit: the largest idle helpers until it does; models Rye doesn't use never", () => {
    // 17 GB × 1.2 + 3.2 GB reserve = 23.6 GB needed, 21 GB available: 2.6 GB short.
    const plan = planUnloads({ ...base, loaded: all, memory: mem(32, 21), target: { key: "qwen3.8:27b", incomingBytes: 17 * GB } });
    expect(plan.why).toBe("room");
    expect(plan.unload.map((m) => m.name)).toEqual(["gemma3:4b"]);
    // Far short: every helper (it still helps), never the stranger's model.
    const far = planUnloads({ ...base, loaded: all, memory: mem(32, 8), target: { key: "qwen3.8:27b", incomingBytes: 17 * GB } });
    expect(far.unload.map((m) => m.name)).toEqual(["gemma3:4b", "clef-flash:latest", "nomic-embed-text:latest"]);
  });

  test("protected models stay: in flight, a chat model, the target itself", () => {
    const busy = new Set(["gemma3:4b", "clef-flash:latest"]);
    const plan = planUnloads({ ...base, isProtected: (k) => busy.has(k), loaded: all, memory: mem(32, 8), target: { key: "qwen3.8:27b", incomingBytes: 17 * GB } });
    expect(plan.unload.map((m) => m.name)).toEqual(["nomic-embed-text:latest"]);
    const self = planUnloads({ ...base, loaded: all, memory: mem(32, 2), level: "critical", target: { key: "gemma3:4b", incomingBytes: 0 } });
    expect(self.unload.map((m) => m.name)).not.toContain("gemma3:4b");
  });

  test("running with memory tight: every idle helper; with room to spare, or memory unknown: none", () => {
    const tight = planUnloads({ ...base, loaded: all, memory: mem(32, 4), level: "tight", target: { key: "qwen3.8:27b", incomingBytes: 0 } });
    expect(tight.why).toBe("pressure");
    expect(tight.unload).toHaveLength(3);
    expect(planUnloads({ ...base, loaded: all, memory: mem(32, 20), target: { key: "qwen3.8:27b", incomingBytes: 0 } }).unload).toEqual([]);
    expect(planUnloads({ ...base, loaded: all, memory: mem(64, 40), target: { key: "qwen3.8:27b", incomingBytes: 17 * GB } }).unload).toEqual([]);
    expect(planUnloads({ ...base, loaded: all, memory: null, level: "critical", target: { key: "x", incomingBytes: 17 * GB } }).unload).toEqual([]);
  });
});

describe("the residency manager", () => {
  const ps = [loaded("clef-flash:latest", 2.1), loaded("nomic-embed-text:latest", 0.3)];

  test("unloads idle helpers before a chat model that won't fit, with keep_alive 0 and one line each", async () => {
    const { r, ollama, lines } = residency({ ps: () => ps, tags: { "qwen3.8:27b": 17 * GB }, memory: () => mem(32, 21) });
    const done = await r.beforeChatCall("qwen3.8:27b");
    // 17 × 1.2 + 3.2 − 21 = 2.6 GB short: both go (2.4 GB), largest first.
    expect(ollama.unloads()).toEqual(["clef-flash:latest", "nomic-embed-text:latest"]);
    expect(done.map((d) => d.model)).toEqual(["clef-flash:latest", "nomic-embed-text:latest"]);
    expect(lines[0]).toBe("[ollama] unloaded clef-flash:latest (2.1 GB) to make room for qwen3.8:27b");
    expect((await r.status()).last_unload).toMatchObject({ model: "nomic-embed-text:latest", reason: "to make room for qwen3.8:27b" });
  });

  test("nothing when the chat model is loaded and memory is fine", async () => {
    const { r, ollama } = residency({ ps: () => [loaded("qwen3.8:27b", 19), ...ps], memory: () => mem(32, 10) });
    expect(await r.beforeChatCall("qwen3.8:27b")).toEqual([]);
    expect(ollama.unloads()).toEqual([]);
  });

  test("never one in flight, never the chat model", async () => {
    // The embedding model is also the chat model here (odd, but it must be safe), and Clef is answering.
    const settings = makeSettings({ model: "nomic-embed-text" });
    const { r, ollama } = residency({ settings, ps: () => ps, memory: () => mem(32, 2) });
    const end = beginOllamaCall("clef-flash", "decision");
    expect(isInFlight("clef-flash:latest")).toBe(true);
    await r.beforeChatCall("qwen3.8:27b");
    expect(ollama.unloads()).toEqual([]);
    end();
    expect(isInFlight("clef-flash:latest")).toBe(false);
  });

  test("rate limited: one pass per 10 s, and a model that came back isn't unloaded again for 2 minutes", async () => {
    const { r, ollama, advance } = residency({ ps: () => ps, memory: () => mem(32, 3) });
    await r.beforeChatCall("qwen3.8:27b");
    expect(ollama.unloads()).toHaveLength(2);
    // Something loaded them again (they are still listed): within the gap, no pass at all.
    advance(UNLOAD_PASS_GAP_MS - 1);
    await r.beforeChatCall("qwen3.8:27b");
    expect(ollama.unloads()).toHaveLength(2);
    // Past the gap but inside the cooldown: still left alone.
    advance(2);
    await r.beforeChatCall("qwen3.8:27b");
    expect(ollama.unloads()).toHaveLength(2);
    advance(UNLOAD_COOLDOWN_MS);
    await r.beforeChatCall("qwen3.8:27b");
    expect(ollama.unloads()).toHaveLength(4);
  });

  test("the decision model and the reranker aren't loaded while memory is tight; one already loaded is used", async () => {
    let level = mem(32, 4);
    const { r, advance } = residency({ ps: () => [loaded("nomic-embed-text:latest", 0.3)], memory: () => level });
    expect(await r.helperSkipReason("clef-flash", "decision")).toBe("memory is tight, so the decision model (clef-flash) wasn't loaded");
    expect(await r.helperSkipReason("nomic-embed-text", "embedding")).toBeNull();
    level = mem(32, 1);
    advance(3_000);
    expect(await r.helperSkipReason("clef-flash", "rerank")).toBe("memory is critically low, so the reranker (clef-flash) wasn't loaded");
    level = mem(32, 12);
    advance(3_000);
    expect(await r.helperSkipReason("clef-flash", "decision")).toBeNull();
  });

  test("the warm-up waits while memory is tight and runs once it eases", async () => {
    let level = mem(32, 3);
    const warm = mock((_s: Settings) => {});
    const { r, timers, lines, advance } = residency({ ps: () => [], memory: () => level, warm });
    expect(await r.mayWarm(makeSettings())).toBe(false);
    expect(timers).toHaveLength(1);
    expect(lines).toEqual(["[ollama] memory pressure is tight: the decision model will be loaded when it eases"]);
    expect((await r.status()).warm_waiting).toBe(true);
    expect(await r.checkRewarm()).toBe(false);
    expect(warm).not.toHaveBeenCalled();
    level = mem(32, 12);
    advance(30_000);
    expect(await r.checkRewarm()).toBe(true);
    expect(warm).toHaveBeenCalledTimes(1);
    expect(timers[0].stopped).toBe(true);
    expect(await r.checkRewarm()).toBe(false);
  });

  test("warmOllamaDecisionModel asks nothing of Ollama while memory is tight", async () => {
    const { r, ollama } = residency({ ps: () => [], memory: () => mem(32, 3) });
    setOllamaResidencyForTests(r);
    const realFetch = globalThis.fetch;
    const decisionRequests: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      decisionRequests.push(String(url));
      return Response.json({ answers: {} });
    }) as unknown as typeof fetch;
    try {
      warmOllamaDecisionModel(makeSettings());
      expect(ollamaDecisionWarming()).toBe(true);
      for (let i = 0; i < 20 && ollamaDecisionWarming(); i++) await new Promise((res) => setTimeout(res, 5));
      expect(ollamaDecisionWarming()).toBe(false);
      expect(decisionRequests).toEqual([]);
      expect(ollama.requests.map((q) => q.url)).toEqual(["http://ollama.test/api/ps"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("off switch: nothing is read, nothing unloaded, nothing skipped or held; the keep-alive still applies", async () => {
    const settings = makeSettings({ manage_memory: false });
    const { r, ollama, readMemory } = residency({ settings, ps: () => ps, memory: () => mem(32, 1) });
    expect(await r.beforeChatCall("qwen3.8:27b")).toEqual([]);
    expect(await r.helperSkipReason("clef-flash", "decision")).toBeNull();
    expect(await r.mayWarm(settings)).toBe(true);
    expect(await r.status()).toMatchObject({ manage_memory: false, pressure: "unknown", helper_keep_alive: "3 min", decision_keep_alive: "30 min" });
    expect(ollama.requests).toEqual([]);
    expect(readMemory).not.toHaveBeenCalled();
    expect(keepAliveFor(settings, "clef-flash")).toEqual({ keep_alive: "30m" });
    expect(keepAliveFor(settings, "nomic-embed-text")).toEqual({ keep_alive: "3m" });
  });
});

describe("the tool-group picker under memory pressure", () => {
  test("skipped, not failed: the keywords stand in, the reason is given, and it is asked again as soon as memory allows", async () => {
    let skip: string | null = "memory is tight, so the decision model (clef-flash) wasn't loaded";
    const decide = mock(async () => ({}));
    const warm = mock(() => {});
    const select = createDecisionToolGroupSelector({
      settings: () => makeSettings(),
      decide: decide as never,
      recordUsage: () => {},
      keyword: async (input) => (/jira/.test(input.userMessage) ? ["jira"] : []),
      ollama: { warming: () => false, readyAt: () => 0, warm, skip: async () => skip },
    });
    const input = (userMessage: string, onFallback?: (r: string) => void) => ({
      userMessage,
      history: [],
      availableGroups: [{ id: "jira", description: "Jira" }, { id: "sql", description: "SQL" }] as never,
      previouslyEnabled: [],
      onFallback,
    });
    const reasons: string[] = [];
    expect(await select(input("check the jira ticket", (r) => reasons.push(r)))).toEqual(["jira"]);
    expect(decide).not.toHaveBeenCalled();
    expect(warm).not.toHaveBeenCalled();
    expect(reasons).toEqual([skip]);
    skip = null;
    await select(input("check the jira ticket"));
    expect(decide).toHaveBeenCalledTimes(1);
  });
});

describe("model calls through `models` (ollama/models.ts)", () => {
  type Call = { method: string; model: Model<Api>; options: Record<string, unknown> | undefined };
  function fakeModels() {
    const calls: Call[] = [];
    let release: () => void = () => {};
    const inner = {
      complete: (model: Model<Api>, _c: Context, options?: Record<string, unknown>) => {
        calls.push({ method: "complete", model, options });
        return new Promise((resolve) => (release = () => resolve({ role: "assistant", content: [] })));
      },
      stream: (model: Model<Api>, _c: Context, options?: Record<string, unknown>) => {
        calls.push({ method: "stream", model, options });
        return { result: () => Promise.resolve({ role: "assistant", content: [] }) };
      },
      other: () => "kept",
    };
    return { inner: inner as unknown as MutableModels, calls, release: () => release() };
  }
  const ctx = { messages: [] } as unknown as Context;
  const model = (id: string, provider = "ollama") => ({ id, provider }) as unknown as Model<Api>;
  const tick = () => new Promise((res) => setTimeout(res, 0));

  test("without the server's manager a call goes through as given", async () => {
    const { inner, calls } = fakeModels();
    const wrapped = withOllamaResidency(inner, () => makeSettings());
    const options = { apiKey: "ollama" };
    wrapped.stream(model("qwen3.8:27b"), ctx, options as never);
    wrapped.stream(model("gpt-5", "github-copilot"), ctx, options as never);
    expect(calls.map((c) => c.options)).toEqual([options, options]);
    expect(calls[0].options).toBe(options);
    expect((wrapped as unknown as { other: () => string }).other()).toBe("kept");
  });

  test("a chat model's call: counted in flight, and the manager gets its turn just before it is sent", async () => {
    const { r, ollama } = residency({ ps: () => [loaded("clef-flash:latest", 2.1)], tags: { "qwen3.8:27b": 17 * GB }, memory: () => mem(32, 8) });
    setOllamaResidencyForTests(r);
    const { inner, calls, release } = fakeModels();
    const wrapped = withOllamaResidency(inner, () => makeSettings());
    const prior = mock((payload: unknown) => ({ ...(payload as object), touched: true }));
    const pending = wrapped.complete(model("qwen3.8:27b"), ctx, { apiKey: "ollama", onPayload: prior } as never);
    expect(isInFlight("qwen3.8:27b")).toBe(true);
    const onPayload = calls[0].options?.onPayload as (p: unknown, m: unknown) => Promise<unknown>;
    expect(await onPayload({ model: "qwen3.8:27b" }, calls[0].model)).toEqual({ model: "qwen3.8:27b", touched: true });
    expect(ollama.unloads()).toEqual(["clef-flash:latest"]);
    release();
    await pending;
    await tick();
    expect(isInFlight("qwen3.8:27b")).toBe(false);
    // A chat model's keep-alive is never touched.
    expect(ollama.requests.filter((q) => q.url.endsWith("/api/generate") && q.body.keep_alive !== 0)).toEqual([]);
  });

  test("a helper's call (titles and labels): its keep-alive is set once it ends, since Ollama's OpenAI endpoint takes none", async () => {
    const { r, ollama } = residency({ ps: () => [], memory: () => mem(32, 12) });
    setOllamaResidencyForTests(r);
    const { inner, calls, release } = fakeModels();
    const wrapped = withOllamaResidency(inner, () => makeSettings());
    const pending = wrapped.complete(model("llama3.2:3b"), ctx, { apiKey: "ollama" } as never);
    expect(calls[0].options?.onPayload).toBeUndefined();
    expect(isInFlight("llama3.2:3b")).toBe(true);
    release();
    await pending;
    await tick();
    expect(ollama.requests).toEqual([{ url: "http://ollama.test/api/generate", body: { model: "llama3.2:3b", keep_alive: "3m" } }]);
    expect(helperModelKeys(makeSettings()).has(modelKey("llama3.2:3b"))).toBe(true);
  });
});
