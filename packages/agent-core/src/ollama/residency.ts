/**
 * Which Ollama models Rye keeps in memory, and for how long (AGENTS.md, "Ollama helper models").
 *
 * On one machine Ollama may hold the user's big chat model and several small helpers at once: the decision model
 * (often also the reranker), the embedding model, a vision model, the titles-and-labels model. Ollama keeps each for
 * its `keep_alive` after the last request (5 minutes by default), and a helper idling there can push a machine short
 * on memory into swap while the chat model works.
 *
 * Two parts:
 *
 * - **Keep-alive (always).** Every helper call sends `[ollama] helper_keep_alive` (3 minutes by default) unless its
 *   model is also a chat model, which is never given one (Ollama's own default stands), or the decision model, which
 *   gets `[ollama] decision_keep_alive` (30 minutes) from every helper that calls it. Helper calls Rye makes to
 *   Ollama's native API carry it in the body (`keepAliveFor`); titles, labels and the other `models.*` calls go through
 *   Ollama's OpenAI endpoint, which has no keep_alive, so `withOllamaResidency` sets it with an empty
 *   `/api/generate` once the call ends (`OllamaResidency.touch`, server only).
 * - **Memory pressure (`[ollama] manage_memory`, on by default; server only).** Before a chat-model call on Ollama,
 *   `beforeChatCall` reads what is loaded (`/api/ps`) and the system's free memory (`readSystemMemory`), and unloads
 *   idle helpers (`/api/generate {model, keep_alive: 0}`) when the incoming model wouldn't fit or memory is tight
 *   (`planUnloads`). While memory is tight the decision model and an Ollama reranker are not loaded when they aren't
 *   already (`helperSkipReason`; the keyword picks and unranked search stand in), and the decision model's warm-up
 *   waits until it eases (`mayWarm`, `checkRewarm`).
 *
 * Never unloaded: a chat model (the default, the runtime pick, the chat and subagent tiers' explicit models, any model
 * the agent loop ran in the last 30 minutes), a model with a request in flight, a model this process unloaded in the
 * last 2 minutes (something reloaded it: don't fight it), and any model Rye doesn't use as a helper.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { freemem, platform, totalmem } from "node:os";
import { getRuntimeModel, getSettings, type Settings } from "../config.js";
import { isClefModel } from "../decision/clef.js";

export type HelperRole = "decision" | "rerank" | "embedding" | "vision" | "labels" | "task";
export type CallRole = "chat" | HelperRole;
export type PressureLevel = "normal" | "tight" | "critical";

export const DEFAULT_HELPER_KEEP_ALIVE = "3m";
/**
 * The decision model's keep-alive (`[ollama] decision_keep_alive`). Longer than the other helpers' (the user,
 * 2026-12-12): at 3 minutes Clef was cold after any pause and messages fell back to keywords (about a quarter more
 * tokens), and memory pressure already unloads it when memory is really tight.
 */
export const DEFAULT_DECISION_KEEP_ALIVE = "30m";
/** A model the agent loop ran counts as a chat model for this long after. */
export const CHAT_REMEMBER_MS = 30 * 60_000;
/** A call still marked in flight after this long is taken to have been lost (a stream that never ended). */
const IN_FLIGHT_STALE_MS = 15 * 60_000;
/** `/api/ps` and the memory reading are reused for this long. */
const SNAPSHOT_MS = 2_000;
/** Model sizes from `/api/tags` are reused for this long. */
const SIZES_MS = 60_000;
/** A model this process unloaded isn't unloaded again for this long. */
export const UNLOAD_COOLDOWN_MS = 2 * 60_000;
/** At most one unloading pass in this long. */
export const UNLOAD_PASS_GAP_MS = 10_000;
/** The pre-call check never holds a chat call up for longer than this. */
const PREPARE_TIMEOUT_MS = 1_500;
/** While a warm-up waits for memory, memory is read again this often. */
const REWARM_CHECK_MS = 30_000;
/** A model takes more memory loaded than on disk (its context's KV cache, buffers). */
const LOAD_OVERHEAD = 1.2;
const GiB = 1024 ** 3;

