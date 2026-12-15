import React from "react";
import { Bell, CalendarDays, Link2, ListChecks, MessageSquare } from "lucide-react";
import { checklistProgress, dayKey, dayNumber, formatTaskRef, isClosed, type Task } from "@rye/shared";
import { whenLabel } from "../../utils/tasksApi";
import { AssigneeAvatar } from "./Assignee";
import { PriorityMark } from "./Priority";
import { RunChip } from "./TaskRun";
import { BOARD_REF_MIME, taskDragPayload } from "../board/boardDrop";

/*
 * One task as a row: a checkbox, the title and small chips (its priority when it has one, when it is due, when it
 * reminds, its checklist, links, comments and labels). The Tasks page's List, Home's Today strip and the quick-add preview all draw this, so a task looks
 * the same wherever it is listed, and the preview is literally the row the line will become.
 */

/**
 * A task's number ("T-12"), small and faint at the start of its title, on a row and on a Board card. It is part of
 * the title's own line (an inline box), so it never adds a line or changes a row's or a card's height; titles
 * still start level with each other, since the box keeps a width that fits three digits.
 */
export function TaskNumber({ task }: { task: Pick<Task, "number"> }) {
  return <span className="task-number">{formatTaskRef(task)}</span>;
}

/** The round-cornered box a task is ticked off with (the checkbox the notes editor draws for `- [ ]`). */
export function TaskCheck({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange?: (checked: boolean) => void;
  /** What ticking it does, for screen readers ("Mark “Call the bank” done"). */
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      title={label}
      className={`task-check${checked ? " is-checked" : ""}`}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onChange?.(!checked);
      }}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.2 8.4l2.5 2.5 5.1-5.4" /></svg>
    </button>
  );
}

/** The fields the chips are drawn from: a stored task, or a quick-add line as it was read. */
export type ChipSource = Pick<Task, "dueAt" | "dueAllDay" | "remindAt" | "labels"> &
  Partial<Pick<Task, "status" | "remindedAt" | "remindLate" | "notes" | "links" | "assignee" | "priority" | "comments">>;

