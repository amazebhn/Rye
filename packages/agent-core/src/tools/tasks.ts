/**
 * The agent's task tools (docs/design/tasks.md §3, group `tasks`): list, read, create, update and
 * complete the tasks on the user's Tasks page, through the same `TasksService` the page uses, so a
 * task an agent makes or changes is validated, logged and announced like one the user typed.
 *
 * **It stays the user's list:**
 * - Every change is made as the acting agent (`actor`: its id, or "rye"), so the task's activity
 *   says who did it, and the user can take any of it back with one click (the Undo on that entry).
 * - **An agent can't give work to another agent by itself.** Assigning to an agent other than the
 *   one calling needs `user_asked: true`, which the description reserves for when the user asked
 *   for it in this chat; the result then says who it was given to, so it is never a surprise.
 *   Assigning to the user ("me"), to itself, or to nobody is always allowed.
 * - **Only the user starts a run.** A task given to an agent with `user_asked` starts running in the
 *   background (tasks/runs.ts), and the result says so; an agent putting itself on a task without it
 *   only records whose the task is.
 * - Tools take a task's number and fields, never free-form queries.
 *
 * **A task is named by its number, "T-12"** (`formatTaskRef`), which is what the user sees on the
 * page and writes in chat: every result names tasks that way (`T-12 Call the bank [open] · …`), and
 * wherever a tool takes a task it reads "T-12", "t12", "#T-12" or the bare number 12 (`taskOf`).
 * The database id is never shown to the model.
 *
 * Times go in as the user's local time ("2026-12-11", "2026-12-11 15:00") or as the words quick
 * add reads ("friday 3pm"), and come back in the user's clock.
 *
 * Descriptions are kept to a line or two each: they are paid for on every call the group is loaded.
 */

