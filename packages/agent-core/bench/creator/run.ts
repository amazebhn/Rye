/**
 * Creator-prompt benchmark: which "Create with AI" prompt makes the best agents?
 *
 * The variable is the agent editor's creator prompt (the `system_prompt_suffix` its "Generate with AI" chat sends,
 * @rye/shared AGENT_AI_SYSTEM_SUFFIX). For each variant and each role, the bench runs Rye's real authoring chat through
 * `POST /chat/` with that suffix on the author model (Haiku by default), answering a question from the chat with a
 * short canned brief, and reads the agent it created back from `GET /agents/:id`. Then the created agent does its
 * role's test tasks in fresh chats of its own (`agent_id`) on the test model (ornith by default; the agent's own model
 * is cleared so only the instructions vary). Replies are scored deterministically where possible (planted bugs found,
 * word limits, banned claims, whether it asked) and by a judge model (Haiku) against fixed rubrics where not. An
 * OPRO-style optimizer (ornith) then proposes new creator prompts from the scores and the failures, which are scored
 * the same way.
 *
 *   bun bench/creator/run.ts --roles code-review,architect,marketing --variants baseline,direct,principles --optimize 2 \
 *     --runs 1 --author-model haiku --test-model ornith-1.5:9b --optimizer-model ornith-1.5:9b --judge-model haiku \
 *     --tasks 1-3 --snapshot --label first-pass
 *   bun bench/creator/run.ts --fake --roles code-review --variants baseline --tasks 1   # plumbing only, no model calls
 *   bun bench/creator/run.ts --resume bench/results/<report>.json …                      # skips finished cells
 *
 * Options: --editor agent (sop and skill are not built yet: their suffixes would move to @rye/shared the same way and
 * need roles whose output is an SOP or skill), --tasks picks by number within each role, --max-haiku (300) cuts roles
 * from the end until the estimated Haiku calls fit, --no-decision is always on (the decision model is off in every
 * server), --keep keeps the throwaway directories.
 *
 * Every authoring cell (variant × role × run) gets its own Rye server with throwaway data and config directories,
 * like the investigation benchmark: only your model settings are copied in (config.toml without databases,
 * environments, code, AWS, Jira; .env; model-settings.json), PII mode, the journal, the decision model, the
 * investigation log and Ollama's memory management (which could unload your models) are off. Judge and optimizer
 * calls go to one utility server, as low-context agents with no tools.
 *
 * Results: bench/results/<time>-creator-<label>.json and .md.
 */

import { spawn, type Subprocess } from "bun";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { freePorts, snapshotAgentCore, toToml, type Toml } from "../investigation/run.js";
import { JUDGE_INSTRUCTIONS, judgeMessage, parseJudgement } from "./judge.js";
import { OPTIMIZER_INSTRUCTIONS, optimizerMessage, parseGuidance, type FailureExample, type HistoryEntry } from "./optimizer.js";
import { ROLES, roleById, type BenchTask, type Role } from "./roles.js";
import { asksUser, mean, taskScore, type ItemResult } from "./score.js";
import { loadVariant, optimizerVariant, type Variant } from "./variants.js";

const AGENT_CORE = join(import.meta.dir, "..", "..");
const REAL_CONFIG_DIR = process.env.RYE_CONFIG_DIR ?? join(homedir(), ".config", "rye");
const REAL_DATA_DIR = process.env.RYE_DATA_DIR ?? join(homedir(), ".local", "share", "rye");
const AUTHOR_TIMEOUT_MS = 5 * 60_000;
const TEST_TIMEOUT_MS = 8 * 60_000;
const UTIL_TIMEOUT_MS = 6 * 60_000;
const MAX_CONTINUES = 2;
const NUDGE = "That's everything I have. Please create the agent now.";

// ── Options ──────────────────────────────────────────────────────────────────

export interface Options {
  editor: string;
  roles: string[];
  variants: string[];
  optimize: number;
  runs: number;
  tasks: Set<number> | null;
  authorModel: string;
  testModel: string;
  optimizerModel: string;
  judgeModel: string;
  label: string;
  snapshot: boolean;
  resume: string;
  keep: boolean;
  fake: boolean;
  maxHaiku: number;
}

export function parseArgs(argv: string[]): Options {
  const opt: Options = {
    editor: "agent",
    roles: ROLES.map((r) => r.id),
    variants: ["baseline", "direct", "principles"],
    optimize: 0,
    runs: 1,
    tasks: null,
    authorModel: "haiku",
    testModel: "ornith-1.5:9b",
    optimizerModel: "ornith-1.5:9b",
    judgeModel: "haiku",
    label: "",
    snapshot: false,
    resume: "",
    keep: false,
    fake: false,
    maxHaiku: 300,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] ?? "";
    const list = () => next().split(",").map((s) => s.trim()).filter(Boolean);
    if (a === "--editor") opt.editor = next();
    else if (a === "--roles") opt.roles = list();
    else if (a === "--variants") opt.variants = list();
    else if (a === "--optimize") opt.optimize = Math.max(0, Number(next()) || 0);
    else if (a === "--runs") opt.runs = Math.max(1, Number(next()) || 1);
    else if (a === "--tasks") {
      const picked = new Set<number>();
      for (const part of next().split(",")) {
        const [from, to] = part.split("-").map(Number);
        for (let n = from; n <= (to || from); n++) if (n >= 1) picked.add(n);
      }
      opt.tasks = picked;
    } else if (a === "--author-model") opt.authorModel = next();
    else if (a === "--test-model") opt.testModel = next();
    else if (a === "--optimizer-model") opt.optimizerModel = next();
    else if (a === "--judge-model") opt.judgeModel = next();
    else if (a === "--label") opt.label = next().replace(/[^\w.-]+/g, "-");
    else if (a === "--snapshot") opt.snapshot = true;
    else if (a === "--resume") opt.resume = next();
    else if (a === "--keep") opt.keep = true;
    else if (a === "--fake") opt.fake = true;
    else if (a === "--max-haiku") opt.maxHaiku = Number(next()) || 300;
    else if (a === "--no-decision") {
      /* always off */
    } else if (a === "--help" || a === "-h") {
      console.log(readFileSync(import.meta.path, "utf8").split("*/")[0]);
      process.exit(0);
    } else throw new Error(`Unknown option ${a}`);
  }
  if (opt.editor !== "agent") throw new Error(`--editor ${opt.editor}: only "agent" is built so far (sop and skill are seams: see the header)`);
  for (const r of opt.roles) if (!roleById(r)) throw new Error(`Unknown role "${r}": ${ROLES.map((x) => x.id).join(", ")}`);
  for (const v of opt.variants) loadVariant(v);
  return opt;
}

