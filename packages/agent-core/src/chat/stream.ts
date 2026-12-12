import type { AgentEvent } from "../agent/loop.js";
import { toolTitle } from "../tools/titles.js";
import { promptSse } from "./agent-turns.js";

export type SseSender = (event: Record<string, unknown>) => Promise<void>;

export interface TurnStreamOutcome {
  text: string;
  /** True when the turn ended on pause, prompt, or error (so follow-up agents should not run). */
  stoppedEarly: boolean;
  /** True when the agent yielded its terminal `done` event (false on error or abort). */
  sawDone: boolean;
  finalSessionId: string;
}

/**
 * Forward one `runAgent` turn's events to the SSE writer, withholding `done` so the
 * caller can emit a single terminal `done` after any follow-up agent turns complete.
 */
export async function forwardAgentTurn(
  events: AsyncIterable<AgentEvent>,
  sessionId: string,
  send: SseSender,
): Promise<TurnStreamOutcome> {
  let text = "";
  let stoppedEarly = false;
  let sawDone = false;
  let finalSessionId = sessionId;

  for await (const ev of events) {
    switch (ev.type) {
      case "session":
        finalSessionId = ev.session_id;
        await send({ type: "session", session_id: ev.session_id });
        break;
      case "iter_start":
        await send({ type: "iter_start" });
        break;
      case "token":
        text += ev.content;
        await send({ type: "token", content: ev.content });
        break;
      case "tool_pending":
        await send({ type: "tool_pending", name: ev.name, title: toolTitle(ev.name) });
        break;
      case "tool_start":
        await send({ type: "tool_start", name: ev.name, args: ev.args });
        break;
      case "tool_result":
        await send({ type: "tool_result", name: ev.name, content: ev.content });
        break;
      case "subagent":
        await send({ type: "subagent", subagent: ev.update });
        break;
      case "goal":
        await send({ type: "goal", goal: ev.goal });
        break;
      case "usage":
        await send({
          type: "usage",
          input_tokens: ev.input_tokens,
          output_tokens: ev.output_tokens,
          context_pct: ev.context_pct,
          model: ev.model,
          provider: ev.provider,
          cost_usd: ev.cost_usd,
        });
        break;
      case "pause":
        stoppedEarly = true;
        await send({ type: "pause", content: ev.message, rounds: ev.rounds });
        break;
      case "prompt":
        // A subagent's question is live: the run goes on while it waits.
        if (!ev.live) stoppedEarly = true;
        await send(promptSse(ev));
        break;
      case "prompt_closed":
        await send({ type: "prompt_closed", prompt_id: ev.prompt_id, content: ev.reason });
        break;
      case "iter_summary":
        await send({ type: "iter_summary", content: ev.content });
        break;
      case "sop_draft":
        await send({
          type: "sop_draft",
          sop_id: ev.sop_id,
          title: ev.title,
          proposed_content: ev.proposed_content,
          original_content: ev.original_content,
        });
        break;
      case "env_changed":
        await send({ type: "env_changed", env_key: ev.env_key, env_name: ev.env_name });
        break;
      case "pii":
        await send({ type: "pii", pii: ev.stats });
        break;
      case "tool_pick":
        await send({ type: "tool_pick", content: ev.reason });
        break;
      case "done":
        finalSessionId = ev.session_id;
        sawDone = true;
        break;
      case "error":
        stoppedEarly = true;
        await send({ type: "error", error: ev.message });
        break;
    }
  }

  return { text, stoppedEarly, sawDone, finalSessionId };
}

/**
 * Run the primary turn and optional follow-up turns, emitting `done` once at the end
 * whenever the last completed turn yielded `done` (including pauses and prompts),
 * and never after an error or abort.
 */
export async function orchestrateChatStream(opts: {
  runFirst: () => Promise<TurnStreamOutcome>;
  runFollowUps?: (first: TurnStreamOutcome) => Promise<TurnStreamOutcome | null>;
  send: SseSender;
  signal: AbortSignal;
}): Promise<void> {
  const first = await opts.runFirst();
  let last = first;

  if (opts.runFollowUps && !first.stoppedEarly && !opts.signal.aborted) {
    const followLast = await opts.runFollowUps(first);
    if (followLast) last = followLast;
  }

  if (last.sawDone && !opts.signal.aborted) {
    await opts.send({ type: "done", session_id: last.finalSessionId });
  }
}
