/**
 * Per-run state for a single /chat/ agent run, isolated via AsyncLocalStorage
 * so concurrent runs in different chats never see each other's env or drafts.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { SopDraftEvent } from "./tools/index.js";
import type { FilterCapture } from "./copilot-filter.js";
import type { PiiScope } from "./pii/scope.js";
import type { ModelEffort } from "@rye/shared";

export interface RunContext {
  /** Environment key for this run; null means the base ("default") config. */
  envKey: string | null;
  sopDraftMode: boolean;
  pendingDraftEvents: SopDraftEvent[];
  /** Content-filter results from this run's latest Copilot chat request. */
  contentFilter?: FilterCapture;
  /** Aborted when the client disconnects (the Stop button); the run should wind down. */
  signal?: AbortSignal;
  /**
   * PII mode for this run (pii/service.ts): the chat's scope, `false` when the chat isn't in PII
   * mode, absent until the run decides (`beginRunPii`). Subagents inherit it with the context.
   */
  pii?: PiiScope | false;
  /**
   * Reasoning effort for this run's own model calls: the agent loop's turns only, never titles, step labels,
   * compaction, goal checks, the decision model or subagents (which inherit the context but don't read it).
   * Set only by task runs (`effortForPriority`, chat/agent-turns.ts); unset is the provider's default.
   * Translated per provider by `effortRequest` (llm-provider.ts).
   */
  effort?: ModelEffort;
  /**
   * The session the run answers in (POST /chat/, background runs). Read where a run must know its own chat: a
   * `[[chat:…]]` link to that same chat is skipped (agent/references.ts). Subagents inherit it with the context.
   */
  sessionId?: string;
}

const storage = new AsyncLocalStorage<RunContext>();

export function getRunContext(): RunContext | undefined {
  return storage.getStore();
}

export function runWithContext<T>(ctx: RunContext, fn: () => T): T {
  return storage.run(ctx, fn);
}
