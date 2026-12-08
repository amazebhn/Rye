/**
 * Tasks (docs/design/tasks.md): what the server's `/tasks/` routes answer, and the clock rules both
 * sides use. The server turns "tomorrow 3pm" into a time in the user's zone; the web app sorts the
 * same tasks into Overdue · Today · Tomorrow · This week · Later. One implementation, so a task the
 * parser called "tomorrow" is under Tomorrow.
 *
 * Every time is epoch milliseconds. Whose "today" it is comes from the user's profile time zone,
 * never from the machine running the code, so the functions here all take the zone.
 */

/** Phase 1 uses open, done and cancelled; doing and waiting belong to the Board and agent runs. */
export const TASK_STATUSES = ["open", "doing", "waiting", "done", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Something a task points at. Phase 1 stores and counts them; later phases read them into runs. */
export interface TaskLink {
  type: "url" | "chat" | "note" | "result" | "jira";
  /** The address, chat id, note path, result id or Jira key. */
  ref: string;
  title?: string;
}

export interface Task {
  id: number;
  title: string;
  /** Markdown. A checklist in it (`- [ ]`) is the task's subtasks. */
  notes: string;
  status: TaskStatus;
  /** null (nobody), "me", "rye" or an agent's id. Stored now, acted on from phase 3. */
  assignee: string | null;
  /** When it should be done. With `dueAllDay`, the start of that day in the user's zone. */
  dueAt: number | null;
  dueAllDay: boolean;
  /** When to notify. */
  remindAt: number | null;
  /** When that reminder went out; null while it is still to come (or there is none). */
  remindedAt: number | null;
  /** It went out noticeably after its time (the computer was asleep, or Rye wasn't running). */
  remindLate: boolean;
  labels: string[];
  links: TaskLink[];
  /** "user", or the agent that made it. */
  createdBy: string;
  /** Order where nothing else decides it (ascending). */
  position: number;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

/** One entry of a task's change log. */
export interface TaskActivity {
  id: number;
  taskId: number;
  at: number;
  /** "user", "rye" (the scheduler) or an agent's id. */
  actor: string;
  action: "created" | "updated" | "completed" | "reopened" | "cancelled" | "deleted" | "restored" | "reminded";
  /** For "updated": each changed field's old and new value. For "reminded": `{late, via}`. */
  changes: Record<string, { from: unknown; to: unknown }> | Record<string, unknown>;
}

/** How a quick-add line was read (`POST /tasks/parse`). */
export interface TaskParse {
  /** What is left of the line: everything that wasn't understood. */
  title: string;
  dueAt: number | null;
  dueAllDay: boolean;
  remindAt: number | null;
  labels: string[];
  /** The time it read has already passed ("today 9am" said at noon). */
  past: boolean;
  /** The pieces of the line that were understood, in the order they appear. */
  read: Array<{ kind: "remind" | "due" | "label"; text: string; start: number; end: number }>;
}

/** A date or time typed into one field of an opened task (`POST /tasks/parse` with `field`). */
export interface TaskWhen {
  at: number;
  allDay: boolean;
}

export interface TaskReminder {
  task: Task;
  /** The time it was set for. */
  remindAt: number;
  late: boolean;
}

/** What `/tasks/events` sends. */
export type TaskEvent =
  | { type: "changed"; ids: number[] }
  /** Reminders that came due together (one, usually; several after the computer slept). */
  | { type: "reminders"; reminders: TaskReminder[] }
  /** Nothing happened: the server is checking that the connection is still there. */
  | { type: "ping" };

export interface TaskListResponse {
  tasks: Task[];
  /** Every label in use on a task that isn't deleted, most used first. */
  labels: Array<{ label: string; count: number }>;
  /** The zone the times were read in (the profile's, else the computer's). */
  timeZone: string;
}

// ---------------------------------------------------------------------------
// Clock: wall time in a zone
// ---------------------------------------------------------------------------

export interface WallTime {
  year: number;
  /** 1–12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** The wall clock in `timeZone` at an instant. */
export function zoneParts(epochMs: number, timeZone: string): WallTime {
  const out: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(epochMs))) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  const { year, month, day, hour, minute, second } = out as unknown as WallTime;
  return { year, month, day, hour: hour % 24, minute, second, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

/** How far the zone's wall clock is ahead of UTC at an instant, in milliseconds. */
export function zoneOffsetMs(epochMs: number, timeZone: string): number {
  const p = zoneParts(epochMs, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(epochMs / 1000) * 1000;
}

/**
 * The instant a wall time names in `timeZone`. Day overflow is fine (day 32, hour 25).
 *
 * Around a clock change: a time that happens twice (01:30 when clocks go back) is its first
 * occurrence, and a time that never happens (02:30 when they go forward) is the same distance past
 * the change (03:30), so a reminder set for it still fires that night rather than an hour early.
 */
export function zonedEpoch(wall: { year: number; month: number; day: number; hour?: number; minute?: number }, timeZone: string): number {
  const local = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour ?? 0, wall.minute ?? 0);
  const before = zoneOffsetMs(local - 86_400_000, timeZone);
  const after = zoneOffsetMs(local + 86_400_000, timeZone);
  if (before === after) return local - before;
  const larger = Math.max(before, after);
  const smaller = Math.min(before, after);
  const first = local - larger;
  const second = local - smaller;
  const firstOk = zoneOffsetMs(first, timeZone) === larger;
  const secondOk = zoneOffsetMs(second, timeZone) === smaller;
  if (firstOk) return first;
  if (secondOk) return second;
  // Neither exists: the wall time fell in the gap. Read it with the offset from before the change.
  return local - before;
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** "2026-12-08": the calendar day an instant falls on in `timeZone`. */
export function dayKey(epochMs: number, timeZone: string): string {
  const p = zoneParts(epochMs, timeZone);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
}

/** Days since 1970-01-01 for a day key, so two keys can be subtracted. */
export function dayNumber(key: string): number {
  const [y, m, d] = key.split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
}

/** The start of a day (a key, or the day `days` after it) in `timeZone`. */
export function dayStart(key: string, timeZone: string, days = 0): number {
  const [year, month, day] = key.split("-").map(Number);
  return zonedEpoch({ year, month, day: day + days }, timeZone);
}

/** "15:00": the wall time of an instant, for a time field. */
export function wallClock(epochMs: number, timeZone: string): string {
  const p = zoneParts(epochMs, timeZone);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

// ---------------------------------------------------------------------------
// Where a task sits in the List
// ---------------------------------------------------------------------------

/** The List's groups, in the order drawn. */
export const TASK_GROUPS = ["overdue", "today", "tomorrow", "week", "later", "none", "done"] as const;
export type TaskGroupId = (typeof TASK_GROUPS)[number];

export const TASK_GROUP_LABELS: Record<TaskGroupId, string> = {
  overdue: "Overdue",
  today: "Today",
  tomorrow: "Tomorrow",
  week: "This week",
  later: "Later",
  none: "No date",
  done: "Done",
};

export const isClosed = (task: Pick<Task, "status">): boolean => task.status === "done" || task.status === "cancelled";

/**
 * The time a task is listed under: when it should be done, else when it reminds. A task with both
 * sits on the day it is due (the reminder is only a nudge on the way there).
 */
export function taskWhen(task: Pick<Task, "dueAt" | "dueAllDay" | "remindAt">): { at: number; allDay: boolean; kind: "due" | "remind" } | null {
  if (task.dueAt !== null) return { at: task.dueAt, allDay: task.dueAllDay, kind: "due" };
  if (task.remindAt !== null) return { at: task.remindAt, allDay: false, kind: "remind" };
  return null;
}

/**
 * The group a task belongs to at `now`.
 *
 * - Overdue is a day before today. Something timed for earlier today stays under Today (its time is
 *   shown as passed) until the day is over.
 * - This week runs to the end of the calendar week, which starts on Monday: on a Saturday it holds
 *   nothing, and next Tuesday is Later. ("This week" naming a day in next week would be wrong.)
 */
export function taskGroup(task: Pick<Task, "status" | "dueAt" | "dueAllDay" | "remindAt">, now: number, timeZone: string): TaskGroupId {
  if (isClosed(task)) return "done";
  const when = taskWhen(task);
  if (!when) return "none";
  const today = dayNumber(dayKey(now, timeZone));
  const diff = dayNumber(dayKey(when.at, timeZone)) - today;
  if (diff < 0) return "overdue";
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  // Monday = 0 … Sunday = 6.
  const weekdayToday = (zoneParts(now, timeZone).weekday + 6) % 7;
  return diff <= 6 - weekdayToday ? "week" : "later";
}

/** Whether a task's time has passed: a day before today for a date, the moment itself for a time. */
export function taskIsLate(task: Pick<Task, "status" | "dueAt" | "dueAllDay" | "remindAt">, now: number, timeZone: string): boolean {
  if (isClosed(task)) return false;
  const when = taskWhen(task);
  if (!when) return false;
  if (when.allDay) return dayNumber(dayKey(when.at, timeZone)) < dayNumber(dayKey(now, timeZone));
  return when.at < now;
}

/** Tasks sorted into the List's groups, each in the order it is drawn. Empty groups are left out. */
export function groupTasks<T extends Task>(tasks: readonly T[], now: number, timeZone: string): Array<{ id: TaskGroupId; tasks: T[] }> {
  const buckets = new Map<TaskGroupId, T[]>();
  for (const task of tasks) {
    const id = taskGroup(task, now, timeZone);
    const bucket = buckets.get(id);
    if (bucket) bucket.push(task);
    else buckets.set(id, [task]);
  }
  const byTime = (a: T, b: T) => (taskWhen(a)?.at ?? 0) - (taskWhen(b)?.at ?? 0) || a.position - b.position || a.id - b.id;
  const byPosition = (a: T, b: T) => a.position - b.position || b.createdAt - a.createdAt || b.id - a.id;
  const byCompleted = (a: T, b: T) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt) || b.id - a.id;
  return TASK_GROUPS.flatMap((id) => {
    const bucket = buckets.get(id);
    if (!bucket) return [];
    return [{ id, tasks: [...bucket].sort(id === "done" ? byCompleted : id === "none" ? byPosition : byTime) }];
  });
}

/** How many of a task's checklist items are ticked, or null when its notes hold no checklist. */
export function checklistProgress(notes: string): { done: number; total: number } | null {
  let done = 0;
  let total = 0;
  let fence: string | null = null;
  for (const line of notes.split("\n")) {
    const mark = /^\s*(```+|~~~+)/.exec(line)?.[1];
    if (mark) {
      if (fence === null) fence = mark[0];
      else if (mark[0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const item = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s/.exec(line);
    if (!item) continue;
    total += 1;
    if (item[1] !== " ") done += 1;
  }
  return total > 0 ? { done, total } : null;
}
