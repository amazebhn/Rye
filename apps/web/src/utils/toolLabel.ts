import type { AgentTurn, ToolCall } from "./types";
import { formatDuration } from "../components/code/codeFormat";
import { collectedSubagents, subagentLabel } from "./subagents";

/**
 * Short human-readable label for a single tool call. `code` is given only in a code chat, where the
 * calls are a coding engine's (Read, Edit, Bash…); a plain chat's labels never go through it.
 */
export function toolLabel(tc: ToolCall, code?: CodeToolContext): string {
  // A call the model is still writing has no arguments to describe it by: its title, and that it is under way.
  if (tc.pending) return `${tc.title ?? genericLabel(tc.name)}…`;
  return (code && codeToolSummary(tc, code)?.label) ?? knownToolLabel(tc) ?? genericLabel(tc.name);
}

const KEY_ARGS = ["query", "q", "pattern", "search", "url", "path", "file", "id", "name", "title", "question"];

/** The key argument, for tools whose label doesn't already include it. */
export function toolDetail(tc: ToolCall, code?: CodeToolContext): string | undefined {
  if (code && codeToolSummary(tc, code)) return undefined;
  if (knownToolLabel(tc) !== undefined) return undefined;
  const a = tc.args;
  const isScalar = (k: string) => typeof a[k] === "string" || typeof a[k] === "number";
  const key = KEY_ARGS.find(isScalar) ?? Object.keys(a).find((k) => typeof a[k] === "string");
  if (!key) return undefined;
  const value = String(a[key]).replace(/\s+/g, " ").trim();
  return value.length > 80 ? `${value.slice(0, 80)}…` : value || undefined;
}

// Error shapes produced by the agent loop and by individual tools.
const ERROR_RESULT =
  /^\s*(error\b|tool execution error|tool timed out|mcp tool error|subagent execution error|mcp server proposal rejected|the user denied access)/i;

/**
 * What save_bite_tool saved, from its result's first line ("Bite created: 3" / "Bite updated: 3", agent-core
 * tools/bites.ts; the authoring chats in Settings → Bites listen for the same line). Null for a refusal.
 */
export function savedBite(result: string | undefined): { id: number; created: boolean; name?: string } | null {
  const m = /^Bite (created|updated): (\d+)\b/.exec(result ?? "");
  if (!m) return null;
  // The second line names it: "Customer ref (id 1): C- + 4 digits · …".
  const name = /^\n(.+?) \(id \d+\):/.exec((result ?? "").slice(m[0].length))?.[1];
  return { id: Number(m[2]), created: m[1] === "created", ...(name ? { name } : {}) };
}

export function isToolError(tc: ToolCall): boolean {
  return tc.failed === true || (tc.result !== undefined && ERROR_RESULT.test(tc.result));
}

// ---------------------------------------------------------------------------
// A coding engine's tools (code chats): Read, Edit, Write, MultiEdit, Bash, Grep, Glob, WebFetch,
// WebSearch, TodoWrite, and what ACP agents' tool kinds are shown as (code/engines/acp.ts `acpToolView`).
// ---------------------------------------------------------------------------

/** Where a coding engine's calls are shown: the session whose workspace their paths are in. */
export interface CodeToolContext {
  /** The session's workspace (an absolute path), cut from the front of paths. Absent while archived. */
  root?: string;
}

/** How far a call has got, as the timeline knows it (`ToolStatus` in ToolChip.tsx). */
export type ToolPhase = "running" | "done" | "error" | "awaiting" | "stopped";

export type CodeToolKind = "read" | "edit" | "run" | "search" | "fetch" | "plan" | "ask";

export interface CodeToolSummary {
  kind: CodeToolKind;
  /** The step's line, with `code` spans: "Edited `src/greeting.ts`". */
  label: string;
  /** Lines an edit added and removed, when the call says what it wrote. */
  stat?: { additions: number; deletions: number };
  /** A quiet note after the line: "6.0s", "waiting for you". */
  note?: string;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const oneLine = (s: string, max = 90) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};
