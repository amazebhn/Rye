import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Bell, CalendarDays, Check, ChevronLeft, ChevronRight, Circle, CircleCheck, CircleDot, CircleSlash, Flag, History, Link2, Tag, Trash2, UserRound, X } from "lucide-react";
import { dayKey, dayNumber, formatTaskRef, isClosed, type Task, type TaskActivity, type TaskLink, type TaskStatus } from "@rye/shared";
import Collapse from "../shared/Collapse";
import type { LiveMarkdownEditorHandle } from "../shared/LiveMarkdownEditor";
import CodeMenu from "../code/CodeMenu";
import { useAgents } from "../../contexts/AgentContext";
import { notePagePath, openAppPath } from "../../utils/routes";
import { useIsMobile } from "../../utils/viewport";
import { clockLabel, dayLabel, parseTaskWhen, taskActivity, undoTaskActivity, updateTask, whenLabelFull, type TaskPatch } from "../../utils/tasksApi";
import { AssigneePicker, assigneeName } from "./Assignee";
import { PriorityPicker } from "./Priority";
import TaskComments from "./TaskComments";
import { RunsField } from "./TaskRun";

/*
 * A task opened (docs/design/tasks.md §2.3): a small sheet at the right of the Tasks page, a full-screen sheet on
 * a phone. It reads, top to bottom: the title; one compact block of property rows (Status, Assignee, Priority,
 * Due with how far it is, Remind, Labels, Links), each a label column and a value edited in place; the notes; the
 * runs; the comments (TaskComments.tsx); the activity (where an agent's change can be undone).
 *
 * - **No checkbox in the head** (the user: "the editor doesn't need a check box on top"): Status is the first row
 *   and says and changes where the task stands. The head is the task's number (a click copies it), delete, close.
 * - **Nothing moves when a value changes**: every row is one height, a choice is a quiet button of fixed height,
 *   and the deadline's distance ("in 3 days", "2 days late") sits in room its field keeps free.
 *
 * - **The notes are the Notes page's editor** (`LiveMarkdownEditor`, loaded when a task is first opened): Markdown
 *   drawn as it is typed, a `- [ ]` step a box to tick in place, which is why there is no separate checklist. The
 *   user asked for this ("we can swap out editors") in place of the Write / Preview one.
 * - **It floats** over the page's right edge (the floating Artifacts card's surface and scale: everything inset
 *   8px, text 16px in, --radius-md controls), so opening and closing it never moves the list.
 * - **No Save button.** The title saves on Enter or when it loses focus, a date when it is read, labels as they
 *   change, the notes a moment after typing stops (and at once when the sheet closes or shows another task).
 * - **Dates are typed like quick add** ("friday", "tomorrow 3pm", "in 2 hours", "dec 12"): the field shows how it
 *   reads what is typed before Enter, through the same reader (`POST /tasks/parse`), so there is no native date
 *   picker with the operating system's own popup.
 *
 * - **Giving it to Rye or an agent starts it** (the server runs it; no tab is needed). The sheet's Runs list each
 *   run: when, how it ended, what it cost, its chat, with Stop while one is going and Run again after
 *   (`RunsField`, tasks/TaskRun.tsx). Giving it to someone else, or to nobody, stops the run first.
 *
 * A later phase adds repeat here; the fields are a list for that reason.
 */

const NOTES_SAVE_MS = 700;

/** "Today · 3:00 PM", "Tomorrow", "Fri, Dec 11", "Dec 24, 2027 · 9:00 AM". */
function fullWhen(at: number, allDay: boolean, now: number, timeZone: string): string {
  const near = dayLabel(at, now, timeZone);
  const sameYear = dayKey(at, timeZone).slice(0, 4) === dayKey(now, timeZone).slice(0, 4);
  const day = near === "Today" || near === "Tomorrow" || near === "Yesterday"
    ? near
    : new Date(at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), timeZone });
  return allDay ? day : `${day} · ${clockLabel(at, timeZone)}`;
}

/**
 * How far a deadline is, beside its date: "in 3 days", "in 2 weeks", "2 days late", "late" (a time earlier today).
 * Nothing for today and tomorrow, which the date already says, and nothing for an open day still to come.
 */
