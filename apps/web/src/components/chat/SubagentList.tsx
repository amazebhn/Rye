import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Bot, ChevronRight } from "lucide-react";
import type { SubagentRun, ToolCall } from "../../utils/types";
import { subagentsOf } from "../../utils/subagents";
import { toolLabel } from "../../utils/toolLabel";
import { formatModelName } from "../../utils/modelNames";
import { formatDuration } from "../code/codeFormat";
import Collapse from "../shared/Collapse";
import ToolChip, { RowStatus, toolStatus, type ToolStatus } from "./ToolChip";

const REMARK_PLUGINS = [remarkGfm];

/** Ticks once a second while `active`, for elapsed times. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

// Unfinished subagents are settled when their run ends (utils/subagents.ts), so running means running. A snapshot
// (what a collect call handed over) is never live: one still working then shows as such, without a spinner.
function runStatus(run: SubagentRun, snapshot: boolean): ToolStatus {
  if (snapshot && (run.status === "running" || run.status === "queued")) return "stopped";
  return run.status === "queued" ? "running" : run.status;
}

/** "Haiku 4.5 · 4 calls · 12s", or while it works, what it is doing now. */
function runMeta(run: SubagentRun, status: ToolStatus, now: number): string {
  const parts: string[] = [];
  if (run.status === "queued") {
    parts.push("Waiting for a free slot…");
  } else if (status === "running") {
    const current = [...run.calls].reverse().find((c) => c.result === undefined);
    // Labels are written as Markdown (`code` spans); this line is plain text.
    if (current) parts.push(`${toolLabel(current).replace(/`/g, "").replace(/…$/, "")}…`);
    else parts.push(run.calls.length > 0 ? "Thinking…" : "Starting…");
  } else if (run.model) {
    parts.push(formatModelName(run.model));
  }
  if (run.calls.length > 0) parts.push(`${run.calls.length} call${run.calls.length === 1 ? "" : "s"}`);
  const end = run.endedAt ?? (status === "running" ? now : undefined);
  if (run.startedAt && end) parts.push(formatDuration(Math.max(0, end - run.startedAt)));
  return parts.join(" · ");
}

function SubagentRow({ run, index, sessionId, now, snapshot }: { run: SubagentRun; index: number; sessionId: string; now: number; snapshot: boolean }) {
  const [open, setOpen] = useState(false);
  const status = runStatus(run, snapshot);
  const meta = snapshot ? (status === "stopped" ? "Still working when collected" : "") : runMeta(run, status, now);
  const live = status === "running";
  return (
    <li className={`tool-row subagent-row tool-row--${status}${open ? " open" : ""}`}>
      <button type="button" className="tool-row-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Bot size={14} className="tool-row-icon" aria-hidden="true" />
        {/* Tasks are sentences: the task on one line, what it ran on, did and took under it. */}
        <span className="subagent-text">
          <span className="tool-row-label">
            <span className="subagent-sr">Subagent {index + 1}: </span>
            {run.task}
          </span>
          {meta && <span className="subagent-meta">{meta}</span>}
        </span>
        <RowStatus status={status} />
        <ChevronRight size={13} className="tool-row-caret" aria-hidden="true" />
      </button>
      <Collapse open={open}>
        <div className="tool-row-body subagent-body">
          {run.calls.length > 0 && (
            <ul className="tool-rows">
              {run.calls.map((tc: ToolCall, i) => (
                <ToolChip key={i} tc={tc} status={toolStatus(tc, live, false)} sessionId={sessionId} />
              ))}
            </ul>
          )}
          {run.report && !(snapshot && status === "stopped") ? (
            <div className={`subagent-report${status === "error" ? " is-error" : ""}`}>
              <div className="tool-result-head">
                <span>{status === "error" ? "What went wrong" : "Findings"}</span>
              </div>
              <div className="md-body timeline-thinking">
                <ReactMarkdown remarkPlugins={REMARK_PLUGINS}>{run.report}</ReactMarkdown>
              </div>
            </div>
          ) : (
            run.calls.length === 0 && (
              <p className="subagent-empty">{snapshot && status === "stopped" ? "Its findings came in a later step." : live ? "Getting started…" : "No report."}</p>
            )
          )}
        </div>
      </Collapse>
    </li>
  );
}

/**
 * A spawn_subagents_tool call opened in its step: one row per subagent (its task, model or what it is doing
 * now, how many calls, how long), each opening to its own tool calls and its findings.
 */
export default function SubagentList({ tc, sessionId, snapshot = false }: { tc: ToolCall; status: ToolStatus; sessionId: string; snapshot?: boolean }) {
  const runs = subagentsOf(tc);
  const now = useNow(!snapshot && runs.some((r) => r.status === "running"));
  return (
    <ul className="tool-rows subagent-list" aria-label="Subagents">
      {runs.map((run, i) => (
        <SubagentRow key={run.id ?? i} run={run} index={i} sessionId={sessionId} now={now} snapshot={snapshot} />
      ))}
    </ul>
  );
}
