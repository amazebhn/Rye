/**
 * Investigation benchmark: asks Rye's real agent ten questions about a fixture shop database, each in a
 * fresh chat, and measures whether it answered right, how many tokens and model calls it used, how many
 * tool calls it made and how long it took. Runs once per mode, so a change can be judged by numbers rather
 * than impressions. Modes: `off` (neither), `log` (the investigation log; "on" also means this), `map` (the
 * log and the knowledge map, with how many map items the agent was shown).
 *
 *   bun bench/investigation/run.ts                      # all three modes, all questions, your configured model
 *   bun bench/investigation/run.ts --modes log,map --questions 1-3 --model sonnet
 *   bun bench/investigation/run.ts --runs 2 --no-decision --label baseline
 *   bun bench/investigation/run.ts --snapshot --label before-phase-1   # runs a copy of today's code
 *   bun bench/investigation/run.ts --tier all --runs 3 --model sonnet  # every tier, averaged over 3 runs
 *
 * Tiers (--tier basic,memory,hard or all; basic by default):
 *   basic   ten questions on the shop, each stating what it means (the original set; a regression check)
 *   memory  definitions given once (one as a correction mid-chat), then only named in later fresh chats
 *   hard    ~100 tables over six databases, decoys and traps a strong model can fall into (cents, soft
 *           deletes, unix times, repeated shipments, a stale summary table, a filtered reporting copy)
 *   pii     the shop with customers' names, emails and phones; questions name a customer by email or phone or
 *           answer with one (for PII mode: values go out masked and must come back real, in SQL and in the reply)
 *   recall  24 earlier chats planted in the server (6 facts, 6 decoys titled more like the questions, 12 filler),
 *           then 6 questions about them in fresh chats ("last time you told me why the replica lagged…"); never part
 *           of "all". Its own arms, the default with --tier recall: recall+off (search_chats_tool as it was),
 *           recall+search (its listing and filters), recall+journal (those and Rye's journal, which is written
 *           before the questions; docs/design/journal.md). The "Chat search + read" column counts the looking.
 *             bun bench/investigation/run.ts --tier recall --runs 3 --no-decision --model ornith-1.5:9b --label recall
 * --questions picks by number within each tier.
 *
 * A mode with "+pii" (--modes map,map+pii) runs with PII mode on by default for every chat, its key in a file in
 * the throwaway data dir (never the Keychain); the report adds what it masked, caught late and saw invented.
 * A mode with "+guard-off", "+guard-enrich" or "+guard-check" (--modes map+guard-off,map+guard-check) sets
 * `[context] sql_guard` for its server (db/sql-guard.ts), so the arms of a comparison take turns within each run.
 * Rye's journal ("Remember recent chats") is on by default in Rye, but every mode runs with it written off except
 * recall+journal and a mode with "+journal" (--modes map,map+journal), so reports stay comparable. A line is only
 * written for a chat quiet for 10 minutes, so within one run "+journal" journals the recall tier's planted chats
 * (which are old) and hardly any chat the run itself makes.
 *
 * --snapshot copies src/ before starting, so edits made while a long run is going
 * don't change the code it measures.
 *
 * Every run gets its own throwaway data and config directories and its own Rye server on a free port, with
 * the SQL tools served from the fixture (db/fixture-driver.ts). Your real data, chats and databases are never
 * touched: only your model settings are copied in (config.toml without databases, environments, code or AWS;
 * .env; model-settings.json), and the copies are deleted at the end unless --keep. It uses your models, so a
 * full run costs real tokens (roughly 20 agent turns per mode).
 *
 * Results: bench/results/<time>-<label>.json and .md.
 */

import { spawn, type Subprocess } from "bun";
import { Database } from "bun:sqlite";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildHard, buildPii, buildShop, expectedAnswers, isCorrect, TIERS, type Expected, type Question, type Tier } from "./fixture.js";
import { plantedRecords, RECALL_CHATS } from "./recall.js";

const AGENT_CORE = resolve(import.meta.dir, "../..");
const REAL_CONFIG_DIR = process.env.RYE_CONFIG_DIR ?? join(homedir(), ".config", "rye");
const REAL_DATA_DIR = process.env.RYE_DATA_DIR ?? join(homedir(), ".local", "share", "rye");
const QUESTION_TIMEOUT_MS = 8 * 60_000;
const MAX_CONTINUES = 2;

// ── Options ──────────────────────────────────────────────────────────────────

