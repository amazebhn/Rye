/**
 * Tasks for the rest of Rye (docs/design/tasks.md): the store, the quick-add reader and the
 * reminder scheduler behind one object. The `/tasks/` routes use it now; the agent's task tools
 * (phase 2) will call the same methods with their own `actor`, so a task an agent makes or changes
 * is validated, logged and announced exactly like one the user typed.
 *
 * **Off until used.** Looking creates nothing: while `tasks.db` doesn't exist, lists answer empty,
 * the database isn't opened and no scheduler runs. The first task created makes the file; from then
 * on (and at every later start) the scheduler watches the reminders.
 *
 * **Every change is announced** to whoever is listening (`subscribe`: the `/tasks/events` stream)
 * as `{type: "changed", ids}`, and logged in `task_activity` with who made it.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ASSIGNEE_ME, ASSIGNEE_RYE, TASK_PRIORITIES, TASK_STATUSES, dayKey, formatTaskRef, type Task, type TaskActivity, type TaskComment, type TaskCommentPage, type TaskEvent, type TaskLink, type TaskListResponse, type TaskParse, type TaskRun, type TaskRunNotice, type TaskWhen } from "@rye/shared";
import type { BackgroundRuns } from "../chat/background.js";
import { readUserProfile, userTimeZone } from "../profile/store.js";
import { systemNotifier, type NativeNotifier } from "./notify.js";
import { parseTaskLine, parseWhen } from "./parse.js";
import { TaskRunError, TaskRuns } from "./runs.js";
import { ReminderScheduler, type SchedulerOptions } from "./scheduler.js";
import { TaskStore, type TaskCommentMatch, type TaskFields, type TaskListFilter } from "./store.js";

export class TaskError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400, readonly code = "invalid") {
    super(message);
  }
}

export const TITLE_MAX = 300;
export const NOTES_MAX = 50_000;
export const LABEL_MAX = 40;
export const LABELS_MAX = 20;
export const LINKS_MAX = 50;
export const COMMENT_MAX = 20_000;
/** The List keeps done tasks this long. */
export const DONE_KEEP_MS = 30 * 24 * 3_600_000;

const oneLine = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();

/** A label as stored: lower case, no "#", no spaces. */
export function cleanLabel(value: string): string {
  return value.trim().replace(/^#+/, "").toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
}

const Time = z.number().int().min(0).max(8_640_000_000_000_000).nullable();

const LinkSchema = z.object({
  type: z.enum(["url", "chat", "note", "result", "jira"]),
  ref: z.string().trim().min(1).max(2_000),
  title: z.string().transform(oneLine).pipe(z.string().max(200)).optional(),
  // A chat link that is a run of the task (tasks/runs.ts sets it).
  run: z.number().int().positive().optional(),
});

const FieldsSchema = z.object({
  title: z.string().transform(oneLine).pipe(z.string().min(1, "A task needs a title.").max(TITLE_MAX, `Keep the title to ${TITLE_MAX} characters or fewer.`)),
  notes: z.string().max(NOTES_MAX, "The notes are too long."),
  status: z.enum(TASK_STATUSES),
  priority: z.enum(TASK_PRIORITIES, { errorMap: () => ({ message: 'priority is "none", "low", "medium", "high" or "urgent".' }) }),
  assignee: z.string().trim().min(1).max(100).nullable(),
  dueAt: Time,
  dueAllDay: z.boolean(),
  remindAt: Time,
  labels: z
    .array(z.string())
    .transform((labels) => [...new Set(labels.map(cleanLabel).filter(Boolean))])
    .pipe(z.array(z.string().max(LABEL_MAX, `Keep a label to ${LABEL_MAX} characters or fewer.`)).max(LABELS_MAX, `A task can carry ${LABELS_MAX} labels at most.`)),
  links: z.array(LinkSchema).max(LINKS_MAX),
  position: z.number().finite(),
});

/** What `update` takes: any of the fields. Unknown keys are refused, so a typo isn't silently dropped. */
export const TaskPatchSchema = FieldsSchema.partial().strict();
export type TaskPatch = z.infer<typeof TaskPatchSchema>;

/** What `create` takes: fields, a quick-add `line` to read, or both (a given field wins over the line's reading). */
export const TaskCreateSchema = FieldsSchema.partial().extend({ line: z.string().max(TITLE_MAX * 2).optional() }).strict();
export type TaskCreate = z.infer<typeof TaskCreateSchema>;

function validated<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new TaskError(issue?.code === "unrecognized_keys" ? `Unknown field: ${issue.keys.join(", ")}.` : `${where}${issue?.message ?? "Invalid task."}`);
  }
  return parsed.data;
}

