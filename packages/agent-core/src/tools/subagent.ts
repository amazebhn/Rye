/**
 * Subagent tools. The agent loop runs both itself, against its run's pool (agent/subagent-pool.ts): spawning
 * returns at once and the subagents work in the background while the agent carries on. Anywhere else (a
 * subagent, a tool called outside a chat run) there is no pool, so they only say so.
 */

import { type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";

export const SPAWN_SUBAGENTS_TOOL = "spawn_subagents_tool";
/** Tasks one call may start. How many run at once is the pool's limit (3 per run); the rest wait their turn. */
export const MAX_TASKS_PER_SPAWN = 8;
export const SUBAGENT_RESULTS_TOOL = "subagent_results_tool";

export function subagentsUnavailable(): string {
  return "Subagents can only be started and collected by the main agent of a chat.";
}

export const subagentTools: Tool[] = [
  {
    name: SPAWN_SUBAGENTS_TOOL,
    description:
      "Start subagents in the background (up to 8 per call; 3 work at a time and the rest wait their turn), each with one focused, " +
      "self-contained task (it sees nothing else: name the tables, " +
      "services, time range and what to report). Returns at once with their ids; keep working on other parts meanwhile, then collect " +
      "their findings with subagent_results_tool. Findings you haven't collected are given to you before you finish. Use it when the " +
      "work splits into independent parts worth doing in parallel (e.g. \"check CloudWatch for errors\", \"query the DB for recent failures\"), " +
      "not for one quick lookup or for steps that depend on each other.",
    parameters: Type.Object({
      tasks: Type.Array(Type.String({ description: "A self-contained task for one subagent." }), {
        description: "Independent tasks, one per subagent (max 8 per call).",
        minItems: 1,
        maxItems: MAX_TASKS_PER_SPAWN,
      }),
    }),
  },
  {
    name: SUBAGENT_RESULTS_TOOL,
    description:
      "Collect findings from subagents started with spawn_subagents_tool: each finished one's report (once), and how far the others are. " +
      "wait=\"all\" (default) blocks until the named subagents have all finished, \"any\" until one more has, \"none\" returns at once.",
    parameters: Type.Object({
      ids: Type.Optional(Type.Array(Type.String(), { description: "Subagent ids (sa_…); all of this run's when left out." })),
      wait: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("any"), Type.Literal("none")], { description: "How long to wait (default all)." })),
      timeout_seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 300, description: "The longest to wait (default 180)." })),
    }),
  },
];