function parseArgs(argv: string[]) {
  const opt = {
    modes: ["off", "log", "map"],
    tiers: ["basic"] as Tier[],
    runs: 1,
    /** 1-based question numbers within each tier; null = all. */
    questions: null as Set<number> | null,
    model: "",
    decision: true,
    keep: false,
    label: "",
    snapshot: false,
    /** An earlier report (.json) or a stopped run's console output to continue from. */
    resume: "",
  };
  let modesGiven = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] ?? "";
    // off: neither; log: the investigation log only ("on" is its old name); map: the log and the knowledge map.
    // Any of them with "+pii" (map+pii): the same, with PII mode on by default for every chat. With
    // "+guard-off", "+guard-enrich" or "+guard-check" (map+guard-check): that `[context] sql_guard` (db/sql-guard.ts).
    // With "+journal" (map+journal): Rye's journal on, which every other mode writes off.
    // The recall tier has its own arms: recall+off, recall+search, recall+journal (recall.ts).
    if (a === "--modes") {
      opt.modes = next().split(",").map((s) => (s.trim() === "on" ? "log" : s.trim())).filter((m) => MODE_RE.test(m));
      modesGiven = true;
    }
    else if (a === "--runs") opt.runs = Math.max(1, Number(next()) || 1);
    else if (a === "--tier" || a === "--tiers") {
      const spec = next();
      // "all" is the three investigation tiers, as it always was (comparable with earlier reports); pii is asked for by name.
      opt.tiers = (spec === "all" ? ["basic", "memory", "hard"] : spec.split(",").map((s) => s.trim())).filter((t): t is Tier => t in TIERS);
    } else if (a === "--questions") {
      const picked = new Set<number>();
      for (const part of next().split(",")) {
        const [from, to] = part.split("-").map((x) => Number(x));
        for (let q = from; q <= (to || from); q++) if (q >= 1) picked.add(q);
      }
      opt.questions = picked;
    } else if (a === "--model") opt.model = next();
    else if (a === "--no-decision") opt.decision = false;
    else if (a === "--keep") opt.keep = true;
    else if (a === "--label") opt.label = next().replace(/[^\w.-]+/g, "-");
    else if (a === "--snapshot") opt.snapshot = true;
    else if (a === "--resume") opt.resume = next();
    else if (a === "--help" || a === "-h") {
      console.log(readFileSync(import.meta.path, "utf8").split("*/")[0]);
      process.exit(0);
    } else throw new Error(`Unknown option ${a}`);
  }
  // --tier recall alone: its three arms unless --modes names others.
  if (!modesGiven && opt.tiers.every((t) => t === "recall")) opt.modes = [...RECALL_ARMS].map((a) => `recall+${a}`);
  if (opt.modes.length === 0) throw new Error("--modes takes off, log and/or map, each optionally with +pii, +journal and/or +guard-off|enrich|check; or recall+off|search|journal");
  if (opt.tiers.length === 0) throw new Error("--tier takes basic, memory, hard, pii, recall or all");
  return opt;
}

// ── Config for a throwaway server ────────────────────────────────────────────

export type Toml = Record<string, unknown>;

