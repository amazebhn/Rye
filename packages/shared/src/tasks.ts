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

/** Something a task points at. A run of the task is given what they point at (a chat's last reply, a note's text). */
export interface TaskLink {
  type: "url" | "chat" | "note" | "result" | "jira";
  /** The address, chat id, note path, result id or Jira key. */
  ref: string;
  title?: string;
  /** A chat link only: the chat is this run of the task (its `TaskRun.id`), not a chat the task came from. */
  run?: number;
}

/**
 * Where a run of a task stands (docs/design/tasks.md §4). A run is a chat the server runs for the
 * task's agent, with no tab needed.
 *
 * - `queued`: waiting for one of the `[tasks] max_parallel` slots.
 * - `running`: the agent is working.
 * - `waiting`: it asked the user something (a question, an approval); answering in its chat continues it.
 * - `paused`: it reached the tool-round limit; Continue in its chat carries on.
 * - `done`: the agent closed the task (`complete_task_tool`).
 * - `unfinished`: the agent stopped answering without closing the task.
 * - `stopped`: the user stopped it (or reassigned the task).
 * - `failed`: the run hit an error.
 * - `interrupted`: Rye was restarted while it ran. Nothing restarts by itself.
 */
export const TASK_RUN_STATES = ["queued", "running", "waiting", "paused", "done", "unfinished", "stopped", "failed", "interrupted"] as const;
export type TaskRunState = (typeof TASK_RUN_STATES)[number];

/** A run that is still going, or will go on when the user answers. */
export const isLiveRun = (run: Pick<TaskRun, "state"> | null | undefined): boolean =>
  !!run && (run.state === "queued" || run.state === "running" || run.state === "waiting" || run.state === "paused");

export interface TaskRun {
  id: number;
  taskId: number;
  /** The run's chat (`/c/<chatId>`), where it can be read, answered and continued. */
  chatId: string;
  /** Who ran it: "rye" or an agent's id, as the task's assignee was when it started. */
  assignee: string;
  state: TaskRunState;
  queuedAt: number;
  startedAt: number | null;
  endedAt: number | null;
  /** One line: what the agent said it did (`complete_task_tool`), else how its last reply began, else why it failed. */
  outcome: string;
  /** What its model calls cost, where the models have prices. */
  costUsd: number;
  /**
   * The reasoning effort its latest turn asked the model for (`effortForPriority` of the task's priority then);
   * null when none was asked for (no priority) and the model's default applied.
   */
  effort: ModelEffort | null;
}

/**
 * How much a task matters, when someone said so: "none" (the default: nothing is shown), then low to urgent.
 * Quick add reads it from "!low", "!medium", "!high" or "!urgent"; within a day of the List, higher comes first.
 */
export const TASK_PRIORITIES = ["none", "low", "medium", "high", "urgent"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const TASK_PRIORITY_LABELS: Record<TaskPriority, string> = {
  none: "No priority",
  low: "Low",
  medium: "Medium",
  high: "High",
  urgent: "Urgent",
};

/** Higher is more pressing: none 0 … urgent 4. */
export const priorityRank = (priority: TaskPriority | undefined): number => Math.max(0, TASK_PRIORITIES.indexOf(priority ?? "none"));

/**
 * How hard a model is asked to think (its reasoning effort), lowest first. A model or provider that
 * takes fewer levels gets the nearest one it has (`effortRequest` in agent-core's llm-provider.ts).
 */
export const MODEL_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ModelEffort = (typeof MODEL_EFFORTS)[number];

/** How an effort reads on the page, lower case ("high effort"). */
export const MODEL_EFFORT_LABELS: Record<ModelEffort, string> = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "extra high",
  max: "max",
};

/** An effort as the page names it; a level from elsewhere ("minimal") as it is. */
export const effortLabel = (effort: string): string => MODEL_EFFORT_LABELS[effort as ModelEffort] ?? effort;

/**
 * The effort a task's run asks its model for, from the task's priority as each turn starts (the user
 * asked: low, medium and high tickets map to medium, high and xhigh effort). "none" sets nothing, so
 * the provider's default applies, as in any chat. Urgent is xhigh too, not "max": only some models
 * have max, and its cost has no ceiling.
 */
export function effortForPriority(priority: TaskPriority | null | undefined): ModelEffort | null {
  switch (priority) {
    case "low":
      return "medium";
    case "medium":
      return "high";
    case "high":
    case "urgent":
      return "xhigh";
    default:
      return null;
  }
}

/** One comment on a task: the user's, or an agent's report on how its work is going. */
export interface TaskComment {
  id: number;
  taskId: number;
  /** "user", or the agent that wrote it ("rye", an agent's id). */
  author: string;
  /** Markdown. */
  body: string;
  at: number;
  /** When it was last edited; null when it never was. */
  editedAt: number | null;
}

