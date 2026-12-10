/**
 * A scripted stand-in for the agent loop, for looking at task runs in a browser without a model.
 *
 * **Test-only.** The server uses it in place of `runAgent` for background runs when the variable
 * `RYE_TASKS_FAKE_MODEL` is set to exactly `1` (anything else is ignored), the way
 * `RYE_CODE_FAKE_ENGINE=1` swaps the code engine. No model is called; the task tools it "calls" are
 * the real ones (`runTaskTool`), so the task really moves. Run it only on a throwaway
 * `RYE_DATA_DIR`/`RYE_CONFIG_DIR`. Unit tests don't use it: they script `RunTurn` directly.
 *
 * What a run does is read from the task's own words:
 *   - by default: reads the task, closes it with an outcome, says so (one tool call, then
 *     `complete_task_tool`);
 *   - "ask me": reads the task, then asks which of two options to take; the answer closes it;
 *   - "slowly": the same as the default with twenty seconds of "work" in the middle (room to press Stop,
 *     or to see another task queue behind it);
 *   - "keep going": stops at the tool-round limit; Continue closes it;
 *   - "fail": the model can't be reached;
 *   - "forget": answers without closing the task;
 *   - "comment": leaves a progress comment on the task (`update_task_tool` with `comment`) before the rest.
 */

import type { AgentEvent } from "../agent/loop.js";
import { getRunContext } from "../run-context.js";
import { runTaskTool } from "../tools/tasks.js";
import type { AgentTurnsDeps } from "../chat/agent-turns.js";

export const FAKE_TASK_MODEL_ENV = "RYE_TASKS_FAKE_MODEL";
const MODEL = "scripted-run";

/** Waits, unless the run is stopped first; false when it was. */
function pause(ms: number): Promise<boolean> {
  const signal = getRunContext()?.signal;
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const timer = setTimeout(() => resolve(true), ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve(false);
      },
      { once: true },
    );
  });
}

export function fakeTaskAgent(stepMs = 700): AgentTurnsDeps["run"] {
  /** The task each session is working on ("T-12"), from its first message. */
  const taskOf = new Map<string, string>();

  async function* say(text: string): AsyncGenerator<AgentEvent> {
    for (const word of text.match(/\S+\s*/g) ?? []) {
      yield { type: "token", content: word };
      if (!(await pause(Math.min(40, stepMs)))) return;
    }
  }
  const usage = (n: number): AgentEvent => ({ type: "usage", input_tokens: 1200 * n, output_tokens: 80 * n, context_pct: 1, model: MODEL, provider: "test", cost_usd: 0.0012 * n });

  async function* call(name: string, args: Record<string, unknown>, agentId: string | undefined, sessionId: string): AsyncGenerator<AgentEvent> {
    yield { type: "tool_pending", name };
    if (!(await pause(stepMs / 2))) return;
    yield { type: "tool_start", name, args };
    if (!(await pause(stepMs))) return;
    let content: string;
    try {
      content = runTaskTool(name, args, { agentId, sessionId });
    } catch (err) {
      content = `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
    yield { type: "tool_result", name, content };
  }

  return async function* ({ sessionId, message, agent }): AsyncGenerator<AgentEvent> {
    const agentId = agent?.id;
    const stopped = () => getRunContext()?.signal?.aborted === true;
    const first = /\(task (T-\d+)\)/.exec(message);
    if (first && !taskOf.has(sessionId)) taskOf.set(sessionId, first[1]);
    const id = taskOf.get(sessionId);
    yield { type: "session", session_id: sessionId };
    yield { type: "iter_start" };
    if (id === undefined) {
      yield* say("This is a scripted run with no model behind it, and I don't know which task this is.");
      yield { type: "done", session_id: sessionId };
      return;
    }
    const complete = async function* (outcome: string, reply: string): AsyncGenerator<AgentEvent> {
      yield* call("complete_task_tool", { id, outcome }, agentId, sessionId);
      if (stopped()) return;
      yield usage(2);
      yield { type: "iter_start" };
      yield* say(reply);
      if (stopped()) return;
      yield usage(1);
      yield { type: "done", session_id: sessionId };
    };

    // A later message: the answer to its question, Continue, or anything else the user adds.
    if (!first) {
      const answer = message.replace(/\s+/g, " ").trim().slice(0, 80);
      const continued = /^\[System\]|^continue\b/i.test(answer) || answer.length === 0;
      yield* say(continued ? "Carrying on from where I stopped." : `Going with "${answer}".`);
      if (stopped()) return;
      yield* complete(continued ? "Finished after continuing: everything checked out." : `Went with "${answer}" and finished the rest.`, "That's done; the outcome is on the task.");
      return;
    }

    const brief = message.toLowerCase();
    if (/\bfail\b/.test(brief)) {
      if (!(await pause(stepMs))) return;
      yield { type: "error", message: "The model didn't answer: connection refused (scripted)." };
      return;
    }
    yield* say("I'll read the task first.");
    if (stopped()) return;
    yield* call("read_task_tool", { id }, agentId, sessionId);
    if (stopped()) return;
    yield usage(1);

    if (/\bslowly\b/.test(brief)) {
      yield { type: "iter_start" };
      yield* say("This one takes a while.");
      if (!(await pause(20_000))) return;
    }
    if (/\bask me\b/.test(brief)) {
      yield { type: "iter_start" };
      yield* say("Two ways to do this would fit.");
      if (stopped()) return;
      yield { type: "tool_start", name: "ask_user_tool", args: { question: "Which one should I go with?", options: ["The first option", "The second option"] } };
      yield { type: "prompt", prompt_id: `fake-${sessionId}-${Date.now()}`, prompt_type: "choice", question: "Which one should I go with?", options: ["The first option", "The second option"] };
      yield { type: "done", session_id: sessionId };
      return;
    }
    if (/\bkeep going\b/.test(brief)) {
      yield { type: "iter_start" };
      yield* say("Still working through it.");
      if (stopped()) return;
      yield { type: "pause", message: "I've reached the tool-round limit for one turn.", rounds: 25 };
      yield { type: "done", session_id: sessionId };
      return;
    }
    yield { type: "iter_start" };
    if (/\bcomment\b/.test(brief)) {
      yield* call("update_task_tool", { id, comment: "Progress: read the task and checked the **first half**.\n- nothing unusual so far\n- the rest is next" }, agentId, sessionId);
      if (stopped()) return;
      yield usage(1);
      yield { type: "iter_start" };
    }
    if (/\bforget\b/.test(brief)) {
      yield* say("I looked into it and everything seems in order.");
      if (stopped()) return;
      yield { type: "done", session_id: sessionId };
      return;
    }
    yield* complete("Checked it: nothing unusual. (A scripted run; no model was used.)", "Done. I've closed the task with what I found.");
  };
}