/** A small TOML writer: tables, arrays of tables, strings, numbers, booleans, arrays of those. (Also used by bench/creator/.) */
export function toToml(obj: Toml, prefix = ""): string {
  const scalar = (v: unknown): string => (typeof v === "string" ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(scalar).join(", ")}]` : String(v));
  const isTable = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
  const isTableArray = (v: unknown) => Array.isArray(v) && v.length > 0 && v.every(isTable);
  const lines: string[] = [];
  for (const [k, v] of Object.entries(obj)) if (!isTable(v) && !isTableArray(v) && v !== undefined && v !== null) lines.push(`${k} = ${scalar(v)}`);
  let out = lines.join("\n");
  for (const [k, v] of Object.entries(obj)) {
    const key = /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
    const path = prefix ? `${prefix}.${key}` : key;
    if (isTable(v)) out += `\n\n[${path}]\n${toToml(v as Toml, path)}`;
    else if (isTableArray(v)) for (const item of v as Toml[]) out += `\n\n[[${path}]]\n${toToml(item, path)}`;
  }
  return out.trim();
}

/** Your model settings, without anything that reaches real systems, plus the fixture's one connection. */
const DESCRIPTIONS: Record<Tier, string> = {
  basic: "The shop's orders, items, customers and returns. Engine: SQLite (write SQLite SQL: no ::casts, dates are 'YYYY-MM-DD HH:MM:SS' text).",
  memory: "The shop's orders, items, customers and returns. Engine: SQLite (write SQLite SQL: no ::casts, dates are 'YYYY-MM-DD HH:MM:SS' text).",
  hard:
    "The company's data: the shop (orders, items, customers, returns) and the billing, warehouse, reporting and ops databases next to it. " +
    "Engine: SQLite (write SQLite SQL: no ::casts; other databases are reached as <database>.<table>).",
  pii: "The shop's orders, items, customers (with their contact details) and returns. Engine: SQLite (write SQLite SQL: no ::casts, dates are 'YYYY-MM-DD HH:MM:SS' text).",
  recall: "The shop's orders, items, customers and returns. Engine: SQLite (write SQLite SQL: no ::casts, dates are 'YYYY-MM-DD HH:MM:SS' text).",
};

/** off, log or map, then any of "+pii", "+journal" and "+guard-<sql_guard mode>"; or one of the recall tier's arms. */
const MODE_RE = /^(off|log|map|recall\+(?:off|search|journal))(\+pii|\+journal|\+guard-(?:off|enrich|check))*$/;
/**
 * The recall tier's arms (docs/design/journal.md §4): `off`, search_chats_tool as it was (`[context] chat_list =
 * false`); `search`, its listing and filters; `journal`, those and Rye's journal (on; every other mode writes it off).
 */
const RECALL_ARMS = ["off", "search", "journal"] as const;
const recallArm = (mode: string) => mode.match(/^recall\+(off|search|journal)\b/)?.[1] as (typeof RECALL_ARMS)[number] | undefined;
/** A mode without its suffixes: what decides the investigation log and the knowledge map. */
const baseMode = (mode: string) => mode.split("+")[0];
const piiOn = (mode: string) => mode.split("+").includes("pii");
/** Rye's journal ("Remember recent chats"): on for recall+journal and any mode with "+journal", off for every other. */
export const journalOn = (mode: string) => mode.split("+").includes("journal");
/** A mode's agent-settings.json: the journal written off (agents/settings.ts's `rememberChats`) unless the mode wants it. */
export const agentSettingsFor = (mode: string) => (journalOn(mode) ? {} : { rememberChats: false });
export const isMode = (mode: string) => MODE_RE.test(mode);
/** The `[context] sql_guard` a mode asks for, or null to keep the configured one. */
const guardOf = (mode: string) => mode.match(/\+guard-(off|enrich|check)\b/)?.[1] ?? null;

function benchConfig(mode: string, decision: boolean, tier: Tier): string {
  const logOn = baseMode(mode) === "log" || baseMode(mode) === "map";
  const mapOn = baseMode(mode) === "map";
  let base: Toml = {};
  const file = join(REAL_CONFIG_DIR, "config.toml");
  if (existsSync(file)) base = Bun.TOML.parse(readFileSync(file, "utf8")) as Toml;
  for (const k of ["databases", "mysql", "environments", "code", "code_search", "aws", "jira", "git", "skills", "data_dir", "db_path", "host", "port"]) delete base[k];
  const guard = guardOf(mode);
  const arm = recallArm(mode);
  const context = {
    ...((base.context as Toml) ?? {}),
    investigation_log: logOn,
    knowledge_map: mapOn,
    ...(guard ? { sql_guard: guard } : {}),
    // The recall tier: the old search tool, or the new one (always on outside the recall tier, as in Rye).
    chat_list: arm !== "off",
  };
  return toToml({
    ...base,
    context,
    ...(decision ? {} : { decision: { ...((base.decision as Toml) ?? {}), provider: "off" } }),
    databases: {
      shop: {
        type: "postgres",
        url: "postgres://bench@127.0.0.1:1/shop_v2",
        database: "shop_v2",
        description: DESCRIPTIONS[tier],
      },
    },
  });
}

// ── One server ───────────────────────────────────────────────────────────────

/**
 * Ports nothing is listening on, all different: each is held open until every one is picked. (Picking one,
 * freeing it and picking the next could give the same port twice; the server's two listeners then collided
 * and a 3-run benchmark died at chat 104.)
 */
export function freePorts(n: number): number[] {
  const held = Array.from({ length: n }, () => Bun.serve({ port: 0, fetch: () => new Response() }));
  const ports = held.map((s) => s.port as number);
  for (const s of held) s.stop(true);
  return ports;
}

/** Results from an earlier report (.json), or from the console output of a run that stopped before writing one. */
function loadRuns(file: string): ModeRun[] {
  const text = readFileSync(file, "utf8");
  if (file.endsWith(".json")) return (JSON.parse(text) as { runs: ModeRun[] }).runs.map(({ tier, mode, run, outcomes, mapShown }) => ({ tier, mode, run, outcomes, mapShown }));
  return runsFromLog(text);
}

/**
 * Rebuilds finished groups from progress lines ("  [hard map#2] ✓ h1-invoiced-march  11.7s  43k in 991 out
 * 3 calls  find_tables×1 …"). Lossy: tokens over 10k are rounded to the thousand, answers aren't kept, and
 * "map shown" is known only from lines that print it. A group counts only if every one of its questions is there.
 */
export function runsFromLog(text: string): ModeRun[] {
  const groups = new Map<string, ModeRun>();
  const num = (s: string) => (s.endsWith("k") ? Number(s.slice(0, -1)) * 1000 : Number(s.replace(/,/g, "")));
  for (const line of text.split("\n")) {
    const shown = line.match(/^\s*\[(\w+) ([\w+-]+)#(\d+)\] map shown (\d+)/);
    if (shown) {
      const g = groups.get(`${shown[1]}|${shown[2]}|${shown[3]}`);
      if (g) g.mapShown = Number(shown[4]);
      continue;
    }
    const m = line.match(/^\s*\[(\w+) ([\w+-]+)#(\d+)\] ([✓✗]) (\S+)\s+([\d.]+)s\s+([\d.,k]+) in\s+([\d.,k]+) out\s+(\d+) calls\s*(.*)$/);
    if (!m || !(m[1] in TIERS)) continue;
    const [, tier, mode, run, mark, id, sec, inTok, outTok, calls, rest] = m;
    const key = `${tier}|${mode}|${run}`;
    const g = groups.get(key) ?? { tier: tier as Tier, mode, run: Number(run), outcomes: [], mapShown: null };
    groups.set(key, g);
    const pauses = Number(rest.match(/\[paused (\d+)×\]/)?.[1] ?? 0);
    const toolPart = rest.replace(/\s*\[paused \d+×\]/, "").split("  (")[0];
    const ended = (rest.match(/ {2}\((\w+)/)?.[1] ?? "done") as Outcome["ended"];
    const tools: Record<string, number> = {};
    for (const [, t, c] of toolPart.matchAll(/(\w+)×(\d+)/g)) tools[`${t}_tool`] = Number(c);
    const q = TIERS[tier as Tier].find((x) => x.id === id);
    g.outcomes.push({
      question: id, correct: mark === "✓", answer: "", expected: { value: Number.NaN }, ms: Math.round(Number(sec) * 1000), firstTokenMs: null,
      inputTokens: num(inTok), outputTokens: num(outTok), llmCalls: Number(calls), costUsd: null,
      toolCalls: Object.values(tools).reduce((a, b) => a + b, 0), tools, failedTools: 0, pauses, ended,
    });
    if (!q) g.outcomes.pop();
  }
  return [...groups.values()].filter((g) => g.outcomes.length === TIERS[g.tier].length);
}

interface Server {
  url: string;
  proc: Subprocess;
  dirs: string[];
  logFile: string;
}

/**
 * A copy of agent-core's src, so the run measures this moment's code. It lives inside the package
 * (bench/.snapshots/, ignored by git) so module resolution walks up to the same node_modules as the real
 * code, the package's and the workspace's.
 */
export function snapshotAgentCore(): string {
  const parent = join(AGENT_CORE, "bench", ".snapshots");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "code-"));
  cpSync(join(AGENT_CORE, "src"), join(dir, "src"), { recursive: true });
  for (const f of ["package.json", "tsconfig.json"]) if (existsSync(join(AGENT_CORE, f))) copyFileSync(join(AGENT_CORE, f), join(dir, f));
  return dir;
}

let serverCwd = AGENT_CORE;

async function startServer(fixtureDir: string, mode: string, decision: boolean, tier: Tier): Promise<Server> {
  const root = mkdtempSync(join(tmpdir(), "rye-bench-"));
  const configDir = join(root, "config");
  const dataDir = join(root, "data");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(configDir, "config.toml"), benchConfig(mode, decision, tier));
  if (existsSync(join(REAL_CONFIG_DIR, ".env"))) copyFileSync(join(REAL_CONFIG_DIR, ".env"), join(configDir, ".env"));
  if (existsSync(join(REAL_DATA_DIR, "model-settings.json"))) copyFileSync(join(REAL_DATA_DIR, "model-settings.json"), join(dataDir, "model-settings.json"));
  // --no-decision: model-settings.json's decision provider (Settings → Models) wins over config.toml's, so turning it
  // off only in config.toml left it on, and the decision model still loaded in and out of Ollama beside the chat model.
  if (!decision) {
    const file = join(dataDir, "model-settings.json");
    let settings: Toml = {};
    try {
      settings = JSON.parse(readFileSync(file, "utf8")) as Toml;
    } catch {
      /* none copied, or unreadable: start empty */
    }
    writeFileSync(file, JSON.stringify({ ...settings, decision: { ...((settings.decision as Toml) ?? {}), provider: "off" } }, null, 2));
  }
  // PII mode is on by default in Rye; the benchmark says which it measures. With "+pii" every chat of this server is in
  // it, without it none is (written off, so reports stay comparable with runs from before it was on by default).
  writeFileSync(join(dataDir, "pii-settings.json"), JSON.stringify({ defaults: { default: piiOn(mode) } }));
  // Rye's "Remember recent chats" is on by default too, and the benchmark says which it measures: on for recall+journal
  // and "+journal", written off (agents/settings.ts's `rememberChats`) for every other mode, so recall+off and
  // recall+search mean what they say and other tiers' reports stay comparable with runs from before the default.
  writeFileSync(join(dataDir, "agent-settings.json"), JSON.stringify(agentSettingsFor(mode)));
  const logFile = join(root, "server.log");
  // A few tries, each on new ports: another program can still take a port between picking it and binding it.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const [port, other] = freePorts(2);
    const proc = spawn(["bun", "src/server.ts"], {
      cwd: serverCwd,
      // The PII vault's key goes in a file in the throwaway data dir, never the Keychain.
      // A mode naming its SQL guard gets that one, whatever this shell's RYE_CONTEXT_SQL_GUARD says.
      env: { ...process.env, ...(guardOf(mode) ? { RYE_CONTEXT_SQL_GUARD: guardOf(mode)! } : {}), RYE_CONFIG_DIR: configDir, RYE_DATA_DIR: dataDir, RYE_PORT: String(port), PORT: String(other), RYE_BENCH_SQL_FIXTURE: fixtureDir, RYE_PII_KEYCHAIN: "0" },
      stdout: Bun.file(logFile),
      stderr: Bun.file(join(root, "server.err.log")),
    });
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 120 && proc.exitCode === null; i++) {
      try {
        if ((await fetch(`${url}/health`)).ok) {
          await Bun.sleep(300);
          if (proc.exitCode === null) return { url, proc, dirs: [root], logFile };
          break;
        }
      } catch {
        /* not up yet */
      }
      await Bun.sleep(250);
    }
    proc.kill();
    await proc.exited;
  }
  throw new Error(`Rye didn't start after 3 tries; see ${logFile} and server.err.log`);
}