/** "llama3.1" and "llama3.1:latest" are the same model. */
export function modelKey(name: string): string {
  const n = name.trim().toLowerCase();
  return !n || n.includes(":") ? n : `${n}:latest`;
}

// ---------------------------------------------------------------------------
// Bookkeeping: which models are chat models, which are helpers, and which have a request in flight. Pure state, no I/O.
// ---------------------------------------------------------------------------

const calls = new Map<string, Map<number, { role: CallRole; at: number }>>();
let callSeq = 0;
const chatSeen = new Map<string, number>();
const helpersSeen = new Map<string, HelperRole>();
/**
 * The decision model a blank `[decision] model` last resolved to (decision/ollama.ts, `resolveOllamaDecisionModel`),
 * or the last model asked as the decision model. Read only while the setting is blank: a named model is compared as named.
 */
let decisionResolved = "";

/** The agent loop is about to run on this model: it is a chat model for the next 30 minutes. */
export function noteChatModel(id: string, at = Date.now()): void {
  const key = modelKey(id);
  if (key) chatSeen.set(key, at);
}

/** `id` is a helper Rye uses (e.g. the decision model resolved from a blank setting), so an idle copy may be unloaded. */
export function noteHelperModel(id: string, role: HelperRole): void {
  const key = modelKey(id);
  if (!key) return;
  helpersSeen.set(key, role);
  if (role === "decision") decisionResolved = key;
}

/** A request to Ollama for `id` is starting; call the result when it has ended. */
export function beginOllamaCall(id: string, role: CallRole, at = Date.now()): () => void {
  const key = modelKey(id);
  if (!key) return () => {};
  if (role === "chat") chatSeen.set(key, at);
  else helpersSeen.set(key, role);
  if (role === "decision") decisionResolved = key;
  const seq = ++callSeq;
  let open = calls.get(key);
  if (!open) calls.set(key, (open = new Map()));
  open.set(seq, { role, at });
  return () => {
    const now = calls.get(key);
    now?.delete(seq);
    if (now?.size === 0) calls.delete(key);
  };
}

/** `work`, counted as a request in flight to `id` while it runs. */
export async function trackOllamaCall<T>(id: string, role: CallRole, work: () => Promise<T>): Promise<T> {
  const end = beginOllamaCall(id, role);
  try {
    return await work();
  } finally {
    end();
  }
}

/** Whether a request to this model is in flight. */
export function isInFlight(key: string, now = Date.now()): boolean {
  for (const call of calls.get(key)?.values() ?? []) if (now - call.at < IN_FLIGHT_STALE_MS) return true;
  return false;
}

/** Tests only. */
export function resetOllamaTrackingForTests(): void {
  calls.clear();
  chatSeen.clear();
  helpersSeen.clear();
  decisionResolved = "";
}

/** Explicit model of a tier ("" when the tier is on Auto, which on Ollama is `ollama.model`). */
const tierModel = (settings: Settings, task: "chat" | "subagent") => {
  const tier = settings.models?.tasks?.[task];
  return tier ? (settings.models?.[tier] ?? "").trim() : "";
};

/** The models the user chats with: never given a short keep-alive, never unloaded. */
export function chatModelKeys(settings: Settings, now = Date.now()): Set<string> {
  const keys = new Set<string>();
  const add = (id: string | null | undefined) => {
    const key = id ? modelKey(id) : "";
    if (key) keys.add(key);
  };
  add(settings.ollama?.model);
  add(getRuntimeModel());
  add(tierModel(settings, "chat"));
  add(tierModel(settings, "subagent"));
  for (const [key, at] of chatSeen) if (now - at < CHAT_REMEMBER_MS) keys.add(key);
  for (const [key, open] of calls) for (const call of open.values()) if (call.role === "chat" && now - call.at < IN_FLIGHT_STALE_MS) keys.add(key);
  return keys;
}

export const isChatModel = (settings: Settings, id: string, now = Date.now()) => chatModelKeys(settings, now).has(modelKey(id));

