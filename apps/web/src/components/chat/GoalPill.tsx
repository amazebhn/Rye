import { useEffect, useRef, useState } from "react";
import { Check, CircleAlert, Target } from "lucide-react";
import type { GoalState } from "@rye/shared";
import { formatDuration } from "../code/codeFormat";
import { useKeepInView } from "../../utils/keepInView";

/** "4m", "1h 5m": how long a goal has been going, to the minute (seconds under a minute). */
function elapsed(ms: number): string {
  if (ms < 60_000) return formatDuration(Math.max(1000, Math.round(ms / 1000) * 1000)).replace(/\.\d/, "");
  const m = Math.floor(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** Re-renders every 30 s while `on`, for the elapsed time. */
function useTick(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [on]);
  return now;
}

/**
 * The chat's /goal as a pill in the composer's toolbar, beside the model picker and +: the way shipping tools show
 * an active goal or autonomous mode (Claude Code's "◎ /goal active" with its elapsed time, Copilot CLI's
 * "Autopilot" in its status line, ChatGPT's agent mode as a chosen tool in the composer): a short state, not the
 * goal's text. "◎ Goal · round 2 · 4m" while active, "✓ Goal met", "Goal stopped". Clicking it opens a popover
 * with the goal in full, the last check's reason and Clear (active; sends "/goal clear") or Dismiss (ended).
 * Takes no space of its own and moves nothing.
 */
export default function GoalPill({ goal, onClear, onDismiss }: { goal: GoalState; onClear: () => void; onDismiss: () => void }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const status = goal.status;
  const now = useTick(status === "active");
  useKeepInView(popRef, open);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const Icon = status === "met" ? Check : status === "stopped" ? CircleAlert : Target;
  const label = status === "met" ? "Goal met" : status === "stopped" ? "Goal stopped" : "Goal";
  const parts = status === "active" ? [goal.rounds > 0 ? `round ${goal.rounds}` : "", elapsed(now - goal.setAt)].filter(Boolean) : [];
  // Ended, the heading says it ("Goal met", "Goal stopped").
  const where =
    status === "active"
      ? `Working on it for ${elapsed(now - goal.setAt)}${goal.rounds > 0 ? `, ${goal.rounds} extra round${goal.rounds === 1 ? "" : "s"} of ${goal.maxRounds}` : ""}.`
      : "";

  return (
    <div className="goal-pill-wrap" ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className={`goal-pill is-${status}${open ? " is-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${label}: ${goal.condition}`}
        title={goal.condition}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon size={13} className="goal-pill-icon" aria-hidden="true" />
        <span className="goal-pill-label">{label}</span>
        {parts.map((p) => (
          <span key={p} className="goal-pill-part">
            {p}
          </span>
        ))}
      </button>
      {open && (
        <div ref={popRef} className={`goal-pop is-${status}`} role="dialog" aria-label="Goal">
          <div className="goal-pop-head">
            <Icon size={14} className="goal-pill-icon" aria-hidden="true" />
            <span>{label}</span>
          </div>
          <p className="goal-pop-condition">{goal.condition}</p>
          {where && <p className="goal-pop-meta">{where}</p>}
          {goal.lastReason && (
            <p className="goal-pop-meta">
              <span className="goal-pop-meta-lead">Last check:</span> {goal.lastReason}
            </p>
          )}
          <div className="goal-pop-actions">
            {status === "active" ? (
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                onClick={() => {
                  setOpen(false);
                  onClear();
                }}
              >
                Clear goal
              </button>
            ) : (
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                onClick={() => {
                  setOpen(false);
                  onDismiss();
                }}
              >
                Dismiss
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