import { type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { ASSIGNEE_ME, ASSIGNEE_RYE, TASK_PRIORITIES, checklistItems, formatTaskRef, groupTasks, isClosed, isLiveRun, parseTaskRef, toggleChecklistItem, zonedEpoch, type Task, type TaskComment, type TaskLink, type TaskPriority } from "@rye/shared";
import { piiCut } from "../pii/service.js";
import { TaskError, type TasksService } from "../tasks/service.js";

export const TASK_TOOL_NAMES = ["list_tasks_tool", "read_task_tool", "create_task_tool", "update_task_tool", "complete_task_tool"] as const;
const NAMES: ReadonlySet<string> = new Set(TASK_TOOL_NAMES);
export const isTaskTool = (name: string): boolean => NAMES.has(name);

export interface TaskToolService {
  tasks: TasksService;
  /** The chat a run belongs to, so a task made in a chat links back to it. */
  chatForSession?(sessionId: string): { id: string; title?: string } | undefined;
}

let service: TaskToolService | null = null;

/** Set by server.ts; tests pass their own. */
export function setTaskToolService(s: TaskToolService | null): void {
  service = s;
}

const WHEN = "The user's local time: '2026-12-11', '2026-12-11 15:00', or words ('friday 3pm', 'in 2 hours').";
const ASSIGNEE = "'me' (the user), 'self' (you), an agent's @tag or id, or 'none'.";
const USER_ASKED = "Set true only when the user asked in this chat for that agent to take the task: it then starts on it in the background.";
/** A task, as every result names it. A bare number is taken too, since models drop the prefix. */
const TASK_ID = () => Type.Union([Type.String(), Type.Number()], { description: "The task's number: 'T-12'." });
const PRIORITY = () => Type.Optional(Type.Union(TASK_PRIORITIES.map((p) => Type.Literal(p)), { description: "'none' clears it." }));

/** Characters of notes one read returns; the rest is read with `notes_offset`. */
export const NOTES_CHARS = 2_000;
/** Comments one read shows: the latest few, each cut to `COMMENT_CHARS`. */
export const LATEST_COMMENTS = 5;
export const COMMENT_CHARS = 400;
/** One comment read on its own (`comment`) is shown up to this. */
const ONE_COMMENT_CHARS = 8_000;
/** Activity entries shown when asked for. */
const ACTIVITY_ENTRIES = 8;

export const taskTools: Tool[] = [
  {
    name: "list_tasks_tool",
    description: "List the user's tasks, todos and reminders, one line each with its number (T-12). Open ones unless `status` says otherwise.",
    parameters: Type.Object({
      status: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("doing"), Type.Literal("waiting"), Type.Literal("done"), Type.Literal("all")], { description: "'open' (default) is everything not done." })),
      assignee: Type.Optional(Type.String({ description: `Whose: ${ASSIGNEE} 'agents' is any agent's.` })),
      label: Type.Optional(Type.String()),
      due: Type.Optional(Type.Union([Type.Literal("overdue"), Type.Literal("today"), Type.Literal("week")], { description: "Only what is overdue, due today (overdue included), or due by the end of this week." })),
      query: Type.Optional(Type.String({ description: "Words to find in titles, notes and labels." })),
      limit: Type.Optional(Type.Number({ description: "Default 30, at most 100." })),
    }),
  },
  {
    name: "read_task_tool",
    description: "Read one task: its line, notes (long ones in parts), links and latest comments. Ask for more with notes_offset, comments_before or comment; for its change log, activity.",
    parameters: Type.Object({
      id: TASK_ID(),
      notes_offset: Type.Optional(Type.Number({ description: "Read the notes from this character on (a cut read says where)." })),
      comments_before: Type.Optional(Type.String({ description: "Earlier comments: those before this one ('c41')." })),
      comment: Type.Optional(Type.String({ description: "One comment in full ('c41')." })),
      activity: Type.Optional(Type.Boolean({ description: "Add the last few changes: who changed what." })),
    }),
  },
  {
    name: "create_task_tool",
    description:
      "Add a task, todo or reminder to the user's Tasks page (`remind` notifies them at that time; `due` is a deadline). Say in your reply what you added.",
    parameters: Type.Object({
      title: Type.String({ description: "One line." }),
      notes: Type.Optional(Type.String({ description: "Markdown: context, a checklist ('- [ ] step'), what done means." })),
      due: Type.Optional(Type.String({ description: WHEN })),
      remind: Type.Optional(Type.String({ description: WHEN })),
      priority: PRIORITY(),
      labels: Type.Optional(Type.Array(Type.String())),
      assignee: Type.Optional(Type.String({ description: `${ASSIGNEE} Leave out for nobody.` })),
      user_asked: Type.Optional(Type.Boolean({ description: USER_ASKED })),
    }),
  },
  {
    name: "update_task_tool",
    description:
      "Change a task: only the fields given. `tick` ticks checklist items; `comment` adds a comment (report progress there, not by rewriting the notes). The user sees who did what and can undo it.",
    parameters: Type.Object({
      id: TASK_ID(),
      comment: Type.Optional(Type.String({ description: "Markdown, under your name." })),
      title: Type.Optional(Type.String()),
      notes: Type.Optional(Type.String({ description: "Replaces the notes." })),
      priority: PRIORITY(),
      status: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("doing"), Type.Literal("waiting")], { description: "'waiting' means waiting for the user. Use complete_task_tool to finish it." })),
      due: Type.Optional(Type.String({ description: `${WHEN} 'none' clears it.` })),
      remind: Type.Optional(Type.String({ description: `${WHEN} 'none' clears it.` })),
      labels: Type.Optional(Type.Array(Type.String(), { description: "The full new list." })),
      assignee: Type.Optional(Type.String({ description: ASSIGNEE })),
      user_asked: Type.Optional(Type.Boolean({ description: USER_ASKED })),
      tick: Type.Optional(Type.Array(Type.String(), { description: "Checklist items to tick: each one's text, or its number in the list." })),
      untick: Type.Optional(Type.Array(Type.String())),
    }),
  },
  {
    name: "complete_task_tool",
    description: "Mark a task done (or cancelled), with a short outcome the user will see in its activity.",
    parameters: Type.Object({
      id: TASK_ID(),
      outcome: Type.Optional(Type.String({ description: "One or two sentences: what was done or found." })),
      cancelled: Type.Optional(Type.Boolean({ description: "It won't be done: cancel it instead." })),
    }),
  },
];

export interface TaskToolContext {
  /** The custom agent acting, if one is (else Rye). */
  agentId?: string;
  sessionId?: string;
}