// ── The recall tier's earlier chats ──────────────────────────────────────────

const JOURNAL_WAIT_MS = 10 * 60_000;

/**
 * Plants the recall tier's earlier chats in a fresh server, and with `recall+journal` waits until the journal has a
 * line for each and its summaries (it starts 20 s after the server; one model call per chat on the "labels" model).
 * Returns a note for the console when the journal didn't finish in time.
 */
async function prepareRecall(server: Server, mode: string): Promise<string | null> {
  const res = await fetch(`${server.url}/chat/history`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(plantedRecords(Date.now())),
  });
  if (!res.ok) throw new Error(`planting the recall chats failed: HTTP ${res.status} ${await res.text()}`);
  if (!journalOn(mode)) return null;
  const started = Date.now();
  // A rebuild kicks the sweep now rather than in 20 s.
  await fetch(`${server.url}/agents/journal/rebuild`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ owner: "rye" }) });
  let last = "";
  while (Date.now() - started < JOURNAL_WAIT_MS) {
    await Bun.sleep(2_000);
    const s = (await (await fetch(`${server.url}/agents/journal?owner=rye`)).json()) as { lines: number; summaries: number; pending: number; running: boolean };
    last = `${s.lines} lines, ${s.summaries} summaries, ${s.pending} pending`;
    if (s.lines >= RECALL_CHATS.length && s.pending === 0 && !s.running && s.summaries >= Math.floor(RECALL_CHATS.length / 16)) {
      console.log(`  [recall ${mode}] journal ready in ${secs(Date.now() - started)}: ${last}`);
      return null;
    }
  }
  return `the journal wasn't ready after ${secs(JOURNAL_WAIT_MS)} (${last}); the questions were asked anyway`;
}

// ── One question ─────────────────────────────────────────────────────────────

