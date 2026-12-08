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
import { TASK_STATUSES, dayKey, type Task, type TaskActivity, type TaskEvent, type TaskListResponse, type TaskParse, type TaskWhen } from "@rye/shared";
import { readUserProfile, userTimeZone } from "../profile/store.js";
import { systemNotifier, type NativeNotifier } from "./notify.js";
import { parseTaskLine, parseWhen } from "./parse.js";
import { ReminderScheduler, type SchedulerOptions } from "./scheduler.js";
import { TaskStore, type TaskFields, type TaskListFilter } from "./store.js";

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
});

const FieldsSchema = z.object({
  title: z.string().transform(oneLine).pipe(z.string().min(1, "A task needs a title.").max(TITLE_MAX, `Keep the title to ${TITLE_MAX} characters or fewer.`)),
  notes: z.string().max(NOTES_MAX, "The notes are too long."),
  status: z.enum(TASK_STATUSES),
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
}

export class TasksService {
  private db: TaskStore | null = null;
  private readonly now: () => number;
  private readonly zone: () => string;
  private readonly listeners = new Set<(event: TaskEvent) => void>();
  readonly scheduler: ReminderScheduler;

  constructor(private readonly options: TasksServiceOptions) {
    this.now = options.now ?? Date.now;
    this.zone = options.timeZone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    this.scheduler = new ReminderScheduler(
      { store: () => this.store(), listeners: () => this.listeners.size, emit: (event) => this.emit(event) },
      { ...options.scheduler, now: this.now, notifier: options.notifier ?? null },
    );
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

  /** Open tasks and the last 30 days' done ones (the List), or what `filter` asks for. */
  list(filter: TaskListFilter = {}): TaskListResponse {
    const store = this.store();
    const timeZone = this.zone();
    if (!store) return { tasks: [], labels: [], timeZone };
    return { tasks: store.list({ doneSince: this.now() - DONE_KEEP_MS, ...filter }), labels: store.labels(), timeZone };
  }

  get(id: number): Task {
    const task = this.store()?.get(id);
    if (!task) throw new TaskError("There is no such task.", 404, "not_found");
    return task;
  }

  activity(id: number): TaskActivity[] {
    this.get(id);
    return this.store()!.activity(id);
  }

  /** How a quick-add line reads right now, in the user's zone. Stores nothing. */
  parse(line: string): TaskParse {
    return parseTaskLine(line, { now: this.now(), timeZone: this.zone() });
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
  create(input: unknown, actor = "user"): Task {
    const { line, ...given } = validated(TaskCreateSchema, input);
    const read = line !== undefined && line.trim() ? this.parse(line) : null;
    const fields = {
      title: given.title ?? read?.title ?? "",
      notes: given.notes ?? "",
      status: given.status ?? "open",
      assignee: given.assignee ?? null,
      dueAt: given.dueAt !== undefined ? given.dueAt : read?.dueAt ?? null,
      dueAllDay: given.dueAllDay ?? (given.dueAt !== undefined ? false : read?.dueAllDay ?? false),
      remindAt: given.remindAt !== undefined ? given.remindAt : read?.remindAt ?? null,
      labels: [...new Set([...(read?.labels ?? []), ...(given.labels ?? [])])],
      links: given.links ?? [],
      ...(given.position !== undefined ? { position: given.position } : {}),
    };
    if (!fields.title) throw new TaskError("A task needs a title.");
    if (fields.dueAt === null) fields.dueAllDay = false;
    const task = this.open().insert(fields, actor, this.now());
    this.changed([task.id]);
    return task;
  }

  update(id: number, input: unknown, actor = "user"): Task {
    const patch: Partial<TaskFields> = validated(TaskPatchSchema, input);
    const store = this.store();
    const before = store?.get(id);
    if (!store || !before) throw new TaskError("There is no such task.", 404, "not_found");
    // A due time that is cleared, or set without saying it is a whole day, isn't one.
    if (patch.dueAt === null) patch.dueAllDay = false;
    else if (patch.dueAt !== undefined && patch.dueAllDay === undefined) patch.dueAllDay = false;
    const result = store.update(id, patch, actor, this.now());
    if (!result) throw new TaskError("There is no such task.", 404, "not_found");
    if (result.changed) this.changed([id]);
    return result.task;
  }

  /** Deletes a task. It can be restored for a week, then it is gone. */
  remove(id: number, actor = "user"): void {
    if (!this.store()?.remove(id, actor, this.now())) throw new TaskError("There is no such task.", 404, "not_found");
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
export function createTasksService(dataDir: string, options: { nativeNotifications: boolean }): TasksService {
  return new TasksService({
    dbPath: join(dataDir, "tasks.db"),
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