// A label's `code` span ends at a backtick; none may come from the text itself.
const tick = (s: string) => `\`${s.replace(/`/g, "ʼ") || " "}\``;

/** A path as the user knows it: relative to the session's workspace (`<…>/<session id>/repo/`). */
export function repoPath(path: string, ctx: CodeToolContext = {}): string {
  if (!path) return path;
  const roots = ctx.root ? [ctx.root, `/private${ctx.root}`, ctx.root.replace(/^\/private(?=\/)/, "")] : [];
  for (const root of roots) {
    const base = root.replace(/\/+$/, "");
    if (path === base) return ".";
    if (path.startsWith(`${base}/`)) return path.slice(base.length + 1);
  }
  // Without the root (an archived session): the clone is always `<session id>/repo`.
  const m = /\/cs_[0-9a-f]+\/repo\/(.+)$/.exec(path);
  return m ? m[1] : path;
}

function lines(text: string): string[] {
  return text === "" ? [] : text.replace(/\n$/, "").split("\n");
}

/** One replacement of an edit as lines: what both sides share at the start and end, and what changed between. */
export interface EditHunk {
  before: string[];
  removed: string[];
  added: string[];
  after: string[];
}

function editHunk(oldText: string, newText: string): EditHunk {
  const a = lines(oldText);
  const b = lines(newText);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return { before: a.slice(0, head), removed: a.slice(head, a.length - tail), added: b.slice(head, b.length - tail), after: a.slice(a.length - tail) };
}

/** What an Edit, MultiEdit or Write call changed, from its own arguments (ACP edits don't say). */
export function codeEdits(tc: ToolCall): EditHunk[] {
  const a = tc.args;
  if (tc.name === "Write" && typeof a.content === "string") return [editHunk("", a.content)];
  if (tc.name === "Edit" && (typeof a.old_string === "string" || typeof a.new_string === "string")) return [editHunk(str(a.old_string), str(a.new_string))];
  if (tc.name === "MultiEdit" && Array.isArray(a.edits)) {
    return a.edits.flatMap((e) => (e && typeof e === "object" ? [editHunk(str((e as { old_string?: unknown }).old_string), str((e as { new_string?: unknown }).new_string))] : []));
  }
  return [];
}

/** The path a file tool names, relative to the workspace. */
export function codeToolPath(tc: ToolCall, ctx: CodeToolContext = {}): string {
  const a = tc.args;
  return repoPath(str(a.file_path) || str(a.notebook_path) || str(a.path), ctx);
}

function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return oneLine(`${u.host}${u.pathname === "/" ? "" : u.pathname}`, 60);
  } catch {
    return oneLine(url, 60);
  }
}

/** The plan a `TodoWrite` call carries. */
export interface PlanItem {
  text: string;
  status: "pending" | "in_progress" | "completed";
}

export function planItems(tc: ToolCall): PlanItem[] {
  const todos = tc.args.todos;
  if (!Array.isArray(todos)) return [];
  return todos.flatMap((t) => {
    if (!t || typeof t !== "object") return [];
    const item = t as { content?: unknown; activeForm?: unknown; status?: unknown };
    const status = item.status === "completed" || item.status === "in_progress" ? item.status : "pending";
    // What it is doing now reads better in the present ("Running the tests") when the engine gives it.
    const text = (status === "in_progress" && str(item.activeForm)) || str(item.content);
    return text ? [{ text, status }] : [];
  });
}

/**
 * A coding engine's call as a readable line, or undefined for a tool this doesn't know (then the
 * generic label is used). `phase` picks the verb: "Running", "Wants to run", "Ran".
 */