export function dueDistance(at: number, allDay: boolean, now: number, timeZone: string): { text: string; late: boolean } | null {
  const days = dayNumber(dayKey(at, timeZone)) - dayNumber(dayKey(now, timeZone));
  if (days < 0) return { text: `${-days} ${days === -1 ? "day" : "days"} late`, late: true };
  if (days === 0) return !allDay && at < now ? { text: "late", late: true } : null;
  if (days === 1) return null;
  if (days < 14) return { text: `in ${days} days`, late: false };
  if (days < 60) return { text: `in ${Math.round(days / 7)} weeks`, late: false };
  return { text: `in ${Math.round(days / 30)} months`, late: false };
}

function WhenField({
  field,
  label,
  icon: Icon,
  at,
  allDay,
  relative = null,
  note,
  now,
  timeZone,
  onChange,
}: {
  field: "due" | "remind";
  label: string;
  icon: typeof Bell;
  at: number | null;
  allDay: boolean;
  /** How far it is, said quietly at the field's right end ("in 3 days", "2 days late"). */
  relative?: { text: string; late: boolean } | null;
  /** A muted line under the field (when the reminder went out). */
  note?: string;
  now: number;
  timeZone: string;
  onChange: (at: number | null, allDay: boolean) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [read, setRead] = useState<{ text: string; when: { at: number; allDay: boolean } | null } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Enter and Escape settle the field themselves and then drop focus: that blur must not apply the text again
  // (it would still see what was typed, and Escape would save what it meant to throw away).
  const settled = useRef(false);
  const editing = text !== null;
  const typed = text?.trim() ?? "";

  // What the typed text reads as, as it is typed.
  useEffect(() => {
    if (!typed) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      parseTaskWhen(typed, field, controller.signal)
        .then((when) => setRead({ text: typed, when }))
        .catch(() => {});
    }, 60);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [typed, field]);

  const current = read && read.text === typed ? read : null;

  const apply = async () => {
    if (text === null) return;
    if (!typed) {
      // Emptied: no date.
      if (at !== null) onChange(null, false);
      setText(null);
      return;
    }
    // Enter can come before the reading of the last keystroke has.
    const when = current ? current.when : await parseTaskWhen(typed, field).catch(() => null);
    if (when) onChange(when.at, when.allDay);
    setText(null);
    setRead(null);
  };

  const id = `task-when-${field}`;
  return (
    <div className="task-field">
      <label className="task-field-label" htmlFor={id}>
        <Icon size={13} aria-hidden="true" />
        {label}
      </label>
      <div className={`task-when${editing ? " is-editing" : ""}${relative ? " has-relative" : ""}`}>
        <input
          ref={inputRef}
          id={id}
          className="task-field-input"
          type="text"
          autoComplete="off"
          spellCheck={false}
          value={editing ? text : at === null ? "" : fullWhen(at, allDay, now, timeZone)}
          placeholder={field === "due" ? "friday, dec 12, tomorrow 5pm…" : "tomorrow 3pm, in 2 hours…"}
          aria-describedby={`${id}-hint`}
          // The value shown is words about a date, not text to edit: it is selected, so typing starts a new one,
          // and leaving without typing changes nothing.
          onFocus={(e) => {
            settled.current = false;
            e.currentTarget.select();
          }}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => {
            if (!settled.current) void apply();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              settled.current = true;
              void apply().then(() => inputRef.current?.blur());
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              settled.current = true;
              setText(null);
              setRead(null);
              inputRef.current?.blur();
            }
          }}
        />
        {/* Over the input's right end, in room the input keeps free for it (`has-relative`), so nothing moves. */}
        {relative && !editing && <span className={`task-when-relative${relative.late ? " is-late" : ""}`}>{relative.text}</span>}
        {at !== null && !editing && (
          <button type="button" className="task-field-clear" onClick={() => onChange(null, false)} aria-label={`Clear ${label.toLowerCase()}`} title="Clear">
            <X size={13} aria-hidden="true" />
          </button>
        )}
        {/* How the text reads, over the fields below it rather than between them: nothing moves while typing. */}
        <span id={`${id}-hint`} className={`task-when-hint${editing && typed ? " is-shown" : ""}${current && !current.when ? " is-unread" : ""}`} role="status">
          {editing && typed ? (current ? (current.when ? fullWhen(current.when.at, current.when.allDay, now, timeZone) : "Not a date I can read") : "…") : ""}
        </span>
      </div>
      {note && <p className="task-field-note">{note}</p>}
    </div>
  );
}