interface Args {
  [key: string]: unknown;
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/**
 * The task `args.id` names: "T-12" as results show it, any way `parseTaskRef` reads it ("t12",
 * "#T-12"), or the bare number (12, "12"). Always the task's number, never its database id: the
 * number is the only one the model is ever shown.
 */
function taskOf(tasks: TasksService, args: Args): Task {
  const raw = args.id;
  const number = typeof raw === "number" ? raw : typeof raw === "string" ? (parseTaskRef(raw) ?? (/^\s*\d{1,7}\s*$/.test(raw) ? Number(raw) : null)) : null;
  if (number === null || !Number.isSafeInteger(number) || number <= 0) throw new TaskError("Give the task's number as list_tasks_tool shows it: 'T-12'.");
  return tasks.getByNumber(number);
}

/** A time an agent wrote: local ISO ("2026-12-11", "2026-12-11 15:00"), or words quick add reads. */
export function readWhen(tasks: TasksService, value: string, field: "due" | "remind"): { at: number; allDay: boolean } {
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::\d{2})?)?$/.exec(value.trim());
  if (iso) {
    const [year, month, day] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
    const real = new Date(Date.UTC(year, month - 1, day));
    if (real.getUTCMonth() !== month - 1 || real.getUTCDate() !== day) throw new TaskError(`"${value}" isn't a real date.`);
    const hasTime = iso[4] !== undefined;
    // A reminder for a day with no time goes out in the morning, as quick add's does.
    const hour = hasTime ? Number(iso[4]) : field === "remind" ? 9 : 0;
    return { at: zonedEpoch({ year, month, day, hour, minute: hasTime ? Number(iso[5]) : 0 }, tasks.timeZone), allDay: !hasTime && field === "due" };
  }
  const read = tasks.parseWhen(value, field);
  if (!read) throw new TaskError(`Couldn't read "${value}" as a time. Use '2026-12-11', '2026-12-11 15:00', or words like 'friday 3pm'.`);
  return read;
}

const CLEAR = /^(none|clear|null|never|no|-)?$/i;

/**
 * Who `value` names, and whether the acting agent may assign to them by itself. "me" is the user;
 * "self" is whoever is calling.
 */
function readAssignee(tasks: TasksService, value: string, actor: string): { assignee: string | null; needsUser: boolean } {
  const raw = value.trim().replace(/^@/, "");
  const lower = raw.toLowerCase();
  if (CLEAR.test(lower) || lower === "nobody" || lower === "unassigned") return { assignee: null, needsUser: false };
  if (lower === "me" || lower === "user" || lower === "the user") return { assignee: ASSIGNEE_ME, needsUser: false };
  if (lower === "self" || lower === "myself" || lower === "i") return { assignee: actor, needsUser: false };
  const agents = tasks.agents();
  const found = lower === ASSIGNEE_RYE ? ASSIGNEE_RYE : (agents.find((a) => a.id === raw) ?? agents.find((a) => a.slug.toLowerCase() === lower) ?? agents.find((a) => a.name.toLowerCase() === lower))?.id;
  if (!found) {
    const known = agents.map((a) => `@${a.slug}`).join(", ");
    throw new TaskError(`No agent matches "${value}". An assignee is 'me', 'self', 'none'${known ? `, or one of: ${known}` : ""}.`);
  }
  return { assignee: found, needsUser: found !== actor };
}

function assignment(tasks: TasksService, args: Args, actor: string): { assignee: string | null } | Record<string, never> {
  const value = typeof args.assignee === "string" ? args.assignee : undefined;
  if (value === undefined) return {};
  const { assignee, needsUser } = readAssignee(tasks, value, actor);
  if (needsUser && args.user_asked !== true) {
    throw new TaskError(
      `Giving a task to another agent (${tasks.assigneeName(assignee)}) needs the user to have asked for it in this chat. If they did, call again with user_asked: true. Otherwise leave it unassigned, or give it to the user ('me') or yourself ('self').`,
    );
  }
  return { assignee };
}

function whenText(tasks: TasksService, at: number, allDay: boolean): string {
  return tasks.describeWhen(at, allDay);
}

/**
 * One line for a task: `T-12 Call the bank [open] · priority high · remind Wed, Dec 9, 3:00 PM · #money · for you · 2 comments`.
 * Priority and the comment count only when there are any; never a comment's words (read_task_tool has those).
 */