export interface TasksServiceOptions {
  /** `tasks.db`. */
  dbPath: string;
  now?: () => number;
  /** The zone the user's times are in (the profile's). Read on every call, so a change applies at once. */
  timeZone?: () => string;
  /** Start the reminder timers once there is a database. Only the server does. */
  schedule?: boolean;
  /** The server's own notification for when no tab is open; null (the default) sends none. */
  notifier?: NativeNotifier | null;
  /** Passed to the scheduler (tests: `timers: null`, shorter graces). */
  scheduler?: Omit<SchedulerOptions, "now" | "notifier">;
  /**
   * The custom agents a task can be given to (their id, `@tag` and name), read on every call. With
   * it, an assignee must be "me", "rye" or one of these; without it (tests) any id is taken.
   */
  agents?: () => TaskAgent[];
  /** The user's clock (Settings → Profile), for times written out in words. */
  timeFormat?: () => "auto" | "12h" | "24h";
  /**
   * What runs a task given to an agent (docs/design/tasks.md §4; tasks/runs.ts). Without it
   * (tests of the store and reminders) an agent assignee only says whose the task is.
   */
  background?: BackgroundRuns;
  /** The model a custom agent runs on, when it has its own. */
  agentModel?: (agentId: string) => string | undefined;
  /** What a task's link points at, read in for the agent that runs it. */
  readLink?: (link: TaskLink) => string | null;
  /** Other chats the server is working in (a CLI turn saved into the list), named with background runs' in `chats` events. */
  alsoRunning?: () => string[];
}

/** Who is behind a change, and whether it may start a run. */
export interface ChangeOptions {
  /**
   * Whether giving the task to an agent starts it. The user's own changes do (the default for
   * `actor: "user"`); an agent's don't unless the user asked for it in that chat (tools/tasks.ts).
   */
  start?: boolean;
}

/** A custom agent as tasks know it. */
export interface TaskAgent {
  id: string;
  slug: string;
  name: string;
}

export class TasksService {
  private db: TaskStore | null = null;
  private readonly now: () => number;
  private readonly zone: () => string;
  private readonly listeners = new Set<(event: TaskEvent) => void>();
  readonly scheduler: ReminderScheduler;
  /** The runs of tasks given to agents; null when nothing can run them (no `background`). */
  readonly runs: TaskRuns | null;

  constructor(private readonly options: TasksServiceOptions) {
    this.now = options.now ?? Date.now;
    this.zone = options.timeZone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    this.scheduler = new ReminderScheduler(
      { store: () => this.store(), listeners: () => this.listeners.size, emit: (event) => this.emit(event) },
      { ...options.scheduler, now: this.now, notifier: options.notifier ?? null },
    );
    this.runs = options.background
      ? new TaskRuns(
          {
            store: () => this.store(),
            applyFromRun: (id, patch, actor) => this.applyFromRun(id, patch, actor),
            tasksChanged: (ids) => this.emit({ type: "changed", ids }),
            chatsChanged: (chatId, running) => this.chatChanged(chatId, running),
            notice: (notice) => this.notice(notice),
            // For a notice the user reads, the agent's name alone (the @tag is for telling a model who is who).
            assigneeName: (assignee) => this.agents().find((a) => a.id === assignee)?.name ?? this.assigneeName(assignee),
            now: this.now,
          },
          { background: options.background, agentModel: options.agentModel, readLink: options.readLink },
        )
      : null;
  }

  /** A change a run makes to its own task: validated, logged and announced, but never a reason to start or stop a run. */
  private applyFromRun(id: number, patch: Record<string, unknown>, actor: string): Task | null {
    const store = this.store();
    if (!store?.get(id)) return null;
    const result = store.update(id, validated(TaskPatchSchema, patch) as Partial<TaskFields>, actor, this.now());
    if (result?.changed) this.changed([id]);
    return result?.task ?? null;
  }