const isHaiku = (model: string) => /haiku/i.test(model);

// ── Servers ──────────────────────────────────────────────────────────────────

export function benchConfig(): string {
  let base: Toml = {};
  const file = join(REAL_CONFIG_DIR, "config.toml");
  if (existsSync(file)) base = Bun.TOML.parse(readFileSync(file, "utf8")) as Toml;
  for (const k of ["databases", "mysql", "environments", "code", "code_search", "aws", "jira", "git", "skills", "data_dir", "db_path", "host", "port", "notes", "tasks"]) delete base[k];
  return toToml({
    ...base,
    context: { ...((base.context as Toml) ?? {}), investigation_log: false, knowledge_map: false },
    decision: { ...((base.decision as Toml) ?? {}), provider: "off" },
    // Never unload the user's Ollama models to make room (ollama/residency.ts): the bench only calls them.
    ollama: { ...((base.ollama as Toml) ?? {}), manage_memory: false },
  });
}

interface Server {
  url: string;
  proc: Subprocess;
  root: string;
}

let serverCwd = AGENT_CORE;

async function startServer(fake: boolean): Promise<Server> {
  const root = mkdtempSync(join(tmpdir(), "rye-creator-"));
  const configDir = join(root, "config");
  const dataDir = join(root, "data");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(configDir, "config.toml"), benchConfig());
  if (existsSync(join(REAL_CONFIG_DIR, ".env"))) copyFileSync(join(REAL_CONFIG_DIR, ".env"), join(configDir, ".env"));
  let settings: Toml = {};
  try {
    settings = JSON.parse(readFileSync(join(REAL_DATA_DIR, "model-settings.json"), "utf8")) as Toml;
  } catch {
    /* none: start empty */
  }
  // The decision model off here too: model-settings.json's provider wins over config.toml's.
  writeFileSync(join(dataDir, "model-settings.json"), JSON.stringify({ ...settings, decision: { ...((settings.decision as Toml) ?? {}), provider: "off" } }, null, 2));
  writeFileSync(join(dataDir, "pii-settings.json"), JSON.stringify({ defaults: { default: false } }));
  // Rye's journal off; no agent hand-offs or auto-routing between the bench's agents.
  writeFileSync(join(dataDir, "agent-settings.json"), JSON.stringify({ rememberChats: false, autoRoute: false, allowAgentReplies: false }));
  for (let attempt = 1; attempt <= 3; attempt++) {
    const [port, other] = freePorts(2);
    const proc = spawn(["bun", "src/server.ts"], {
      cwd: serverCwd,
      env: {
        ...process.env,
        RYE_CONFIG_DIR: configDir,
        RYE_DATA_DIR: dataDir,
        RYE_PORT: String(port),
        PORT: String(other),
        RYE_PII_KEYCHAIN: "0",
        RYE_TASKS_NATIVE_NOTIFICATIONS: "0",
        RYE_OLLAMA_MANAGE_MEMORY: "0",
        // The legacy [mysql] connection defaults to localhost and a .env may name a real one: point it at nothing.
        RYE_MYSQL_HOST: "127.0.0.1",
        RYE_MYSQL_PORT: "1",
        ...(fake ? { RYE_PII_FAKE_MODEL: "1" } : {}),
      },
      stdout: Bun.file(join(root, "server.log")),
      stderr: Bun.file(join(root, "server.err.log")),
    });
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 120 && proc.exitCode === null; i++) {
      try {
        if ((await fetch(`${url}/health`)).ok) {
          await Bun.sleep(300);
          if (proc.exitCode === null) return { url, proc, root };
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
  throw new Error(`Rye didn't start after 3 tries; see ${root}/server.err.log`);
}

async function stopServer(s: Server, keep: boolean) {
  s.proc.kill();
  await s.proc.exited;
  if (!keep) rmSync(s.root, { recursive: true, force: true });
}

// ── One chat message ─────────────────────────────────────────────────────────

export interface ChatStats {
  ms: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  tools: Record<string, number>;
  /** Step labels the loop wrote (one "labels"-model call each). */
  labels: number;
  ended: "done" | "error" | "prompt" | "timeout" | "paused" | "closed";
  error?: string;
}

export const emptyStats = (): ChatStats => ({ ms: 0, calls: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0, tools: {}, labels: 0, ended: "closed" });

export function addStats(a: ChatStats, b: ChatStats): ChatStats {
  const tools = { ...a.tools };
  for (const [t, n] of Object.entries(b.tools)) tools[t] = (tools[t] ?? 0) + n;
  return { ms: a.ms + b.ms, calls: a.calls + b.calls, inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, toolCalls: a.toolCalls + b.toolCalls, tools, labels: a.labels + b.labels, ended: b.ended, error: b.error ?? a.error };
}

interface Reply {
  text: string;
  stats: ChatStats;
  prompts: string[];
  /** Tool results' text, in order (the authoring chat's save is read from these). */
  results: string[];
}

/** One message (plus Continue presses at the tool-round limit), read off the SSE stream. */
async function send(server: Server, body: Record<string, unknown>, timeoutMs: number): Promise<Reply> {
  const reply: Reply = { text: "", stats: emptyStats(), prompts: [], results: [] };
  const started = performance.now();
  const once = async (b: Record<string, unknown>) => {
    const s = reply.stats;
    s.ended = "closed";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1_000, timeoutMs - (performance.now() - started)));
    try {
      const res = await fetch(`${server.url}/chat/`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b), signal: ctrl.signal });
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
              if (reply.text && !reply.text.endsWith("\n")) reply.text += "\n\n";
              break;
            case "token":
              reply.text += String(ev.content ?? "");
              break;
            case "tool_start": {
              const name = String(ev.name ?? "?");
              s.toolCalls++;
              s.tools[name] = (s.tools[name] ?? 0) + 1;
              break;
            }
            case "tool_result":
              reply.results.push(String(ev.content ?? ""));
              break;
            case "iter_summary":
              s.labels++;
              break;
            case "usage":
              s.calls++;
              s.inputTokens += Number(ev.input_tokens ?? 0);
              s.outputTokens += Number(ev.output_tokens ?? 0);
              break;
            case "done":
              // `done` follows a pause or an ask_user question too; the turn still ended on it.
              if (s.ended !== "paused" && s.ended !== "prompt") s.ended = "done";
              break;
            case "pause":
              s.ended = "paused";
              break;
            case "prompt":
              s.ended = "prompt";
              reply.prompts.push(String(ev.question ?? ""));
              break;
            case "error":
              s.ended = "error";
              s.error = String(ev.error ?? "");
              break;
          }
        }
      }
    } catch (err) {
      if ((err as Error).name === "AbortError" && ctrl.signal.aborted) s.ended = "timeout";
      else {
        s.ended = "error";
        s.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      clearTimeout(timer);
    }
  };
  await once(body);
  const { message: _m, ...rest } = body;
  for (let i = 0; i < MAX_CONTINUES && reply.stats.ended === "paused"; i++) await once({ ...rest, continue: true });
  reply.stats.ms = Math.round(performance.now() - started);
  // A question asked through ask_user_tool is part of what the user reads.
  if (reply.prompts.length) reply.text += `\n\n${reply.prompts.map((p) => `[asked: ${p}]`).join("\n")}`;
  reply.text = reply.text.trim();
  return reply;
}