/** The models Rye uses as helpers: those it has called as one, and those the settings name. Chat models are taken out. */
export function helperModelKeys(settings: Settings, now = Date.now()): Set<string> {
  const keys = new Set(helpersSeen.keys());
  const add = (id: string | null | undefined) => {
    const key = id ? modelKey(id) : "";
    if (key && key !== "off:latest") keys.add(key);
  };
  add(settings.ollama?.embedding_model);
  if (settings.decision?.provider === "ollama") add(settings.decision.model);
  if (settings.rerank?.provider === "ollama") add(settings.rerank.model);
  add(settings.attachments?.vision_model);
  const labelsTier = settings.models?.tasks?.labels;
  if (labelsTier) add(settings.models?.[labelsTier]);
  for (const key of chatModelKeys(settings, now)) keys.delete(key);
  return keys;
}

/** A keep-alive setting as Ollama takes it: a duration string, or a number of seconds; anything else is `fallback`. */
function parseKeepAlive(value: unknown, fallback: string): string | number {
  const raw = String(value ?? "").trim();
  if (/^\d+$/.test(raw)) return Number(raw);
  return /^(\d+(\.\d+)?(ms|s|m|h))+$/.test(raw) ? raw : fallback;
}

/** `[ollama] helper_keep_alive` as Ollama takes it: a duration string, or a number of seconds. */
export function helperKeepAlive(settings: Settings): string | number {
  return parseKeepAlive(settings.ollama?.helper_keep_alive, DEFAULT_HELPER_KEEP_ALIVE);
}

/** `[ollama] decision_keep_alive` as Ollama takes it (30 minutes by default). */
export function decisionKeepAlive(settings: Settings): string | number {
  return parseKeepAlive(settings.ollama?.decision_keep_alive, DEFAULT_DECISION_KEEP_ALIVE);
}

/**
 * The decision model, as far as it is known without asking Ollama: the `ollama` provider's named model, else what a
 * blank setting last resolved to (`noteHelperModel(id, "decision")`, which the resolver, the skip check and every
 * decision call do); the `chat` provider's named model, else the low tier's explicit model (on Auto the low tier is
 * the chat model, never given a keep-alive). "" when there is none or it isn't known yet.
 */
export function decisionModelKey(settings: Settings): string {
  const decision = settings.decision;
  if (!decision) return "";
  const named = (decision.model ?? "").trim();
  if (decision.provider === "ollama") return named ? modelKey(named) : decisionResolved;
  if (decision.provider === "chat") {
    // A Clef id left over from switching providers means the low tier (decision/chat.ts).
    const model = named && !isClefModel(named) ? named : (settings.models?.low ?? "").trim();
    return model ? modelKey(model) : "";
  }
  return "";
}

export const isDecisionModel = (settings: Settings, id: string) => {
  const key = decisionModelKey(settings);
  return key !== "" && key === modelKey(id);
};

/**
 * The keep_alive field for a helper request to `id`: nothing when `id` is a chat model; the decision keep-alive when it
 * is the decision model, whichever helper is asking (Ollama resets a model's timer to the keep_alive of its latest
 * request, so the reranker on Clef sending 3 minutes would cut the decision model's 30 back to 3); else the helper one.
 */
export function keepAliveFor(settings: Settings, id: string): { keep_alive?: string | number } {
  if (isChatModel(settings, id)) return {};
  return { keep_alive: isDecisionModel(settings, id) ? decisionKeepAlive(settings) : helperKeepAlive(settings) };
}

/** The Settings line's decision keep-alive: only when the decision model runs in Ollama. */
const decisionKeepAliveShown = (settings: Settings): string | null =>
  settings.decision?.provider === "ollama" ? describeKeepAlive(decisionKeepAlive(settings)) : null;

/** "3m" → "3 min", for the Settings line. */
export function describeKeepAlive(value: string | number): string {
  if (typeof value === "number") return value % 60 === 0 && value > 0 ? `${value / 60} min` : `${value} s`;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value);
  if (!m) return value;
  return `${m[1]} ${{ ms: "ms", s: "s", m: "min", h: "h" }[m[2] as "ms" | "s" | "m" | "h"]}`;
}