export function TaskChips({
  task,
  now,
  timeZone,
  impliedDay,
  hideAssignee,
  hideChecklist,
}: {
  task: ChipSource;
  now: number;
  timeZone: string;
  impliedDay?: string;
  hideAssignee?: boolean;
  /** The Board draws the checklist as a bar of its own. */
  hideChecklist?: boolean;
}) {
  // A time under a heading that already names its day ("Tomorrow") is just the time.
  const when = (at: number, allDay: boolean) => {
    const label = whenLabel(at, allDay, now, timeZone);
    return impliedDay && !allDay && label.startsWith(`${impliedDay} `) ? label.slice(impliedDay.length + 1) : label;
  };
  const closed = task.status !== undefined && isClosed({ status: task.status });
  const progress = task.notes && !hideChecklist ? checklistProgress(task.notes) : null;
  // A run's chat is the task's history, shown as its run, not one of its links.
  const links = task.links?.filter((link) => link.run === undefined).length ?? 0;
  const comments = task.comments ?? 0;
  const priority = task.priority && task.priority !== "none" ? task.priority : undefined;
  // A day is late once it is over; a time, once it has passed.
  const dueLate = !closed && task.dueAt !== null && (task.dueAllDay ? dayNumber(dayKey(task.dueAt, timeZone)) < dayNumber(dayKey(now, timeZone)) : task.dueAt < now);
  const reminded = task.remindedAt != null;
  const remindLate = !closed && task.remindAt !== null && !reminded && task.remindAt < now;
  const assignee = hideAssignee ? null : task.assignee;
  if (task.dueAt === null && task.remindAt === null && !progress && links === 0 && comments === 0 && !priority && task.labels.length === 0 && !assignee) return null;
  return (
    <span className="task-chips">
      <PriorityMark priority={priority} />
      {assignee && <AssigneeAvatar assignee={assignee} />}
      {task.labels.map((label) => (
        <span key={label} className="skill-badge skill-badge--muted task-label">#{label}</span>
      ))}
      {progress && (
        <span className="task-chip" title={`${progress.done} of ${progress.total} checklist items done`}>
          <ListChecks size={12} aria-hidden="true" />
          <span className="mlc-sr-only">Checklist </span>
          {progress.done}/{progress.total}
        </span>
      )}
      {links > 0 && (
        <span className="task-chip" title={`${links} ${links === 1 ? "link" : "links"}`}>
          <Link2 size={12} aria-hidden="true" />
          <span className="mlc-sr-only">Links </span>
          {links}
        </span>
      )}
      {comments > 0 && (
        <span className="task-chip" title={`${comments} ${comments === 1 ? "comment" : "comments"}`}>
          <MessageSquare size={12} aria-hidden="true" />
          <span className="mlc-sr-only">Comments </span>
          {comments}
        </span>
      )}
      {task.remindAt !== null && (
        <span
          className={`task-chip${remindLate ? " is-late" : ""}${reminded ? " is-sent" : ""}`}
          title={
            reminded
              ? `Reminder sent ${whenLabel(task.remindedAt!, false, now, timeZone)}${task.remindLate ? " (late: the computer was asleep, or Rye wasn't running)" : ""}`
              : "Reminder"
          }
        >
          <Bell size={12} aria-hidden="true" />
          <span className="mlc-sr-only">{reminded ? "Reminded " : "Reminder "}</span>
          {when(task.remindAt, false)}
        </span>
      )}
      {task.dueAt !== null && (
        <span className={`task-chip${dueLate ? " is-late" : ""}`} title={dueLate ? "Overdue" : "Due"}>
          <CalendarDays size={12} aria-hidden="true" />
          <span className="mlc-sr-only">Due </span>
          {when(task.dueAt, task.dueAllDay)}
        </span>
      )}
    </span>
  );
}

interface TaskRowProps {
  task: Task;
  now: number;
  timeZone: string;
  onToggle: (task: Task) => void;
  onOpen: (task: Task) => void;
  /** Its side sheet is open. */
  active?: boolean;
  /** Just added: it shows itself for a moment, since it may have landed in a group further down. */
  fresh?: boolean;
  /** The day its group's heading already says ("Tomorrow"), left out of its times. */
  impliedDay?: string;
}

export const TaskRow = React.memo(function TaskRow({ task, now, timeZone, onToggle, onOpen, active = false, fresh = false, impliedDay }: TaskRowProps) {
  const closed = isClosed(task);
  return (
    <div
      className={`task-row${closed ? " is-done" : ""}${active ? " is-active" : ""}${fresh ? " is-fresh" : ""}`}
      data-task={task.id}
      // Dragged onto a Rye board (a board's sidebar row opens it on the way), it becomes a link card to the task.
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(BOARD_REF_MIME, taskDragPayload(task));
        e.dataTransfer.setData("text/plain", formatTaskRef(task));
        e.dataTransfer.effectAllowed = "copy";
      }}
    >
      <TaskCheck checked={closed} onChange={() => onToggle(task)} label={closed ? `Reopen “${task.title}”` : `Mark “${task.title}” done`} />
      <button type="button" className="task-row-main" onClick={() => onOpen(task)} aria-label={`Open ${formatTaskRef(task)} “${task.title}”`}>
        <span className="task-title"><TaskNumber task={task} />{task.title}</span>
        {task.status === "cancelled" && <span className="skill-badge skill-badge--muted">Cancelled</span>}
        {/* The one status a row says: it is about you. An agent's run says where it stands itself (RunChip). */}
        {task.status === "waiting" && <span className="skill-badge task-waiting-badge">Waiting for you</span>}
        <RunChip task={task} />
        <TaskChips task={task} now={now} timeZone={timeZone} impliedDay={impliedDay} />
      </button>
    </div>
  );
});
