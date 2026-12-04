/**
 * Subagents in the chat. A spawn_subagents_tool call returns at once (its result names the subagents' ids) and
 * the subagents work in the background of the run, so their `subagent` events keep coming while later steps
 * run. Each update is filed on the spawn call it belongs to (`ToolCall.subagents`, by id, in any step of the
 * reply) and saved with the chat. When the run ends, any still going are closed as stopped (`settleSubagents`),
 * so a running subagent always means a live run.
 */

import type { SubagentUpdate } from "@rye/shared";
import type { AgentTurn, SubagentRun, ToolCall } from "./types";

export const SUBAGENT_TOOL = "spawn_subagents_tool";

const tasksOf = (tc: ToolCall): string[] => {
  const tasks = (tc.args as { tasks?: unknown }).tasks;
  return Array.isArray(tasks) ? tasks.map(String) : [];
};

const isActive = (r: SubagentRun) => r.status === "running" || r.status === "queued";

/** Subagents of this call still queued or working. */
export function activeSubagents(tc: ToolCall): number {
  return tc.subagents?.filter(isActive).length ?? 0;
}

function applyToRuns(tc: ToolCall, u: SubagentUpdate, now: number): SubagentRun[] {
  const runs: SubagentRun[] = [...(tc.subagents ?? tasksOf(tc).map((task): SubagentRun => ({ task, status: "queued", calls: [] })))];
  let i = runs.findIndex((r) => r.id === u.id);
  if (i === -1) i = runs.findIndex((r) => !r.id && r.task === u.task);
  if (i === -1) {
    runs.push({ id: u.id, task: u.task, status: "queued", calls: [] });
    i = runs.length - 1;
  }
  const run: SubagentRun = { ...runs[i], id: u.id };
  switch (u.phase) {
    case "queued":
      break;
    case "start":
      run.status = "running";
      run.startedAt ??= now;
      if (u.model) run.model = u.model;
      break;
    case "tool_start":
      run.status = "running";
      run.startedAt ??= now;
      run.calls = [...run.calls, { name: u.name ?? "tool", args: u.args ?? {}, ...(u.title ? { title: u.title } : {}), startedAt: now }];
      break;
    case "tool_result": {
      // Results arrive in any order when calls run together: the oldest open call to that tool takes it.
      const j = run.calls.findIndex((c) => c.name === u.name && c.result === undefined);
      if (j !== -1) {
        const c = run.calls[j];
        const done: ToolCall = { ...c, result: u.content ?? "", ...(u.failed ? { failed: true } : {}) };
        if (c.startedAt) done.durationMs = now - c.startedAt;
        run.calls = run.calls.map((x, k) => (k === j ? done : x));
      }
      break;
    }
    case "done":
    case "error":
      run.status = u.phase;
      run.report = u.content;
      run.endedAt = now;
      break;
  }
  runs[i] = run;
  return runs;
}

/** Which spawn call an update belongs to: the one that has this subagent, else the latest that was given its task. */
function owns(tc: ToolCall, u: SubagentUpdate): boolean {
  return tc.name === SUBAGENT_TOOL && !tc.pending && (tc.subagents?.some((r) => r.id === u.id) ?? false);
}
function adopts(tc: ToolCall, u: SubagentUpdate): boolean {
  return tc.name === SUBAGENT_TOOL && !tc.pending && tasksOf(tc).includes(u.task) && !(tc.subagents?.some((r) => r.id && r.task === u.task && r.id !== u.id && isActive(r)) ?? false);
}

/** Files `u` on its spawn call in this reply (earlier steps included); the reply is returned as it was if none fits. */
export function applySubagentUpdate<M extends { toolCalls?: ToolCall[]; turns?: AgentTurn[] }>(message: M, u: SubagentUpdate, now = Date.now()): M {
  const steps: ToolCall[][] = [...(message.turns ?? []).map((t) => t.toolCalls), message.toolCalls ?? []];
  const find = (test: (tc: ToolCall, u: SubagentUpdate) => boolean): [number, number] | null => {
    for (let s = steps.length - 1; s >= 0; s--) {
      for (let c = steps[s].length - 1; c >= 0; c--) if (test(steps[s][c], u)) return [s, c];
    }
    return null;
  };
  const at = find(owns) ?? find(adopts);
  if (!at) return message;
  const [s, c] = at;
  const call = { ...steps[s][c], subagents: applyToRuns(steps[s][c], u, now) };
  const calls = steps[s].map((x, k) => (k === c ? call : x));
  const turnCount = message.turns?.length ?? 0;
  if (s < turnCount) {
    return { ...message, turns: message.turns!.map((t, k) => (k === s ? { ...t, toolCalls: calls } : t)) };
  }
  return { ...message, toolCalls: calls };
}