export function taskLine(tasks: TasksService, task: Task): string {
  const parts = [`${formatTaskRef(task)} ${task.title} [${task.status}]`];
  if (task.priority !== "none") parts.push(`priority ${task.priority}`);
  if (task.dueAt !== null) parts.push(`due ${whenText(tasks, task.dueAt, task.dueAllDay)}`);
  if (task.remindAt !== null) parts.push(`${task.remindedAt !== null ? "reminded" : "remind"} ${whenText(tasks, task.remindAt, false)}`);
  const checklist = checklistItems(task.notes);
  if (checklist.length > 0) parts.push(`checklist ${checklist.filter((i) => i.checked).length}/${checklist.length}`);
  if (task.labels.length > 0) parts.push(task.labels.map((l) => `#${l}`).join(" "));
  if (task.assignee !== null) parts.push(`for ${tasks.assigneeName(task.assignee)}`);
  if (task.comments > 0) parts.push(`${task.comments} ${task.comments === 1 ? "comment" : "comments"}`);
  return parts.join(" · ");
}

/**
 * A task the user pointed a message at (the composer's "T-12" chip; agent/references.ts puts it in
 * the turn's context): its name, its line as the tools write it, and its notes. Null when tasks
 * aren't available here or the task is gone.
 */
/** The id of the task with this number ("T-12" → its id), or null when there is none. */
export function taskIdForNumber(number: number): number | null {
  return service?.tasks.find({ number })?.id ?? null;
}

export function referencedTask(id: number): { ref: string; line: string; notes: string } | null {
  const task = service?.tasks.find({ id });
  if (!service || !task) return null;
  return { ref: formatTaskRef(task), line: taskLine(service.tasks, task), notes: task.notes.trim() };
}

const actorName = (tasks: TasksService, actor: string): string => (actor === "user" ? "the user" : actor === ASSIGNEE_RYE ? "Rye" : tasks.assigneeName(actor));

function listTasks(tasks: TasksService, args: Args, actor: string): string {
  const status = text(args.status) ?? "open";
  const who = text(args.assignee);
  const assignee = who === undefined ? undefined : who === "agents" ? "agents" : readAssignee(tasks, who, actor).assignee ?? "none";
  let found = tasks.list({
    status: status === "all" ? "all" : status === "done" ? "done" : "open",
    label: text(args.label),
    q: text(args.query),
    assignee,
  }).tasks;
  if (status === "doing" || status === "waiting") found = found.filter((t) => t.status === status);
  const groups = groupTasks(found, tasks.clock, tasks.timeZone);
  const due = text(args.due);
  const wanted = due === "overdue" ? ["overdue"] : due === "today" ? ["overdue", "today"] : due === "week" ? ["overdue", "today", "tomorrow", "week"] : null;
  const ordered = groups.filter((g) => !wanted || wanted.includes(g.id)).flatMap((g) => g.tasks.map((task) => ({ task, group: g.id })));
  if (ordered.length === 0) return "No tasks match.";
  const limit = Math.max(1, Math.min(100, Math.round(Number(args.limit) || 30)));
  const lines = ordered.slice(0, limit).map(({ task, group }) => `${taskLine(tasks, task)}${group === "overdue" ? " · OVERDUE" : ""}`);
  const more = ordered.length - lines.length;
  return `${ordered.length} ${ordered.length === 1 ? "task" : "tasks"}:\n${lines.join("\n")}${more > 0 ? `\n… and ${more} more (raise limit, or narrow with status, label, due or query).` : ""}`;
}

function describeLink(link: TaskLink): string {
  return `- ${link.type}: ${link.title ? `${link.title} (${link.ref})` : link.ref}`;
}

/** A fence longer than any run of backticks in `text`, so the text can't close it. */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

const fenced = (text: string, lang = "markdown") => {
  const fence = fenceFor(text);
  return `${fence}${lang}\n${text}\n${fence}`;
};

const thousands = (n: number) => n.toLocaleString("en-US");

/**
 * The part of the notes from `offset`, at most `NOTES_CHARS` (in PII mode never cut through a value,
 * `piiCut`), ending at a line end when one is near; and where the next part starts.
 */
function notesPart(notes: string, offset: number): { text: string; end: number } {
  const rest = notes.slice(offset);
  let text = piiCut(rest, NOTES_CHARS, "");
  if (text.length < rest.length) {
    const lineEnd = text.lastIndexOf("\n");
    if (lineEnd > text.length * 0.6) text = text.slice(0, lineEnd + 1);
  }
  return { text, end: offset + text.length };
}