function LabelsField({ labels, onChange }: { labels: string[]; onChange: (labels: string[]) => void }) {
  const [text, setText] = useState("");
  const add = () => {
    const next = text.trim().replace(/^#+/, "").toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
    setText("");
    if (next && !labels.includes(next)) onChange([...labels, next]);
  };
  return (
    <div className="task-field">
      <label className="task-field-label" htmlFor="task-labels">
        <Tag size={13} aria-hidden="true" />
        Labels
      </label>
      <div className="task-labels">
        {labels.map((label) => (
          <span key={label} className="skill-badge task-label-chip">
            #{label}
            <button type="button" onClick={() => onChange(labels.filter((l) => l !== label))} aria-label={`Remove label ${label}`} title="Remove">
              <X size={11} aria-hidden="true" />
            </button>
          </span>
        ))}
        <input
          id="task-labels"
          className="task-labels-input"
          type="text"
          autoComplete="off"
          spellCheck={false}
          value={text}
          placeholder={labels.length === 0 ? "Add a label…" : "Add…"}
          onChange={(e) => setText(e.target.value)}
          onBlur={add}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "," || e.key === " ") {
              e.preventDefault();
              add();
            } else if (e.key === "Backspace" && !text && labels.length > 0) {
              onChange(labels.slice(0, -1));
            }
          }}
        />
      </div>
    </div>
  );
}

const LINK_KINDS: Record<TaskLink["type"], string> = { url: "Link", chat: "Chat", note: "Note", result: "Result", jira: "Jira" };

/** Where a link goes inside Rye, or null for one that only names something (a result, a Jira key). */
function linkTarget(link: TaskLink): { href: string; external: boolean } | null {
  if (link.type === "url") return /^https?:\/\//i.test(link.ref) ? { href: link.ref, external: true } : null;
  if (link.type === "chat") return { href: `/c/${encodeURIComponent(link.ref)}`, external: false };
  if (link.type === "note") return { href: notePagePath(link.ref), external: false };
  return null;
}

