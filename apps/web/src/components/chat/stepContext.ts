import React from "react";
import type { ToolCall } from "../../utils/types";
import type { CodeToolContext, ToolPhase } from "../../utils/toolLabel";

/**
 * How the activity timeline shows a coding engine's steps. Provided only round a code chat's
 * conversation (`CodeSessionView`); without it (every plain chat) the timeline labels and opens
 * Rye's own tools exactly as before.
 */
export interface CodeStepContext {
  /** For the step labels: where the session's workspace is, so paths show relative to it. */
  tools: CodeToolContext;
  /**
   * A call's opened body, in place of its raw arguments and result (a command's output, an edit's
   * lines, a file's text). Undefined for a call it has nothing better for.
   */
  renderDetails?: (tc: ToolCall, phase: ToolPhase) => React.ReactNode | undefined;
  /** A finished reply's steps stay open when there are at most this many. */
  keepOpenUpTo?: number;
}

export const StepContext = React.createContext<CodeStepContext | null>(null);
