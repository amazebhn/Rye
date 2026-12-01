import React from "react";
import type { DiffFile, DiffHunk, DiffLine } from "@rye/shared";
import type { ToolCall } from "../../utils/types";
import { codeEdits, codeToolPath, planItems, repoPath, type CodeToolContext, type EditHunk, type ToolPhase } from "../../utils/toolLabel";
import DiffView from "./DiffView";
import { PlanList } from "./PlanPill";
import { CommandDetail, OutputBlock } from "./RunLog";

/** Lines of an edit shown before it is cut short (the Changes tab has the whole diff). */
const MAX_EDIT_LINES = 120;
/** Unchanged lines kept either side of what an edit replaced. */
const CONTEXT_LINES = 2;
/** A result is slow to lay out past this; Copy still gets the full text. */
const MAX_RESULT_CHARS = 20_000;

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** An edit's replacements as a diff the `DiffView` can draw (no line numbers: the call doesn't know them). */
function editAsDiff(path: string, hunks: EditHunk[], added: boolean): DiffFile {
  let left = MAX_EDIT_LINES;
  let truncated = false;
  const take = (kind: DiffLine["kind"], texts: string[]): DiffLine[] => {
    const shown = texts.slice(0, Math.max(0, left));
    if (shown.length < texts.length) truncated = true;
    left -= shown.length;
    return shown.map((text) => ({ kind, text }));
  };
  const out: DiffHunk[] = hunks.map((h) => ({
    oldStart: 0,
    oldLines: 0,
    newStart: 0,
    newLines: 0,
    section: "",
    lines: [
      ...take("context", h.before.slice(-CONTEXT_LINES)),
      ...take("del", h.removed),
      ...take("add", h.added),
      ...take("context", h.after.slice(0, CONTEXT_LINES)),
    ],
  }));
  return {
    path,
    status: added ? "added" : "modified",
    additions: hunks.reduce((n, h) => n + h.added.length, 0),
    deletions: hunks.reduce((n, h) => n + h.removed.length, 0),
    binary: false,
    stage: "committed",
    sensitive: [],
    hunks: out.filter((h) => h.lines.length > 0),
    ...(truncated ? { truncated: true } : {}),
  };
}

function Result({ tc, phase }: { tc: ToolCall; phase: ToolPhase }) {
  if (tc.result === undefined) return <p className="code-log-empty">{phase === "running" ? "No result yet." : phase === "awaiting" ? "Waiting for your approval." : "No result."}</p>;
  if (!tc.result) return <p className="code-log-empty">Nothing came back.</p>;
  const cut = tc.result.length > MAX_RESULT_CHARS;
  return (
    <>
      <OutputBlock text={cut ? `${tc.result.slice(0, MAX_RESULT_CHARS)}\n…` : tc.result} label="Copy" />
      {cut && <p className="code-log-empty">Cut short here; the agent saw all of it.</p>}
    </>
  );
}

/** What was asked for, as one quiet line of facts ("in src/ · *.ts"). */
function Asked({ parts }: { parts: Array<string | false | undefined> }) {
  const shown = parts.filter(Boolean) as string[];
  if (shown.length === 0) return null;
  return <p className="code-step-asked">{shown.join(" · ")}</p>;
}

/**
 * A coding engine's step, opened: something to read rather than its raw arguments. A command shows as
 * a row of the Commands list does (`CommandDetail`: how it ended, copy, output); an edit as its removed
 * and added lines (`DiffView`, bare); a read as the text that came back; a search or fetch as what was
 * asked and what was found; a plan update as the plan. Undefined for anything else (the generic
 * arguments and result are shown then).
 */
export function codeStepDetails(tc: ToolCall, phase: ToolPhase, ctx: CodeToolContext): React.ReactNode | undefined {
  const a = tc.args;
  switch (tc.name) {
    case "Bash": {
      const command = str(a.command);
      if (!command) return undefined;
      const status = phase === "running" || phase === "awaiting" ? "running" : phase === "error" ? "failed" : "ok";
      const statusText = phase === "awaiting" ? "Waiting for your approval; it hasn’t run" : phase === "stopped" ? "Stopped before it finished" : undefined;
      return (
        <div className="code-step">
          {(command.includes("\n") || command.length > 90) && <OutputBlock text={command} label="Copy command" />}
          {str(a.description) && <p className="code-step-asked">{str(a.description)}</p>}
          <CommandDetail
            className="code-step-command"
            entry={{ command, status, output: tc.result ?? "", ...(tc.durationMs !== undefined ? { durationMs: tc.durationMs } : {}) }}
            statusText={statusText}
          />
        </div>
      );
    }
    case "Write":
    case "Edit":
    case "MultiEdit": {
      const hunks = codeEdits(tc);
      if (hunks.length === 0) return undefined;
      return (
        <div className="code-step">
          <div className="code-step-diff">
            <DiffView file={editAsDiff(codeToolPath(tc, ctx), hunks, tc.name === "Write")} mode="unified" bare />
          </div>
          {phase === "error" && tc.result && <OutputBlock text={tc.result} label="Copy" />}
        </div>
      );
    }
    case "Read":
      return (
        <div className="code-step">
          <Result tc={tc} phase={phase} />
        </div>
      );
    case "Grep":
    case "Glob": {
      const where = repoPath(str(a.path), ctx);
      return (
        <div className="code-step">
          <Asked parts={[where && where !== "." && `in ${where}`, str(a.glob) && `files ${str(a.glob)}`, str(a.type) && `type ${str(a.type)}`, str(a.output_mode)]} />
          <Result tc={tc} phase={phase} />
        </div>
      );
    }
    case "WebFetch":
    case "WebSearch":
      return (
        <div className="code-step">
          <Asked parts={[str(a.url), str(a.prompt) || str(a.query)]} />
          <Result tc={tc} phase={phase} />
        </div>
      );
    case "TodoWrite": {
      const plan = planItems(tc);
      if (plan.length === 0) return undefined;
      return (
        <div className="code-step">
          <PlanList plan={plan} />
        </div>
      );
    }
    default:
      return undefined;
  }
}
