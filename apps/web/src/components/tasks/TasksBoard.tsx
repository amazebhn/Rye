import React, { useCallback, useMemo, useRef, useState } from "react";
import { Check, MoreHorizontal } from "lucide-react";
import { BOARD_COLUMNS, boardColumnOf, boardColumns, checklistProgress, formatTaskRef, isClosed, positionBetween, type BoardColumnId, type Task } from "@rye/shared";
import CodeMenu from "../code/CodeMenu";
import { useIsMobile } from "../../utils/viewport";
import { updateTask, type TaskPatch } from "../../utils/tasksApi";
import { TaskChips, TaskNumber } from "./TaskRow";
import { AssigneeAvatar } from "./Assignee";
import { RunLine } from "./TaskRun";
import { BOARD_REF_MIME, taskDragPayload } from "../board/boardDrop";

/*
 * The Board (docs/design/tasks.md §2.2): work by status, in four columns: To do · Doing · Waiting for you · Done.
 *
 * - **Work only** (`isWork`, shared): a task with someone on it, a status past open, or notes or links. Plain
 *   todos and reminders stay in the List, which is what keeps the Board from filling with one-liners.
 * - **Moving a card changes its status.** Drag it to another column, or within one to reorder it (`position`).
 *   Dragging needs a mouse, so every card has the same move on its ⋯ menu, and on the keyboard: Alt+← / Alt+→
 *   move a focused card a column over, Alt+↑ / Alt+↓ reorder it. Each move is said aloud (`aria-live`).
 * - **A card given to Rye or an agent runs** (tasks/TaskRun.tsx): it shows where its run stands (Queued, Running,
 *   Waiting for you with the question, Paused, its outcome once done) with Stop or Run again. What starts a run
 *   is giving the task to an agent, not moving the card: dragging to Doing only moves it. Moving a running card
 *   to Done closes the task, which stops its run.
 * - **Phone:** one column at a time, picked from a row of four (the app's segmented control), so the page never
 *   scrolls sideways; cards move with their menu.
 */

const STATUS_OF: Record<BoardColumnId, Task["status"]> = { open: "open", doing: "doing", waiting: "waiting", done: "done" };
const SHORT_LABEL: Record<BoardColumnId, string> = { open: "To do", doing: "Doing", waiting: "Waiting", done: "Done" };

interface Props {
  tasks: Task[];
  now: number;
  timeZone: string;
  openId: number | null;
  onOpen: (task: Task) => void;
  /** Whether anything is being filtered out, for what an empty board says. */
  filtering: boolean;
}

/**
 * A card's checklist (the `- [ ]` steps in its notes) as a thin bar with "3/5" beside it, in place of the List's
 * chip: a card has the width for it. Quiet: the done part in the muted text colour on a hairline track.
 */
function ChecklistBar({ notes }: { notes: string }) {
  const progress = checklistProgress(notes);
  if (!progress) return null;
  const share = progress.done / progress.total;
  return (
    <span className={`board-card-progress${progress.done === progress.total ? " is-complete" : ""}`} title={`${progress.done} of ${progress.total} checklist items done`}>
      <span className="board-card-progress-track" aria-hidden="true">
        <span className="board-card-progress-fill" style={{ width: `${Math.round(share * 100)}%` }} />
      </span>
      <span className="board-card-progress-count">
        <span className="mlc-sr-only">Checklist </span>
        {progress.done}/{progress.total}
      </span>
    </span>
  );
}

interface DropAt {
  column: BoardColumnId;
  /** The card it would land above; null for the foot of the column. */
  before: number | null;
}