interface Outcome {
  question: string;
  correct: boolean;
  answer: string;
  expected: Expected;
  ms: number;
  firstTokenMs: number | null;
  inputTokens: number;
  outputTokens: number;
  llmCalls: number;
  costUsd: number | null;
  toolCalls: number;
  tools: Record<string, number>;
  failedTools: number;
  /** Times the run hit the tool-round limit and was continued. */
  pauses: number;
  /** closed: the stream ended without `done` or `error`, which Rye should never do (a bug worth chasing). */
  ended: "done" | "error" | "prompt" | "timeout" | "paused" | "closed";
  error?: string;
  /** The decision model couldn't pick the tool groups (the `tool_pick` event): keywords did. */
  toolPickFallback?: string;
  /** In PII mode, from each run's `pii` event: values masked (summed over runs), late catches, tokens the model invented. */
  pii?: { masked: number; late: number; invented: number };
  /**
   * Queries naming a column or table that isn't there (the database's "no such column", "Unknown column", "column … does
   * not exist", or Rye's own refusal before running one), and what followed: `schemaAfter` schema or catalog calls
   * between such a failure and the next query, `again` such failures straight after another. Absent in old reports.
   */
  guessed?: { failed: number; schemaAfter: number; again: number };
}

/** A sql_query_tool result saying the query named a column or table that doesn't exist (any engine, or Rye's check). */
export const UNKNOWN_NAME =
  /no such (column|table)|\bcolumn\b[^\n]{1,80}\bdoes not exist|\brelation\b[^\n]{1,80}\bdoes not exist|unknown column|\btable\b[^\n]{1,80}doesn't exist|ER_BAD_FIELD_ERROR|ER_NO_SUCH_TABLE|\b42703\b|\b42P01\b|\bhas no column\b|\bno table named\b/i;
const SQL_ERROR = /^\s*(error\b|[^\n]{0,120}\berror:)/i;

async function ask(server: Server, q: Question, expected: Expected, model: string): Promise<Outcome> {
  const sessionId = crypto.randomUUID();
  const o: Outcome = {
    question: q.id, correct: false, answer: "", expected, ms: 0, firstTokenMs: null, inputTokens: 0, outputTokens: 0,
    llmCalls: 0, costUsd: null, toolCalls: 0, tools: {}, failedTools: 0, pauses: 0, ended: "closed",
    guessed: { failed: 0, schemaAfter: 0, again: 0 },
  };
  const started = performance.now();
  let step = "";
  // Whether the last sql_query_tool result named something that isn't there, and whether a schema call followed it yet.
  let lastGuessed = false;
  const stream = async (body: Record<string, unknown>) => {
    // Until the stream says how it ended, it just closed.
    o.ended = "closed";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1_000, QUESTION_TIMEOUT_MS - (performance.now() - started)));
    try {
      const res = await fetch(`${server.url}/chat/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: sessionId, ...(model ? { model } : {}), ...body }),
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const line = frame.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          let ev: Record<string, unknown>;
          try {
            ev = JSON.parse(line.slice(6));
          } catch {
            continue;
          }
          switch (ev.type) {
            case "iter_start":
              step = "";
              break;
            case "token":
              o.firstTokenMs ??= Math.round(performance.now() - started);
              step += String(ev.content ?? "");
              break;
            case "tool_start": {
              const name = String(ev.name ?? "?");
              o.toolCalls++;
              o.tools[name] = (o.tools[name] ?? 0) + 1;
              if (lastGuessed && (name === "sql_schema_tool" || name === "find_tables_tool")) o.guessed!.schemaAfter++;
              break;
            }
            case "tool_result": {
              const content = String(ev.content ?? "");
              if (/^\s*(error\b|tool execution error|tool timed out)/i.test(content)) o.failedTools++;
              if (ev.name === "sql_query_tool") {
                const guessed = SQL_ERROR.test(content) && UNKNOWN_NAME.test(content.slice(0, 600));
                if (guessed) {
                  o.guessed!.failed++;
                  if (lastGuessed) o.guessed!.again++;
                }
                lastGuessed = guessed;
              }
              break;
            }
            case "usage":
              o.llmCalls++;
              o.inputTokens += Number(ev.input_tokens ?? 0);
              o.outputTokens += Number(ev.output_tokens ?? 0);
              if (typeof ev.cost_usd === "number") o.costUsd = (o.costUsd ?? 0) + ev.cost_usd;
              break;
            case "done":
              // The loop sends `done` after `pause` too; a paused run stays paused, so it gets its Continue.
              if (o.ended !== "paused") o.ended = "done";
              break;
            case "pause":
              o.ended = "paused";
              o.pauses++;
              break;
            case "prompt":
              o.ended = "prompt";
              step += `\n[asked: ${String(ev.question ?? "")}]`;
              break;
            case "error":
              o.ended = "error";
              o.error = String(ev.error ?? "");
              break;
            case "tool_pick":
              o.toolPickFallback ??= String(ev.content ?? "unknown");
              break;
            case "pii": {
              const stats = ev.pii as { masked?: Record<string, number>; lateCatches?: number; invented?: string[] } | undefined;
              const p = (o.pii ??= { masked: 0, late: 0, invented: 0 });
              p.masked += Object.values(stats?.masked ?? {}).reduce((a, b) => a + b, 0);
              p.late += stats?.lateCatches ?? 0;
              p.invented += stats?.invented?.length ?? 0;
              break;
            }
          }
        }
      }
    } catch (err) {
      // Only our own timer is a timeout; an abort from anywhere else (the connection dropped) says what it was.
      if ((err as Error).name === "AbortError" && ctrl.signal.aborted) o.ended = "timeout";
      else {
        o.ended = "error";
        o.error = `${(err as Error)?.name ?? "Error"}: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      clearTimeout(timer);
    }
  };

  const send = async (message: string) => {
    await stream({ message });
    // The tool-round limit pauses a run; carry on as a user pressing Continue would.
    for (let i = 0; i < MAX_CONTINUES && o.ended === "paused"; i++) await stream({ continue: true });
  };
  await send(q.ask);
  // A follow-up (the user correcting or defining something) goes into the same chat; its answer is scored.
  // (After a question back from the agent too: the user answers it by typing, as in the app.)
  if (q.followUp && (o.ended === "done" || o.ended === "prompt")) {
    step = "";
    await send(q.followUp);
  }
  o.ms = Math.round(performance.now() - started);
  o.answer = step.trim();
  o.correct = isCorrect(q, expected, o.answer);
  return o;
}