/** The notes block of a read: the part asked for, and how to read on when there is more. */
function notesBlock(task: Task, offset: number): string[] {
  const notes = task.notes.trim();
  if (!notes) return ["Notes: (none)"];
  if (offset >= notes.length) return [`Notes: nothing from character ${thousands(offset)} on (they are ${thousands(notes.length)} characters).`];
  const { text, end } = notesPart(notes, offset);
  const whole = offset === 0 && end >= notes.length;
  const head = whole ? "Notes:" : `Notes, characters ${thousands(offset + 1)}–${thousands(end)} of ${thousands(notes.length)}:`;
  const out = [head, fenced(text.replace(/\n+$/, ""))];
  if (end < notes.length) out.push(`More: read_task_tool(id="${formatTaskRef(task)}", notes_offset=${end}).`);
  return out;
}

/** "c41", "41" or 41: a comment as reads name it. */
function commentRef(value: unknown): number | null {
  const digits = typeof value === "number" ? String(value) : typeof value === "string" ? /^\s*c?(\d{1,9})\s*$/i.exec(value)?.[1] : undefined;
  const n = digits === undefined ? NaN : Number(digits);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** A comment as reads show it: its name, who and when, then its words indented (cut at `max`, saying how to read the rest). */
function commentBlock(tasks: TasksService, task: Task, comment: TaskComment, max: number): string {
  const head = `- c${comment.id} · ${actorName(tasks, comment.author)} · ${whenText(tasks, comment.at, false)}${comment.editedAt !== null ? " (edited)" : ""}`;
  let body = piiCut(comment.body, max, "");
  if (body.length < comment.body.length) {
    body = `${body}…\n(${thousands(comment.body.length - body.length)} more characters: read_task_tool(id="${formatTaskRef(task)}", comment="c${comment.id}"))`;
  }
  return `${head}\n${body.replace(/^/gm, "  ")}`;
}

/** A page of comments: `before` a comment, or the latest. */
function commentsBlock(tasks: TasksService, task: Task, before?: number): string[] {
  const page = tasks.comments(task.id, { before, limit: LATEST_COMMENTS });
  if (page.comments.length === 0) return before === undefined ? [] : ["No earlier comments."];
  const which = before !== undefined
    ? `Comments before c${before}, oldest first`
    : page.earlier > 0 ? `Comments, the latest ${page.comments.length} of ${task.comments}, oldest first` : "Comments, oldest first";
  const out = [`${which}:`, ...page.comments.map((c) => commentBlock(tasks, task, c, COMMENT_CHARS))];
  if (page.earlier > 0) out.push(`${page.earlier} earlier: read_task_tool(id="${formatTaskRef(task)}", comments_before="c${page.comments[0].id}").`);
  return out;
}

function activityBlock(tasks: TasksService, task: Task): string[] {
  const all = tasks.activity(task.id);
  const out = [all.length > ACTIVITY_ENTRIES ? `Recent activity, the last ${ACTIVITY_ENTRIES} of ${all.length}:` : "Activity:"];
  for (const entry of all.slice(-ACTIVITY_ENTRIES)) {
    const fields = entry.action === "updated" ? ` ${Object.keys(entry.changes).filter((f) => f !== "outcome").join(", ")}` : "";
    const outcome = (entry.changes as { outcome?: { to?: unknown } }).outcome?.to;
    out.push(`- ${whenText(tasks, entry.at, false)}: ${actorName(tasks, entry.actor)} ${entry.action}${fields}${typeof outcome === "string" ? `: ${outcome}` : ""}`);
  }
  return out;
}

/**
 * read_task_tool. Small by default: the task's line, who made it, the first `NOTES_CHARS` of the notes, its
 * links and its latest `LATEST_COMMENTS` comments (each cut to `COMMENT_CHARS`), each part saying how to read
 * more. A call for more (`notes_offset`, `comments_before`, `comment`) returns the line and that part alone,
 * so paging never repeats what was read. The change log only with `activity`.
 */
function readTask(tasks: TasksService, args: Args): string {
  const task = taskOf(tasks, args);
  const line = taskLine(tasks, task);
  if (args.comment !== undefined) {
    const id = commentRef(args.comment);
    const comment = id === null ? null : tasks.comments(task.id, { before: id + 1, limit: 1 }).comments.find((c) => c.id === id);
    if (!comment) return `Not done: ${formatTaskRef(task)} has no comment ${typeof args.comment === "string" ? `"${args.comment}"` : String(args.comment)}.`;
    return [line, "", commentBlock(tasks, task, comment, ONE_COMMENT_CHARS)].join("\n");
  }
  if (args.comments_before !== undefined) {
    const before = commentRef(args.comments_before);
    if (before === null) return "Not done: comments_before names a comment as reads show it: 'c41'.";
    return [line, "", ...commentsBlock(tasks, task, before)].join("\n");
  }
  if (args.notes_offset !== undefined) {
    const offset = Math.max(0, Math.floor(Number(args.notes_offset) || 0));
    return [line, "", ...notesBlock(task, offset)].join("\n");
  }
  const out = [line, `Created by ${actorName(tasks, task.createdBy)}.`, "", ...notesBlock(task, 0)];
  if (task.links.length > 0) out.push("", "Links:", ...task.links.map(describeLink));
  const comments = commentsBlock(tasks, task);
  if (comments.length > 0) out.push("", ...comments);
  if (args.activity === true) out.push("", ...activityBlock(tasks, task));
  return out.join("\n");
}

/** `{priority}` when `args.priority` names one ("High" and "none" too); nothing when it is left out. */
function priorityOf(args: Args): { priority: TaskPriority } | Record<string, never> {
  if (args.priority === undefined || args.priority === null) return {};
  const value = String(args.priority).trim().toLowerCase().replace(/^!/, "");
  const priority = value === "" || value === "clear" ? "none" : value === "med" ? "medium" : value;
  if (!(TASK_PRIORITIES as readonly string[]).includes(priority)) throw new TaskError("priority is 'none', 'low', 'medium', 'high' or 'urgent'.");
  return { priority: priority as TaskPriority };
}

function createTask(tasks: TasksService, args: Args, actor: string, ctx: TaskToolContext): string {
  const title = text(args.title);
  if (!title) throw new TaskError("A task needs a title.");
  const due = text(args.due);
  const remind = text(args.remind);
  const dueAt = due && !CLEAR.test(due) ? readWhen(tasks, due, "due") : null;
  const remindAt = remind && !CLEAR.test(remind) ? readWhen(tasks, remind, "remind") : null;
  const chat = ctx.sessionId ? service?.chatForSession?.(ctx.sessionId) : undefined;
  const task = tasks.create(
    {
      title,
      ...(typeof args.notes === "string" ? { notes: args.notes } : {}),
      ...(dueAt ? { dueAt: dueAt.at, dueAllDay: dueAt.allDay } : {}),
      ...(remindAt ? { remindAt: remindAt.at } : {}),
      ...priorityOf(args),
      ...(Array.isArray(args.labels) ? { labels: args.labels.map(String) } : {}),
      ...assignment(tasks, args, actor),
      // Made in a chat: the task points back at it.
      ...(chat ? { links: [{ type: "chat", ref: chat.id, ...(chat.title ? { title: chat.title } : {}) }] } : {}),
    },
    actor,
    // Given to an agent at the user's word: it starts, in the background (tasks/runs.ts).
    { start: args.user_asked === true },
  );
  return `Added to the user's tasks: ${taskLine(tasks, task)}${startedNote(tasks, null, task)}`;
}

/** What to say when the change started a background run, so the reply can tell the user. */
function startedNote(tasks: TasksService, before: Task | null, after: Task): string {
  if (!after.run || after.run.id === before?.run?.id || !isLiveRun(after.run)) return "";
  return `\n${tasks.assigneeName(after.assignee)} has started on it in the background; its chat is linked on the task. Tell the user it is running.`;
}

/** The notes with the named checklist items ticked or unticked; throws for one that isn't there. */
function tickItems(notes: string, names: unknown, checked: boolean): string {
  if (!Array.isArray(names)) return notes;
  let out = notes;
  for (const name of names.map(String)) {
    const items = checklistItems(out);
    const wanted = name.trim().toLowerCase();
    const byNumber = /^\d+$/.test(wanted) ? items[Number(wanted) - 1] : undefined;
    const item = byNumber ?? items.find((i) => i.text.toLowerCase() === wanted) ?? items.find((i) => i.text.toLowerCase().includes(wanted));
    if (!item) throw new TaskError(`There is no checklist item "${name}". The items are: ${items.map((i, n) => `${n + 1}. ${i.text}`).join("; ") || "(none)"}.`);
    if (item.checked !== checked) out = toggleChecklistItem(out, item.line);
  }
  return out;
}

function updateTask(tasks: TasksService, args: Args, actor: string): string {
  const before = taskOf(tasks, args);
  const id = before.id;
  const patch: Record<string, unknown> = {};
  if (typeof args.title === "string") patch.title = args.title;
  let notes = typeof args.notes === "string" ? args.notes : before.notes;
  notes = tickItems(tickItems(notes, args.tick, true), args.untick, false);
  if (notes !== before.notes) patch.notes = notes;
  const status = text(args.status);
  if (status !== undefined) {
    if (status !== "open" && status !== "doing" && status !== "waiting") throw new TaskError("status is 'open', 'doing' or 'waiting'. Use complete_task_tool to finish or cancel a task.");
    patch.status = status;
  }
  if (typeof args.due === "string") {
    const due = CLEAR.test(args.due.trim()) ? null : readWhen(tasks, args.due, "due");
    patch.dueAt = due ? due.at : null;
    patch.dueAllDay = due ? due.allDay : false;
  }
  if (typeof args.remind === "string") patch.remindAt = CLEAR.test(args.remind.trim()) ? null : readWhen(tasks, args.remind, "remind").at;
  if (Array.isArray(args.labels)) patch.labels = args.labels.map(String);
  Object.assign(patch, priorityOf(args), assignment(tasks, args, actor));
  const comment = typeof args.comment === "string" && args.comment.trim() ? args.comment : undefined;
  if (Object.keys(patch).length === 0 && comment === undefined) return `Nothing to change. ${taskLine(tasks, before)}`;
  const after = Object.keys(patch).length > 0 ? tasks.update(id, patch, actor, {}, { start: args.user_asked === true }) : before;
  // After the fields, so a refused change adds no comment that speaks of it.
  const added = comment === undefined ? null : tasks.addComment(id, comment, actor);
  const now = added ? tasks.get(id) : after;
  const commented = added ? `Commented (c${added.id}) on ${formatTaskRef(now)}; the user sees it under your name.` : "";
  if (JSON.stringify({ ...after, updatedAt: 0 }) === JSON.stringify({ ...before, updatedAt: 0 })) {
    return added ? `${commented}\n${taskLine(tasks, now)}` : `Nothing changed: it already was that way. ${taskLine(tasks, after)}`;
  }
  const theirs = before.createdBy === "user" && before.assignee !== actor;
  return `Updated: ${taskLine(tasks, now)}${added ? `\n${commented}` : ""}${theirs ? "\nThis was the user's own task: the change is in its activity under your name, where they can undo it. Mention it in your reply." : ""}${startedNote(tasks, before, after)}`;
}

function completeTask(tasks: TasksService, args: Args, actor: string): string {
  const before = taskOf(tasks, args);
  const id = before.id;
  const outcome = text(args.outcome)?.slice(0, 600);
  const status = args.cancelled === true ? "cancelled" : "done";
  if (isClosed(before) && before.status === status) return `It was already ${status}. ${taskLine(tasks, before)}`;
  const after = tasks.update(id, { status }, actor, outcome ? { outcome } : {});
  return `${status === "done" ? "Done" : "Cancelled"}: ${taskLine(tasks, after)}${outcome ? `\nOutcome recorded: ${outcome}` : ""}`;
}

/** Runs one of the task tools as the agent in `ctx` (Rye when none). Errors come back as text for the model. */
export function runTaskTool(name: string, args: Args, ctx: TaskToolContext = {}): string {
  if (!service) return "Tasks aren't available here.";
  const tasks = service.tasks;
  const actor = ctx.agentId ?? ASSIGNEE_RYE;
  try {
    switch (name) {
      case "list_tasks_tool":
        return listTasks(tasks, args, actor);
      case "read_task_tool":
        return readTask(tasks, args);
      case "create_task_tool":
        return createTask(tasks, args, actor, ctx);
      case "update_task_tool":
        return updateTask(tasks, args, actor);
      case "complete_task_tool":
        return completeTask(tasks, args, actor);
      default:
        return `Unknown task tool: ${name}`;
    }
  } catch (err) {
    if (err instanceof TaskError) return `Not done: ${err.message}`;
    throw err;
  }
}
