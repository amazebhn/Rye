/**
 * Agent router — uses explicit @mentions first, then optionally the decision
 * model to route untagged messages in generic chats and orchestrate
 * agent-to-agent follow-up replies based on chattiness settings.
 */

import { getSettings } from "../config.js";
import { decide, type Answers, type ChoiceAnswer, type DecideOptions, type Questions } from "../decision/index.js";
import type { AgentDefinition } from "./store.js";
import { chattinessPolicy, type AgentChattiness } from "./settings.js";
import { piiMasked } from "../pii/service.js";

export interface RecentTurn {
  role: "user" | "assistant";
  speaker: string;
  content: string;
}

export type DecideFn = (state: unknown, questions: Questions, opts?: DecideOptions) => Promise<Answers>;

const AUTO_ROUTE_MIN_CONFIDENCE = 0.65;

function summarizeAgent(agent: AgentDefinition): string {
  const desc = agent.description.trim();
  if (desc) return `${agent.name}: ${desc}`;
  return `${agent.name}: ${agent.instructions.slice(0, 140).replace(/\s+/g, " ").trim()}`;
}

/** How sure the decision model must be to take the conversation away from the agent already working in it. */
const SWITCH_AWAY_MIN_CONFIDENCE = 0.8;

/** The agent that was doing the work when the user's next message arrived (`previousWorker`). */
export interface PreviousWorker {
  agent: AgentDefinition;
  /** Its turn stopped part-way: paused at the tool-round limit, or waiting on a question or approval. */
  waiting: boolean;
}

/**
 * Who was working with the user at the end of a stored chat: the agent whose reply to the last user
 * message carries the work. Replies that agents merely added afterwards (`meta.routed: "follow-up"`)
 * don't count, a tag hand-off does. Null when that was Rye, or the chat has no reply yet.
 */
export function previousWorker(
  messages: readonly unknown[],
  hasPendingPrompt: boolean,
  getAgent: (id: string) => AgentDefinition | null,
): PreviousWorker | null {
  type Stored = { role?: unknown; agentId?: unknown; paused?: unknown; meta?: { routed?: unknown } | null };
  const replies: Stored[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (typeof m !== "object" || m === null) continue;
    const rec = m as Stored;
    if (rec.role === "user") break;
    if (rec.role === "assistant") replies.unshift(rec);
  }
  const working = replies.filter((r) => r.meta?.routed !== "follow-up").at(-1);
  if (!working || typeof working.agentId !== "string") return null;
  const agent = getAgent(working.agentId);
  if (!agent) return null;
  const last = replies.at(-1)!;
  return { agent, waiting: last === working && (last.paused === true || hasPendingPrompt) };
}