// ---------------------------------------------------------------------------
// System memory
// ---------------------------------------------------------------------------

export interface MemorySnapshot {
  total: number;
  available: number;
  /** What the operating system itself says (macOS's memory pressure level), when it says. */
  osLevel?: PressureLevel;
}

/**
 * Available bytes from macOS's `vm_stat`, the way Activity Monitor counts "Memory Used": app memory (anonymous pages
 * less purgeable ones) + wired (which holds a loaded Ollama model's GPU buffers) + compressed. The file cache counts
 * as available, since the system gives it up first. Null when the text isn't vm_stat's.
 */
export function parseVmStat(text: string, total: number): number | null {
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  if (!page || !(total > 0)) return null;
  const pages: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const m = /^"?([^":]+)"?:\s+(\d+)\.?\s*$/.exec(line.trim());
    if (m) pages[m[1].trim().toLowerCase()] = Number(m[2]);
  }
  const anon = pages["anonymous pages"];
  const wired = pages["pages wired down"];
  if (anon !== undefined && wired !== undefined) {
    const used = (anon - (pages["pages purgeable"] ?? 0) + wired + (pages["pages occupied by compressor"] ?? 0)) * page;
    return Math.max(0, Math.min(total, total - used));
  }
  const free = pages["pages free"];
  if (free === undefined) return null;
  return Math.min(total, (free + (pages["pages inactive"] ?? 0) + (pages["pages speculative"] ?? 0) + (pages["pages purgeable"] ?? 0)) * page);
}

/** macOS's `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. */
export function parseMacPressureLevel(text: string): PressureLevel | undefined {
  const n = Number(text.trim());
  return n === 4 ? "critical" : n === 2 ? "tight" : n === 1 ? "normal" : undefined;
}

/** `/proc/meminfo`'s MemTotal and MemAvailable, in bytes. */
export function parseMeminfo(text: string): MemorySnapshot | null {
  const kb = (name: string) => {
    const m = new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, "m").exec(text);
    return m ? Number(m[1]) * 1024 : null;
  };
  const total = kb("MemTotal");
  const available = kb("MemAvailable");
  return total && available !== null ? { total, available } : null;
}

const run = (cmd: string, args: string[]) =>
  new Promise<string>((resolve, reject) =>
    execFile(cmd, args, { timeout: 1500, maxBuffer: 64 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout)))),
  );

/**
 * This machine's memory. macOS: `vm_stat` (with `hw.memsize` and the kernel's pressure level); it has unified
 * memory, so a model's GPU buffers are system memory and count here. `os.freemem()` would say almost nothing is
 * free (it counts only free pages, not the file cache). Linux: `/proc/meminfo`'s MemAvailable (system memory only: a
 * discrete GPU's memory is Ollama's own business, and Ollama already evicts to fit it). Elsewhere `os`. Null when it
 * can't be read.
 */