  /**
   * Tells the user a run needs them or has finished: the open tabs when there are any (they decide
   * about a desktop notification), else the operating system, as a reminder would be.
   */
  private notice(notice: TaskRunNotice): void {
    if (this.listeners.size > 0) {
      this.emit({ type: "run_notice", notice });
      return;
    }
    const title = notice.kind === "waiting" ? `${notice.by} needs you` : notice.kind === "failed" ? `${notice.by} couldn't finish` : `${notice.by} finished`;
    try {
      void Promise.resolve(this.options.notifier?.({ title, body: `${notice.title}: ${notice.body}` })).catch(() => {});
    } catch {
      // The tab that opens next shows the task as it stands.
    }
  }

  /** The store if a task was ever made, else null. Never creates the file. */
  private store(): TaskStore | null {
    if (this.db) return this.db;
    if (!existsSync(this.options.dbPath)) return null;
    return this.open();
  }

  private open(): TaskStore {
    this.db ??= new TaskStore(this.options.dbPath);
    if (this.options.schedule) this.scheduler.start();
    return this.db;
  }

  /** At server start: picks up an existing database (and its overdue reminders). Creates nothing. */
  start(): void {
    this.store();
    // Runs a restart cut off are closed as interrupted; nothing starts again by itself.
    const cut = this.runs?.recover() ?? 0;
    if (cut > 0) console.log(`[${new Date().toISOString()}] [tasks] ${cut} run(s) were cut off by a restart and are marked interrupted`);
  }

  close(): void {
    this.scheduler.stop();
    this.db?.close();
    this.db = null;
    this.listeners.clear();
  }

  /** Whether `tasks.db` exists yet. */
  get used(): boolean {
    return this.db !== null || existsSync(this.options.dbPath);
  }

  // ── Events ────────────────────────────────────────────────────────────────

  /** Listens for changes and reminders. A new listener is handed any reminder that was waiting for one. */
  subscribe(listener: (event: TaskEvent) => void): () => void {
    this.listeners.add(listener);
    // After the caller has finished setting up, so the reminders reach this listener.
    queueMicrotask(() => {
      if (this.listeners.has(listener)) this.scheduler.check();
    });
    return () => {
      this.listeners.delete(listener);
    };
  }

  get listening(): number {
    return this.listeners.size;
  }

  /**
   * A chat the server wrote by itself (a task's run, a CLI turn): tabs re-read their chat list, and `running` (with
   * `alsoRunning`) says which chats the server is working in, so they show busy in every tab.
   */
  chatChanged(chatId: string, running: string[] = []): void {
    this.emit({ type: "chats", chatId, running: [...new Set([...running, ...(this.options.alsoRunning?.() ?? [])])] });
  }

  /**
   * Something outside tasks changed on the server by itself (an MCP server connected, failed or signed in): tabs
   * re-read it. This stream is the one each browser holds open anyway, so nothing else needs a stream of its own.
   */
  serverChanged(topic: "mcp"): void {
    this.emit({ type: topic });
  }