function Links({ links: all }: { links: TaskLink[] }) {
  // A run's chat is listed with the runs, below.
  const links = all.filter((link) => link.run === undefined);
  if (links.length === 0) return null;
  return (
    <div className="task-field task-field--block">
      <span className="task-field-label">
        <Link2 size={13} aria-hidden="true" />
        Links
      </span>
      <ul className="task-links">
        {links.map((link, i) => {
          const target = linkTarget(link);
          const text = link.title || (link.type === "chat" ? "The chat it came from" : link.ref);
          return (
            <li key={`${link.type}:${link.ref}:${i}`}>
              <span className="skill-badge skill-badge--muted">{LINK_KINDS[link.type]}</span>
              {target?.external ? (
                <a href={target.href} target="_blank" rel="noreferrer noopener">{text}</a>
              ) : target ? (
                <a
                  href={target.href}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                    e.preventDefault();
                    openAppPath(target.href);
                  }}
                >
                  {text}
                </a>
              ) : (
                <span>{text}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const FIELD_NAMES: Record<string, string> = { title: "the title", notes: "the notes", priority: "the priority", dueAt: "the due date", dueAllDay: "the due date", remindAt: "the reminder", labels: "the labels", links: "the links", status: "the status", assignee: "the assignee" };

/** An entry that only moved the card within its column (logged before reordering stopped being logged). */
const isReorder = (entry: TaskActivity) => entry.action === "updated" && Object.keys(entry.changes).every((f) => f === "position");

function activityLine(entry: TaskActivity, who: string): string {
  switch (entry.action) {
    case "created": return `${who} created it`;
    case "completed": return `${who} marked it done`;
    case "reopened": return `${who} reopened it`;
    case "cancelled": return `${who} cancelled it`;
    case "deleted": return `${who} deleted it`;
    case "restored": return `${who} restored it`;
    case "reminded": return (entry.changes as { late?: boolean }).late ? "Rye sent the reminder, late" : "Rye sent the reminder";
    default: {
      // Words that came with a change (an outcome) aren't a field, and the order on the Board isn't activity (entries
      // logged before the server stopped logging it are left out of the list, `isReorder`).
      const named = [...new Set(Object.keys(entry.changes).filter((f) => f !== "outcome" && f !== "position").map((f) => FIELD_NAMES[f] ?? f))];
      return `${who} changed ${named.length > 2 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named.join(" and ")}`;
    }
  }
}

/** What an agent's change can be taken back as; nothing for what can't be (a reminder sent, a restore). */
const UNDOABLE = new Set<TaskActivity["action"]>(["created", "updated", "completed", "reopened", "cancelled", "deleted"]);

function Activity({ task, now, timeZone }: { task: Task; now: number; timeZone: string }) {
  const { agentById } = useAgents();
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<TaskActivity[] | null>(null);
  const [undoing, setUndoing] = useState<number | null>(null);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    taskActivity(task.id, controller.signal).then(setEntries).catch(() => {});
    return () => controller.abort();
    // Re-read when the task changes while the list is open.
  }, [open, task.id, task.updatedAt, task.remindedAt]);
  const who = (actor: string) => (actor === "user" ? "You" : assigneeName(actor, agentById));
  const undo = (entry: TaskActivity) => {
    setUndoing(entry.id);
    void undoTaskActivity(task.id, entry.id).catch(() => {}).finally(() => setUndoing(null));
  };
  return (
    <div className="task-activity">
      <button type="button" className="task-activity-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <ChevronRight size={13} className={open ? "is-open" : ""} aria-hidden="true" />
        <History size={13} aria-hidden="true" />
        Activity
      </button>
      <Collapse open={open}>
        <ol className="task-activity-list">
          {(entries ?? []).filter((entry) => !isReorder(entry)).map((entry) => {
            const outcome = (entry.changes as { outcome?: { to?: unknown } }).outcome?.to;
            // Someone else's change to your list can be taken back with one click (design §3).
            const canUndo = entry.actor !== "user" && UNDOABLE.has(entry.action);
            return (
              <li key={entry.id} className={entry.actor !== "user" && entry.actor !== "rye" ? "is-agent" : undefined}>
                <span className="task-activity-what">
                  {activityLine(entry, who(entry.actor))}
                  {typeof outcome === "string" && <span className="task-activity-outcome">{outcome}</span>}
                </span>
                {canUndo && (
                  <button type="button" className="task-activity-undo" onClick={() => undo(entry)} disabled={undoing !== null} title="Put back what this changed">
                    Undo
                  </button>
                )}
                <time dateTime={new Date(entry.at).toISOString()}>{whenLabelFull(entry.at, false, now, timeZone)}</time>
              </li>
            );
          })}
          {entries === null && <li className="task-activity-empty">Loading…</li>}
        </ol>
      </Collapse>
    </div>
  );
}

const STATUS_CHOICES: Array<{ value: TaskStatus; label: string }> = [
  { value: "open", label: "To do" },
  { value: "doing", label: "Doing" },
  { value: "waiting", label: "Waiting for you" },
  { value: "done", label: "Done" },
  { value: "cancelled", label: "Cancelled" },
];

/** A status's small mark: an open ring, a ring with a dot while it is under way, the amber dot when it waits for you. */
function StatusIcon({ status }: { status: TaskStatus }) {
  if (status === "waiting") return <span className="task-status-icon"><span className="task-run-dot" /></span>;
  const Icon = status === "doing" ? CircleDot : status === "done" ? CircleCheck : status === "cancelled" ? CircleSlash : Circle;
  return <Icon size={14} className={`task-status-icon is-${status}`} aria-hidden="true" />;
}

/** The opened task's "Status" field: the Board's columns (and Cancelled), as the app's menu. */
function StatusPicker({ status, onChange }: { status: TaskStatus; onChange: (status: TaskStatus) => void }) {
  const current = STATUS_CHOICES.find((s) => s.value === status)?.label ?? status;
  return (
    <CodeMenu
      label={`Status: ${current}`}
      title="Where it stands"
      align="left"
      triggerClassName="task-field-button"
      menuClassName="task-assignee-menu"
      gap={4}
      trigger={
        <>
          <StatusIcon status={status} />
          <span>{current}</span>
        </>
      }
    >
      {(close) => (
        <>
          <p className="code-menu-heading">Status</p>
          {STATUS_CHOICES.map((choice) => (
            <button
              key={choice.value}
              type="button"
              role="menuitemradio"
              aria-checked={choice.value === status}
              className="sidebar-dropdown-item code-menu-check"
              onClick={() => {
                close();
                if (choice.value !== status) onChange(choice.value);
              }}
            >
              <span className="task-priority-option">
                <StatusIcon status={choice.value} />
                <span>{choice.label}</span>
              </span>
              {choice.value === status && <Check size={15} aria-hidden="true" />}
            </button>
          ))}
        </>
      )}
    </CodeMenu>
  );
}

const COPIED_MS = 1500;

/**
 * The task's number in the sheet's head ("T-12"): the name to use for it in a chat. A click copies it, and a
 * small tick says so for a moment in the empty stretch beside it, so nothing in the head moves.
 */
function TaskNumberCopy({ task }: { task: Task }) {
  const ref = formatTaskRef(task);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // Another task shown in the same sheet starts without the tick.
  useEffect(() => {
    window.clearTimeout(timer.current);
    setCopied(false);
  }, [task.id]);
  const copy = () => {
    void navigator.clipboard?.writeText(ref).then(
      () => {
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
      },
      () => {},
    );
  };
  return (
    <>
      <button type="button" className="task-sheet-number" onClick={copy} title={`Copy ${ref}: type it in a chat to point at this task`} aria-label={`Copy the task's number, ${ref}`}>
        {ref}
      </button>
      <span className="task-sheet-copied" role="status" aria-live="polite">
        {copied && (
          <>
            <Check size={12} aria-hidden="true" />
            Copied
          </>
        )}
      </span>
    </>
  );
}

// CodeMirror comes with the Notes page's chunk: fetched when a task is first opened, not with the Tasks page.
const LiveMarkdownEditor = React.lazy(() => import("../shared/LiveMarkdownEditor"));

interface Props {
  task: Task;
  now: number;
  timeZone: string;
  onClose: () => void;
  onDelete: (task: Task) => void;
}

export default function TaskSheet({ task, now, timeZone, onClose, onDelete }: Props) {
  const isMobile = useIsMobile();
  const sheetRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const [title, setTitle] = useState(task.title);
  const [error, setError] = useState<string | null>(null);
  // The notes live in the editor, not in React state: what is typed (`notesRef`), and what was last saved or
  // loaded (`savedNotes`). A change from outside replaces the text only while nothing typed is waiting to be saved.
  const editorRef = useRef<LiveMarkdownEditorHandle>(null);
  const savedNotes = useRef(task.notes);
  const notesRef = useRef(task.notes);
  const notesTimer = useRef<number | undefined>(undefined);
  const closed = isClosed(task);

  const save = useCallback((patch: TaskPatch) => {
    setError(null);
    updateTask(task.id, patch).catch((err: unknown) => setError(err instanceof Error ? err.message : "Couldn't save."));
  }, [task.id]);

  // The title follows the task unless it is being edited.
  useEffect(() => {
    if (document.activeElement !== titleRef.current) setTitle(task.title);
  }, [task.title]);
  useEffect(() => {
    if (task.notes === savedNotes.current) return;
    if (notesRef.current === savedNotes.current) {
      notesRef.current = task.notes;
      editorRef.current?.setValue(task.notes);
    }
    savedNotes.current = task.notes;
  }, [task.notes]);

  // Notes save a moment after typing stops, when the editor loses focus, and at once when the sheet goes
  // (closed, or another task opened).
  const flushNotes = useCallback(() => {
    window.clearTimeout(notesTimer.current);
    if (notesRef.current === savedNotes.current) return;
    savedNotes.current = notesRef.current;
    save({ notes: notesRef.current });
  }, [save]);
  const onNotes = useCallback((text: string) => {
    notesRef.current = text;
    window.clearTimeout(notesTimer.current);
    notesTimer.current = window.setTimeout(flushNotes, NOTES_SAVE_MS);
  }, [flushNotes]);
  useEffect(() => flushNotes, [flushNotes]);

  // The title grows with its text instead of scrolling.
  useLayoutEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [title]);

  // Escape puts the title back and drops focus; that blur must not save what was typed.
  const titleCancelled = useRef(false);
  const commitTitle = () => {
    if (titleCancelled.current) {
      titleCancelled.current = false;
      return;
    }
    const next = title.replace(/\s+/g, " ").trim();
    if (!next) setTitle(task.title);
    else if (next !== task.title) save({ title: next });
  };

  // Escape closes it (unless a menu or dialog above it wants the key), and so does a press outside it that isn't
  // on another task's row (which shows that task instead) or on something floating above the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(".modal-overlay, .chat-search-overlay, .sidebar-dropdown, [role=menu]")) return;
      onClose();
    };
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target || sheetRef.current?.contains(target)) return;
      if (target.closest(".task-row, .board-card, .task-toast-region, .modal-overlay, .chat-search-overlay, .sidebar-dropdown, .sidebar, .sidebar-scrim, .folder-toast")) return;
      onClose();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [onClose]);

  const reminded = task.remindedAt !== null
    ? `Sent ${whenLabelFull(task.remindedAt, false, now, timeZone)}${task.remindLate ? ", late: the computer was asleep or Rye wasn't running." : "."}`
    : undefined;

  return (
    <aside ref={sheetRef} className="task-sheet" role="dialog" aria-label={`Task ${formatTaskRef(task)}: ${task.title}`}>
      <header className="task-sheet-head">
        {isMobile && (
          <button type="button" className="artifacts-icon-btn" onClick={onClose} aria-label="Back to Tasks" title="Back to Tasks">
            <ChevronLeft size={18} aria-hidden="true" />
          </button>
        )}
        {/* No box to tick up here: Status, the first field, says and changes where it stands. */}
        <TaskNumberCopy task={task} />
        <span className="task-sheet-spacer" />
        {error && <span className="task-sheet-error" role="alert" title={error}>Couldn't save</span>}
        <button type="button" className="artifacts-icon-btn" onClick={() => onDelete(task)} aria-label="Delete task" title="Delete">
          <Trash2 size={15} aria-hidden="true" />
        </button>
        {!isMobile && (
          <button type="button" className="artifacts-icon-btn" onClick={onClose} aria-label="Close" title="Close (Esc)">
            <X size={16} aria-hidden="true" />
          </button>
        )}
      </header>
      <div className="task-sheet-body">
        <textarea
          ref={titleRef}
          className={`task-sheet-title${closed ? " is-done" : ""}`}
          rows={1}
          value={title}
          aria-label="Title"
          placeholder="Title"
          onChange={(e) => setTitle(e.target.value.replace(/\n/g, " "))}
          onBlur={commitTitle}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              titleCancelled.current = true;
              setTitle(task.title);
              e.currentTarget.blur();
            }
          }}
        />
        <div className="task-fields">
          <div className="task-field">
            <span className="task-field-label">
              <CircleDot size={13} aria-hidden="true" />
              Status
            </span>
            <StatusPicker status={task.status} onChange={(status) => save({ status })} />
          </div>
          <div className="task-field">
            <span className="task-field-label">
              <UserRound size={13} aria-hidden="true" />
              Assignee
            </span>
            <AssigneePicker assignee={task.assignee} onChange={(assignee) => save({ assignee })} />
          </div>
          <div className="task-field">
            <span className="task-field-label">
              <Flag size={13} aria-hidden="true" />
              Priority
            </span>
            <PriorityPicker priority={task.priority ?? "none"} onChange={(priority) => save({ priority })} />
          </div>
          <WhenField
            field="due"
            label="Due"
            icon={CalendarDays}
            at={task.dueAt}
            allDay={task.dueAllDay}
            relative={closed || task.dueAt === null ? null : dueDistance(task.dueAt, task.dueAllDay, now, timeZone)}
            now={now}
            timeZone={timeZone}
            onChange={(at, allDay) => save({ dueAt: at, dueAllDay: allDay })}
          />
          <WhenField
            field="remind"
            label="Remind"
            icon={Bell}
            at={task.remindAt}
            allDay={false}
            note={task.remindAt !== null ? reminded : undefined}
            now={now}
            timeZone={timeZone}
            onChange={(at) => save({ remindAt: at })}
          />
          <LabelsField labels={task.labels} onChange={(labels) => save({ labels })} />
          <Links links={task.links} />
        </div>
        {/* The Notes page's editor: a "- [ ] step" is a box to tick right here, so the checklist needs no list of
            its own above the notes. Until its chunk arrives the notes show as plain text in the same box. */}
        <div className="task-sheet-notes">
          <React.Suspense fallback={<div className="live-md task-notes-loading" aria-busy="true">{task.notes}</div>}>
            <LiveMarkdownEditor
              ref={editorRef}
              initialValue={task.notes}
              onChange={onNotes}
              onBlur={flushNotes}
              label="Notes"
              placeholder="Notes: context, a checklist (- [ ] step), what done means…"
            />
          </React.Suspense>
        </div>
        <RunsField task={task} now={now} timeZone={timeZone} />
        <TaskComments task={task} now={now} timeZone={timeZone} />
        <Activity task={task} now={now} timeZone={timeZone} />
      </div>
    </aside>
  );
}
