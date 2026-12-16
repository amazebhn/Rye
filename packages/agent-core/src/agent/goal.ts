/**
 * /goal: a condition the user sets on a chat; after each reply the agent finishes, a separate, cheap model call
 * checks whether it is met, and if not the agent gets another round with the reason, up to a cap. Rye's own,
 * so it works on every model and harness (pi with Copilot or Ollama, the Claude harness). The same idea as
 * Claude Code's /goal, a pi extension's /goal and Copilot CLI's autopilot (with its --max-autopilot-continues
 * cap); none of those reach a Rye chat, which runs Rye's own loop.
 *
 *   /goal <condition>   set it (replacing any) and start working on it
 *   /goal               say where it stands
 *   /goal clear         drop it (also: off, stop, cancel)
 *
 * Goals are kept per session in `goals.json` in the data dir (small, rewritten whole).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import type { GoalState } from "@rye/shared";
import { models, type ResolvedModel } from "../llm-provider.js";

/** Extra rounds a goal may ask for in a row before Rye stops and says so. */
export const GOAL_MAX_ROUNDS = 8;

export type GoalCommand = { kind: "set"; condition: string } | { kind: "show" } | { kind: "clear" };

/** "/goal …" as typed (leading spaces allowed); null for any other message. */
export function parseGoalCommand(message: string): GoalCommand | null {
  const m = /^\s*\/goal(?:\s+([\s\S]*))?$/i.exec(message);
  if (!m) return null;
  const rest = (m[1] ?? "").trim();
  if (!rest) return { kind: "show" };
  if (/^(clear|off|stop|cancel|none|reset)$/i.test(rest)) return { kind: "clear" };
  return { kind: "set", condition: rest };
}

/** What the model is given in place of "/goal …": the work, framed. */
export function goalPrompt(condition: string): string {
  return `Work on this until it is done: ${condition}\n\n(The user set this as a goal with /goal. When you think it is met, say so plainly in your reply; Rye checks it after each reply and will ask you to keep going if it is not.)`;
}

/** The turn-context line while a goal is active, so later turns keep it in view. */
export function goalNote(goal: GoalState): string {
  return `**Active goal** (set by the user with /goal; checked after each of your replies): ${goal.condition}`;
}

/** Rye's reply to "/goal" and "/goal clear", which don't run the model. */
export function goalStatusText(goal: GoalState | null, cleared = false): string {
  if (cleared) return goal ? `Goal cleared: ${goal.condition}` : "There was no goal to clear.";
  if (!goal) return "No goal is set. Set one with `/goal <what done looks like>`, and I'll keep working until it's met.";
  const where =
    goal.status === "met" ? "Met." : goal.status === "stopped" ? `Stopped after ${goal.rounds} extra rounds${goal.lastReason ? `: ${goal.lastReason}` : "."}` : `Active, ${goal.rounds} extra round${goal.rounds === 1 ? "" : "s"} so far${goal.lastReason ? `; last check: ${goal.lastReason}` : "."}`;
  return `**Goal:** ${goal.condition}\n\n${where}\n\nClear it with \`/goal clear\`.`;
}

export class GoalStore {
  constructor(private readonly path: string) {}

  private read(): Record<string, GoalState> {
    try {
      return existsSync(this.path) ? (JSON.parse(readFileSync(this.path, "utf8")) as Record<string, GoalState>) : {};
    } catch {
      return {};
    }
  }

  private write(all: Record<string, GoalState>): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(all, null, 2));
    renameSync(tmp, this.path);
  }

  get(sessionId: string): GoalState | null {
    return this.read()[sessionId] ?? null;
  }

  /** The goal still being worked on, if any. */
  active(sessionId: string): GoalState | null {
    const g = this.get(sessionId);
    return g && g.status === "active" ? g : null;
  }

  set(sessionId: string, goal: GoalState): GoalState {
    const all = this.read();
    all[sessionId] = goal;
    this.write(all);
    return goal;
  }

  clear(sessionId: string): GoalState | null {
    const all = this.read();
    const was = all[sessionId] ?? null;
    if (was) {
      delete all[sessionId];
      this.write(all);
    }
    return was;
  }
}

let shared: GoalStore | null = null;
/** The data dir's store. Tests make their own. */
export function goalStore(dataDir: string): GoalStore {
  shared ??= new GoalStore(join(dataDir, "goals.json"));
  return shared;
}
export function setGoalStoreForTests(store: GoalStore | null): void {
  shared = store;
}

export interface GoalCheck {
  met: boolean;
  /** Not met, and the evidence shows it can't be (the thing asked for doesn't exist): stop rather than dig on. */
  impossible?: boolean;
  reason: string;
}

/** What the checker reads: the goal, what the agent did this run, and how it answered. */
export interface GoalEvidence {
  condition: string;
  reply: string;
  /** "sql_query_tool(query=…) → first line of the result", most recent last. */
  steps: string[];
}

export function goalCheckPrompt(e: GoalEvidence): string {
  const steps = e.steps.slice(-30).join("\n") || "(no tool calls this run)";
  const reply = e.reply.length > 6000 ? `${e.reply.slice(0, 2000)}\n…\n${e.reply.slice(-4000)}` : e.reply;
  return [
    `Goal: ${e.condition}`,
    "",
    "What the agent did this run (tool calls, most recent last):",
    steps,
    "",
    "The agent's latest reply:",
    reply || "(empty)",
    "",
    "Is the goal met, judging only by the evidence above? If it isn't, could more work meet it, or does the evidence show it can't be " +
      "met as stated (what it asks for doesn't exist, or contradicts the data)? Mark it impossible only on clear evidence, not because it is hard.",
    'Answer with one line of JSON: {"met": true|false, "impossible": true|false, "reason": "<one short sentence: what is still missing, why it is met, or why it can\'t be>"}',
  ].join("\n");
}

/** Reads the checker's answer; null when it isn't the JSON asked for. */
export function parseGoalCheck(text: string): GoalCheck | null {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]) as { met?: unknown; impossible?: unknown; reason?: unknown };
    if (typeof j.met !== "boolean") return null;
    return { met: j.met, ...(!j.met && j.impossible === true ? { impossible: true } : {}), reason: typeof j.reason === "string" ? j.reason.trim().slice(0, 300) : "" };
  } catch {
    return null;
  }
}

/** One cheap model call; null when it can't be asked or doesn't answer as asked (the goal then stops, not loops). */
export async function checkGoal(e: GoalEvidence, model: ResolvedModel, apiKey: string, signal?: AbortSignal): Promise<GoalCheck | null> {
  const ctx: Context = {
    systemPrompt: "You check whether an agent has met a goal its user set. Be strict: met means the evidence shows it done, not that the agent says it will do it. Output only the JSON asked for.",
    messages: [{ role: "user", content: goalCheckPrompt(e), timestamp: Date.now() }],
  };
  try {
    const result = (await models.complete(model, ctx, { apiKey, signal })) as AssistantMessage;
    const text = result.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    return parseGoalCheck(text);
  } catch {
    return null;
  }
}