export function codeToolSummary(tc: ToolCall, ctx: CodeToolContext = {}, phase: ToolPhase = "done"): CodeToolSummary | undefined {
  const a = tc.args;
  const going = phase === "running";
  const path = codeToolPath(tc, ctx);
  switch (tc.name) {
    case "Read": {
      if (!path) return undefined;
      const from = typeof a.offset === "number" ? a.offset : undefined;
      const count = typeof a.limit === "number" ? a.limit : undefined;
      const range = from !== undefined ? `lines ${from}–${count !== undefined ? from + count - 1 : "end"}` : undefined;
      return { kind: "read", label: `${going ? "Reading" : "Read"} ${tick(path)}`, ...(range ? { note: range } : {}) };
    }
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit": {
      const more = Array.isArray(a.paths) ? a.paths.length - 1 : 0;
      if (!path) return undefined;
      const hunks = codeEdits(tc);
      const stat = hunks.length > 0 ? { additions: hunks.reduce((n, h) => n + h.added.length, 0), deletions: hunks.reduce((n, h) => n + h.removed.length, 0) } : undefined;
      const verb = tc.name === "Write" ? (going ? "Writing" : "Wrote") : going ? "Editing" : "Edited";
      return { kind: "edit", label: `${verb} ${tick(path)}${more > 0 ? ` and ${more} more` : ""}`, ...(stat ? { stat } : {}) };
    }
    case "Bash": {
      const command = str(a.command);
      if (!command) return undefined;
      const shown = tick(oneLine(command.split("\n")[0] + (command.includes("\n") ? " …" : "")));
      if (phase === "awaiting") return { kind: "run", label: `Wants to run ${shown}`, note: "waiting for you" };
      const took = tc.durationMs !== undefined ? formatDuration(tc.durationMs) : undefined;
      // No result in this turn: the run was stopped, or the user's next message took over while it ran.
      if (phase === "stopped") return { kind: "run", label: `Started ${shown}`, note: "no result" };
      const note = going ? "" : [took, phase === "error" ? "failed" : undefined].filter(Boolean).join(" · ");
      return { kind: "run", label: `${going ? "Running" : "Ran"} ${shown}`, ...(note ? { note } : {}) };
    }
    case "Grep": {
      const pattern = str(a.pattern) || str(a.query);
      if (!pattern) return undefined;
      const where = repoPath(str(a.path), ctx) || str(a.glob);
      return { kind: "search", label: `${going ? "Searching" : "Searched"} for ${tick(oneLine(pattern, 60))}${where && where !== "." ? ` in ${tick(where)}` : ""}` };
    }
    case "Glob": {
      const pattern = str(a.pattern);
      if (!pattern) return undefined;
      return { kind: "search", label: `${going ? "Finding" : "Found"} files matching ${tick(oneLine(pattern, 60))}` };
    }
    case "WebFetch": {
      const url = str(a.url);
      if (!url) return undefined;
      return { kind: "fetch", label: `${going ? "Fetching" : "Fetched"} ${tick(hostOf(url))}`, ...(phase === "awaiting" ? { note: "waiting for you" } : {}) };
    }
    case "WebSearch": {
      const query = str(a.query);
      if (!query) return undefined;
      return { kind: "fetch", label: `${going ? "Searching" : "Searched"} the web for ${tick(oneLine(query, 60))}`, ...(phase === "awaiting" ? { note: "waiting for you" } : {}) };
    }
    case "TodoWrite": {
      const plan = planItems(tc);
      const done = plan.filter((p) => p.status === "completed").length;
      return { kind: "plan", label: "Updated the plan", ...(plan.length ? { note: `${done} of ${plan.length} done` } : {}) };
    }
    case "AskUserQuestion":
      return { kind: "ask", label: phase === "awaiting" ? "Asking you a question" : "Asked you a question" };
    default:
      return undefined;
  }
}

const MANY: Partial<Record<CodeToolKind, [done: string, going: string, noun: string]>> = {
  read: ["Read", "Reading", "files"],
  edit: ["Edited", "Editing", "files"],
  run: ["Ran", "Running", "commands"],
};

/**
 * One timeline step of a code chat as a line. A lone call is its own summary; several of one kind
 * are counted ("Read 3 files", "Edited 2 files +5 −1"); a mix names the first "and N more".
 * Undefined when the step's first call isn't a coding engine's tool.
 */