export async function readSystemMemory(): Promise<MemorySnapshot | null> {
  try {
    if (platform() === "darwin") {
      const [vm, size, level] = await Promise.all([
        run("vm_stat", []),
        run("sysctl", ["-n", "hw.memsize"]).catch(() => ""),
        run("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]).catch(() => ""),
      ]);
      const total = Number(size.trim()) || totalmem();
      const available = parseVmStat(vm, total);
      return available === null ? null : { total, available, osLevel: parseMacPressureLevel(level) };
    }
    if (platform() === "linux") return parseMeminfo(await readFile("/proc/meminfo", "utf8"));
    return { total: totalmem(), available: freemem() };
  } catch {
    return null;
  }
}

const RANK: Record<PressureLevel, number> = { normal: 0, tight: 1, critical: 2 };

/**
 * How tight memory is: tight under 15% of the total available (at most 6 GiB, so a large machine with plenty left
 * isn't "tight"), critical under 7% (at most 2.5 GiB), or worse if the operating system says so.
 */
export function pressureLevel(memory: MemorySnapshot | null): PressureLevel | "unknown" {
  if (!memory || !(memory.total > 0)) return "unknown";
  const critical = Math.min(memory.total * 0.07, 2.5 * GiB);
  const tight = Math.min(memory.total * 0.15, 6 * GiB);
  const own: PressureLevel = memory.available < critical ? "critical" : memory.available < tight ? "tight" : "normal";
  return memory.osLevel && RANK[memory.osLevel] > RANK[own] ? memory.osLevel : own;
}

/** Memory kept free on top of an incoming model: 10% of the total, at most 4 GiB. */
export const reserveBytes = (total: number) => Math.min(total * 0.1, 4 * GiB);

export const isTight = (level: PressureLevel | "unknown") => level === "tight" || level === "critical";

// ---------------------------------------------------------------------------
// What to unload
// ---------------------------------------------------------------------------

export interface LoadedModel {
  name: string;
  /** Bytes in memory. */
  size: number;
  sizeVram: number;
  expiresAt: string | null;
}

export interface UnloadPlan {
  unload: LoadedModel[];
  /** "room": the incoming model needs it; "pressure": memory is tight with nothing incoming. */
  why: "room" | "pressure" | null;
  /** Bytes the incoming model was short of. */
  need: number;
}

/**
 * Which idle helpers to unload. Only a helper that is loaded, isn't the target and isn't protected (a chat model, a
 * request in flight, unloaded a moment ago) is a candidate. When the incoming model (its size on disk, plus a fifth)
 * and the reserve don't fit in what is available, the largest candidates go until they do (or all of them, which
 * still helps). Otherwise, when memory is tight or critical, every candidate goes. Nothing when memory can't be read.
 */
export function planUnloads(input: {
  loaded: LoadedModel[];
  memory: MemorySnapshot | null;
  level: PressureLevel | "unknown";
  /** The chat model about to run: `incomingBytes` is 0 when it is already loaded. */
  target?: { key: string; incomingBytes: number };
  isHelper: (key: string) => boolean;
  isProtected: (key: string) => boolean;
}): UnloadPlan {
  const none: UnloadPlan = { unload: [], why: null, need: 0 };
  if (!input.memory) return none;
  const candidates = input.loaded
    .filter((m) => {
      const key = modelKey(m.name);
      return key !== input.target?.key && input.isHelper(key) && !input.isProtected(key);
    })
    .sort((a, b) => b.size - a.size);
  if (candidates.length === 0) return none;
  const incoming = input.target?.incomingBytes ?? 0;
  const need = incoming > 0 ? Math.ceil(incoming * LOAD_OVERHEAD + reserveBytes(input.memory.total) - input.memory.available) : 0;
  if (need > 0) {
    const unload: LoadedModel[] = [];
    let freed = 0;
    for (const m of candidates) {
      if (freed >= need) break;
      unload.push(m);
      freed += m.size;
    }
    return { unload, why: "room", need };
  }
  if (isTight(input.level)) return { unload: candidates, why: "pressure", need: 0 };
  return none;
}

/** "2.1 GB" */
export function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

const ROLE_NAMES: Record<HelperRole, string> = {
  decision: "decision model",
  rerank: "reranker",
  embedding: "embedding model",
  vision: "vision model",
  labels: "titles and labels model",
  task: "helper model",
};

// ---------------------------------------------------------------------------
// The server's residency manager
// ---------------------------------------------------------------------------

export interface ResidencyDeps {
  fetch?: typeof fetch;
  readMemory?: () => Promise<MemorySnapshot | null>;
  now?: () => number;
  settings?: () => Settings;
  log?: (line: string) => void;
  /** The decision model's warm-up (decision/ollama.ts), run again once memory eases. */
  warm?: (settings: Settings) => void;
  /** Runs `fn` every `ms` until stopped; tests pass their own. */
  every?: (fn: () => void, ms: number) => { stop: () => void };
}

export interface Snapshot {
  at: number;
  /** What Ollama has loaded; null when it couldn't be asked. */
  loaded: LoadedModel[] | null;
  memory: MemorySnapshot | null;
  level: PressureLevel | "unknown";
}

export interface UnloadRecord {
  model: string;
  bytes: number;
  reason: string;
  at: number;
}

/** What Settings → Models shows (`GET /models/settings`'s `ollama_memory`). */
export interface ResidencyStatus {
  helper_keep_alive: string;
  /** "30 min": how long the decision model stays loaded; null when the decision model isn't Ollama's. */
  decision_keep_alive: string | null;
  manage_memory: boolean;
  /** Whether this process manages it (only the server does). */
  active: boolean;
  pressure: PressureLevel | "unknown";
  available_bytes: number | null;
  total_bytes: number | null;
  /** The decision model's warm-up is waiting for memory to ease. */
  warm_waiting: boolean;
  last_unload: UnloadRecord | null;
}

const defaultEvery = (fn: () => void, ms: number) => {
  const timer = setInterval(fn, ms);
  (timer as { unref?: () => void }).unref?.();
  return { stop: () => clearInterval(timer) };
};

export class OllamaResidency {
  private readonly fetchFn: typeof fetch;
  private readonly readMemory: () => Promise<MemorySnapshot | null>;
  private readonly now: () => number;
  private readonly settings: () => Settings;
  private readonly log: (line: string) => void;
  private readonly every: (fn: () => void, ms: number) => { stop: () => void };
  warm: ((settings: Settings) => void) | undefined;

  private cache: { snapshot: Snapshot; baseUrl: string } | null = null;
  private sizes: { at: number; baseUrl: string; bytes: Map<string, number> } | null = null;
  private lastPass = -Infinity;
  private readonly unloadedAt = new Map<string, number>();
  private lastUnload: UnloadRecord | null = null;
  private pendingWarm = false;
  private rewarmTimer: { stop: () => void } | null = null;

  constructor(deps: ResidencyDeps = {}) {
    this.fetchFn = deps.fetch ?? fetch;
    this.readMemory = deps.readMemory ?? readSystemMemory;
    this.now = deps.now ?? Date.now;
    this.settings = deps.settings ?? getSettings;
    this.log = deps.log ?? ((line) => console.info(line));
    this.warm = deps.warm;
    this.every = deps.every ?? defaultEvery;
  }

  manages(settings = this.settings()): boolean {
    return settings.ollama?.manage_memory !== false;
  }

  private baseUrl(settings: Settings): string {
    return (settings.ollama?.base_url ?? "").replace(/\/+$/, "");
  }

  /** What Ollama has loaded and how much memory is free, reused for two seconds. */
  async snapshot(force = false): Promise<Snapshot> {
    const settings = this.settings();
    const baseUrl = this.baseUrl(settings);
    const now = this.now();
    if (!force && this.cache && this.cache.baseUrl === baseUrl && now - this.cache.snapshot.at < SNAPSHOT_MS) return this.cache.snapshot;
    const [loaded, memory] = await Promise.all([this.loadedModels(baseUrl), this.readMemory().catch(() => null)]);
    const snapshot: Snapshot = { at: now, loaded, memory, level: pressureLevel(memory) };
    this.cache = { snapshot, baseUrl };
    return snapshot;
  }

  private async loadedModels(baseUrl: string): Promise<LoadedModel[] | null> {
    if (!baseUrl) return null;
    try {
      const res = await this.fetchFn(`${baseUrl}/api/ps`, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) return null;
      const data = (await res.json()) as { models?: Array<{ name?: string; model?: string; size?: number; size_vram?: number; expires_at?: string }> };
      return (data.models ?? [])
        .map((m) => ({ name: m.name ?? m.model ?? "", size: Number(m.size) || 0, sizeVram: Number(m.size_vram) || 0, expiresAt: m.expires_at ?? null }))
        .filter((m) => m.name);
    } catch {
      return null;
    }
  }

  /** A model's size on disk from `/api/tags` (0 when unknown), which is about what it takes loaded before its context. */
  async sizeOf(key: string): Promise<number> {
    const baseUrl = this.baseUrl(this.settings());
    const now = this.now();
    if (!this.sizes || this.sizes.baseUrl !== baseUrl || now - this.sizes.at >= SIZES_MS) {
      const bytes = new Map<string, number>();
      try {
        const res = await this.fetchFn(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(1500) });
        if (res.ok) {
          const data = (await res.json()) as { models?: Array<{ name?: string; size?: number }> };
          for (const m of data.models ?? []) if (m.name) bytes.set(modelKey(m.name), Number(m.size) || 0);
        }
      } catch {
        // Unknown size: nothing is unloaded to make room, only for pressure.
      }
      this.sizes = { at: now, baseUrl, bytes };
    }
    return this.sizes.bytes.get(key) ?? 0;
  }

  /**
   * Before a chat model's call on Ollama: unload idle helpers when it won't fit or memory is tight (`planUnloads`).
   * At most one pass every 10 seconds, never the same model twice in 2 minutes, and never longer than 1.5 s.
   */
  async beforeChatCall(id: string): Promise<UnloadRecord[]> {
    const settings = this.settings();
    if (!this.manages(settings)) return [];
    const started = this.now();
    if (started - this.lastPass < UNLOAD_PASS_GAP_MS) return [];
    const snap = await this.snapshot();
    if (!snap.loaded || !snap.memory) return [];
    const key = modelKey(id);
    const incomingBytes = snap.loaded.some((m) => modelKey(m.name) === key) ? 0 : await this.sizeOf(key);
    const now = this.now();
    const helpers = helperModelKeys(settings, now);
    const chat = chatModelKeys(settings, now);
    const plan = planUnloads({
      loaded: snap.loaded,
      memory: snap.memory,
      level: snap.level,
      target: { key, incomingBytes },
      isHelper: (k) => helpers.has(k),
      isProtected: (k) => chat.has(k) || isInFlight(k, now) || now - (this.unloadedAt.get(k) ?? -Infinity) < UNLOAD_COOLDOWN_MS,
    });
    if (plan.unload.length === 0) return [];
    this.lastPass = now;
    const reason = plan.why === "room" ? `to make room for ${id}` : `because memory pressure is ${snap.level}`;
    const done: UnloadRecord[] = [];
    for (const m of plan.unload) {
      const record = await this.unload(m, reason);
      if (record) done.push(record);
    }
    this.cache = null;
    return done;
  }

  private async unload(model: LoadedModel, reason: string): Promise<UnloadRecord | null> {
    const key = modelKey(model.name);
    this.unloadedAt.set(key, this.now());
    try {
      const res = await this.fetchFn(`${this.baseUrl(this.settings())}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: model.name, keep_alive: 0 }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await res.body?.cancel().catch(() => {});
    } catch (err) {
      this.log(`[ollama] couldn't unload ${model.name}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    const record = { model: model.name, bytes: model.size, reason, at: this.now() };
    this.lastUnload = record;
    this.log(`[ollama] unloaded ${model.name} (${formatBytes(model.size)}) ${reason}`);
    return record;
  }

  /**
   * Why a helper shouldn't be loaded now, or null to go ahead: memory is tight or critical and the model isn't
   * loaded already (loading it would add to the pressure, and cost seconds each time it is swapped back in). A
   * model already loaded is used; memory that can't be read never stops anything.
   */
  async helperSkipReason(id: string, role: HelperRole): Promise<string | null> {
    if (!this.manages()) return null;
    const snap = await this.snapshot();
    if (!isTight(snap.level) || !snap.loaded) return null;
    const key = modelKey(id);
    if (snap.loaded.some((m) => modelKey(m.name) === key)) return null;
    return `memory is ${snap.level === "critical" ? "critically low" : "tight"}, so the ${ROLE_NAMES[role]} (${id}) wasn't loaded`;
  }

  /**
   * Whether the decision model's warm-up may load it now. Not while memory is tight: it waits, memory is read again
   * every 30 seconds, and the warm-up runs once it has eased (`checkRewarm`).
   */
  async mayWarm(settings: Settings): Promise<boolean> {
    if (!this.manages(settings)) return true;
    const snap = await this.snapshot();
    if (!isTight(snap.level)) return true;
    if (!this.pendingWarm) this.log(`[ollama] memory pressure is ${snap.level}: the decision model will be loaded when it eases`);
    this.pendingWarm = true;
    this.rewarmTimer ??= this.every(() => void this.checkRewarm(), REWARM_CHECK_MS);
    return false;
  }

  /** A warm-up waiting for memory runs once memory has eased (or can no longer be read). */
  async checkRewarm(): Promise<boolean> {
    if (!this.pendingWarm) return false;
    const snap = await this.snapshot(true);
    if (isTight(snap.level)) return false;
    this.pendingWarm = false;
    this.rewarmTimer?.stop();
    this.rewarmTimer = null;
    this.log(`[ollama] memory pressure eased: loading the decision model again`);
    // The settings as they are now: the decision model may have been changed meanwhile.
    this.warm?.(this.settings());
    return true;
  }

  /**
   * After a helper's call through Ollama's OpenAI endpoint (titles, step labels, the journal, compaction on another
   * tier…), which takes no keep_alive: an empty `/api/generate` sets it (`keepAliveFor`: the decision keep-alive when
   * it is the decision model, e.g. the `chat` decision provider on an Ollama model). Skipped while another call to it
   * is in flight (that one's end does it) and for a chat model.
   */
  async touch(id: string): Promise<void> {
    const settings = this.settings();
    if (isChatModel(settings, id) || isInFlight(modelKey(id), this.now())) return;
    try {
      const res = await this.fetchFn(`${this.baseUrl(settings)}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: id, ...keepAliveFor(settings, id) }),
        signal: AbortSignal.timeout(5000),
      });
      await res.body?.cancel().catch(() => {});
    } catch {
      // Ollama's own keep-alive stands.
    }
  }

  async status(): Promise<ResidencyStatus> {
    const settings = this.settings();
    const manage = this.manages(settings);
    const snap = manage ? await this.snapshot() : null;
    return {
      helper_keep_alive: describeKeepAlive(helperKeepAlive(settings)),
      decision_keep_alive: decisionKeepAliveShown(settings),
      manage_memory: manage,
      active: true,
      pressure: snap?.level ?? "unknown",
      available_bytes: snap?.memory?.available ?? null,
      total_bytes: snap?.memory?.total ?? null,
      warm_waiting: this.pendingWarm,
      last_unload: this.lastUnload,
    };
  }

  stop(): void {
    this.rewarmTimer?.stop();
    this.rewarmTimer = null;
  }
}

// ---------------------------------------------------------------------------
// The process's manager: only the server turns it on, so tests and scripts never read memory or unload a model.
// ---------------------------------------------------------------------------

let active: OllamaResidency | null = null;

/** server.ts, at start. */
export function enableOllamaResidency(deps: ResidencyDeps = {}): OllamaResidency {
  active?.stop();
  active = new OllamaResidency(deps);
  return active;
}

export const ollamaResidency = (): OllamaResidency | null => active;

/** Tests only. */
export function setOllamaResidencyForTests(residency: OllamaResidency | null): void {
  active?.stop();
  active = residency;
}

/** Settings → Models' line; without the server's manager, what the settings say. */
export async function residencyStatus(settings: Settings = getSettings()): Promise<ResidencyStatus> {
  if (active) return active.status();
  return {
    helper_keep_alive: describeKeepAlive(helperKeepAlive(settings)),
    decision_keep_alive: decisionKeepAliveShown(settings),
    manage_memory: settings.ollama?.manage_memory !== false,
    active: false,
    pressure: "unknown",
    available_bytes: null,
    total_bytes: null,
    warm_waiting: false,
    last_unload: null,
  };
}

/** The pre-call check, bounded so it can never hold a turn up; a failure lets the call go. */
export async function prepareForChatCall(id: string): Promise<void> {
  if (!active) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    active.beforeChatCall(id).catch(() => []),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, PREPARE_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Why a helper shouldn't be loaded now (see `OllamaResidency.helperSkipReason`); null without the server's manager. */
export async function helperSkipReason(id: string, role: HelperRole): Promise<string | null> {
  return active ? active.helperSkipReason(id, role).catch(() => null) : null;
}