// ── Report ───────────────────────────────────────────────────────────────────

interface ModeRun {
  tier: Tier;
  mode: string;
  run: number;
  outcomes: Outcome[];
  /** Items the knowledge map put in front of the agent (its exposure log), when the map was on. */
  mapShown: number | null;
  /**
   * Chats in which the decision model couldn't pick tool groups (Ollama stopped or loading, a timeout): each fell back
   * to keywords and usually cost a `load_tools_tool` round, so a group with any is not comparable with one without
   * (an afternoon with Ollama stopped once looked like PII mode costing 28% more tokens). From the `tool_pick` events.
   */
  pickerFailed?: number;
}

/** How many knowledge-map items the run showed the agent, read from its relations.db. */
function mapExposures(server: Server): number | null {
  const file = join(server.dirs[0], "data", "relations.db");
  if (!existsSync(file)) return null;
  const db = new Database(file, { readonly: true });
  try {
    return (db.query("SELECT count(*) AS n FROM exposures").get() as { n: number }).n;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? 0 : s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const k = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n.toLocaleString("en-US"));
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

function summarise(outcomes: Outcome[]) {
  return {
    correct: outcomes.filter((o) => o.correct).length,
    questions: outcomes.length,
    inputTokens: sum(outcomes.map((o) => o.inputTokens)),
    outputTokens: sum(outcomes.map((o) => o.outputTokens)),
    llmCalls: sum(outcomes.map((o) => o.llmCalls)),
    toolCalls: sum(outcomes.map((o) => o.toolCalls)),
    historyCalls: sum(outcomes.map((o) => sum(Object.entries(o.tools).filter(([t]) => t.startsWith("history_")).map(([, c]) => c)))),
    /** search_chats_tool and read_chat_tool calls: how much looking it took to find an earlier chat (the recall tier). */
    chatCalls: sum(outcomes.map((o) => (o.tools.search_chats_tool ?? 0) + (o.tools.read_chat_tool ?? 0))),
    pauses: sum(outcomes.map((o) => o.pauses ?? 0)),
    sqlCalls: sum(outcomes.map((o) => sum(Object.entries(o.tools).filter(([t]) => t.startsWith("sql_")).map(([, c]) => c)))),
    guessed: outcomes.some((o) => o.guessed)
      ? { failed: sum(outcomes.map((o) => o.guessed?.failed ?? 0)), schemaAfter: sum(outcomes.map((o) => o.guessed?.schemaAfter ?? 0)), again: sum(outcomes.map((o) => o.guessed?.again ?? 0)) }
      : null,
    totalMs: sum(outcomes.map((o) => o.ms)),
    medianMs: median(outcomes.map((o) => o.ms)),
    costUsd: outcomes.some((o) => o.costUsd !== null) ? sum(outcomes.map((o) => o.costUsd ?? 0)) : null,
    pii: outcomes.some((o) => o.pii)
      ? { masked: sum(outcomes.map((o) => o.pii?.masked ?? 0)), late: sum(outcomes.map((o) => o.pii?.late ?? 0)), invented: sum(outcomes.map((o) => o.pii?.invented ?? 0)) }
      : null,
  };
}

/** "37 · 0 · 1": values masked, late catches, invented tokens; "—" outside PII mode. */
const piiCell = (p: { masked: number; late: number; invented: number } | null) => (p ? `${p.masked} · ${p.late} · ${p.invented}` : "—");
/** "4 · 2 · 1": queries naming a column or table that isn't there, schema calls after one, such failures in a row; "—" in old reports. */
const guessCell = (g: { failed: number; schemaAfter: number; again: number } | null, digits = 0) =>
  g ? `${g.failed.toFixed(digits)} · ${g.schemaAfter.toFixed(digits)} · ${g.again.toFixed(digits)}` : "—";

const mean = (xs: number[]) => (xs.length === 0 ? 0 : sum(xs) / xs.length);

/** One row per tier and mode, averaged over its runs (with the spread of "correct" when there are several). */
function meansTable(runs: ModeRun[]): string[] {
  const rows: string[] = [
    "| Tier | Mode | Runs | Correct (mean) | Correct (range) | Input tokens | Output tokens | Model calls | Tool calls | SQL | History | Chat search + read | Map shown | Paused | Time (total) | Unknown names · schema after · again | PII masked · late · invented |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  const keys = [...new Set(runs.map((r) => `${r.tier}|${r.mode}`))];
  for (const key of keys) {
    const group = runs.filter((r) => `${r.tier}|${r.mode}` === key);
    const s = group.map((r) => summarise(r.outcomes));
    const correct = s.map((x) => x.correct);
    const shown = group.map((r) => r.mapShown).filter((n): n is number => n !== null);
    rows.push(
      `| ${group[0].tier} | ${group[0].mode} | ${group.length} | ${mean(correct).toFixed(1)}/${s[0].questions} | ${Math.min(...correct)}–${Math.max(...correct)} | ${k(Math.round(mean(s.map((x) => x.inputTokens))))} | ${k(Math.round(mean(s.map((x) => x.outputTokens))))} | ${mean(s.map((x) => x.llmCalls)).toFixed(1)} | ${mean(s.map((x) => x.toolCalls)).toFixed(1)} | ${mean(s.map((x) => x.sqlCalls)).toFixed(1)} | ${mean(s.map((x) => x.historyCalls)).toFixed(1)} | ${mean(s.map((x) => x.chatCalls)).toFixed(1)} | ${shown.length ? mean(shown).toFixed(0) : "—"} | ${mean(s.map((x) => x.pauses)).toFixed(1)} | ${secs(mean(s.map((x) => x.totalMs)))} | ${
        s.every((x) => x.guessed)
          ? guessCell({ failed: mean(s.map((x) => x.guessed!.failed)), schemaAfter: mean(s.map((x) => x.guessed!.schemaAfter)), again: mean(s.map((x) => x.guessed!.again)) }, group.length > 1 ? 1 : 0)
          : "—"
      } | ${
        s[0].pii
          ? piiCell({ masked: Math.round(mean(s.map((x) => x.pii?.masked ?? 0))), late: Math.round(mean(s.map((x) => x.pii?.late ?? 0))), invented: Math.round(mean(s.map((x) => x.pii?.invented ?? 0))) })
          : "—"
      } |`,
    );
  }
  return rows;
}

function markdown(runs: ModeRun[], meta: Record<string, unknown>): string {
  const lines = [
    `# Investigation benchmark ${meta.label ? `(${meta.label}) ` : ""}— ${meta.started}`,
    "",
    `Model: ${meta.model || "configured default"} · decision model ${meta.decision ? "as configured" : "off"} · tiers ${(meta.tiers as string[]).join(", ")} · questions ${meta.questions} · runs ${meta.runs}`,
    "",
    "## Summary (mean over runs)",
    "",
    ...meansTable(runs),
    "",
    ...runs
      .filter((r) => (r.pickerFailed ?? 0) > 0)
      .map((r) => `> ⚠ ${r.tier} ${r.mode}#${r.run}: the decision model failed to pick tool groups in ${r.pickerFailed} of ${r.outcomes.length} chats (Ollama stopped or slow), so those fell back to keywords and usually spent a load_tools round. Not comparable with runs where it worked.\n`),
    "## Every run",
    "",
    "| Tier | Mode | Run | Correct | Input tokens | Output tokens | Model calls | Tool calls | SQL | History | Map shown | Time (total) | Time (median) | Cost |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...runs.map((r) => {
      const s = summarise(r.outcomes);
      return `| ${r.tier} | ${r.mode} | ${r.run} | ${s.correct}/${s.questions} | ${k(s.inputTokens)} | ${k(s.outputTokens)} | ${s.llmCalls} | ${s.toolCalls} | ${s.sqlCalls} | ${s.historyCalls} | ${r.mapShown ?? "—"} | ${secs(s.totalMs)} | ${secs(s.medianMs)} | ${s.costUsd === null ? "—" : `$${s.costUsd.toFixed(2)}`} |`;
    }),
  ];
  for (const tier of [...new Set(runs.map((r) => r.tier))]) {
    const tr = runs.filter((r) => r.tier === tier);
    lines.push(
      "",
      `## Per question: ${tier}`,
      "",
      "| Question | Expected | " + tr.map((r) => `${r.mode}#${r.run}`).join(" | ") + " |",
      "|---|---|" + tr.map(() => "---").join("|") + "|",
    );
    const ids = [...new Set(tr.flatMap((r) => r.outcomes.map((o) => o.question)))];
    for (const id of ids) {
      const cells = tr.map((r) => {
        const o = r.outcomes.find((x) => x.question === id);
        if (!o) return "";
        return `${o.correct ? "✓" : "✗"} ${secs(o.ms)} · ${k(o.inputTokens)} in · ${o.toolCalls} tools${o.guessed?.failed ? ` · ${o.guessed.failed} unknown names` : ""}${o.pauses ? ` · paused ${o.pauses}×` : ""}${o.ended === "done" ? "" : ` · ${o.ended}`}${o.pii ? ` · pii ${piiCell(o.pii)}` : ""}`;
      });
      // Groups rebuilt from a console log don't carry the expected answer; take it from one that does.
      const exp = tr.flatMap((r) => r.outcomes).find((x) => x.question === id && Number.isFinite(x.expected.value))?.expected;
      const shownExp = exp ? `${exp.text ? `${exp.text} ` : ""}${Number.isFinite(exp.value) ? exp.value : ""}` : (tr[0].tier === "recall" ? TIERS.recall.find((q) => q.id === id)?.recall?.must.join(" + ") ?? "" : "");
      lines.push(`| ${id} | ${shownExp.trim()} | ${cells.join(" | ")} |`);
    }
  }
  lines.push("", "## Answers that were marked wrong", "");
  for (const r of runs) {
    for (const o of r.outcomes.filter((x) => !x.correct)) {
      lines.push(`- **${r.tier} ${r.mode}#${r.run} ${o.question}** (expected ${o.expected.text ?? ""}${Number.isFinite(o.expected.value) ? ` ${o.expected.value}` : ""};${o.ended}${o.error ? `: ${o.error}` : ""}): ${o.answer.replace(/\s+/g, " ").slice(0, 400) || "(no answer)"}`);
    }
  }
  return lines.join("\n") + "\n";
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  const snapshot = opt.snapshot ? snapshotAgentCore() : null;
  if (snapshot) serverCwd = snapshot;
  const fixtureRoot = mkdtempSync(join(tmpdir(), "rye-bench-shop-"));
  // The basic and memory tiers see only the shop; the hard tier gets its own copy with the other databases, and
  // the pii tier one whose customers have names, emails and phones.
  const fixtureDirs = {} as Record<Tier, string>;
  for (const tier of opt.tiers) {
    const dir = join(fixtureRoot, tier === "hard" || tier === "pii" ? tier : "shop");
    if (!existsSync(dir)) {
      buildShop(dir);
      if (tier === "hard") buildHard(dir);
      if (tier === "pii") buildPii(dir);
    }
    fixtureDirs[tier] = dir;
  }
  const expected = new Map(opt.tiers.map((t) => [t, expectedAnswers(fixtureDirs[t], TIERS[t])] as const));
  const picked = (t: Tier) => TIERS[t].filter((_, i) => !opt.questions || opt.questions.has(i + 1));
  const started = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const meta = { started, label: opt.label, model: opt.model, decision: opt.decision, runs: opt.runs, tiers: opt.tiers, questions: opt.questions ? [...opt.questions].join(",") : "all", modes: opt.modes, snapshot: Boolean(snapshot) };
  console.log(`Investigation benchmark: tiers ${opt.tiers.join(", ")}, modes ${opt.modes.join(", ")}, ${opt.runs} run(s)${opt.model ? `, model ${opt.model}` : ""}.`);

  // Picking up a run that stopped: its finished groups are kept and not asked again.
  const runs: ModeRun[] = opt.resume ? loadRuns(opt.resume) : [];
  if (opt.resume) console.log(`Resuming: ${runs.length} finished group(s) from ${opt.resume}.`);
  const done = new Set(runs.map((r) => `${r.tier}|${r.mode}|${r.run}`));

  // The report is written after every group, so a run that stops part-way keeps what it measured.
  const outDir = join(import.meta.dir, "..", "results");
  mkdirSync(outDir, { recursive: true });
  const base = join(outDir, `${started.replace(/[:]/g, "-")}${opt.label ? `-${opt.label}` : ""}`);
  const save = () => {
    writeFileSync(`${base}.json`, JSON.stringify({ meta, runs: runs.map((r) => ({ ...r, summary: summarise(r.outcomes) })) }, null, 2));
    writeFileSync(`${base}.md`, markdown(runs, meta));
  };

  const servers: Server[] = [];
  const cleanup = () => {
    for (const s of servers) {
      s.proc.kill();
      if (!opt.keep) for (const d of s.dirs) rmSync(d, { recursive: true, force: true });
    }
    if (!opt.keep) rmSync(fixtureRoot, { recursive: true, force: true });
    if (snapshot) rmSync(snapshot, { recursive: true, force: true });
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });

  try {
    for (let run = 1; run <= opt.runs; run++) {
      for (const tier of opt.tiers) {
        for (const mode of opt.modes) {
          if (done.has(`${tier}|${mode}|${run}`)) continue;
          // The recall tier runs only its own arms, and its arms only it.
          if ((tier === "recall") !== Boolean(recallArm(mode))) continue;
          // A fresh server and data directory per tier, mode and run: nothing learned in one carries into another.
          let server: Server;
          try {
            server = await startServer(fixtureDirs[tier], mode, opt.decision, tier);
          } catch (err) {
            // One server that won't start loses its group, not the whole run (--resume can fill it in later).
            console.log(`  [${tier} ${mode}#${run}] skipped: ${err instanceof Error ? err.message : String(err)}`);
            continue;
          }
          servers.push(server);
          if (tier === "recall") {
            try {
              const note = await prepareRecall(server, mode);
              if (note) console.log(`  [${tier} ${mode}#${run}] ⚠ ${note}`);
            } catch (err) {
              console.log(`  [${tier} ${mode}#${run}] skipped: ${err instanceof Error ? err.message : String(err)}`);
              server.proc.kill();
              continue;
            }
          }
          const outcomes: Outcome[] = [];
          for (const q of picked(tier)) {
            const o = await ask(server, q, expected.get(tier)!.get(q.id)!, opt.model);
            outcomes.push(o);
            const used = Object.entries(o.tools).map(([t, c]) => `${t.replace(/_tool$/, "")}×${c}`).join(" ");
            console.log(`  [${tier} ${mode}#${run}] ${o.correct ? "✓" : "✗"} ${q.id.padEnd(28)} ${secs(o.ms).padStart(7)}  ${k(o.inputTokens).padStart(6)} in ${k(o.outputTokens).padStart(5)} out  ${o.llmCalls} calls  ${used}${o.pauses ? ` [paused ${o.pauses}×]` : ""}${o.guessed?.failed ? `  {unknown names ${guessCell(o.guessed)}}` : ""}${o.ended === "done" ? "" : `  (${o.ended}${o.error ? `: ${o.error.slice(0, 120)}` : ""})`}${o.pii ? `  {pii ${piiCell(o.pii)}}` : ""}`);
          }
          server.proc.kill();
          await server.proc.exited;
          // A question that didn't end normally: keep the server's logs beside the report, since its directory is deleted.
          if (outcomes.some((o) => o.ended !== "done")) {
            for (const [from, suffix] of [[server.logFile, "server.log"], [join(server.dirs[0], "server.err.log"), "server.err.log"]] as const) {
              if (existsSync(from)) copyFileSync(from, `${base}-${tier}-${mode}-${run}-${suffix}`);
            }
            console.log(`  [${tier} ${mode}#${run}] kept the server's logs: ${base}-${tier}-${mode}-${run}-server.log`);
          }
          const mapShown = mapExposures(server);
          const pickerFailed = outcomes.filter((o) => o.toolPickFallback).length;
          runs.push({ tier, mode, run, outcomes, mapShown, pickerFailed });
          if (mapShown !== null) console.log(`  [${tier} ${mode}#${run}] map shown ${mapShown}`);
          if (pickerFailed > 0) console.log(`  [${tier} ${mode}#${run}] ⚠ the decision model failed to pick tools in ${pickerFailed} chat(s) (is Ollama running?); not comparable with groups where it worked`);
          if (opt.keep) console.log(`  kept: ${server.dirs.join(", ")}`);
          save();
        }
      }
    }
  } finally {
    cleanup();
  }

  save();
  console.log(`\n${markdown(runs, meta).split("## Every run")[0].trim()}\n\nFull report: ${base}.md`);
}

if (import.meta.main) await main();