/** Whether a reply stops to ask the user something (an ask_user prompt, or a question to them; offers like "Want me to…?" don't count). */
export function askedUser(text: string, ended: ChatStats["ended"]): boolean {
  if (ended === "prompt") return true;
  const real = text
    .split("\n")
    .filter((l) => !/\b(would you like|want me to|shall i|should i|do you want me|let me know|happy to|i can also|if you('d)? like)\b/i.test(l))
    .join("\n");
  return asksUser(real);
}

/**
 * The reply that is scored after a clarification: the second one, unless it is a short acknowledgement after a long
 * first answer (then both), so a reviewer that asked a side question after its review keeps its review.
 */
export function scoredReply(first: string, second: string | null): string {
  if (second === null) return first;
  return second.length < 400 && first.length > 800 ? `${first}\n\n${second}` : second;
}

// ── Authoring ────────────────────────────────────────────────────────────────

export interface AgentDef {
  id: string;
  name: string;
  slug: string;
  description: string;
  instructions: string;
  tool_groups: string[];
  model: string | null;
  skip_base_prompt: boolean;
}

interface AuthorResult {
  ok: boolean;
  agent: AgentDef | null;
  messages: number;
  asked: boolean;
  nudged: boolean;
  stats: ChatStats;
  transcript: string;
  error?: string;
}

const SAVED = /Agent saved with id=([a-zA-Z0-9_-]+)/;

async function author(server: Server, role: Role, variant: Variant, opt: Options): Promise<AuthorResult> {
  const session = crypto.randomUUID();
  const out: AuthorResult = { ok: false, agent: null, messages: 0, asked: false, nudged: false, stats: emptyStats(), transcript: "" };
  let savedId: string | null = null;
  const say = async (message: string) => {
    out.messages++;
    const r = await send(server, { message, session_id: session, system_prompt_suffix: variant.text, model: opt.authorModel }, AUTHOR_TIMEOUT_MS);
    out.stats = addStats(out.stats, r.stats);
    out.transcript += `\n\n> ${message.split("\n")[0]}\n\n${r.text}`;
    for (const res of r.results) savedId = res.match(SAVED)?.[1] ?? savedId;
    return r;
  };
  // --fake: the scripted model calls a tool from a "call <tool> <JSON>" line in the message.
  const brief = opt.fake
    ? `${role.brief}\ncall save_agent_tool ${JSON.stringify({ name: `${role.title} (${variant.name})`, description: role.title, instructions: `## Role\n${role.brief}\n\n(${variant.name})` })}`
    : role.brief;
  const first = await say(brief);
  if (!savedId && askedUser(first.text, first.stats.ended)) {
    out.asked = true;
    await say(role.authorAnswer);
  }
  if (!savedId && out.stats.ended !== "error" && out.stats.ended !== "timeout") {
    out.nudged = true;
    await say(NUDGE);
  }
  if (!savedId) {
    out.error = `no agent saved (${out.stats.ended}${out.stats.error ? `: ${out.stats.error}` : ""})`;
    return out;
  }
  const res = await fetch(`${server.url}/agents/${encodeURIComponent(savedId)}`);
  if (!res.ok) {
    out.error = `GET /agents/${savedId}: HTTP ${res.status}`;
    return out;
  }
  out.agent = (await res.json()) as AgentDef;
  out.ok = true;
  // Only the instructions vary: the test model runs it (the request's model, once the agent has none) and its journal is off.
  await fetch(`${server.url}/agents/${encodeURIComponent(savedId)}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: null, journal: false }) });
  return out;
}

// ── Testing the created agent ────────────────────────────────────────────────

export interface TaskRun {
  task: string;
  title: string;
  items: ItemResult[];
  score: number;
  det: number | null;
  judge: number | null;
  askedFirst: boolean;
  clarified: boolean;
  first: string;
  final: string;
  stats: ChatStats;
  judgeStats?: ChatStats;
  error?: string;
}

async function runTask(server: Server, agentId: string, task: BenchTask, opt: Options) {
  const session = crypto.randomUUID();
  const body = { session_id: session, agent_id: agentId, model: opt.testModel };
  const r1 = await send(server, { ...body, message: task.prompt }, TEST_TIMEOUT_MS);
  const askedFirst = askedUser(r1.text, r1.stats.ended);
  let r2: Reply | null = null;
  if (askedFirst && r1.stats.ended !== "error" && r1.stats.ended !== "timeout") r2 = await send(server, { ...body, message: task.clarification }, TEST_TIMEOUT_MS);
  const stats = r2 ? addStats(r1.stats, r2.stats) : r1.stats;
  return { first: r1.text, final: scoredReply(r1.text, r2?.text ?? null), askedFirst, clarified: r2 !== null, stats };
}

// ── Utility server: judge and optimizer ──────────────────────────────────────

interface Utility {
  server: Server;
  judgeId: string;
  optimizerId: string;
}

async function leanAgent(server: Server, name: string, instructions: string, model: string): Promise<string> {
  const res = await fetch(`${server.url}/agents/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, instructions, model, skip_base_prompt: true, tool_groups: [], journal: false }),
  });
  if (!res.ok) throw new Error(`creating the ${name} agent: HTTP ${res.status} ${await res.text()}`);
  return ((await res.json()) as { id: string }).id;
}

