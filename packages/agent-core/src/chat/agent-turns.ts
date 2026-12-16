/**
 * The real `RunTurn` of a background chat run (chat/background.ts): one turn of Rye's own agent
 * loop, `runAgent`, with no HTTP request behind it.
 *
 * It is what `POST /chat/` does for a plain turn (server.ts `streamOneTurn`), less everything a
 * person at a keyboard brings: no routing between agents (the run's agent answers, on its own model
 * when it has one: `turnModelFor`), no follow-up replies from other agents, no attachments, no voice.
 * The events come out in the vocabulary that stream uses (`agentEventToSse`), so the server can
 * build the stored reply from them and a tab that sends into the run's chat can watch them.
 *
 * `runAgent` saves the session through `persist()` as it goes, so each reply is stamped with who
 * wrote it, exactly as in a chat a tab runs.
 */

import type { RunEvent, SSEEvent } from "@rye/shared";
import type { AgentDefinition } from "../agents/store.js";
import { turnModelFor } from "../agents/turns.js";
import { CONTINUE_MESSAGE } from "../agent/continue.js";
import type { AgentEvent } from "../agent/loop.js";
import { runWithContext, type RunContext } from "../run-context.js";
import { toolTitle } from "../tools/titles.js";
import type { RunTurn, TurnInput } from "./background.js";

/**
 * A `prompt` event as it is streamed: the question and its options, and, when they apply, PII mode's mark and the
 * tool (`prompt_pii`, `prompt_tool`), and for a subagent's live question `live` and who asks (`prompt_subagent`).
 */
export function promptSse(ev: Extract<AgentEvent, { type: "prompt" }>): RunEvent & SSEEvent {
  return {
    type: "prompt",
    prompt_id: ev.prompt_id,
    prompt_type: ev.prompt_type,
    question: ev.question,
    options: ev.options,
    multi_select: ev.multi_select,
    ...(ev.pii ? { prompt_pii: ev.pii } : {}),
    ...(ev.tool ? { prompt_tool: ev.tool } : {}),
    ...(ev.live ? { live: true as const } : {}),
    ...(ev.subagent ? { prompt_subagent: ev.subagent } : {}),
  };
}

/** One agent event as `POST /chat/` streams it; null for the ones it doesn't send. */
export function agentEventToSse(ev: AgentEvent): RunEvent | null {
  switch (ev.type) {
    case "session":
      return { type: "session", session_id: ev.session_id };
    case "iter_start":
      return { type: "iter_start" };
    case "token":
      return { type: "token", content: ev.content };
    case "tool_pending":
      return { type: "tool_pending", name: ev.name, title: toolTitle(ev.name) };
    case "tool_start":
      return { type: "tool_start", name: ev.name, args: ev.args };
    case "tool_result":
      return { type: "tool_result", name: ev.name, content: ev.content };
    case "subagent":
      return { type: "subagent", subagent: ev.update };
    case "goal":
      return { type: "goal", goal: ev.goal };
    case "usage":
      return { type: "usage", input_tokens: ev.input_tokens, output_tokens: ev.output_tokens, context_pct: ev.context_pct, model: ev.model, provider: ev.provider, cost_usd: ev.cost_usd, ...(ev.effort ? { effort: ev.effort } : {}) };
    case "pause":
      return { type: "pause", content: ev.message, rounds: ev.rounds };
    case "prompt":
      return promptSse(ev);
    case "prompt_closed":
      return { type: "prompt_closed", prompt_id: ev.prompt_id, content: ev.reason };
    case "iter_summary":
      return { type: "iter_summary", content: ev.content };
    case "env_changed":
      return { type: "env_changed", env_key: ev.env_key, env_name: ev.env_name };
    case "pii":
      // PII mode: what was masked for this reply; the stored reply keeps it in its details (`applyRunEvent`).
      return { type: "pii", pii: ev.stats };
    case "tool_pick":
      return { type: "tool_pick", content: ev.reason };
    case "done":
      return { type: "done", session_id: ev.session_id };
    case "error":
      return { type: "error", error: ev.message };
    default:
      // An SOP draft is a proposal for the person in the chat to approve; a background run has nobody there.
      return null;
  }
}

export interface AgentTurnsDeps {
  /**
   * One turn of the agent loop: `runAgent` with the server's stores bound. No tool group is asked
   * for here: a message that names a tool (a task's prompt names `complete_task_tool`) loads that
   * tool's group by the selector's own rule, and the session keeps its groups after that.
   */
  run: (input: { sessionId: string; message: string; turnId: string; model?: string; agent: AgentDefinition | null }) => AsyncIterable<AgentEvent>;
  agent: (id: string) => AgentDefinition | null;
  /** The environment the run works in (the user's current default). */
  envKey: () => string | null;
}

/** A `RunTurn` that runs the agent loop. Every `next()` happens inside the run's own context (its env, its stop signal). */
export function agentTurns(deps: AgentTurnsDeps): RunTurn {
  return async function* (input: TurnInput): AsyncGenerator<RunEvent> {
    const agent = input.agentId ? deps.agent(input.agentId) : null;
    if (input.agentId && !agent) {
      yield { type: "error", error: "The agent this was given to no longer exists. Give the task to someone else and run it again." };
      return;
    }
    // The turn's reasoning effort (a task's priority, read as the turn started) rides on the run's context, where
    // only the agent loop's own model calls read it.
    const context: RunContext = { envKey: deps.envKey(), sopDraftMode: false, pendingDraftEvents: [], signal: input.signal, sessionId: input.sessionId, ...(input.effort ? { effort: input.effort } : {}) };
    const model = turnModelFor(input.model, agent);
    const events = runWithContext(context, () =>
      deps.run({
        sessionId: input.sessionId,
        message: input.continue ? CONTINUE_MESSAGE : input.message,
        turnId: input.turnId,
        ...(model ? { model } : {}),
        agent,
      })[Symbol.asyncIterator](),
    );
    try {
      while (true) {
        const next = await runWithContext(context, () => events.next());
        if (next.done) return;
        const event = agentEventToSse(next.value);
        if (event) yield event;
      }
    } finally {
      await runWithContext(context, async () => {
        await events.return?.(undefined);
      }).catch(() => {});
    }
  };
}