export function codeStepSummary(calls: ToolCall[], phases: ToolPhase[], ctx: CodeToolContext = {}): CodeToolSummary | undefined {
  if (calls.length === 0) return undefined;
  const each = calls.map((tc, i) => codeToolSummary(tc, ctx, phases[i] ?? "done"));
  // The call still going (or waiting) says what the step is doing now.
  const active = phases.findIndex((p) => p === "running" || p === "awaiting");
  const lead = each[active === -1 ? 0 : active];
  if (!lead) return undefined;
  if (calls.length === 1) return lead;
  const many = MANY[lead.kind];
  if (many && each.every((s) => s?.kind === lead.kind)) {
    const stats = each.flatMap((s) => (s?.stat ? [s.stat] : []));
    const stat = stats.length > 0 ? { additions: stats.reduce((n, s) => n + s.additions, 0), deletions: stats.reduce((n, s) => n + s.deletions, 0) } : undefined;
    return {
      kind: lead.kind,
      label: `${active === -1 ? many[0] : many[1]} ${calls.length} ${many[2]}`,
      ...(stat ? { stat } : {}),
      ...(active !== -1 && lead.note ? { note: lead.note } : {}),
    };
  }
  return { ...lead, label: `${lead.label} and ${calls.length - 1} more` };
}

/**
 * A code chat's timeline steps, tidied for reading: runs of file reads become one step, and steps that
 * only update the plan are left out (the plan has its own place above the composer; what the agent
 * said with them moves to the next step). `live` is the index of the step still going, or -1.
 */
export function codeSteps(steps: AgentTurn[], live = -1): { steps: AgentTurn[]; live: number } {
  const out: AgentTurn[] = [];
  let outLive = -1;
  let carried = "";
  const join = (a: string, b: string) => [a, b].filter((t) => t.trim()).join("\n\n");
  const allReads = (s: AgentTurn) => s.toolCalls.length > 0 && s.toolCalls.every((tc) => tc.name === "Read");
  steps.forEach((step, i) => {
    const calls = step.toolCalls.some((tc) => tc.name === "TodoWrite") ? step.toolCalls.filter((tc) => tc.name !== "TodoWrite") : step.toolCalls;
    const thinking = join(carried, step.thinking);
    if (calls.length === 0 && step.toolCalls.length > 0) {
      carried = thinking;
      return;
    }
    carried = "";
    const next: AgentTurn = calls === step.toolCalls && thinking === step.thinking ? step : { ...step, thinking, toolCalls: calls };
    const prev = out[out.length - 1];
    if (prev && allReads(prev) && allReads(next) && !prev.summary && !next.summary) {
      out[out.length - 1] = { thinking: join(prev.thinking, next.thinking), toolCalls: [...prev.toolCalls, ...next.toolCalls] };
    } else {
      out.push(next);
    }
    if (i === live) outLive = out.length - 1;
  });
  if (carried.trim()) out.push({ thinking: carried, toolCalls: [] });
  return { steps: out, live: outLive };
}

/** The latest plan in a reply's steps (the last `TodoWrite`), or null. */
export function latestPlan(steps: AgentTurn[]): PlanItem[] | null {
  for (let i = steps.length - 1; i >= 0; i--) {
    const calls = steps[i].toolCalls;
    for (let k = calls.length - 1; k >= 0; k--) {
      if (calls[k].name === "TodoWrite") {
        const plan = planItems(calls[k]);
        if (plan.length > 0) return plan;
      }
    }
  }
  return null;
}