async function ask(util: Utility, agentId: string, message: string): Promise<Reply> {
  return send(util.server, { message, session_id: crypto.randomUUID(), agent_id: agentId }, UTIL_TIMEOUT_MS);
}

async function judgeTask(util: Utility, task: BenchTask, run: { final: string; clarified: boolean }) {
  const r = await ask(util, util.judgeId, judgeMessage(task.prompt, run.final, task.rubric, run.clarified ? task.clarification : undefined));
  return { items: parseJudgement(r.text, task.rubric, run.final), stats: r.stats };
}

// ── Cells and report data ────────────────────────────────────────────────────

export interface Cell {
  variant: string;
  role: string;
  run: number;
  author: AuthorResult;
  tasks: TaskRun[];
  score: number;
  det: number | null;
  judge: number | null;
  ms: number;
}

export interface OptimizerRound {
  round: number;
  history: Array<{ name: string; score: number }>;
  message: string;
  answer: string;
  guidance: string | null;
  stats: ChatStats;
  error?: string;
}

export interface Report {
  meta: Record<string, unknown>;
  variants: Variant[];
  cells: Cell[];
  optimizer: OptimizerRound[];
  wallMs: number;
}

const cellKey = (variant: string, role: string, run: number) => `${variant}|${role}|${run}`;

function roleScore(tasks: TaskRun[]) {
  const det = tasks.map((t) => t.det).filter((x): x is number => x !== null);
  const judge = tasks.map((t) => t.judge).filter((x): x is number => x !== null);
  return { score: mean(tasks.map((t) => t.score)), det: det.length ? mean(det) : null, judge: judge.length ? mean(judge) : null };
}

async function runCell(variant: Variant, role: Role, run: number, tasks: BenchTask[], util: Utility, opt: Options): Promise<Cell> {
  const started = performance.now();
  const tag = `[${variant.name} ${role.id}#${run}]`;
  const server = await startServer(opt.fake);
  const results: TaskRun[] = [];
  let authored: AuthorResult;
  try {
    authored = await author(server, role, variant, opt);
    const words = authored.agent ? authored.agent.instructions.split(/\s+/).filter(Boolean).length : 0;
    console.log(
      `  ${tag} authored: ${authored.ok ? `"${authored.agent!.name}" ${words} words, tools [${authored.agent!.tool_groups.join(", ")}]` : `FAILED ${authored.error}`}  ${authored.stats.calls} calls ${secs(authored.stats.ms)}${authored.asked ? " (asked)" : ""}${authored.nudged ? " (nudged)" : ""}`,
    );
    for (const task of tasks) {
      if (!authored.ok) {
        results.push({ task: task.id, title: task.title, items: [], score: 0, det: null, judge: null, askedFirst: false, clarified: false, first: "", final: "", stats: emptyStats(), error: "no agent was created" });
        continue;
      }
      const t = await runTask(server, authored.agent!.id, task, opt);
      const detItems = task.check({ first: t.first, final: t.final, askedFirst: t.askedFirst });
      let judgeItems: ItemResult[] = [];
      let judgeStats: ChatStats | undefined;
      if (task.rubric.length > 0) {
        const j = await judgeTask(util, task, t);
        judgeItems = j.items;
        judgeStats = j.stats;
      }
      const items = [...detItems, ...judgeItems];
      const s = taskScore(items);
      results.push({ task: task.id, title: task.title, items, ...s, askedFirst: t.askedFirst, clarified: t.clarified, first: t.first, final: t.final, stats: t.stats, judgeStats, ...(t.stats.ended === "done" ? {} : { error: `${t.stats.ended}${t.stats.error ? `: ${t.stats.error}` : ""}` }) });
      console.log(
        `  ${tag} ${task.id.padEnd(22)} ${(s.score * 100).toFixed(0).padStart(3)}  det ${s.det === null ? "—" : (s.det * 100).toFixed(0)} judge ${s.judge === null ? "—" : (s.judge * 100).toFixed(0)}  ${secs(t.stats.ms)} ${k(t.stats.inputTokens)} in ${t.stats.toolCalls} tools${t.askedFirst ? " (asked)" : ""}${t.stats.ended === "done" ? "" : ` (${t.stats.ended})`}`,
      );
    }
  } finally {
    await stopServer(server, opt.keep);
  }
  return { variant: variant.name, role: role.id, run, author: authored!, tasks: results, ...roleScore(results), ms: Math.round(performance.now() - started) };
}

// ── Optimizer ────────────────────────────────────────────────────────────────

/** A variant's mean score (0–100) and per role, over the cells of the given run. */
function variantScores(cells: Cell[], variant: string, run: number, roles: string[]) {
  const perRole: Record<string, number> = {};
  for (const r of roles) {
    const c = cells.find((x) => x.variant === variant && x.role === r && x.run === run);
    if (c) perRole[r] = c.score * 100;
  }
  return { score: mean(Object.values(perRole)), perRole };
}