  private emit(event: TaskEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // One listener's failure is not the others' problem.
      }
    }
  }

  /** After any change: tell the listeners, and let the scheduler see a reminder that moved. */
  private changed(ids: number[]): void {
    this.emit({ type: "changed", ids });
    this.scheduler.check();
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  /**
   * Open tasks and the last 30 days' done ones (the List), or what `filter` asks for. With `q` and `comments`, tasks
   * found through their comments are in `tasks` too, and `commentMatches` says which comment found each.
   */
  list(filter: TaskListFilter = {}): TaskListResponse & { commentMatches?: TaskCommentMatch[] } {
    const store = this.store();
    const timeZone = this.zone();
    const searchesComments = Boolean(filter.comments && filter.q?.trim());
    if (!store) return { tasks: [], labels: [], timeZone, ...(searchesComments ? { commentMatches: [] } : {}) };
    const { tasks, commentMatches } = store.search({ doneSince: this.now() - DONE_KEEP_MS, ...filter });
    return { tasks, labels: store.labels(), timeZone, ...(searchesComments ? { commentMatches } : {}) };
  }

  get(id: number): Task {
    const task = this.store()?.get(id);
    if (!task) throw new TaskError("There is no such task.", 404, "not_found");
    return task;
  }

  /** The task a number names ("T-12", as people and agents write it). */
  getByNumber(number: number): Task {
    const task = this.store()?.byNumber(number);
    if (!task) throw new TaskError(`There is no task ${formatTaskRef(number)}.`, 404, "not_found");
    return task;
  }

  /** The same, or null: for a reference that may have been deleted since it was written. */
  find(ref: { id: number } | { number: number }): Task | null {
    const store = this.store();
    if (!store) return null;
    return "id" in ref ? store.get(ref.id) : store.byNumber(ref.number);
  }

  activity(id: number): TaskActivity[] {
    this.get(id);
    return this.store()!.activity(id);
  }

  // ── Comments ──────────────────────────────────────────────────────────────

  /** A page of a task's comments, oldest first (the latest `limit`, or those before the comment `before`). */
  comments(id: number, options: { before?: number; limit?: number } = {}): TaskCommentPage {
    this.get(id);
    return this.store()!.comments(id, options);
  }

  /**
   * Adds a comment as `actor` ("user", "rye" or an agent's id): how an agent reports on a task without
   * rewriting the user's notes. Announced like any change, so open tabs read the thread again.
   */
  addComment(id: number, body: unknown, actor = "user"): TaskComment {
    this.get(id);
    const comment = this.store()!.addComment(id, actor, this.commentBody(body), this.now());
    this.changed([id]);
    return comment;
  }

  /** Changes a comment's text. Only its author can. */
  editComment(id: number, commentId: number, body: unknown, actor = "user"): TaskComment {
    const text = this.commentBody(body);
    this.ownComment(id, commentId, actor, "edit");
    const comment = this.store()!.editComment(id, commentId, text, this.now());
    if (!comment) throw new TaskError("There is no such comment.", 404, "not_found");
    this.changed([id]);
    return comment;
  }

  /**
   * Deletes a comment (kept out of sight until the task is purged). An agent can delete only its own; the user
   * can delete any, since it is their list.
   */
  removeComment(id: number, commentId: number, actor = "user"): void {
    if (actor !== "user") this.ownComment(id, commentId, actor, "delete");
    else this.get(id);
    if (!this.store()!.removeComment(id, commentId, this.now())) throw new TaskError("There is no such comment.", 404, "not_found");
    this.changed([id]);
  }

  private ownComment(id: number, commentId: number, actor: string, what: "edit" | "delete"): TaskComment {
    this.get(id);
    const comment = this.store()!.comment(id, commentId);
    if (!comment) throw new TaskError("There is no such comment.", 404, "not_found");
    if (comment.author !== actor) throw new TaskError(`Only whoever wrote a comment can ${what} it.`, 409, "not_yours");
    return comment;
  }

  private commentBody(body: unknown): string {
    if (typeof body !== "string") throw new TaskError("A comment is text.");
    // Trailing spaces and blank lines go; the text itself is kept as written.
    const text = body.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\s+$/, "").replace(/^\s*\n/, "");
    if (!text.trim()) throw new TaskError("A comment needs some text.");
    if (text.length > COMMENT_MAX) throw new TaskError(`Keep a comment to ${COMMENT_MAX.toLocaleString("en-US")} characters or fewer.`);
    return text;
  }

  /** How a quick-add line reads right now, in the user's zone. Stores nothing. */
  parse(line: string): TaskParse {
    return parseTaskLine(line, {
      now: this.now(),
      timeZone: this.zone(),
      assignees: this.agents().map((agent) => ({ tag: agent.slug, id: agent.id })),
    });
  }

  /** The custom agents a task can be given to. */
  agents(): TaskAgent[] {
    return this.options.agents?.() ?? [];
  }

  /** Who an assignee is, in words: "you", "Rye", "Marvin (@marvin)". */
  assigneeName(assignee: string | null): string {
    if (assignee === null) return "nobody";
    if (assignee === ASSIGNEE_ME) return "you";
    if (assignee === ASSIGNEE_RYE) return "Rye";
    const agent = this.agents().find((a) => a.id === assignee);
    return agent ? `${agent.name} (@${agent.slug})` : assignee;
  }

  /** Refuses an assignee that is nobody: not "me", not "rye", not an agent that exists. */
  private checkAssignee(assignee: string | null | undefined): void {
    if (assignee == null || assignee === ASSIGNEE_ME || assignee === ASSIGNEE_RYE || !this.options.agents) return;
    if (!this.agents().some((a) => a.id === assignee)) throw new TaskError('There is no such agent to give it to. An assignee is "me", "rye" or an agent\'s id.');
  }

  /** The time zone the user's times are in. */
  get timeZone(): string {
    return this.zone();
  }

  /** The current time on the service's clock. */
  get clock(): number {
    return this.now();
  }

  /** A time in words, in the user's zone and clock: "Fri, Dec 11", "Fri, Dec 11, 3:00 PM" (the year when it isn't this one). */
  describeWhen(at: number, allDay: boolean): string {
    const timeZone = this.zone();
    const format = this.options.timeFormat?.() ?? "auto";
    const sameYear = dayKey(at, timeZone).slice(0, 4) === dayKey(this.now(), timeZone).slice(0, 4);
    const date = new Date(at);
    const day = date.toLocaleDateString("en-US", { timeZone, weekday: "short", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
    if (allDay) return day;
    // The two halves are joined here: left to the locale, the joiner ("at", a comma) varies with the runtime.
    return `${day}, ${date.toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit", ...(format === "auto" ? {} : { hour12: format === "12h" }) })}`;
  }

  /** A date or time typed into the due or remind field of an opened task; null when it isn't one. */
  parseWhen(text: string, field: "due" | "remind"): TaskWhen | null {
    return parseWhen(text, field, { now: this.now(), timeZone: this.zone() });
  }

  // ── Writing ───────────────────────────────────────────────────────────────

  /**
   * A new task from fields, from a quick-add line, or both. `actor` is who made it ("user", or an
   * agent's id), kept as `createdBy`.
   */
  create(input: unknown, actor = "user", options: ChangeOptions = {}): Task {
    const { line, ...given } = validated(TaskCreateSchema, input);
    const read = line !== undefined && line.trim() ? this.parse(line) : null;
    const fields = {
      title: given.title ?? read?.title ?? "",
      notes: given.notes ?? "",
      status: given.status ?? "open",
      priority: given.priority ?? read?.priority ?? "none",
      assignee: given.assignee !== undefined ? given.assignee : read?.assignee ?? null,
      dueAt: given.dueAt !== undefined ? given.dueAt : read?.dueAt ?? null,
      dueAllDay: given.dueAllDay ?? (given.dueAt !== undefined ? false : read?.dueAllDay ?? false),
      remindAt: given.remindAt !== undefined ? given.remindAt : read?.remindAt ?? null,
      labels: [...new Set([...(read?.labels ?? []), ...(given.labels ?? [])])],
      links: given.links ?? [],
      ...(given.position !== undefined ? { position: given.position } : {}),
    };
    if (!fields.title) throw new TaskError("A task needs a title.");
    if (fields.dueAt === null) fields.dueAllDay = false;
    this.checkAssignee(fields.assignee);
    const store = this.open();
    const task = store.insert(fields, actor, this.now());
    this.changed([task.id]);
    // Given to an agent by the user: it starts now (tasks/runs.ts).
    this.runs?.taskChanged(null, task, actor, options.start ?? actor === "user");
    return store.get(task.id) ?? task;
  }

  /**
   * Changes fields. `note` is words that go with the change in the activity log without being a
   * field (an agent's outcome when it closes a task).
   */
  update(id: number, input: unknown, actor = "user", note: Record<string, string> = {}, options: ChangeOptions = {}): Task {
    const patch: Partial<TaskFields> = validated(TaskPatchSchema, input);
    const store = this.store();
    const before = store?.get(id);
    if (!store || !before) throw new TaskError("There is no such task.", 404, "not_found");
    // A due time that is cleared, or set without saying it is a whole day, isn't one.
    if (patch.dueAt === null) patch.dueAllDay = false;
    else if (patch.dueAt !== undefined && patch.dueAllDay === undefined) patch.dueAllDay = false;
    if (patch.assignee !== before.assignee) this.checkAssignee(patch.assignee);
    const result = store.update(id, patch, actor, this.now(), note);
    if (!result) throw new TaskError("There is no such task.", 404, "not_found");
    if (!result.changed) return result.task;
    this.changed([id]);
    // A new assignee stops the old one's run and, when the user is behind it, starts the new one's;
    // closing the task stops its run (unless it is the run itself closing it).
    this.runs?.taskChanged(before, result.task, actor, options.start ?? actor === "user");
    return store.get(id) ?? result.task;
  }

  // ── Runs (tasks/runs.ts) ──────────────────────────────────────────────────

  private runner(): TaskRuns {
    if (!this.runs) throw new TaskError("Tasks can't be run here.", 409, "unavailable");
    return this.runs;
  }

  /** Run again: a fresh run of a task that has an agent on it. */
  run(id: number): Task {
    this.get(id);
    try {
      this.runner().runAgain(id);
    } catch (err) {
      if (err instanceof TaskRunError) throw new TaskError(err.message, err.status, err.code);
      throw err;
    }
    return this.get(id);
  }

  /** Stops the task's run, wherever it stands. */
  stop(id: number): Task {
    this.get(id);
    if (!this.runner().stop(id)) throw new TaskError("Nothing is running for this task.", 409, "not_running");
    return this.get(id);
  }

  /** The task's runs, newest first. */
  runsOf(id: number): TaskRun[] {
    this.get(id);
    return this.runs?.runs(id) ?? [];
  }

  /**
   * Takes back one entry of a task's activity (docs/design/tasks.md §3: an agent's change to the
   * user's task "can be undone with one click"): a change puts each field back to what it was, a
   * creation deletes the task, a deletion restores it. The undo is itself logged, as `actor`'s.
   * Only the fields the entry changed are touched, so later edits to other fields stay.
   */
  undo(id: number, entryId: number, actor = "user"): Task | null {
    const store = this.store();
    const entry = store?.activityEntry(id, entryId);
    if (!store || !entry) throw new TaskError("There is no such change to undo.", 404, "not_found");
    if (entry.action === "created") {
      this.remove(id, actor);
      return null;
    }
    if (entry.action === "deleted") return this.restore(id, actor);
    if (entry.action === "restored" || entry.action === "reminded") throw new TaskError("That can't be undone.", 409, "not_undoable");
    const patch: Record<string, unknown> = {};
    for (const [field, change] of Object.entries(entry.changes as Record<string, { from: unknown; to: unknown }>)) {
      if (field in FieldsSchema.shape) patch[field] = change.from;
    }
    if (Object.keys(patch).length === 0) throw new TaskError("That can't be undone.", 409, "not_undoable");
    // A due day goes back with its "whole day" flag, which the log keeps beside it only when it changed.
    if ("dueAt" in patch && !("dueAllDay" in patch)) patch.dueAllDay = store.get(id)?.dueAllDay ?? false;
    // Putting back who a task was for stops a run that change started, and starts none: an undo isn't an assignment.
    return this.update(id, patch, actor, {}, { start: false });
  }

  /** Deletes a task. It can be restored for a week, then it is gone. */
  remove(id: number, actor = "user"): void {
    const store = this.store();
    const task = store?.get(id);
    if (!store || !task || !store.remove(id, actor, this.now())) throw new TaskError("There is no such task.", 404, "not_found");
    // Whatever was running for it stops; the run's chat stays, like any chat.
    this.runs?.taskRemoved(task);
    this.changed([id]);
  }

  restore(id: number, actor = "user"): Task {
    const task = this.store()?.restore(id, actor, this.now());
    if (!task) throw new TaskError("There is no deleted task with that id.", 404, "not_found");
    this.changed([id]);
    return task;
  }
}

/** A reminder's time in the user's clock: "3:00 PM" for today's, "Mon 3:00 PM" for another day's. */
export function describeReminderTime(remindAt: number, now: number, timeZone: string, timeFormat: "auto" | "12h" | "24h" = "auto"): string {
  const sameDay = dayKey(remindAt, timeZone) === dayKey(now, timeZone);
  return new Date(remindAt).toLocaleString("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    ...(timeFormat === "auto" ? {} : { hour12: timeFormat === "12h" }),
    ...(sameDay ? {} : { weekday: "short" }),
  });
}

/**
 * The server's tasks: `tasks.db` in the data dir, times in the profile's zone and clock, the
 * scheduler running once there is a database, and the operating system's notifier for reminders
 * that come due with no tab open (unless `nativeNotifications` is off). Only server.ts calls this,
 * and it calls `start()` only when it is really serving (not when a test imports it).
 */
export function createTasksService(
  dataDir: string,
  options: { nativeNotifications: boolean; agents?: () => TaskAgent[] } & Pick<TasksServiceOptions, "background" | "agentModel" | "readLink" | "alsoRunning">,
): TasksService {
  return new TasksService({
    dbPath: join(dataDir, "tasks.db"),
    agents: options.agents,
    background: options.background,
    agentModel: options.agentModel,
    readLink: options.readLink,
    alsoRunning: options.alsoRunning,
    timeFormat: () => readUserProfile().timeFormat,
    timeZone: () => userTimeZone(readUserProfile()),
    schedule: true,
    notifier: options.nativeNotifications ? systemNotifier() : null,
    scheduler: {
      describeTime: (remindAt, now) => {
        const profile = readUserProfile();
        return describeReminderTime(remindAt, now, userTimeZone(profile), profile.timeFormat);
      },
    },
  });
}