/** A page of a task's comments (`GET /tasks/:id/comments`), oldest first. */
export interface TaskCommentPage {
  comments: TaskComment[];
  /** How many come before the first one here. */
  earlier: number;
}

export interface Task {
  id: number;
  /**
   * The number people and agents call it by ("T-12", `formatTaskRef`): issued in order when the task is
   * made and never given to another task, not even after this one is deleted. Addresses (`/tasks/<id>`)
   * and the API keep using `id`.
   */
  number: number;
  title: string;
  /** Markdown. A checklist in it (`- [ ]`) is the task's subtasks. */
  notes: string;
  status: TaskStatus;
  /** "none" unless someone set one. */
  priority: TaskPriority;
  /** null (nobody), "me", "rye" or an agent's id. Given to "rye" or an agent by the user, the task runs (`run`). */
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
  /** Its latest run, when it has been given to an agent; null for a task no agent has run. */
  run: TaskRun | null;
  /** How many comments it has (deleted ones aren't counted). */
  comments: number;
  /** When its comments last changed (one added, edited or deleted); 0 when it never had any. */
  commentsAt: number;
}

// ---------------------------------------------------------------------------
// Task numbers: "T-12"
// ---------------------------------------------------------------------------

/** "T-12": how a task is named in chat, in tool results and on the page. */
export const formatTaskRef = (task: Pick<Task, "number"> | number): string => `T-${typeof task === "number" ? task : task.number}`;

/** A number is at most this many digits, so a long digit string (an order number) is never read as a task. */
const TASK_REF_DIGITS = 7;

/**
 * The number a reference names, or null when the text isn't one: "T-12", any case, with or without
 * the hyphen ("t12") and with a leading "#" ("#T-12"). The whole text must be the reference.
 */
export function parseTaskRef(text: string): number | null {
  const m = new RegExp(`^#?t-?(\\d{1,${TASK_REF_DIGITS}})$`, "i").exec(text.trim());
  if (!m) return null;
  const number = Number(m[1]);
  return number > 0 ? number : null;
}

/**
 * Every task reference written out in running text, as "T-12" is written by people and by the agent:
 * a capital T, a hyphen and the number, standing alone as a word ("T-12." and "(T-12)" count; "ST-12",
 * "T-12a" and "T-12-3" don't). Stricter than `parseTaskRef`, which reads a field holding nothing else:
 * in prose "t12" is far more often something else.
 */