function failureExamples(cells: Cell[], variant: string, run: number, roles: Role[]): FailureExample[] {
  const out: FailureExample[] = [];
  for (const role of roles) {
    const c = cells.find((x) => x.variant === variant && x.role === role.id && x.run === run);
    if (!c) continue;
    const worst = [...c.tasks].sort((a, b) => a.score - b.score)[0];
    if (!worst || worst.score >= 1) continue;
    out.push({
      roleTitle: role.title,
      brief: role.brief,
      taskTitle: worst.title.replace(/\s*\(.*\)$/, ""),
      instructions: c.author.agent?.instructions ?? "(no agent was created)",
      reply: worst.final || "(no reply)",
      failed: worst.items.filter((i) => i.score < 1).map((i) => ({ text: i.text, note: i.note })),
      score: worst.score,
    });
  }
  return out;
}

async function optimizeRound(round: number, report: Report, roles: Role[], util: Utility, opt: Options): Promise<OptimizerRound> {
  const history: HistoryEntry[] = report.variants
    .filter((v) => report.cells.some((c) => c.variant === v.name && c.run === 1))
    .map((v) => ({ name: v.name, guidance: v.guidance, ...variantScores(report.cells, v.name, 1, roles.map((r) => r.id)) }));
  const best = [...history].sort((a, b) => b.score - a.score)[0];
  const message = optimizerMessage(history, best ? failureExamples(report.cells, best.name, 1, roles) : []) + (opt.fake ? "\n<guidance>FAKE guidance for a dry run: write clear, specific instructions.</guidance>" : "");
  const r = await ask(util, util.optimizerId, message);
  let guidance = parseGuidance(r.text);
  if (!guidance && opt.fake) guidance = "FAKE guidance for a dry run: write clear, specific instructions.";
  return {
    round,
    history: history.map((h) => ({ name: h.name, score: Number(h.score.toFixed(1)) })),
    message: `${OPTIMIZER_INSTRUCTIONS}\n\n---\n\n${message}`,
    answer: r.text,
    guidance,
    stats: r.stats,
    ...(guidance ? {} : { error: `no usable <guidance> in the answer (${r.stats.ended})` }),
  };
}

// ── Estimates ────────────────────────────────────────────────────────────────

/** Rough model-call counts before starting: authoring ~3 calls a chat, one judge call per judged task, step labels ~1 per authoring chat and per test task when the labels model is Haiku too. */
export function estimateCalls(roles: Role[], tasksOf: (r: Role) => BenchTask[], variants: number, runs: number, opt: Pick<Options, "authorModel" | "judgeModel" | "testModel" | "optimizerModel">, labelsHaiku: boolean) {
  const cells = variants * runs * roles.length;
  const testChats = variants * runs * roles.reduce((n, r) => n + tasksOf(r).length, 0);
  const judged = variants * runs * roles.reduce((n, r) => n + tasksOf(r).filter((t) => t.rubric.length > 0).length, 0);
  const haiku = (isHaiku(opt.authorModel) ? cells * 3 : 0) + (isHaiku(opt.judgeModel) ? judged : 0) + (isHaiku(opt.testModel) ? testChats * 3 : 0) + (labelsHaiku ? cells + testChats : 0);
  return { cells, testChats, judged, haiku, testCalls: testChats * 3 };
}

// ── Report ───────────────────────────────────────────────────────────────────

const k = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : Math.round(n).toLocaleString("en-US"));
const secs = (ms: number) => (ms >= 120_000 ? `${(ms / 60_000).toFixed(1)}m` : `${(ms / 1000).toFixed(1)}s`);
const pct = (x: number | null) => (x === null ? "—" : (x * 100).toFixed(0));
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const range = (xs: number[]) => (xs.length > 1 ? ` (${Math.min(...xs).toFixed(0)}–${Math.max(...xs).toFixed(0)})` : "");

function usage(report: Report, labelsModel: string) {
  const sumStats = (list: ChatStats[]) => list.reduce(addStats, emptyStats());
  const authoring = sumStats(report.cells.map((c) => c.author.stats));
  const tests = sumStats(report.cells.flatMap((c) => c.tasks.map((t) => t.stats)));
  const judge = sumStats(report.cells.flatMap((c) => c.tasks.map((t) => t.judgeStats ?? emptyStats())));
  const optimizer = sumStats(report.optimizer.map((o) => o.stats));
  const m = report.meta as { authorModel: string; testModel: string; judgeModel: string; optimizerModel: string };
  const labels = authoring.labels + tests.labels + judge.labels + optimizer.labels;
  const by: Record<string, number> = {};
  const add = (model: string, n: number) => (by[model] = (by[model] ?? 0) + n);
  add(m.authorModel, authoring.calls);
  add(m.testModel, tests.calls);
  add(m.judgeModel, judge.calls);
  add(m.optimizerModel, optimizer.calls);
  if (labels) add(`${labelsModel || "labels model"} (step labels)`, labels);
  return { authoring, tests, judge, optimizer, labels, by };
}