const CONTINUATION_RE =
  /^(yes|yep|yeah|yup|ok(ay)?|k|sure|please( do)?|go( ahead| on| for it)?|do (it|that|so|both|them)|continue|carry on|keep going|proceed|next|sounds (good|great)|looks (good|great)|lgtm|perfect|great|nice|thanks?( you)?|ty|no|nope|nah|and then|then|what('s| is) next|try again|retry|again|\d{1,2}|(the )?(first|second|third|last|former|latter)( one)?|option \w+|both|neither|all of (them|the above))\b/i;

/** A short message that only makes sense as an answer to the previous reply ("yes", "go ahead", "the second one"). */
export function isContinuationMessage(message: string): boolean {
  const t = message.trim();
  if (!t || t.split(/\s+/).length > 8) return false;
  return CONTINUATION_RE.test(t);
}

/** The user turning to Rye by name ("rye, …", "ask rye"): never kept with the previous agent. */
const ASKS_FOR_RYE_RE = /\brye\b/i;

/**
 * Pick the best specialist agent for an untagged user message in a generic chat.
 * Returns null when general Rye should handle the turn.
 *
 * `current` is the agent already working with the user (it answered last). The conversation stays with
 * it unless the message clearly belongs elsewhere: a short continuation ("yes", "go ahead") stays without
 * asking the model, the model is told to keep it, and leaving it takes `SWITCH_AWAY_MIN_CONFIDENCE`. The
 * user saw an agent's unfinished work handed to Rye or another agent by their next message.
 */
export async function pickAutoRoutedAgent(opts: {
  message: string;
  recentTurns: RecentTurn[];
  agents: AgentDefinition[];
  current?: AgentDefinition | null;
  signal?: AbortSignal;
  decideFn?: DecideFn;
}): Promise<AgentDefinition | null> {
  if (opts.agents.length === 0) return null;
  if (!opts.decideFn && getSettings().decision.provider === "off") return null;

  const current =
    opts.current && !ASKS_FOR_RYE_RE.test(opts.message) ? (opts.agents.find((a) => a.id === opts.current!.id) ?? null) : null;
  if (current && isContinuationMessage(opts.message)) return current;

  const criteria: Record<string, string> = {
    rye: "General production support assistant — use this for general questions or when no specialist clearly fits.",
  };
  const bySlug = new Map<string, AgentDefinition>();
  for (const agent of opts.agents) {
    criteria[agent.slug] =
      agent.id === current?.id
        ? `${summarizeAgent(agent)} — ALREADY WORKING WITH THE USER: it wrote the previous reply and may have next steps or open questions.`
        : summarizeAgent(agent);
    bySlug.set(agent.slug, agent);
  }

  const instructions = current
    ? `Choose which agent should respond to the latest user message. '${current.slug}' answered last and may be part-way through work with the user: choose '${current.slug}' again if the message follows on from that work in any way (an answer, a follow-up question, a go-ahead, a correction, the next step). Choose someone else only when the message clearly starts a different subject that another choice fits, or the user asks for another agent or for Rye by name.`
    : "Choose which agent should respond to the latest user message. Pick a specialist only if the message clearly falls in their domain; otherwise pick 'rye'.";

  const runDecide = opts.decideFn ?? decide;
  try {
    const answers = await runDecide(
      {
        // PII mode: masked before it is cut (piiMasked), so the routing model is never sent half a value.
        latest_user_message: piiMasked(opts.message).slice(0, 1500),
        recent_conversation: opts.recentTurns.slice(-6).map((t) => ({
          speaker: t.speaker,
          excerpt: piiMasked(t.content).slice(0, 400),
        })),
        ...(current ? { currently_working_with_user: current.slug } : {}),
      },
      { responder: { type: "choice", instructions, criteria } },
      { signal: opts.signal },
    );

    const ans = answers.responder as ChoiceAnswer | undefined;
    if (!ans || ans.type !== "choice") return current;
    if (current) {
      if (ans.choice === current.slug || ans.confidence < SWITCH_AWAY_MIN_CONFIDENCE) return current;
      return ans.choice === "rye" ? null : (bySlug.get(ans.choice) ?? current);
    }
    if (ans.choice === "rye") return null;
    if (ans.confidence < AUTO_ROUTE_MIN_CONFIDENCE) return null;
    return bySlug.get(ans.choice) ?? null;
  } catch {
    // The model couldn't be asked: unfinished work stays where it is rather than falling to Rye.
    return current;
  }
}

/**
 * The agent to hand to because someone tagged them: one tagged in the last reply first,
 * then the next agent the user tagged who hasn't spoken yet (removed from `queued`).
 * An agent tagging itself doesn't count. Null when nobody was tagged.
 */
export function pickTaggedAgent(
  taggedInReply: AgentDefinition[],
  queued: AgentDefinition[],
  lastSpeakerId: string | null,
): { agent: AgentDefinition; by: "reply" | "user" } | null {
  const fromReply = taggedInReply.find((a) => a.id !== lastSpeakerId);
  if (fromReply) {
    const i = queued.findIndex((a) => a.id === fromReply.id);
    if (i >= 0) queued.splice(i, 1);
    return { agent: fromReply, by: "reply" };
  }
  while (queued.length > 0) {
    const next = queued.shift()!;
    if (next.id !== lastSpeakerId) return { agent: next, by: "user" };
  }
  return null;
}

/**
 * Decide whether another agent should chime in after `lastSpeaker` responded.
 * Returns null when the conversation should pause and wait for the user.
 */
export async function pickFollowUpAgent(opts: {
  recentTurns: RecentTurn[];
  lastSpeakerId: string | null;
  agents: AgentDefinition[];
  chattiness: AgentChattiness;
  hopIndex: number;
  signal?: AbortSignal;
  decideFn?: DecideFn;
}): Promise<AgentDefinition | null> {
  const policy = chattinessPolicy(opts.chattiness);
  if (policy.maxHops <= 0 || opts.hopIndex >= policy.maxHops) return null;

  const candidates = opts.agents.filter((a) => a.id !== opts.lastSpeakerId);
  if (candidates.length === 0) return null;
  if (!opts.decideFn && getSettings().decision.provider === "off") return null;

  const criteria: Record<string, string> = {
    none: "No other agent needs to reply; hand back to the user.",
  };
  const bySlug = new Map<string, AgentDefinition>();
  for (const agent of candidates) {
    criteria[agent.slug] = summarizeAgent(agent);
    bySlug.set(agent.slug, agent);
  }

  const runDecide = opts.decideFn ?? decide;
  try {
    const answers = await runDecide(
      {
        recent_conversation: opts.recentTurns.slice(-6).map((t) => ({
          speaker: t.speaker,
          excerpt: piiMasked(t.content).slice(0, 600),
        })),
        follow_up_hop: opts.hopIndex + 1,
        max_hops: policy.maxHops,
      },
      {
        next_speaker: {
          type: "choice",
          instructions: `Decide if another specialist agent should reply next. ${policy.guidance} Otherwise choose 'none'.`,
          criteria,
        },
      },
      { signal: opts.signal },
    );

    const ans = answers.next_speaker as ChoiceAnswer | undefined;
    if (!ans || ans.type !== "choice" || ans.choice === "none") return null;
    if (ans.confidence < policy.minConfidence) return null;
    return bySlug.get(ans.choice) ?? null;
  } catch {
    return null;
  }
}
