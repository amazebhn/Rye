import React, { useEffect, useRef, useState } from "react";
import { Check, ChevronUp, Circle, CircleDot } from "lucide-react";
import type { PlanItem } from "../../utils/toolLabel";

const STATUS_WORD: Record<PlanItem["status"], string> = { completed: "Done", in_progress: "In progress", pending: "To do" };

/** The engine's plan as a list: done steps checked and struck, the one in progress bright. */
export function PlanList({ plan }: { plan: PlanItem[] }) {
  return (
    <ol className="code-plan-list">
      {plan.map((item, i) => (
        <li key={i} className={`code-plan-item code-plan-item--${item.status}`}>
          <span className="code-plan-mark" aria-hidden="true">
            {item.status === "completed" ? <Check size={13} /> : item.status === "in_progress" ? <CircleDot size={13} /> : <Circle size={13} />}
          </span>
          <span className="diff-sr">{STATUS_WORD[item.status]}: </span>
          <span className="code-plan-text">{item.text}</span>
        </li>
      ))}
    </ol>
  );
}

/** "3 of 5 · Run the tests": where the plan is, in one line. */
export function planLine(plan: PlanItem[]): { at: number; text: string } {
  const done = plan.filter((p) => p.status === "completed").length;
  const current = plan.findIndex((p) => p.status === "in_progress");
  if (current !== -1) return { at: current + 1, text: plan[current].text };
  if (done === plan.length) return { at: done, text: "Plan complete" };
  const next = plan.find((p) => p.status === "pending");
  return { at: done, text: next ? `Next: ${next.text}` : "" };
}

/**
 * The engine's plan (its latest `TodoWrite`) in one fixed-height row above a code chat's composer:
 * a progress bar, "3 of 5 · Run the tests", and Show plan, which opens the list over the conversation.
 * The row is there from the session's first plan on and never changes height, and the list is a popover,
 * so nothing moves when the plan changes or opens.
 */
export default function PlanPill({ plan }: { plan: PlanItem[] }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const done = plan.filter((p) => p.status === "completed").length;
  const line = planLine(plan);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="code-plan" ref={rootRef}>
      <div className="code-plan-row">
        <span
          className="code-plan-bar"
          role="progressbar"
          aria-label="Plan progress"
          aria-valuemin={0}
          aria-valuemax={plan.length}
          aria-valuenow={done}
          aria-valuetext={`${done} of ${plan.length} steps done`}
        >
          <span className="code-plan-bar-fill" style={{ width: `${plan.length ? (done / plan.length) * 100 : 0}%` }} />
        </span>
        <span className="code-plan-line" title={line.text}>
          <span className="code-plan-count">{line.at} of {plan.length}</span>
          {line.text && <span className="code-plan-now"> · {line.text}</span>}
        </span>
        <button ref={buttonRef} type="button" className="code-plan-toggle" aria-expanded={open} aria-controls="code-plan-pop" onClick={() => setOpen((v) => !v)}>
          <span>{open ? "Hide plan" : "Show plan"}</span>
          <ChevronUp size={13} aria-hidden="true" className={open ? "is-open" : undefined} />
        </button>
      </div>
      {open && (
        <div className="sidebar-dropdown code-plan-pop" id="code-plan-pop" role="group" aria-label="The agent's plan">
          <PlanList plan={plan} />
        </div>
      )}
    </div>
  );
}