/** The run ended: subagents still queued or working were stopped with it. */
export function settleSubagents<M extends { toolCalls?: ToolCall[]; turns?: AgentTurn[] }>(message: M, now = Date.now()): M {
  const settle = (calls: ToolCall[]): ToolCall[] =>
    calls.map((tc) =>
      activeSubagents(tc) === 0
        ? tc
        : { ...tc, subagents: tc.subagents!.map((r) => (isActive(r) ? { ...r, status: "error" as const, report: r.report ?? "Stopped: the run ended before it finished.", endedAt: now } : r)) },
    );
  const any = (calls?: ToolCall[]) => calls?.some((tc) => activeSubagents(tc) > 0) ?? false;
  if (!any(message.toolCalls) && !message.turns?.some((t) => any(t.toolCalls))) return message;
  return {
    ...message,
    ...(message.toolCalls ? { toolCalls: settle(message.toolCalls) } : {}),
    ...(message.turns ? { turns: message.turns.map((t) => ({ ...t, toolCalls: settle(t.toolCalls) })) } : {}),
  };
}

export const SUBAGENT_RESULTS_TOOL = "subagent_results_tool";

/**
 * What a subagent_results_tool call handed the agent, one entry per subagent ("### sa_x: <task>\n<report>"):
 * findings, a failure, or that it was still working at the time (`status: "running"`, a snapshot, not live).
 */
export function collectedSubagents(result: string): SubagentRun[] {
  return result
    .split(/\n\n(?=### sa_[a-z0-9]+: )/)
    .map((s) => /^### (sa_[a-z0-9]+): ([^\n]*)\n?([\s\S]*)$/.exec(s))
    .filter((m): m is RegExpExecArray => m !== null)
    .map(([, id, task, body]): SubagentRun => {
      // The closing note ("1 still running: call … again", an unknown id) is for the model.
      const report = body.replace(/\n\n(\d+ still running:|No subagent with id)[\s\S]*$/, "").trim();
      if (/^(Still working|Waiting for a free slot)/.test(report)) return { id, task, status: "running", calls: [], report };
      if (report.startsWith("Failed: ")) return { id, task, status: "error", calls: [], report: report.slice(8) };
      return { id, task, status: "done", calls: [], report };
    });
}

/** Each subagent of a call: its recorded progress, else what its result says, else just the tasks it was given. */
export function subagentsOf(tc: ToolCall): SubagentRun[] {
  if (tc.name === SUBAGENT_RESULTS_TOOL) return collectedSubagents(tc.result ?? "");
  if (tc.subagents?.length) return tc.subagents;
  const tasks = tasksOf(tc);
  // Calls from before subagents ran in the background: the result was every report, joined.
  const sections = (tc.result ?? "").split(/\n\n---\n\n(?=## Subagent \d+: )/);
  const parsed = sections
    .map((s) => /^## Subagent (\d+): ([^\n]*)\n\n([\s\S]*)$/.exec(s))
    .filter((m): m is RegExpExecArray => m !== null)
    .map(([, , task, report]): SubagentRun => ({ task, calls: [], report, status: /^\[(subagent (error|cancelled|hit iteration limit)|error:)/.test(report) ? "error" : "done" }));
  if (parsed.length > 0) return parsed;
  if (tc.result === undefined || tc.result.startsWith("Started ")) return tasks.map((task) => ({ task, status: "queued", calls: [] }));
  // A failure of the whole call ("Subagent execution error: …"): every task failed with it.
  return tasks.map((task) => ({ task, calls: [], status: "error", report: tc.result }));
}

/** "2 subagents working · 1 done · 5 tool calls" while any works, "Ran 2 subagents" (· n failed) after. */
export function subagentLabel(tc: ToolCall): string {
  const runs = subagentsOf(tc);
  const n = runs.length;
  const noun = `subagent${n === 1 ? "" : "s"}`;
  const active = runs.filter(isActive).length;
  if (active === 0 && tc.result !== undefined) {
    const failed = runs.filter((r) => r.status === "error").length;
    return `Ran ${n} ${noun}${failed ? ` · ${failed} failed` : ""}`;
  }
  const done = n - active;
  const calls = runs.reduce((sum, r) => sum + r.calls.length, 0);
  return `${n} ${noun} working${done ? ` · ${done} done` : ""}${calls ? ` · ${calls} tool call${calls === 1 ? "" : "s"}` : ""}`;
}