export default function TasksBoard({ tasks, now, timeZone, openId, onOpen, filtering }: Props) {
  const isMobile = useIsMobile();
  const columns = useMemo(() => boardColumns(tasks), [tasks]);
  const [dragging, setDragging] = useState<number | null>(null);
  const [dropAt, setDropAt] = useState<DropAt | null>(null);
  const [said, setSaid] = useState("");
  const [phoneColumn, setPhoneColumn] = useState<BoardColumnId>("open");
  const boardRef = useRef<HTMLDivElement>(null);

  /** Puts a card in a column, above `before` (or at its foot). Done keeps its own order (newest first). */
  const place = useCallback((task: Task, column: BoardColumnId, before: number | null) => {
    const target = columns.find((c) => c.id === column)!;
    const others = target.tasks.filter((t) => t.id !== task.id);
    const patch: TaskPatch = {};
    if (boardColumnOf(task) !== column) patch.status = STATUS_OF[column];
    if (column !== "done") {
      const index = before === null ? others.length : Math.max(0, others.findIndex((t) => t.id === before));
      const position = positionBetween(others[index - 1]?.position, others[index]?.position);
      // Already there: a drop where it was picked up changes nothing.
      const stays = patch.status === undefined && target.tasks[index]?.id === task.id;
      if (!stays && position !== task.position) patch.position = position;
    }
    if (Object.keys(patch).length === 0) return;
    setSaid(patch.status !== undefined ? `Moved “${task.title}” to ${target.label}.` : `Moved “${task.title}” ${before === null ? "to the foot of" : "within"} ${target.label}.`);
    void updateTask(task.id, patch).catch(() => {});
  }, [columns]);

  const focusCard = (id: number) => requestAnimationFrame(() => boardRef.current?.querySelector<HTMLElement>(`.board-card[data-task="${id}"]`)?.focus());

  const onCardKey = (e: React.KeyboardEvent, task: Task) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onOpen(task);
      return;
    }
    if (!e.altKey || !e.key.startsWith("Arrow")) return;
    const at = BOARD_COLUMNS.findIndex((c) => c.id === boardColumnOf(task));
    const cards = columns[at].tasks;
    const index = cards.findIndex((t) => t.id === task.id);
    e.preventDefault();
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const next = BOARD_COLUMNS[at + (e.key === "ArrowRight" ? 1 : -1)];
      if (!next) return;
      // To the top of the next column, where it is easiest to find again.
      place(task, next.id, columns.find((c) => c.id === next.id)!.tasks[0]?.id ?? null);
    } else if (e.key === "ArrowUp" && index > 0) {
      place(task, columns[at].id, cards[index - 1].id);
    } else if (e.key === "ArrowDown" && index < cards.length - 1) {
      place(task, columns[at].id, cards[index + 2]?.id ?? null);
    } else return;
    focusCard(task.id);
  };

  // Where a dragged card would land in a column: above the first card whose middle is below the pointer.
  const dropTarget = (e: React.DragEvent, column: BoardColumnId): DropAt => {
    const cards = [...e.currentTarget.querySelectorAll<HTMLElement>(".board-card")].filter((el) => Number(el.dataset.task) !== dragging);
    const below = cards.find((el) => {
      const r = el.getBoundingClientRect();
      return e.clientY < r.top + r.height / 2;
    });
    return { column, before: below ? Number(below.dataset.task) : null };
  };

  const card = (task: Task, column: BoardColumnId) => {
    const closed = isClosed(task);
    return (
      <React.Fragment key={task.id}>
        {dropAt && dropAt.column === column && dropAt.before === task.id && column !== "done" && <div className="board-drop" aria-hidden="true" />}
        <div
          className={`board-card${task.id === openId ? " is-active" : ""}${task.id === dragging ? " is-dragging" : ""}${closed ? " is-done" : ""}`}
          data-task={task.id}
          tabIndex={0}
          role="button"
          aria-label={`${formatTaskRef(task)} ${task.title}. ${BOARD_COLUMNS.find((c) => c.id === column)!.label}. Enter opens it; Alt and the arrow keys move it.`}
          draggable={!isMobile}
          onDragStart={(e) => {
            // Moved between columns here; onto a Rye board (a board's sidebar row opens it on the way), a link card.
            e.dataTransfer.effectAllowed = "copyMove";
            e.dataTransfer.setData("text/plain", String(task.id));
            e.dataTransfer.setData(BOARD_REF_MIME, taskDragPayload(task));
            setDragging(task.id);
          }}
          onDragEnd={() => {
            setDragging(null);
            setDropAt(null);
          }}
          onClick={() => onOpen(task)}
          onKeyDown={(e) => onCardKey(e, task)}
        >
          <div className="board-card-top">
            <span className="board-card-title"><TaskNumber task={task} />{task.title}</span>
            {task.assignee && (
              <span className="board-card-who">
                <AssigneeAvatar assignee={task.assignee} size={18} />
              </span>
            )}
            <span className="board-card-menu" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
              <CodeMenu label={`Move “${task.title}”`} title="Move to…" align="right" gap={4} menuClassName="board-card-pop" triggerClassName="board-card-more" trigger={<MoreHorizontal size={15} aria-hidden="true" />}>
                {(close) => (
                  <>
                    <p className="code-menu-heading">Move to</p>
                    {BOARD_COLUMNS.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={c.id === column}
                        className="sidebar-dropdown-item code-menu-check"
                        onClick={() => {
                          close();
                          if (c.id !== column) place(task, c.id, columns.find((x) => x.id === c.id)!.tasks[0]?.id ?? null);
                        }}
                      >
                        <span>{c.label}</span>
                        {c.id === column && <Check size={15} aria-hidden="true" />}
                      </button>
                    ))}
                  </>
                )}
              </CodeMenu>
            </span>
          </div>
          {task.status === "cancelled" && <span className="skill-badge skill-badge--muted board-card-flag">Cancelled</span>}
          <ChecklistBar notes={task.notes} />
          <TaskChips task={task} now={now} timeZone={timeZone} hideAssignee hideChecklist />
          <RunLine task={task} now={now} />
        </div>
      </React.Fragment>
    );
  };

  const total = columns.reduce((n, c) => n + c.tasks.length, 0);
  if (total === 0) {
    return (
      <div className="sop-panel-zero board-zero">
        <p>{filtering ? "No work matches." : "No work on the board yet."}</p>
        <p className="sop-panel-zero-sub">
          The Board shows work: tasks with someone on them, a status, or notes. Plain todos and reminders stay in the List.
        </p>
      </div>
    );
  }

  const shown = isMobile ? columns.filter((c) => c.id === phoneColumn) : columns;
  return (
    <div className="board" ref={boardRef}>
      {isMobile && (
        <div className="sop-diff-tabs board-picker" role="tablist" aria-label="Column">
          {columns.map((c) => (
            <button key={c.id} type="button" role="tab" aria-selected={c.id === phoneColumn} className={`sop-diff-tab${c.id === phoneColumn ? " active" : ""}`} onClick={() => setPhoneColumn(c.id)}>
              {SHORT_LABEL[c.id]}
              <span className="board-picker-count">{c.tasks.length}</span>
            </button>
          ))}
        </div>
      )}
      <div className="board-columns">
        {shown.map((column) => (
          <section
            key={column.id}
            className={`board-column${dropAt?.column === column.id ? " is-over" : ""}`}
            aria-label={`${column.label}, ${column.tasks.length} ${column.tasks.length === 1 ? "task" : "tasks"}`}
            onDragOver={(e) => {
              if (dragging === null) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              const next = dropTarget(e, column.id);
              setDropAt((prev) => (prev && prev.column === next.column && prev.before === next.before ? prev : next));
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropAt((prev) => (prev?.column === column.id ? null : prev));
            }}
            onDrop={(e) => {
              e.preventDefault();
              const task = tasks.find((t) => t.id === dragging);
              const at = dropTarget(e, column.id);
              setDragging(null);
              setDropAt(null);
              if (task) place(task, column.id, at.before);
            }}
          >
            {!isMobile && (
              <h3 className="tasks-group-label board-column-label">
                {column.label}
                <span className="tasks-group-count">{column.tasks.length}</span>
              </h3>
            )}
            <div className="board-cards">
              {column.tasks.map((task) => card(task, column.id))}
              {dropAt && dropAt.column === column.id && dropAt.before === null && column.id !== "done" && <div className="board-drop" aria-hidden="true" />}
            </div>
          </section>
        ))}
      </div>
      <p className="mlc-sr-only" role="status" aria-live="polite">{said}</p>
    </div>
  );
}
