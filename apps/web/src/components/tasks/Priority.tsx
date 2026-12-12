import React from "react";
import { Check } from "lucide-react";
import { TASK_PRIORITIES, TASK_PRIORITY_LABELS, type TaskPriority } from "@rye/shared";
import CodeMenu from "../code/CodeMenu";

/*
 * How much a task matters (docs/design/tasks.md): none, low, medium, high, urgent. A small mark wherever a task is
 * drawn, only when one is set, so a list where nobody uses priorities looks exactly as before: three rising bars,
 * as many filled as the level, the rest faint; urgent is a ruled square with an exclamation mark, the one level
 * drawn in the danger colour. No fills or tinted pills (the app's quiet style).
 */

const LEVEL: Record<TaskPriority, number> = { none: 0, low: 1, medium: 2, high: 3, urgent: 4 };

export function PriorityIcon({ priority, size = 12 }: { priority: TaskPriority; size?: number }) {
  if (priority === "urgent") {
    return (
      <svg className="priority-icon priority-icon--urgent" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
        <rect x="1.75" y="1.75" width="12.5" height="12.5" rx="3.25" />
        <path d="M8 4.75v4.1M8 11.25v.05" />
      </svg>
    );
  }
  const level = LEVEL[priority];
  return (
    <svg className={`priority-icon priority-icon--${priority}`} width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <rect x="1.5" y="9" width="3.2" height="5.5" rx="1" className={level >= 1 ? "is-on" : undefined} />
      <rect x="6.4" y="5.75" width="3.2" height="8.75" rx="1" className={level >= 2 ? "is-on" : undefined} />
      <rect x="11.3" y="2.5" width="3.2" height="12" rx="1" className={level >= 3 ? "is-on" : undefined} />
    </svg>
  );
}

/** A row's or card's mark: the icon alone, its level said in its tooltip and to screen readers. Nothing for "none". */
export function PriorityMark({ priority }: { priority: TaskPriority | undefined }) {
  if (!priority || priority === "none") return null;
  const label = `${TASK_PRIORITY_LABELS[priority]} priority`;
  return (
    <span className={`task-chip task-priority is-${priority}`} title={label}>
      <PriorityIcon priority={priority} />
      <span className="mlc-sr-only">{label}</span>
    </span>
  );
}

/** The opened task's "Priority" field: the level as words beside its mark, opening the app's menu. */
export function PriorityPicker({ priority, onChange }: { priority: TaskPriority; onChange: (priority: TaskPriority) => void }) {
  const none = priority === "none";
  return (
    <CodeMenu
      label={`Priority: ${TASK_PRIORITY_LABELS[priority]}`}
      title="How much it matters"
      align="left"
      triggerClassName={`task-field-button${none ? " is-empty" : ""}`}
      menuClassName="task-assignee-menu"
      gap={4}
      trigger={
        <>
          <PriorityIcon priority={priority} size={14} />
          <span>{none ? "None" : TASK_PRIORITY_LABELS[priority]}</span>
        </>
      }
    >
      {(close) => (
        <>
          <p className="code-menu-heading">Priority</p>
          {[...TASK_PRIORITIES].reverse().map((choice) => (
            <button
              key={choice}
              type="button"
              role="menuitemradio"
              aria-checked={choice === priority}
              className="sidebar-dropdown-item code-menu-check"
              onClick={() => {
                close();
                if (choice !== priority) onChange(choice);
              }}
            >
              <span className="task-priority-option">
                <PriorityIcon priority={choice} size={14} />
                <span>{choice === "none" ? "None" : TASK_PRIORITY_LABELS[choice]}</span>
              </span>
              {choice === priority && <Check size={15} aria-hidden="true" />}
            </button>
          ))}
        </>
      )}
    </CodeMenu>
  );
}
