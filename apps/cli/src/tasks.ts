import chalk from "chalk";
import {
  ASSIGNEE_ME,
  ASSIGNEE_RYE,
  TASK_PRIORITIES,
  TASK_PRIORITY_LABELS,
  TASK_STATUSES,
  TASK_STATUS_LABELS,
  checklistProgress,
  dayKey,
  dayNumber,
  formatTaskRef,
  isClosed,
  parseTaskRef,
  type Task,
  type TaskLink,
  type TaskPriority,
  type TaskRunState,
  type TaskStatus,
} from "@rye/shared";

/**
 * Tasks in the terminal (docs/design/cli.md §5): how a task is written on one line, and reading the flags. Plain
 * functions, kept apart from the command so tests check them without a server.
 */

/** How the terminal names people and agents, and the user's clock. */
export interface TaskContext {
  timeZone: string;
  /** From the profile's 12/24-hour choice; undefined follows the locale. */
  hour12?: boolean;
  /** Agent id → name. */
  agents: Map<string, string>;
  now: number;
}

/** "today 15:00", "tomorrow", "Fri 9:00", "Dec 31", "Jan 3 2027": a time the way the List says it. */
export function whenText(at: number, allDay: boolean, ctx: Pick<TaskContext, "timeZone" | "hour12" | "now">): string {
  const days = dayNumber(dayKey(at, ctx.timeZone)) - dayNumber(dayKey(ctx.now, ctx.timeZone));
  const date = new Date(at);
  let day: string;
  if (days === 0) day = "today";
  else if (days === 1) day = "tomorrow";
  else if (days === -1) day = "yesterday";
  else if (days > 1 && days < 7) day = date.toLocaleDateString("en-US", { timeZone: ctx.timeZone, weekday: "short" });
  else {
    const sameYear = dayKey(at, ctx.timeZone).slice(0, 4) === dayKey(ctx.now, ctx.timeZone).slice(0, 4);
    day = date.toLocaleDateString("en-US", { timeZone: ctx.timeZone, month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
  }
  if (allDay) return day;
  // The computer's locale, as the web app's clock: 12- or 24-hour unless the profile chose.
  const time = date.toLocaleTimeString(undefined, {
    timeZone: ctx.timeZone,
    hour: "numeric",
    minute: "2-digit",
    ...(ctx.hour12 === undefined ? {} : { hour12: ctx.hour12 }),
  });
  return `${day} ${time}`;
}

export function assigneeName(assignee: string | null, agents: Map<string, string>): string | null {
  if (!assignee) return null;
  if (assignee === ASSIGNEE_ME) return "you";
  if (assignee === ASSIGNEE_RYE) return "Rye";
  return agents.get(assignee) ?? assignee;
}

const RUN_WORDS: Partial<Record<TaskRunState, string>> = {
  queued: "run queued",
  running: "running",
  waiting: "waiting for you",
  paused: "paused",
  unfinished: "not closed",
  stopped: "run stopped",
  failed: "run failed",
  interrupted: "run interrupted",
};

/** The pieces after a task's title: when, labels, priority, who, its run. */
export function taskDetails(task: Task, ctx: TaskContext): string[] {
  const parts: string[] = [];
  if (task.status !== "open") parts.push(TASK_STATUS_LABELS[task.status].toLowerCase());
  if (task.remindAt !== null && !isClosed(task)) parts.push(`reminds ${whenText(task.remindAt, false, ctx)}`);
  if (task.dueAt !== null) {
    const late = !isClosed(task) && (task.dueAllDay ? dayNumber(dayKey(task.dueAt, ctx.timeZone)) < dayNumber(dayKey(ctx.now, ctx.timeZone)) : task.dueAt < ctx.now);
    parts.push(`${late ? "overdue, " : ""}due ${whenText(task.dueAt, task.dueAllDay, ctx)}`);
  }
  for (const label of task.labels) parts.push(`#${label}`);
  if (task.priority !== "none") parts.push(TASK_PRIORITY_LABELS[task.priority].toLowerCase());
  const who = assigneeName(task.assignee, ctx.agents);
  if (who) parts.push(who);
  const progress = checklistProgress(task.notes);
  if (progress) parts.push(`${progress.done}/${progress.total} done`);
  if (task.comments > 0) parts.push(`${task.comments} comment${task.comments === 1 ? "" : "s"}`);
  if (task.run && task.run.state !== "done" && RUN_WORDS[task.run.state]) parts.push(RUN_WORDS[task.run.state]!);
  return parts;
}

/** `T-12 Rotate the API key · reminds tomorrow 15:00 · #ops · high · Rye` */
export function taskLine(task: Task, ctx: TaskContext, color = true): string {
  const ref = formatTaskRef(task);
  const details = taskDetails(task, ctx);
  const title = isClosed(task) && color ? chalk.dim.strikethrough(task.title) : task.title;
  const rest = details.length ? ` · ${details.join(" · ")}` : "";
  return color ? `${chalk.cyan(ref)} ${title}${chalk.dim(rest)}` : `${ref} ${task.title}${rest}`;
}

/** A `--link`: an http(s) address, or `chat:<id>`, `note:<path>`, `result:<id>`, `jira:<KEY-1>`. */
export function parseLinkFlag(text: string): TaskLink {
  const value = text.trim();
  if (/^https?:\/\/\S+$/i.test(value)) return { type: "url", ref: value };
  const m = /^(chat|note|result|jira):(.+)$/i.exec(value);
  if (m && m[2].trim()) return { type: m[1].toLowerCase() as TaskLink["type"], ref: m[2].trim() };
  throw new Error(`Can't read the link "${text}": use an http(s) address, chat:<id>, note:<path>, result:<id> or jira:<KEY-1>.`);
}

/** `--priority`: one of the levels ("med" for medium). */
export function parsePriority(text: string): TaskPriority {
  const value = text.trim().toLowerCase().replace(/^!/, "");
  const level = value === "med" ? "medium" : value;
  if ((TASK_PRIORITIES as readonly string[]).includes(level)) return level as TaskPriority;
  throw new Error(`Priority is one of ${TASK_PRIORITIES.join(", ")}.`);
}

export function parseStatus(text: string): TaskStatus {
  const value = text.trim().toLowerCase();
  if ((TASK_STATUSES as readonly string[]).includes(value)) return value as TaskStatus;
  throw new Error(`Status is one of ${TASK_STATUSES.join(", ")}.`);
}

export interface AgentEntry {
  id: string;
  slug?: string;
  name: string;
}

/** `--assignee`: me, rye, none, or an agent by @tag, id or name. Null clears it. */
export function parseAssignee(text: string, agents: readonly AgentEntry[]): string | null {
  const value = text.trim().replace(/^@/, "");
  const lower = value.toLowerCase();
  if (lower === "me" || lower === "myself") return ASSIGNEE_ME;
  if (lower === "rye") return ASSIGNEE_RYE;
  if (lower === "none" || lower === "nobody" || lower === "") return null;
  const agent =
    agents.find((a) => a.slug?.toLowerCase() === lower) ??
    agents.find((a) => a.id === value) ??
    agents.find((a) => a.name.toLowerCase() === lower);
  if (agent) return agent.id;
  const tags = agents.map((a) => `@${a.slug ?? a.id}`);
  throw new Error(`No agent called "${text}". Use me, rye, none${tags.length ? ` or ${tags.join(", ")}` : ""}.`);
}

/** The number a task argument names: "T-12", "t12", "#T-12" or just "12" (a number, never an id). */
export function taskNumberOf(text: string): number {
  const trimmed = text.trim();
  const n = parseTaskRef(trimmed) ?? (/^\d{1,7}$/.test(trimmed) ? Number(trimmed) : null);
  if (!n) throw new Error(`"${text}" isn't a task number: write it as T-12 (or 12).`);
  return n;
}

export type ListFilter = "open" | "today" | "all";

/** The List's groups for the terminal: open tasks by when, then (with `all`) the done ones. */
export function listGroups<G extends { id: string; tasks: Task[] }>(groups: readonly G[], filter: ListFilter): G[] {
  return groups.filter((g) => {
    if (g.tasks.length === 0) return false;
    if (filter === "today") return g.id === "overdue" || g.id === "today";
    if (filter === "open") return g.id !== "done";
    return true;
  });
}