export function findTaskRefs(text: string): Array<{ number: number; start: number; end: number }> {
  const found: Array<{ number: number; start: number; end: number }> = [];
  for (const m of text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_-])T-(\\d{1,${TASK_REF_DIGITS}})(?![\\p{L}\\p{N}_]|-\\d)`, "gu"))) {
    const number = Number(m[1]);
    if (number > 0) found.push({ number, start: m.index!, end: m.index! + m[0].length });
  }
  return found;
}

/** A task being pointed at as a message is typed (`typedTaskRef`). */
export interface TypedTaskRef {
  /** How it was begun: "#", the way trackers do it, or by typing the number itself ("T-"). */
  via: "#" | "T-";
  /** What is typed so far to narrow the list: "" right after "#" or "T-", else a number ("12", "T-12") or words of a title. */
  query: string;
  /** How many characters before the caret it takes up ("#" or "T-" included), for replacing them. */
  length: number;
}

/** A "#…" still being typed is at most this long; past it the "#" is just text. */
const TASK_QUERY_CHARS = 40;

/** Whether text typed at the end of `before` is inside Markdown code: an open ``` fence, or an open `backtick` on its line. */
function endsInCode(before: string): boolean {
  if ((before.match(/```/g) ?? []).length % 2 === 1) return true;
  const line = before.slice(before.lastIndexOf("\n") + 1).replace(/```/g, "");
  return (line.match(/`/g) ?? []).length % 2 === 1;
}

/**
 * The task reference being typed at the caret, from the message's text before it; null when there is none.
 *
 * - **"#" at the start of a word** begins one, and what follows on the line narrows it: "#", "#12", "#T-12",
 *   "#invoice", "#wire fee". Not after a letter, a digit or another "#" ("C#", "issue#3", "##"), not in an
 *   address ("/#top", "&#39;"), and never when a space follows the "#": that is a Markdown heading.
 * - **"T-"** standing alone as a word, then digits ("T-", "t-1"), is the second way in.
 * - **Nothing inside code** (an open `backtick` or ``` fence).
 */
export function typedTaskRef(beforeCaret: string): TypedTaskRef | null {
  if (endsInCode(beforeCaret)) return null;
  const line = beforeCaret.slice(beforeCaret.lastIndexOf("\n") + 1);
  const hash = new RegExp(`(?:^|[^\\p{L}\\p{N}_#&/])#([^\\s#][^\\n#]{0,${TASK_QUERY_CHARS - 1}})?$`, "u").exec(line);
  if (hash) return { via: "#", query: hash[1] ?? "", length: 1 + (hash[1]?.length ?? 0) };
  const number = new RegExp(`(?:^|[^\\p{L}\\p{N}_-])([Tt]-(\\d{0,${TASK_REF_DIGITS}}))$`, "u").exec(line);
  return number ? { via: "T-", query: number[2], length: number[1].length } : null;
}

/**
 * The tasks to offer for a reference being typed (`typedTaskRef`'s query), best first.
 *
 * - **Nothing to narrow by yet** ("#", "T-"): the open tasks in the List's order (overdue, today, …, no date).
 * - **A number** ("12", "T-12", "t12"): the task with exactly that number, then those whose number starts
 *   with the digits, lowest first ("1": T-1, T-10, T-11); done ones too, since a number names one task.
 *   Bare digits also find titles holding them ("2026 budget"), after the numbers.
 * - **Words** ("invoice", "wire fee"): tasks where every word starts a word of the title or is the start of
 *   one of its labels, in the List's order, open ones before done.
 */
export function suggestTasks<T extends Task>(tasks: readonly T[], query: string, now: number, timeZone: string, limit = 8): T[] {
  const ordered = groupTasks(tasks, now, timeZone).flatMap((g) => g.tasks);
  const q = query.trim().toLowerCase();
  if (!q || q === "t-") return ordered.filter((task) => !isClosed(task)).slice(0, limit);
  const numbered = new RegExp(`^(t-?)?(\\d{1,${TASK_REF_DIGITS}})$`).exec(q);
  const byNumber = numbered
    ? tasks.filter((task) => String(task.number).startsWith(numbered[2])).sort((a, b) => a.number - b.number)
    : [];
  // "T-12" is only ever a number; bare digits and everything else are also read as words.
  const words = numbered?.[1] ? [] : q.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const byWords = words.length === 0 ? [] : ordered.filter((task) => {
    if (byNumber.includes(task)) return false;
    const have = `${task.title} ${task.labels.join(" ")}`.toLowerCase().split(/[^\p{L}\p{N}]+/u);
    return words.every((word) => have.some((w) => w.startsWith(word)));
  });
  return [...byNumber, ...byWords].slice(0, limit);
}

/** A status in words, as the Board's columns and an opened task say it. */
export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  open: "To do",
  doing: "Doing",
  waiting: "Waiting for you",
  done: "Done",
  cancelled: "Cancelled",
};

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
  /** Who an `@tag` in the line gives it to: "me", "rye", an agent's id, or null when it names nobody. */
  assignee: string | null;
  /** From "!low", "!medium", "!high" or "!urgent"; "none" when the line names none. */
  priority: TaskPriority;
  /** The time it read has already passed ("today 9am" said at noon). */
  past: boolean;
  /** The pieces of the line that were understood, in the order they appear. */
  read: Array<{ kind: "remind" | "due" | "label" | "assignee" | "priority"; text: string; start: number; end: number }>;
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
  /**
   * A chat changed on the server with no tab involved (a background run started, wrote a step, ended): the
   * chat list, and the chat if it is on screen, are worth reading again. `running` is every chat a run is
   * working in right now, so a tab can show them as busy.
   */
  | { type: "chats"; chatId: string; running: string[] }
  /** A run needs the user, or finished: worth a notification. */
  | { type: "run_notice"; notice: TaskRunNotice }
  /**
   * Not about tasks: an MCP server's state changed (connecting, connected, failed, gone, signed in). This is the
   * one stream every browser holds, so it carries that too; tabs re-read their MCP views (the `mcp` sync topic).
   */
  | { type: "mcp" }
  /** Nothing happened: the server is checking that the connection is still there. */
  | { type: "ping" };

export interface TaskRunNotice {
  kind: "waiting" | "done" | "failed";
  taskId: number;
  chatId: string;
  /** The task's title. */
  title: string;
  /** The question, the outcome, or what went wrong. */
  body: string;
  /** Who ran it, in words ("Marvin", "Rye"). */
  by: string;
}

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
  // Within one day, the more pressing first, then by time; across days (This week, Later), the day still decides.
  const dayOf = (task: T) => {
    const when = taskWhen(task);
    return when ? dayNumber(dayKey(when.at, timeZone)) : 0;
  };
  const byPriority = (a: T, b: T) => priorityRank(b.priority) - priorityRank(a.priority);
  const byTime = (a: T, b: T) => dayOf(a) - dayOf(b) || byPriority(a, b) || (taskWhen(a)?.at ?? 0) - (taskWhen(b)?.at ?? 0) || a.position - b.position || a.id - b.id;
  const byPosition = (a: T, b: T) => byPriority(a, b) || a.position - b.position || b.createdAt - a.createdAt || b.id - a.id;
  const byCompleted = (a: T, b: T) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt) || b.id - a.id;
  return TASK_GROUPS.flatMap((id) => {
    const bucket = buckets.get(id);
    if (!bucket) return [];
    return [{ id, tasks: [...bucket].sort(id === "done" ? byCompleted : id === "none" ? byPosition : byTime) }];
  });
}

// ---------------------------------------------------------------------------
// The Board: work only
// ---------------------------------------------------------------------------

/** Who a task can be given to besides a custom agent (whose id is the value). */
export const ASSIGNEE_ME = "me";
export const ASSIGNEE_RYE = "rye";

/**
 * Whether a task is work, which is what the Board shows: it has someone on it, it is under way or
 * waiting, or it carries notes or links. A plain todo or a reminder (a title, maybe a time) is not,
 * and stays in the List, which is what keeps the Board from filling with one-liners.
 */
export function isWork(task: Pick<Task, "assignee" | "status" | "notes" | "links">): boolean {
  return task.assignee !== null || task.status === "doing" || task.status === "waiting" || task.notes.trim() !== "" || task.links.length > 0;
}

/** The Board's columns, in order. A cancelled task sits in Done, marked. */
export const BOARD_COLUMNS = [
  { id: "open", label: "To do" },
  { id: "doing", label: "Doing" },
  { id: "waiting", label: "Waiting for you" },
  { id: "done", label: "Done" },
] as const;
export type BoardColumnId = (typeof BOARD_COLUMNS)[number]["id"];

export const boardColumnOf = (task: Pick<Task, "status">): BoardColumnId => (task.status === "cancelled" ? "done" : task.status);

/** The work among `tasks`, by column: each in its kept order (`position`), Done newest first. */
export function boardColumns<T extends Task>(tasks: readonly T[]): Array<{ id: BoardColumnId; label: string; tasks: T[] }> {
  const work = tasks.filter(isWork);
  return BOARD_COLUMNS.map((column) => {
    const cards = work.filter((task) => boardColumnOf(task) === column.id);
    cards.sort(column.id === "done" ? (a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt) || b.id - a.id : (a, b) => a.position - b.position || a.id - b.id);
    return { id: column.id, label: column.label, tasks: cards };
  });
}

/**
 * A `position` that sorts between two neighbours (either may be missing: the top or the foot of a
 * column). Positions are plain numbers with room between them; halving the gap is enough for a list
 * a person reorders by hand.
 */
export function positionBetween(before: number | undefined, after: number | undefined): number {
  if (before === undefined && after === undefined) return 0;
  if (before === undefined) return after! - 1;
  if (after === undefined) return before + 1;
  return (before + after) / 2;
}

export interface ChecklistItem {
  /** The line of the notes it is on (0-based). */
  line: number;
  checked: boolean;
  text: string;
}

const CHECKLIST_ITEM = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\]\s+)(.*)$/;