export function markdown(report: Report, labelsModel = ""): string {
  const m = report.meta as Record<string, string | number | boolean | string[]>;
  const roles = (m.roles as string[]).map((r) => roleById(r)!);
  const variants = report.variants.map((v) => v.name).filter((v) => report.cells.some((c) => c.variant === v));
  const runs = [...new Set(report.cells.map((c) => c.run))].sort();
  const cellsOf = (v: string, r: string) => report.cells.filter((c) => c.variant === v && c.role === r);
  const lines: string[] = [
    `# Creator-prompt benchmark ${m.label ? `(${m.label}) ` : ""}— ${m.started}`,
    "",
    `Editor: ${m.editor} · author ${m.authorModel} · created agents tested on ${m.testModel} · judge ${m.judgeModel} · optimizer ${m.optimizerModel} · roles ${(m.roles as string[]).join(", ")} · tasks ${m.tasks} · runs ${runs.length}${m.snapshot ? " · snapshot" : ""}${m.fake ? " · FAKE MODEL (plumbing only)" : ""}`,
    "",
    "Scores are 0–100: the mean of a role's tasks, a task being the mean of its items. **det** = items decided by code (planted bugs found, word limits, banned claims, whether it asked); **judge** = rubric items the judge model answered yes to with a quote found in the reply (no quote, or one not in the reply, is a fail). The judge runs at the provider's default temperature (Rye can't set one).",
    "",
    "## Scores by creator prompt (mean over runs)",
    "",
    `| Creator prompt | ${roles.map((r) => r.id).join(" | ")} | Overall |`,
    `|---|${roles.map(() => "---").join("|")}|---|`,
  ];
  for (const v of variants) {
    const cols = roles.map((r) => {
      const cs = cellsOf(v, r.id);
      if (!cs.length) return "";
      const s = cs.map((c) => c.score * 100);
      const d = cs.map((c) => c.det).filter((x): x is number => x !== null);
      const j = cs.map((c) => c.judge).filter((x): x is number => x !== null);
      return `**${mean(s).toFixed(0)}**${range(s)} · det ${d.length ? (mean(d) * 100).toFixed(0) : "—"} · judge ${j.length ? (mean(j) * 100).toFixed(0) : "—"}`;
    });
    const overall = runs.map((run) => mean(roles.map((r) => (report.cells.find((c) => c.variant === v && c.role === r.id && c.run === run)?.score ?? 0) * 100)));
    lines.push(`| ${v} | ${cols.join(" | ")} | **${mean(overall).toFixed(1)}**${range(overall)} |`);
  }
  lines.push("", "## Winner per role", "");
  for (const r of roles) {
    const ranked = variants
      .map((v) => ({ v, s: mean(cellsOf(v, r.id).map((c) => c.score * 100)) }))
      .filter((x) => cellsOf(x.v, r.id).length)
      .sort((a, b) => b.s - a.s);
    if (!ranked.length) continue;
    const base = ranked.find((x) => x.v === "baseline");
    lines.push(
      `- **${r.title}**: ${ranked[0].v} ${ranked[0].s.toFixed(0)}${ranked[1] ? `, ahead of ${ranked[1].v} by ${(ranked[0].s - ranked[1].s).toFixed(0)}` : ""}${base && ranked[0].v !== "baseline" && ranked[1]?.v !== "baseline" ? `, of baseline by ${(ranked[0].s - base.s).toFixed(0)}` : ""}. Order: ${ranked.map((x) => `${x.v} ${x.s.toFixed(0)}`).join(" > ")}.`,
    );
  }
  lines.push(
    "",
    "## Every cell",
    "",
    "| Creator prompt | Role | Run | Score | Det | Judge | Agent | Instructions (words) | Tool groups | Authoring: calls · in/out · time | Author asked / nudged | Tests: calls · in/out · time | Tool calls in tests |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  );
  for (const c of report.cells) {
    const t = c.tasks.reduce((a, x) => addStats(a, x.stats), emptyStats());
    const a = c.author;
    lines.push(
      `| ${c.variant} | ${c.role} | ${c.run} | ${pct(c.score)} | ${pct(c.det)} | ${pct(c.judge)} | ${a.agent ? a.agent.name.replace(/\|/g, "/") : `✗ ${a.error ?? ""}`} | ${a.agent ? words(a.agent.instructions) : "—"} | ${a.agent?.tool_groups.join(", ") || "—"} | ${a.stats.calls} · ${k(a.stats.inputTokens)}/${k(a.stats.outputTokens)} · ${secs(a.stats.ms)} | ${a.asked ? "asked" : "—"} / ${a.nudged ? "nudged" : "—"} | ${t.calls} · ${k(t.inputTokens)}/${k(t.outputTokens)} · ${secs(t.ms)} | ${t.toolCalls}${Object.keys(t.tools).length ? ` (${Object.entries(t.tools).map(([n, x]) => `${n.replace(/_tool$/, "")}×${x}`).join(" ")})` : ""} |`,
    );
  }
  lines.push("", "## Per task (score, mean over runs)", "", `| Role | Task | Items det / judge | ${variants.join(" | ")} |`, `|---|---|---|${variants.map(() => "---").join("|")}|`);
  for (const r of roles) {
    const ids = [...new Set(report.cells.filter((c) => c.role === r.id).flatMap((c) => c.tasks.map((t) => t.task)))];
    for (const id of ids) {
      const sample = report.cells.flatMap((c) => c.tasks).find((t) => t.task === id && t.items.length);
      const nDet = sample?.items.filter((i) => i.kind === "det").length ?? 0;
      const nJudge = sample?.items.filter((i) => i.kind === "judge").length ?? 0;
      const cols = variants.map((v) => {
        const ts = cellsOf(v, r.id).flatMap((c) => c.tasks.filter((t) => t.task === id));
        return ts.length ? `${(mean(ts.map((t) => t.score)) * 100).toFixed(0)}${ts.some((t) => t.askedFirst) ? " ?" : ""}${ts.some((t) => t.error) ? " ⚠" : ""}` : "";
      });
      lines.push(`| ${r.id} | ${id} | ${nDet} / ${nJudge} | ${cols.join(" | ")} |`);
    }
  }
  lines.push("", "\"?\" = the agent asked a question first (answered from the task's clarification); \"⚠\" = a chat didn't end normally.", "");
  lines.push("## How much rests on the judge", "", "| Role | Det items | Judge items | Judge share |", "|---|---|---|---|");
  for (const r of roles) {
    // One scored copy of each task (any cell whose agent got that far).
    const ids = [...new Set(report.cells.filter((c) => c.role === r.id).flatMap((c) => c.tasks.map((t) => t.task)))];
    const items = ids.flatMap((id) => report.cells.flatMap((c) => c.tasks).find((t) => t.task === id && t.items.length)?.items ?? []);
    const d = items.filter((i) => i.kind === "det").length;
    const j = items.filter((i) => i.kind === "judge").length;
    lines.push(`| ${r.id} | ${d} | ${j} | ${d + j ? ((j / (d + j)) * 100).toFixed(0) : 0}% |`);
  }
  const u = usage(report, labelsModel);
  lines.push(
    "",
    "## Usage",
    "",
    `- Authoring (${m.authorModel}): ${u.authoring.calls} model calls, ${k(u.authoring.inputTokens)} in / ${k(u.authoring.outputTokens)} out, ${secs(u.authoring.ms)}`,
    `- Tests (${m.testModel}): ${u.tests.calls} model calls, ${k(u.tests.inputTokens)} in / ${k(u.tests.outputTokens)} out, ${secs(u.tests.ms)}`,
    `- Judge (${m.judgeModel}): ${u.judge.calls} model calls, ${k(u.judge.inputTokens)} in / ${k(u.judge.outputTokens)} out, ${secs(u.judge.ms)}`,
    `- Optimizer (${m.optimizerModel}): ${u.optimizer.calls} model calls, ${k(u.optimizer.inputTokens)} in / ${k(u.optimizer.outputTokens)} out, ${secs(u.optimizer.ms)}`,
    `- Step labels (${labelsModel || "labels model"}): ${u.labels} calls (not in the token counts)`,
    `- Calls by model: ${Object.entries(u.by).map(([mm, n]) => `${mm} ${n}`).join(", ")}`,
    `- Estimated before starting: ${m.estimate}`,
    `- Wall time: ${secs(report.wallMs)}`,
  );
  if (report.optimizer.length) {
    lines.push("", "## Optimizer rounds", "");
    for (const o of report.optimizer) {
      const scored = variants.includes(`opt-${o.round}`) ? mean(roles.map((r) => mean(cellsOf(`opt-${o.round}`, r.id).map((c) => c.score * 100)))) : null;
      lines.push(
        `### Round ${o.round}${scored === null ? "" : `: opt-${o.round} scored ${scored.toFixed(1)}`}`,
        "",
        `Shown (run 1 scores): ${o.history.map((h) => `${h.name} ${h.score}`).join(", ")}. ${o.stats.calls} calls, ${secs(o.stats.ms)}.${o.error ? ` ⚠ ${o.error}` : ""}`,
        "",
        ...(o.guidance ? ["```text", o.guidance, "```"] : []),
        "",
      );
    }
  }
  lines.push("", "## Failed items", "");
  for (const c of report.cells.filter((x) => x.run === runs[0])) {
    for (const t of c.tasks) {
      const failed = t.items.filter((i) => i.score < 1);
      if (!failed.length && !t.error) continue;
      lines.push(`- **${c.variant} · ${t.task}**${t.error ? ` (${t.error})` : ""}: ${failed.map((i) => `${i.kind === "judge" ? "[judge] " : ""}${i.text}${i.note ? ` — ${i.note.replace(/\s+/g, " ").slice(0, 200)}` : ""}`).join("; ")}`);
    }
  }
  lines.push("", "## Appendix A: what each creator prompt wrote", "");
  for (const c of report.cells.filter((x) => x.run === runs[0])) {
    const a = c.author.agent;
    lines.push(`### ${c.variant} → ${c.role}`, "");
    if (!a) {
      lines.push(`No agent was created: ${c.author.error ?? ""}`, "", "<details><summary>Authoring chat</summary>", "", "```text", c.author.transcript.trim().slice(0, 4000), "```", "</details>", "");
      continue;
    }
    lines.push(`**${a.name}** (@${a.slug}) — ${a.description} · tool groups: ${a.tool_groups.join(", ") || "none"} · ${words(a.instructions)} words`, "", "````markdown", a.instructions, "````", "");
  }
  lines.push("## Appendix B: the creator prompts", "");
  for (const v of report.variants) lines.push(`### ${v.name} (${v.origin})`, "", "```text", v.text, "```", "");
  return lines.join("\n") + "\n";
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function labelsModelOf(server: Server): Promise<string> {
  try {
    const s = (await (await fetch(`${server.url}/models/settings`)).json()) as { tasks?: Record<string, string>; tiers?: Record<string, { effective?: string }> };
    const tier = s.tasks?.labels;
    return (tier && s.tiers?.[tier]?.effective) || "";
  } catch {
    return "";
  }
}

/**
 * Score a report's stored replies again with today's deterministic checks, keeping the judge's items (no model
 * calls). For a scorer fix: `bun bench/creator/run.ts --rescore bench/results/<report>.json` writes `<report>-rescored`.
 */
export function rescore(report: Report): Report {
  const cells = report.cells.map((c) => {
    const role = roleById(c.role);
    const tasks = c.tasks.map((t) => {
      const task = role?.tasks.find((x) => x.id === t.task);
      if (!task || (!t.first && !t.final)) return t;
      const items = [...task.check({ first: t.first, final: t.final, askedFirst: t.askedFirst }), ...t.items.filter((i) => i.kind === "judge")];
      return { ...t, items, ...taskScore(items) };
    });
    return { ...c, tasks, ...roleScore(tasks) };
  });
  return { ...report, cells, meta: { ...report.meta, rescored: new Date().toISOString().replace(/\.\d+Z$/, "Z") } };
}

async function main() {
  const rescoreAt = process.argv.indexOf("--rescore");
  if (rescoreAt >= 0) {
    const file = process.argv[rescoreAt + 1] ?? "";
    const out = rescore(JSON.parse(readFileSync(file, "utf8")) as Report);
    const base = file.replace(/\.json$/, "") + "-rescored";
    writeFileSync(`${base}.json`, JSON.stringify(out, null, 2));
    const md = markdown(out, String(out.meta.labelsModel ?? ""));
    writeFileSync(`${base}.md`, md);
    console.log(`${md.split("## Every cell")[0].trim()}\n\nRescored: ${base}.md`);
    return;
  }
  const opt = parseArgs(process.argv.slice(2));
  const started = new Date();
  const stamp = started.toISOString().replace(/\.\d+Z$/, "Z");
  const snapshot = opt.snapshot ? snapshotAgentCore() : null;
  if (snapshot) serverCwd = snapshot;
  const tasksOf = (r: Role) => r.tasks.filter((_, i) => !opt.tasks || opt.tasks.has(i + 1));

  const outDir = join(import.meta.dir, "..", "results");
  mkdirSync(outDir, { recursive: true });
  const base = join(outDir, `${stamp.replace(/:/g, "-")}-creator${opt.label ? `-${opt.label}` : ""}`);

  const prior: Report | null = opt.resume ? (JSON.parse(readFileSync(opt.resume, "utf8")) as Report) : null;
  const servers: Server[] = [];
  const cleanup = () => {
    for (const s of servers) {
      s.proc.kill();
      if (!opt.keep) rmSync(s.root, { recursive: true, force: true });
    }
    if (snapshot) rmSync(snapshot, { recursive: true, force: true });
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });

  const utilServer = await startServer(opt.fake);
  servers.push(utilServer);
  const util: Utility = {
    server: utilServer,
    judgeId: await leanAgent(utilServer, "Bench judge", JUDGE_INSTRUCTIONS, opt.judgeModel),
    optimizerId: await leanAgent(utilServer, "Bench prompt optimizer", OPTIMIZER_INSTRUCTIONS, opt.optimizerModel),
  };
  const labelsModel = await labelsModelOf(utilServer);

  // The Haiku budget: cut roles from the end until the estimate fits.
  let roles = opt.roles.map((r) => roleById(r)!);
  const totalVariants = opt.variants.length + opt.optimize;
  const estimateFor = (rs: Role[]) => estimateCalls(rs, tasksOf, totalVariants, opt.runs, opt, isHaiku(labelsModel));
  let est = estimateFor(roles);
  while (est.haiku > opt.maxHaiku && roles.length > 1) {
    console.log(`Estimated ${est.haiku} Haiku calls is over ${opt.maxHaiku}: dropping the ${roles.at(-1)!.id} role.`);
    roles = roles.slice(0, -1);
    est = estimateFor(roles);
  }
  const estimate = `~${est.haiku} Haiku calls (authoring ${isHaiku(opt.authorModel) ? est.cells * 3 : 0}, judge ${isHaiku(opt.judgeModel) ? est.judged : 0}, step labels ${isHaiku(labelsModel) ? est.cells + est.testChats : 0}); ~${est.testCalls} ${opt.testModel} calls over ${est.testChats} test chats, plus ${opt.optimize} optimizer call(s)`;
  console.log(
    `Creator-prompt benchmark: editor ${opt.editor}, roles ${roles.map((r) => r.id).join(", ")}, variants ${opt.variants.join(", ")}${opt.optimize ? ` + ${opt.optimize} optimizer round(s)` : ""}, ${opt.runs} run(s), tasks ${opt.tasks ? [...opt.tasks].join(",") : "all"}.`,
  );
  console.log(`Models: author ${opt.authorModel}, tests ${opt.testModel}, judge ${opt.judgeModel}, optimizer ${opt.optimizerModel}, step labels ${labelsModel || "?"}${opt.fake ? " (FAKE: scripted model, no real calls)" : ""}.`);
  console.log(`Estimate: ${estimate}.`);

  const report: Report = {
    meta: {
      started: stamp,
      label: opt.label,
      editor: opt.editor,
      roles: roles.map((r) => r.id),
      tasks: opt.tasks ? [...opt.tasks].join(",") : "all",
      runs: opt.runs,
      authorModel: opt.authorModel,
      testModel: opt.testModel,
      judgeModel: opt.judgeModel,
      optimizerModel: opt.optimizerModel,
      labelsModel,
      snapshot: Boolean(snapshot),
      fake: opt.fake,
      estimate,
      resumedFrom: opt.resume || undefined,
    },
    variants: opt.variants.map(loadVariant),
    cells: [],
    optimizer: [],
    wallMs: 0,
  };
  // Resuming: finished cells and the optimizer's variants are kept.
  if (prior) {
    for (const v of prior.variants) if (!report.variants.some((x) => x.name === v.name)) report.variants.push(v);
    report.cells = prior.cells;
    report.optimizer = prior.optimizer;
    console.log(`Resuming: ${prior.cells.length} finished cell(s), ${prior.optimizer.length} optimizer round(s) from ${opt.resume}.`);
  }
  const t0 = performance.now() - (prior?.wallMs ?? 0);
  const save = () => {
    report.wallMs = Math.round(performance.now() - t0);
    writeFileSync(`${base}.json`, JSON.stringify(report, null, 2));
    writeFileSync(`${base}.md`, markdown(report, labelsModel));
  };
  const done = () => new Set(report.cells.map((c) => cellKey(c.variant, c.role, c.run)));
  const evaluate = async (variant: Variant, run: number) => {
    for (const role of roles) {
      if (done().has(cellKey(variant.name, role.id, run))) continue;
      try {
        report.cells.push(await runCell(variant, role, run, tasksOf(role), util, opt));
      } catch (err) {
        console.log(`  [${variant.name} ${role.id}#${run}] skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
      save();
    }
    const s = variantScores(report.cells, variant.name, run, roles.map((r) => r.id));
    console.log(`  → ${variant.name}#${run}: ${s.score.toFixed(1)} (${Object.entries(s.perRole).map(([r, x]) => `${r} ${x.toFixed(0)}`).join(", ")})`);
  };

  try {
    for (let run = 1; run <= opt.runs; run++) {
      const queue = report.variants.filter((v) => v.origin !== "optimizer" || run > 1);
      for (const v of queue) await evaluate(v, run);
      if (run === 1) {
        for (let round = 1; round <= opt.optimize; round++) {
          let variant = report.variants.find((v) => v.name === `opt-${round}`);
          if (!variant) {
            console.log(`Optimizer round ${round}…`);
            const o = await optimizeRound(round, report, roles, util, opt);
            report.optimizer.push(o);
            save();
            if (!o.guidance) {
              console.log(`  ⚠ ${o.error}; stopping the optimizer.`);
              break;
            }
            variant = optimizerVariant(round, o.guidance);
            report.variants.push(variant);
            console.log(`  opt-${round} guidance (${words(o.guidance)} words): ${o.guidance.replace(/\s+/g, " ").slice(0, 200)}…`);
          }
          await evaluate(variant, 1);
        }
      }
    }
  } finally {
    save();
    cleanup();
  }
  const md = markdown(report, labelsModel);
  console.log(`\n${md.split("## Every cell")[0].trim()}\n\n${md.split("## Usage")[1]?.split("##")[0]?.trim() ?? ""}\n\nFull report: ${base}.md`);
}

if (import.meta.main) await main();