const titleCase = (s: string) =>
  s.split(/[_-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");

// Tools the Claude harness runs itself; their names aren't Rye's snake_case.
const HARNESS_TOOL_LABELS: Record<string, string> = { WebSearch: "Web search", WebFetch: "Fetch page" };

// mcp__glean_default__search → "Glean · search"
function genericLabel(name: string): string {
  if (HARNESS_TOOL_LABELS[name]) return HARNESS_TOOL_LABELS[name];
  if (name.startsWith("mcp__")) {
    const rest = name.slice(5);
    const sep = rest.indexOf("__");
    if (sep !== -1) {
      const server = titleCase(rest.slice(0, sep).replace(/_default$/, ""));
      return `${server} · ${rest.slice(sep + 2).replace(/_/g, " ")}`;
    }
  }
  return name.replace(/_tool$/, "").replace(/_/g, " ");
}

function knownToolLabel(tc: ToolCall): string | undefined {
  const a = tc.args as Record<string, string | number | undefined>;

  switch (tc.name) {
    case "code_search_tool":
      return `Searched for \`${a.pattern ?? ""}\`${a.repo_name ? ` in ${a.repo_name}` : ""}`;
    case "file_search_tool":
      return `Found files matching \`${a.pattern ?? ""}\`${a.repo_name ? ` in ${a.repo_name}` : ""}`;
    case "symbol_search_tool":
      return `Looked up symbol \`${a.symbol ?? ""}\``;
    case "stack_trace_tool":
      return "Resolved stack trace";
    case "log_to_source_tool":
      return `Traced log to source`;
    case "list_repos_tool":
      return "Listed repositories";

    case "cloudwatch_search_tool":
      return `Searched logs${a.log_group ? ` in \`${String(a.log_group).split("/").pop()}\`` : ""}${a.query ? ` for \`${a.query}\`` : ""}`;
    case "cloudwatch_list_log_groups_tool":
      return `Listed log groups${a.prefix ? ` (${a.prefix})` : ""}`;
    case "rds_list_instances_tool":
      return "Listed RDS instances";
    case "ecs_list_clusters_tool":
      return "Listed ECS clusters";
    case "ecs_list_services_tool":
      return `Listed ECS services${a.cluster ? ` in \`${a.cluster}\`` : ""}`;
    case "ecs_describe_service_tool":
      return `Described ECS service \`${a.service ?? ""}\``;
    case "ecs_list_tasks_tool":
      return `Listed tasks in \`${a.service ?? a.cluster ?? ""}\``;
    case "ec2_list_instances_tool":
      return `Listed EC2 instances${a.filter ? ` matching '${a.filter}'` : ""}${a.state ? ` (${a.state})` : ""}`;
    case "alb_list_load_balancers_tool":
      return "Listed load balancers";
    case "alb_target_health_tool":
      return `Checked target health for \`${a.target_group_arn ? String(a.target_group_arn).split("/").slice(-2, -1)[0] : ""}\``;
    case "s3_list_buckets_tool":
      return `Listed S3 buckets${a.name_filter ? ` matching '${a.name_filter}'` : ""}`;
    case "s3_list_objects_tool":
      return `Listed \`s3://${a.bucket ?? ""}/${a.prefix ?? ""}\``;
    case "s3_read_object_tool":
      return `Read \`s3://${a.bucket ?? ""}/${a.key ?? ""}\``;

    // sql_* are the current names; mysql_* are what older chats recorded.
    case "sql_query_tool":
    case "mysql_query_tool": {
      const sql = String(a.query ?? a.sql ?? "").replace(/\s+/g, " ").slice(0, 60);
      // Which connection, and which database on it, when the call named them.
      const target = [a.connection, a.database].filter(Boolean).join(" / ");
      return `Queried DB${target ? ` (\`${target}\`)` : ""}: \`${sql}${sql.length === 60 ? "…" : ""}\``;
    }
    case "sql_schema_tool":
    case "mysql_schema_tool": {
      const target = [a.connection, a.database].filter(Boolean).join(" / ");
      return `Fetched schema${a.table ? ` for \`${a.table}\`` : ""}${target ? ` in \`${target}\`` : ""}`;
    }
    case "sql_list_databases_tool":
    case "mysql_list_databases_tool":
      return `Listed databases${a.connection ? ` on \`${a.connection}\`` : ""}`;

    case "find_tables_tool":
      return a.query ? `Searched tables for \`${a.query}\`` : "Searched tables";

    case "history_search_tool":
      return a.query ? `Searched earlier work for \`${a.query}\`` : "Searched earlier work";
    case "history_read_tool": {
      const events = (tc.args as { events?: unknown }).events;
      const ids = Array.isArray(events) ? events.map(String) : a.event !== undefined ? [String(a.event)] : [];
      return ids.length > 0 ? `Read earlier ${ids.length === 1 ? "call" : "calls"} ${ids.map((x) => `#${x}`).join(", ")}` : "Read an earlier call";
    }
    case "history_query_tool":
      return "Queried earlier work";

    case "read_code_tool":
      return a.path ? `Read \`${a.path}\`` : "Read code";

    case "jira_ticket_tool":
      return `Fetched Jira ticket \`${a.ticket_id ?? ""}\``;

    case "git_log_tool":
      return `Checked git log${a.path ? ` for \`${a.path}\`` : ""}`;
    case "git_blame_tool":
      return `Checked git blame on \`${a.path ?? ""}\``;

    case "remember_tool":
      return `Saved memory: \`${a.key ?? ""}\``;
    case "forget_tool":
      return `Deleted memory: \`${a.key ?? ""}\``;
    case "list_memories_tool":
      return "Listed memories";
    case "save_sop_tool":
      return `Saved SOP: \`${a.title ?? ""}\``;
    case "load_sop_tool":
      return `Read SOP #${a.id ?? ""}`;
    case "list_bites_tool":
      return "Listed bites";
    case "read_bite_tool":
      return a.bite !== undefined && a.bite !== "" ? `Read bite \`${a.bite}\`` : "Listed bites";
    case "save_bite_tool": {
      const saved = savedBite(tc.result);
      const named = saved?.name ?? a.name;
      if (saved) return `${saved.created ? "Created" : "Updated"} bite ${named ? `\`${named}\`` : `#${saved.id}`}`;
      return a.id !== undefined ? `Update bite ${named ? `\`${named}\`` : `#${a.id}`}` : `Create bite${named ? ` \`${named}\`` : ""}`;
    }
    case "search_sops_tool":
      return `Searched SOPs for "${a.query ?? ""}"`;
    case "set_model_pricing_tool": {
      const entries = (tc.args as { entries?: unknown[] }).entries ?? [];
      return `Saved pricing for ${entries.length} model${entries.length !== 1 ? "s" : ""}`;
    }
    case "get_model_pricing_tool":
      return "Read model pricing";
    case "result_query_tool":
      return `Queried stored result \`${a.result_id ?? ""}\``;
    case "result_aggregate_tool":
      return `Aggregated stored result (${a.op ?? ""}${a.group_by ? ` by ${a.group_by}` : ""})`;

    case "write_artifact_tool": {
      const name = String(a.name ?? "file");
      const ext = `.${a.format ?? ""}`;
      return `Wrote \`${name.endsWith(ext) ? name : name + ext}\``;
    }
    case "read_artifact_tool":
      return a.name ? `Read file \`${a.name}\`` : "Listed saved files";

    case "spawn_subagents_tool":
      return subagentLabel(tc);
    case "subagent_results_tool": {
      if (tc.result === undefined) return a.wait === "none" ? "Checking on subagents" : "Waiting for subagents";
      const runs = collectedSubagents(tc.result);
      const got = runs.filter((r) => r.status !== "running").length;
      if (got === 0) return "Checked on subagents";
      return `Collected findings from ${got} subagent${got === 1 ? "" : "s"}`;
    }

    case "ask_user_tool":
      return "Asked user a question";

    case "propose_tool_tool":
      return `Proposed tool \`${a.name ?? ""}\``;
    case "install_tool_tool":
      return `Installed tool \`${a.name ?? ""}\``;
    case "list_custom_tools_tool":
      return "Listed custom tools";
    case "delete_custom_tool_tool":
      return `Deleted tool \`${a.name ?? ""}\``;

    default:
      return undefined;
  }
}