/** The checklist in a task's notes (`- [ ]` lines outside code fences): its subtasks. */
export function checklistItems(notes: string): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  let fence: string | null = null;
  notes.split("\n").forEach((text, line) => {
    const mark = /^\s*(```+|~~~+)/.exec(text)?.[1];
    if (mark) {
      if (fence === null) fence = mark[0];
      else if (mark[0] === fence) fence = null;
      return;
    }
    if (fence !== null) return;
    const item = CHECKLIST_ITEM.exec(text);
    if (item) items.push({ line, checked: item[2] !== " ", text: item[4].trim() });
  });
  return items;
}

/** The notes with the checklist item on `line` ticked or unticked; unchanged when that line isn't one. */
export function toggleChecklistItem(notes: string, line: number): string {
  const lines = notes.split("\n");
  const item = lines[line] === undefined ? null : CHECKLIST_ITEM.exec(lines[line]);
  if (!item || !checklistItems(notes).some((i) => i.line === line)) return notes;
  lines[line] = `${item[1]}${item[2] === " " ? "x" : " "}${item[3]}${item[4]}`;
  return lines.join("\n");
}

/** How many of a task's checklist items are ticked, or null when its notes hold no checklist. */
export function checklistProgress(notes: string): { done: number; total: number } | null {
  const items = checklistItems(notes);
  return items.length > 0 ? { done: items.filter((i) => i.checked).length, total: items.length } : null;
}
