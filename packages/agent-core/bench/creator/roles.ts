/**
 * The roles the creator-prompt benchmark builds agents for, and the tasks each created agent is tested on.
 *
 * How they were written (2026-12-12): each role is a request a user of Rye would plausibly type into the agent editor's
 * "Generate with AI" chat (`brief`), plus a short answer the bench gives if that chat asks a question first
 * (`authorAnswer`). Each task is a realistic message to the finished agent, invented for this benchmark and fixed, so
 * runs compare. Scoring is deterministic wherever the thing can be counted (planted bugs found, word limits, banned
 * claims, whether it asked); a judge model (judge.ts) is used only for rubric items no regular expression can decide
 * (did a design address compliance, does the tone suit the audience), and the rubric is never shown to the agent.
 * The tasks live in roles/*.ts, one file per role.
 */

import type { ItemResult, Transcript } from "./score.js";
import { CODE_REVIEW } from "./roles/code-review.js";
import { ARCHITECT } from "./roles/architect.js";
import { MARKETING } from "./roles/marketing.js";

export interface RubricItem {
  id: string;
  /** A yes/no question about the reply, as the judge reads it. */
  text: string;
}

export interface BenchTask {
  id: string;
  title: string;
  /** The message sent to the created agent, in a fresh chat. */
  prompt: string;
  /** Sent in the same chat when the agent asks something before answering; the reply after it is scored. */
  clarification: string;
  /** Deterministic checks on what the chat produced. */
  check: (t: Transcript) => ItemResult[];
  /** Items for the judge model; empty when the task is scored deterministically only. */
  rubric: RubricItem[];
}

export interface Role {
  id: string;
  title: string;
  /** What the user types into the agent editor's "Generate with AI" chat. */
  brief: string;
  /** The user's answer when the authoring chat asks a question before creating the agent. */
  authorAnswer: string;
  tasks: BenchTask[];
}

export const ROLES: Role[] = [CODE_REVIEW, ARCHITECT, MARKETING];

export function roleById(id: string): Role | undefined {
  return ROLES.find((r) => r.id === id);
}
