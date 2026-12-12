/**
 * `tasks.db` (docs/design/tasks.md §7): one row per task, and `task_activity`, the log of who
 * changed what.
 *
 * **The schema is additive and versioned**, like `code.db` (`meta.schema_version`,
 * `SCHEMA_VERSION`): a new column goes in `COLUMNS` and is added with `ALTER TABLE … ADD COLUMN`
 * behind a `PRAGMA table_info` check; nothing is ever dropped or rewritten, because a running Rye
 * (`bun --watch`) opens the user's real database the moment a file is saved.
 *
 * Phase 1 (todos and reminders) uses the title, notes, status, due and remind times, labels, links
 * and position. **The columns for agents and schedules are defined already and unused**
 * (`assignee` is stored but starts nothing; `start_at`, `repeat_rule`, `if_missed`, `next_run_at`
 * are never written), so the phases that use them add no migration.
 *
 * A deleted task is kept for a week (`deleted_at`, `DELETED_KEEP_MS`) so a delete can be undone,
 * then `purge` removes it with its activity.
 *
 * **Every task has a number** (`number`: "T-12" in chat and on the page), issued in order and never
 * given out twice: the last one issued is kept in `meta.last_task_number`, so a task that is deleted
 * and purged still takes its number with it. Tasks made before numbers existed get theirs when the
 * store opens, oldest first (`numberTasks`).
 *
 * **Priority and comments** (schema 3): `priority` is a column ("none" by default), and `task_comments`
 * holds each task's thread. A comment is written by the user or an agent and is not an activity entry
 * (the thread is its own record); its task's readers carry how many it has (`comments`) and when they
 * last changed (`commentsAt`), so a page can tell when to read the thread again.
 *
 * **A run's effort** (schema 4): `task_runs.effort`, the reasoning effort its latest turn asked the model
 * for (from the task's priority, `effortForPriority`); null when none was asked for.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { MODEL_EFFORTS, TASK_PRIORITIES, TASK_RUN_STATES, TASK_STATUSES, type ModelEffort, type Task, type TaskActivity, type TaskComment, type TaskLink, type TaskPriority, type TaskRun, type TaskRunState, type TaskStatus } from "@rye/shared";

/**
 * Bump when a migration step is added below.
 * 2: task numbers. 3: `priority`, and `task_comments` (a thread on each task, soft-deleted like tasks).
 * 4: `task_runs.effort`.
 */
export const SCHEMA_VERSION = 4;

/** How long a deleted task can still be restored. */
export const DELETED_KEEP_MS = 7 * 24 * 3_600_000;

const COLUMNS: Array<[name: string, decl: string]> = [
  ["title", "TEXT NOT NULL DEFAULT ''"],
  ["notes", "TEXT NOT NULL DEFAULT ''"],
  ["status", "TEXT NOT NULL DEFAULT 'open'"],
  // null, "me", "rye" or an agent's id. Phase 3 starts a run from it.
  ["assignee", "TEXT"],
  ["due_at", "INTEGER"],
  // 1: `due_at` is the start of the day it is due, with no time of day.
  ["due_all_day", "INTEGER NOT NULL DEFAULT 0"],
  ["remind_at", "INTEGER"],
  // Set when the reminder went out; cleared when `remind_at` changes. Pending = remind_at set, this null.
  ["reminded_at", "INTEGER"],
  ["remind_late", "INTEGER NOT NULL DEFAULT 0"],
  // How it went out: "tab" (an open tab's notification) or "native" (the server's own).
  ["remind_via", "TEXT"],
  // Schedules (phase 4): when an agent task starts, its repeat rule (JSON), what to do with a missed
  // run, and the next run the scheduler is waiting for.
  ["start_at", "INTEGER"],
  ["repeat_rule", "TEXT"],
  ["if_missed", "TEXT NOT NULL DEFAULT 'run_once'"],
  ["next_run_at", "INTEGER"],
  ["labels", "TEXT NOT NULL DEFAULT '[]'"],
  ["links", "TEXT NOT NULL DEFAULT '[]'"],
  ["created_by", "TEXT NOT NULL DEFAULT 'user'"],
  ["position", "REAL NOT NULL DEFAULT 0"],
  ["created_at", "INTEGER NOT NULL DEFAULT 0"],
  ["updated_at", "INTEGER NOT NULL DEFAULT 0"],
  ["completed_at", "INTEGER"],
  ["deleted_at", "INTEGER"],
  // "T-12": issued in order, never reused (see `numberTasks` and `insert`). Null only until the store next opens.
  ["number", "INTEGER"],
  // "none" | "low" | "medium" | "high" | "urgent" (schema 3).
  ["priority", "TEXT NOT NULL DEFAULT 'none'"],
];

/**
 * `task_comments` (schema 3): a thread on each task, by the user or an agent (`author`, like the activity's
 * `actor`). A deleted comment is kept (`deleted_at`) until its task is purged, and never shown again.
 */
const COMMENT_COLUMNS: Array<[name: string, decl: string]> = [
  ["task_id", "INTEGER NOT NULL DEFAULT 0"],
  ["author", "TEXT NOT NULL DEFAULT 'user'"],
  ["body", "TEXT NOT NULL DEFAULT ''"],
  ["at", "INTEGER NOT NULL DEFAULT 0"],
  ["edited_at", "INTEGER"],
  ["deleted_at", "INTEGER"],
];

interface CommentDbRow {
  id: number;
  task_id: number;
  author: string;
  body: string;
  at: number;
  edited_at: number | null;
  deleted_at: number | null;
}

const toComment = (r: CommentDbRow): TaskComment => ({ id: r.id, taskId: r.task_id, author: r.author, body: r.body, at: r.at, editedAt: r.edited_at });

const ACTIVITY_COLUMNS: Array<[name: string, decl: string]> = [
  ["task_id", "INTEGER NOT NULL DEFAULT 0"],
  ["at", "INTEGER NOT NULL DEFAULT 0"],
  ["actor", "TEXT NOT NULL DEFAULT 'user'"],
  ["action", "TEXT NOT NULL DEFAULT 'updated'"],
  ["changes", "TEXT NOT NULL DEFAULT '{}'"],
];

interface TaskDbRow {
  id: number;
  title: string;
  notes: string;
  status: string;
  assignee: string | null;
  due_at: number | null;
  due_all_day: number;
  remind_at: number | null;
  reminded_at: number | null;
  remind_late: number;
  remind_via: string | null;
  labels: string;
  links: string;
  created_by: string;
  position: number;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  deleted_at: number | null;
  number: number | null;
  priority: string | null;
}

interface ActivityDbRow {
  id: number;
  task_id: number;
  at: number;
  actor: string;
  action: string;
  changes: string;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toTask(r: TaskDbRow): Task {
  const labels = parseJson<unknown>(r.labels, []);
  const links = parseJson<unknown>(r.links, []);
  return {
    id: r.id,
    // Every row has one once the store has opened (`numberTasks`); the id stands in for a row written meanwhile.
    number: r.number ?? r.id,
    title: r.title,
    notes: r.notes,
    status: (TASK_STATUSES as readonly string[]).includes(r.status) ? (r.status as TaskStatus) : "open",
    priority: r.priority && (TASK_PRIORITIES as readonly string[]).includes(r.priority) ? (r.priority as TaskPriority) : "none",
    assignee: r.assignee,
    dueAt: r.due_at,
    dueAllDay: r.due_all_day === 1,
    remindAt: r.remind_at,
    remindedAt: r.reminded_at,
    remindLate: r.remind_late === 1,
    labels: Array.isArray(labels) ? labels.filter((l): l is string => typeof l === "string") : [],
    links: Array.isArray(links) ? links.filter((l): l is TaskLink => !!l && typeof (l as TaskLink).ref === "string" && typeof (l as TaskLink).type === "string") : [],
    createdBy: r.created_by,
    position: r.position,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    completedAt: r.completed_at,
    // Attached by the store's readers, which know the runs and the comments.
    run: null,
    comments: 0,
    commentsAt: 0,
  };
}

const RUN_COLUMNS: Array<[name: string, decl: string]> = [
  ["task_id", "INTEGER NOT NULL DEFAULT 0"],
  ["chat_id", "TEXT NOT NULL DEFAULT ''"],
  ["assignee", "TEXT NOT NULL DEFAULT 'rye'"],
  ["state", "TEXT NOT NULL DEFAULT 'queued'"],
  ["queued_at", "INTEGER NOT NULL DEFAULT 0"],
  ["started_at", "INTEGER"],
  ["ended_at", "INTEGER"],
  ["outcome", "TEXT NOT NULL DEFAULT ''"],
  ["cost_usd", "REAL NOT NULL DEFAULT 0"],
  // Phase 4 (schedules): the run started after its time (the computer was asleep), or was skipped.
  ["late", "INTEGER NOT NULL DEFAULT 0"],
  ["missed", "INTEGER NOT NULL DEFAULT 0"],
  // Schema 4: the reasoning effort the latest turn asked for (null: none, the model's default).
  ["effort", "TEXT"],
];

interface RunDbRow {
  id: number;
  task_id: number;
  chat_id: string;
  assignee: string;
  state: string;
  queued_at: number;
  started_at: number | null;
  ended_at: number | null;
  outcome: string;
  cost_usd: number;
  effort: string | null;
}

const toRun = (r: RunDbRow): TaskRun => ({
  id: r.id,
  taskId: r.task_id,
  chatId: r.chat_id,
  assignee: r.assignee,
  state: (TASK_RUN_STATES as readonly string[]).includes(r.state) ? (r.state as TaskRunState) : "interrupted",
  queuedAt: r.queued_at,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  outcome: r.outcome,
  costUsd: r.cost_usd,
  effort: r.effort !== null && (MODEL_EFFORTS as readonly string[]).includes(r.effort) ? (r.effort as ModelEffort) : null,
});

const toActivity = (r: ActivityDbRow): TaskActivity => ({
  id: r.id,
  taskId: r.task_id,
  at: r.at,
  actor: r.actor,
  action: r.action as TaskActivity["action"],
  changes: parseJson<TaskActivity["changes"]>(r.changes, {}),
});

/** The fields a caller may set. Everything is already validated (tasks/service.ts). */
export interface TaskFields {
  title: string;
  notes: string;
  status: TaskStatus;
  priority: TaskPriority;
  assignee: string | null;
  dueAt: number | null;
  dueAllDay: boolean;
  remindAt: number | null;
  labels: string[];
  links: TaskLink[];
  position: number;
}

const FIELD_COLUMNS: Record<keyof TaskFields, string> = {
  title: "title",
  notes: "notes",
  status: "status",
  priority: "priority",
  assignee: "assignee",
  dueAt: "due_at",
  dueAllDay: "due_all_day",
  remindAt: "remind_at",
  labels: "labels",
  links: "links",
  position: "position",
};

function columnValue(field: keyof TaskFields, value: unknown): string | number | null {
  if (value === undefined || value === null) return null;
  if (field === "labels" || field === "links") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  return value as string | number;
}

const closed = (status: TaskStatus) => status === "done" || status === "cancelled";

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export interface TaskListFilter {
  /** "open": not done or cancelled. "done": done or cancelled. Default "all". */
  status?: "open" | "done" | "all";
  label?: string;
  /** Words that must all appear in the title, notes or labels. */
  q?: string;
  /** Done tasks completed before this are left out (the List keeps the last 30 days). */
  doneSince?: number;
  /** "me", "none" (nobody), "agents" (Rye or any custom agent), or one assignee's id. */
  assignee?: string;
  /**
   * With `q`: a task also matches when the words its own text lacks are all in its comments (deleted ones never
   * count). Each such task gets a `TaskCommentMatch` (the setting "Search task comments", off by default).
   */
  comments?: boolean;
}

/** Why a task matched a search through its comments: the comment that holds most of the words, and its line. */
export interface TaskCommentMatch {
  taskId: number;
  commentId: number;
  /** "user", "rye" or an agent's id, as on the comment. */
  author: string;
  /** The comment's first line holding one of the words, cut to about `COMMENT_LINE_CHARS` round it. */
  line: string;
  at: number;
}

/** How many comments a search looks through at most (the newest), so a huge thread can't make it slow. */
export const COMMENT_SEARCH_LIMIT = 5000;
const COMMENT_LINE_CHARS = 160;

/** The first line of `body` holding one of `words`, cut round the word when it is long. */
function commentLine(body: string, words: string[]): string {
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const lower = lines.map((l) => l.toLowerCase());
  const index = Math.max(0, lower.findIndex((l) => words.some((w) => l.includes(w))));
  const line = lines[index] ?? "";
  if (line.length <= COMMENT_LINE_CHARS) return line;
  const at = Math.max(0, Math.min(...words.map((w) => lower[index].indexOf(w)).filter((i) => i >= 0)));
  const start = Math.max(0, Math.min(at - 40, line.length - COMMENT_LINE_CHARS));
  const end = Math.min(line.length, start + COMMENT_LINE_CHARS);
  return `${start > 0 ? "…" : ""}${line.slice(start, end).trim()}${end < line.length ? "…" : ""}`;
}

export class TaskStore {
  private readonly db: Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  /** Create what is missing; only ever adds tables and columns. */
  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE IF NOT EXISTS task_activity (id INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE IF NOT EXISTS task_runs (id INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE IF NOT EXISTS task_comments (id INTEGER PRIMARY KEY AUTOINCREMENT);
    `);
    this.addColumns("tasks", COLUMNS);
    this.addColumns("task_activity", ACTIVITY_COLUMNS);
    this.addColumns("task_runs", RUN_COLUMNS);
    this.addColumns("task_comments", COMMENT_COLUMNS);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_task_comments_task ON task_comments(task_id, id);
      CREATE INDEX IF NOT EXISTS idx_tasks_remind ON tasks(remind_at) WHERE remind_at IS NOT NULL AND reminded_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, deleted_at);
      CREATE INDEX IF NOT EXISTS idx_task_activity_task ON task_activity(task_id, at);
      CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, id);
      CREATE INDEX IF NOT EXISTS idx_task_runs_chat ON task_runs(chat_id);
    `);
    this.numberTasks();
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_number ON tasks(number) WHERE number IS NOT NULL");
    const current = Number(this.meta("schema_version") ?? 0);
    if (current < SCHEMA_VERSION) {
      this.db.query("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(SCHEMA_VERSION));
    }
  }

  private addColumns(table: string, columns: Array<[string, string]>): void {
    const have = new Set((this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    for (const [name, decl] of columns) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
    }
  }

  meta(key: string): string | null {
    return (this.db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null)?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /**
   * The last task number given out. The count is kept apart from the rows (`meta.last_task_number`),
   * so purging the newest task doesn't free its number; the rows are read too, in case the count is behind.
   */
  private lastNumber(): number {
    const kept = Number(this.meta("last_task_number") ?? 0);
    const used = (this.db.query("SELECT MAX(number) AS n FROM tasks").get() as { n: number | null }).n ?? 0;
    return Math.max(Number.isSafeInteger(kept) ? kept : 0, used);
  }

  /**
   * Numbers the tasks that have none, oldest first (deleted ones too: they can be restored): every
   * task made before numbers existed, the first time the store opens after. Only ever fills in a
   * missing number; one that was given is never changed.
   */
  private numberTasks(): void {
    this.db.transaction(() => {
      const rows = this.db.query("SELECT id FROM tasks WHERE number IS NULL ORDER BY created_at, id").all() as Array<{ id: number }>;
      if (rows.length === 0) return;
      let next = this.lastNumber();
      const give = this.db.query("UPDATE tasks SET number = ? WHERE id = ? AND number IS NULL");
      for (const { id } of rows) give.run(++next, id);
      this.setMeta("last_task_number", String(next));
    }).immediate();
  }

  schemaVersion(): number {
    return Number(this.meta("schema_version") ?? 0);
  }

  /** Column names of a table, for tests that check the schema. */
  columns(table: "tasks" | "task_activity" | "task_comments"): string[] {
    return (this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  /** A task that isn't deleted (or, with `deleted`, one that is and can still be restored). */
  get(id: number, deleted = false): Task | null {
    const r = this.db.query(`SELECT * FROM tasks WHERE id = ? AND deleted_at IS ${deleted ? "NOT " : ""}NULL`).get(id) as TaskDbRow | null;
    return r ? { ...toTask(r), run: this.latestRun(id), ...this.commentStats(id) } : null;
  }

  /** The task with that number ("T-12"), if it isn't deleted. */
  byNumber(number: number): Task | null {
    const r = this.db.query("SELECT * FROM tasks WHERE number = ? AND deleted_at IS NULL").get(number) as TaskDbRow | null;
    return r ? { ...toTask(r), run: this.latestRun(r.id), ...this.commentStats(r.id) } : null;
  }

  /** How many comments a task has, and when they last changed (a deletion counts as a change). */
  private commentStats(taskId: number): Pick<Task, "comments" | "commentsAt"> {
    const r = this.db
      .query("SELECT SUM(deleted_at IS NULL) AS n, MAX(MAX(at, COALESCE(edited_at, 0), COALESCE(deleted_at, 0))) AS last FROM task_comments WHERE task_id = ?")
      .get(taskId) as { n: number | null; last: number | null };
    return { comments: r.n ?? 0, commentsAt: r.last ?? 0 };
  }

  /** The same for every task that ever had a comment, by task id. */
  private allCommentStats(): Map<number, Pick<Task, "comments" | "commentsAt">> {
    const rows = this.db
      .query("SELECT task_id, SUM(deleted_at IS NULL) AS n, MAX(MAX(at, COALESCE(edited_at, 0), COALESCE(deleted_at, 0))) AS last FROM task_comments GROUP BY task_id")
      .all() as Array<{ task_id: number; n: number; last: number }>;
    return new Map(rows.map((r) => [r.task_id, { comments: r.n, commentsAt: r.last }]));
  }

  // ── Runs (docs/design/tasks.md §4) ────────────────────────────────────────

  /** The task's most recent run, or null. */
  latestRun(taskId: number): TaskRun | null {
    const r = this.db.query("SELECT * FROM task_runs WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(taskId) as RunDbRow | null;
    return r ? toRun(r) : null;
  }

  /** Every task's most recent run, by task id. */
  private latestRuns(): Map<number, TaskRun> {
    const rows = this.db.query("SELECT * FROM task_runs WHERE id IN (SELECT MAX(id) FROM task_runs GROUP BY task_id)").all() as RunDbRow[];
    return new Map(rows.map((r) => [r.task_id, toRun(r)]));
  }

  /** A task's runs, newest first. */
  runs(taskId: number): TaskRun[] {
    return (this.db.query("SELECT * FROM task_runs WHERE task_id = ? ORDER BY id DESC").all(taskId) as RunDbRow[]).map(toRun);
  }

  run(id: number): TaskRun | null {
    const r = this.db.query("SELECT * FROM task_runs WHERE id = ?").get(id) as RunDbRow | null;
    return r ? toRun(r) : null;
  }

  /** The run a chat belongs to. */
  runForChat(chatId: string): TaskRun | null {
    const r = this.db.query("SELECT * FROM task_runs WHERE chat_id = ? ORDER BY id DESC LIMIT 1").get(chatId) as RunDbRow | null;
    return r ? toRun(r) : null;
  }

  /** Runs that were queued or working when they were last written: after a restart, the ones it cut off. */
  unfinishedRuns(): TaskRun[] {
    return (this.db.query("SELECT * FROM task_runs WHERE state IN ('queued', 'running') ORDER BY id").all() as RunDbRow[]).map(toRun);
  }

  insertRun(run: { taskId: number; chatId: string; assignee: string; queuedAt: number }): TaskRun {
    const { lastInsertRowid } = this.db
      .query("INSERT INTO task_runs (task_id, chat_id, assignee, state, queued_at) VALUES (?, ?, ?, 'queued', ?)")
      .run(run.taskId, run.chatId, run.assignee, run.queuedAt);
    return this.run(Number(lastInsertRowid))!;
  }

  updateRun(id: number, patch: Partial<Pick<TaskRun, "state" | "startedAt" | "endedAt" | "outcome" | "costUsd" | "effort">>): TaskRun | null {
    const columns: Record<string, string> = { state: "state", startedAt: "started_at", endedAt: "ended_at", outcome: "outcome", costUsd: "cost_usd", effort: "effort" };
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined || !(field in columns)) continue;
      sets.push(`${columns[field]} = ?`);
      values.push(value as string | number | null);
    }
    if (sets.length > 0) this.db.query(`UPDATE task_runs SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    return this.run(id);
  }

  list(filter: TaskListFilter = {}): Task[] {
    return this.search(filter).tasks;
  }

  /** `list`, and with `comments` the tasks found through their comments, with the comment that did it. */
  search(filter: TaskListFilter = {}): { tasks: Task[]; commentMatches: TaskCommentMatch[] } {
    const where = ["deleted_at IS NULL"];
    const args: Array<string | number> = [];
    if (filter.status === "open") where.push("status NOT IN ('done', 'cancelled')");
    if (filter.status === "done") where.push("status IN ('done', 'cancelled')");
    if (filter.doneSince !== undefined) {
      where.push("(status NOT IN ('done', 'cancelled') OR COALESCE(completed_at, updated_at) >= ?)");
      args.push(filter.doneSince);
    }
    const runs = this.latestRuns();
    const comments = this.allCommentStats();
    let tasks = (this.db.query(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY position, id`).all(...args) as TaskDbRow[]).map((r) => ({
      ...toTask(r),
      run: runs.get(r.id) ?? null,
      ...(comments.get(r.id) ?? {}),
    }));
    const label = filter.label?.trim().toLowerCase().replace(/^#/, "");
    if (label) tasks = tasks.filter((t) => t.labels.includes(label));
    const who = filter.assignee;
    if (who === "none") tasks = tasks.filter((t) => t.assignee === null);
    else if (who === "agents") tasks = tasks.filter((t) => t.assignee !== null && t.assignee !== "me");
    else if (who) tasks = tasks.filter((t) => t.assignee === who);
    const words = (filter.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return { tasks, commentMatches: [] };
    // What each task lacks of the query in its own text; its number too, so "T-12" finds it.
    const lacking = new Map<number, string[]>();
    for (const t of tasks) {
      const text = `${t.title}\n${t.notes}\n${t.labels.map((l) => `#${l}`).join(" ")}\nt-${t.number}`.toLowerCase();
      lacking.set(t.id, words.filter((w) => !text.includes(w)));
    }
    const byComment = filter.comments ? this.matchComments(lacking) : new Map<number, TaskCommentMatch>();
    return {
      tasks: tasks.filter((t) => lacking.get(t.id)!.length === 0 || byComment.has(t.id)),
      commentMatches: [...byComment.values()],
    };
  }

  /**
   * For each task lacking some words in its own text, whether its comments (not deleted, the newest
   * `COMMENT_SEARCH_LIMIT` of every task's that hold any of the words) hold all of them between them. The match
   * shown is the comment holding most of them, the newest on a tie. Case is compared after lower-casing in JS;
   * the SQL `LIKE` that narrows the rows first is used only for ASCII words, since SQLite folds no other case.
   */
  private matchComments(lacking: Map<number, string[]>): Map<number, TaskCommentMatch> {
    const wanted = [...lacking.entries()].filter(([, missing]) => missing.length > 0);
    const found = new Map<number, TaskCommentMatch>();
    if (wanted.length === 0) return found;
    const all = [...new Set(wanted.flatMap(([, missing]) => missing))];
    const ascii = all.every((w) => /^[\x20-\x7e]+$/.test(w));
    const like = (w: string) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = this.db
      .query(
        `SELECT c.* FROM task_comments c JOIN tasks t ON t.id = c.task_id
         WHERE c.deleted_at IS NULL AND t.deleted_at IS NULL${ascii ? ` AND (${all.map(() => "c.body LIKE ? ESCAPE '\\'").join(" OR ")})` : ""}
         ORDER BY c.id DESC LIMIT ${COMMENT_SEARCH_LIMIT}`,
      )
      .all(...(ascii ? all.map(like) : [])) as CommentDbRow[];
    const byTask = new Map<number, CommentDbRow[]>();
    for (const row of rows) {
      if (!lacking.get(row.task_id)?.length) continue;
      const list = byTask.get(row.task_id);
      if (list) list.push(row);
      else byTask.set(row.task_id, [row]);
    }
    for (const [taskId, comments] of byTask) {
      const missing = lacking.get(taskId)!;
      const bodies = comments.map((c) => c.body.toLowerCase());
      if (!missing.every((w) => bodies.some((b) => b.includes(w)))) continue;
      // Newest first already, so the first with the most words wins a tie.
      let best = 0;
      let bestCount = -1;
      bodies.forEach((b, i) => {
        const count = missing.filter((w) => b.includes(w)).length;
        if (count > bestCount) {
          best = i;
          bestCount = count;
        }
      });
      const c = comments[best];
      found.set(taskId, { taskId, commentId: c.id, author: c.author, line: commentLine(c.body, missing), at: c.at });
    }
    return found;
  }

  /** Every label on a task that isn't deleted, most used first. */
  labels(): Array<{ label: string; count: number }> {
    const counts = new Map<string, number>();
    for (const row of this.db.query("SELECT labels FROM tasks WHERE deleted_at IS NULL AND labels != '[]'").all() as Array<{ labels: string }>) {
      for (const label of parseJson<string[]>(row.labels, [])) counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return [...counts.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  }

  /** Tasks in the database, deleted ones included. */
  count(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;
  }

  // ── Writing ───────────────────────────────────────────────────────────────

  /** A new task at the top of its list. `position` is chosen here unless given. */
  insert(fields: Omit<TaskFields, "position"> & { position?: number }, createdBy: string, now: number): Task {
    const top = (this.db.query("SELECT MIN(position) AS p FROM tasks").get() as { p: number | null }).p;
    const row: TaskFields = { ...fields, position: fields.position ?? (top === null ? 0 : top - 1) };
    const names = Object.keys(FIELD_COLUMNS) as Array<keyof TaskFields>;
    const cols = [...names.map((n) => FIELD_COLUMNS[n]), "created_by", "created_at", "updated_at", "completed_at"];
    const values = [...names.map((n) => columnValue(n, row[n])), createdBy, now, now, closed(row.status) ? now : null];
    const create = this.db.transaction(() => {
      // The next number, taken and recorded with the row, so two tasks never share one.
      const number = this.lastNumber() + 1;
      const { lastInsertRowid } = this.db.query(`INSERT INTO tasks (${cols.join(", ")}, number) VALUES (${cols.map(() => "?").join(", ")}, ?)`).run(...values, number);
      this.setMeta("last_task_number", String(number));
      const id = Number(lastInsertRowid);
      this.log(id, now, createdBy, "created", {});
      return id;
    });
    return this.get(create.immediate())!;
  }

  /**
   * Changes the given fields and logs each one that actually changed. Closing a task stamps
   * `completedAt`; reopening clears it; a new `remindAt` makes the reminder pending again.
   * Returns null for a task that doesn't exist (or is deleted), and `changed: false` when the patch
   * changed nothing (nothing is logged then).
   */
  update(id: number, patch: Partial<TaskFields>, actor: string, now: number, note: Record<string, string> = {}): { task: Task; changed: boolean } | null {
    const run = this.db.transaction(() => {
      const before = this.get(id);
      if (!before) return null;
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      const sets: string[] = [];
      const values: Array<string | number | null> = [];
      for (const field of Object.keys(FIELD_COLUMNS) as Array<keyof TaskFields>) {
        if (!(field in patch) || patch[field] === undefined) continue;
        if (sameValue(before[field], patch[field])) continue;
        changes[field] = { from: before[field], to: patch[field] };
        sets.push(`${FIELD_COLUMNS[field]} = ?`);
        values.push(columnValue(field, patch[field]));
      }
      if (sets.length === 0) return { task: before, changed: false };
      let action: TaskActivity["action"] = "updated";
      if (changes.status) {
        const to = patch.status!;
        if (closed(to) && !closed(before.status)) {
          sets.push("completed_at = ?");
          values.push(now);
          action = to === "done" ? "completed" : "cancelled";
        } else if (!closed(to) && closed(before.status)) {
          sets.push("completed_at = NULL");
          action = "reopened";
        }
      }
      if (changes.remindAt) sets.push("reminded_at = NULL", "remind_late = 0", "remind_via = NULL");
      sets.push("updated_at = ?");
      values.push(now, id);
      this.db.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...values);
      // Words that go with the change but aren't a field (an agent's outcome when it closes a task).
      for (const [key, text] of Object.entries(note)) changes[key] = { from: null, to: text };
      // Where a card sits in its column isn't activity (the user: reordering doesn't belong in the task's log). A move
      // to another column logs its status alone; a reorder within one logs nothing.
      delete changes.position;
      if (Object.keys(changes).length > 0) this.log(id, now, actor, action, changes);
      return { task: this.get(id)!, changed: true };
    });
    return run();
  }

  /** Soft delete: gone from every list, restorable until `purge` takes it. */
  remove(id: number, actor: string, now: number): boolean {
    const run = this.db.transaction(() => {
      const done = this.db.query("UPDATE tasks SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL").run(now, now, id).changes === 1;
      if (done) this.log(id, now, actor, "deleted", {});
      return done;
    });
    return run();
  }

  restore(id: number, actor: string, now: number): Task | null {
    const run = this.db.transaction(() => {
      const done = this.db.query("UPDATE tasks SET deleted_at = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NOT NULL").run(now, id).changes === 1;
      if (done) this.log(id, now, actor, "restored", {});
      return done;
    });
    return run() ? this.get(id) : null;
  }

  /** Removes for good the tasks deleted more than a week before `now`, and their activity. */
  purge(now: number): number {
    const run = this.db.transaction(() => {
      const cutoff = now - DELETED_KEEP_MS;
      this.db.query("DELETE FROM task_activity WHERE task_id IN (SELECT id FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at <= ?)").run(cutoff);
      // The record of its runs goes with it; the runs' chats are ordinary chats and stay.
      this.db.query("DELETE FROM task_runs WHERE task_id IN (SELECT id FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at <= ?)").run(cutoff);
      this.db.query("DELETE FROM task_comments WHERE task_id IN (SELECT id FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at <= ?)").run(cutoff);
      return this.db.query("DELETE FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at <= ?").run(cutoff).changes;
    });
    return run();
  }

  // ── Reminders ─────────────────────────────────────────────────────────────

  /** Open tasks whose reminder time has come and hasn't gone out, earliest first. */
  dueReminders(now: number): Task[] {
    return (this.db
      .query("SELECT * FROM tasks WHERE remind_at IS NOT NULL AND remind_at <= ? AND reminded_at IS NULL AND deleted_at IS NULL AND status NOT IN ('done', 'cancelled') ORDER BY remind_at, id")
      .all(now) as TaskDbRow[]).map(toTask);
  }

  /** When the next reminder that hasn't gone out is set for, or null. */
  nextReminderAt(): number | null {
    return (this.db
      .query("SELECT MIN(remind_at) AS at FROM tasks WHERE remind_at IS NOT NULL AND reminded_at IS NULL AND deleted_at IS NULL AND status NOT IN ('done', 'cancelled')")
      .get() as { at: number | null }).at;
  }

  /**
   * Marks a reminder as gone out. False when it already was (or its time changed since it was
   * read), which is what keeps a reminder from ever going out twice.
   */
  markReminded(id: number, remindAt: number, now: number, late: boolean, via: "tab" | "native"): boolean {
    const run = this.db.transaction(() => {
      const done = this.db
        .query("UPDATE tasks SET reminded_at = ?, remind_late = ?, remind_via = ? WHERE id = ? AND remind_at = ? AND reminded_at IS NULL")
        .run(now, late ? 1 : 0, via, id, remindAt).changes === 1;
      if (done) this.log(id, now, "rye", "reminded", { late, via });
      return done;
    });
    return run();
  }

  /** Takes back a `markReminded` whose notification couldn't be shown, so it waits for a tab. */
  unmarkReminded(id: number, remindedAt: number): void {
    this.db.transaction(() => {
      const undone = this.db.query("UPDATE tasks SET reminded_at = NULL, remind_late = 0, remind_via = NULL WHERE id = ? AND reminded_at = ?").run(id, remindedAt).changes === 1;
      if (undone) this.db.query("DELETE FROM task_activity WHERE task_id = ? AND action = 'reminded' AND at = ?").run(id, remindedAt);
    })();
  }

  // ── Comments ──────────────────────────────────────────────────────────────

  /**
   * A page of a task's comments, oldest first: the latest `limit`, or with `before` (a comment's id) the
   * `limit` just before it. `earlier` is how many come before the first one returned.
   */
  comments(taskId: number, options: { before?: number; limit?: number } = {}): { comments: TaskComment[]; earlier: number } {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const before = options.before ?? Number.MAX_SAFE_INTEGER;
    const rows = (this.db
      .query("SELECT * FROM task_comments WHERE task_id = ? AND deleted_at IS NULL AND id < ? ORDER BY id DESC LIMIT ?")
      .all(taskId, before, limit) as CommentDbRow[]).reverse();
    const first = rows[0]?.id ?? before;
    const earlier = (this.db.query("SELECT COUNT(*) AS n FROM task_comments WHERE task_id = ? AND deleted_at IS NULL AND id < ?").get(taskId, first) as { n: number }).n;
    return { comments: rows.map(toComment), earlier };
  }

  /** One comment of a task, if it isn't deleted. */
  comment(taskId: number, commentId: number): TaskComment | null {
    const r = this.db.query("SELECT * FROM task_comments WHERE task_id = ? AND id = ? AND deleted_at IS NULL").get(taskId, commentId) as CommentDbRow | null;
    return r ? toComment(r) : null;
  }

  addComment(taskId: number, author: string, body: string, now: number): TaskComment {
    const { lastInsertRowid } = this.db.query("INSERT INTO task_comments (task_id, author, body, at) VALUES (?, ?, ?, ?)").run(taskId, author, body, now);
    return this.comment(taskId, Number(lastInsertRowid))!;
  }

  editComment(taskId: number, commentId: number, body: string, now: number): TaskComment | null {
    // Saving the same text again isn't an edit.
    this.db.query("UPDATE task_comments SET body = ?, edited_at = ? WHERE task_id = ? AND id = ? AND deleted_at IS NULL AND body != ?").run(body, now, taskId, commentId, body);
    return this.comment(taskId, commentId);
  }

  /** Soft delete: never shown again; removed for good with its task. */
  removeComment(taskId: number, commentId: number, now: number): boolean {
    return this.db.query("UPDATE task_comments SET deleted_at = ? WHERE task_id = ? AND id = ? AND deleted_at IS NULL").run(now, taskId, commentId).changes === 1;
  }

  // ── Activity ──────────────────────────────────────────────────────────────

  private log(taskId: number, at: number, actor: string, action: TaskActivity["action"], changes: object): void {
    this.db.query("INSERT INTO task_activity (task_id, at, actor, action, changes) VALUES (?, ?, ?, ?, ?)").run(taskId, at, actor, action, JSON.stringify(changes));
  }

  /** A task's change log, oldest first. */
  activity(taskId: number): TaskActivity[] {
    return (this.db.query("SELECT * FROM task_activity WHERE task_id = ? ORDER BY at, id").all(taskId) as ActivityDbRow[]).map(toActivity);
  }

  /** One entry of a task's change log. */
  activityEntry(taskId: number, entryId: number): TaskActivity | null {
    const r = this.db.query("SELECT * FROM task_activity WHERE task_id = ? AND id = ?").get(taskId, entryId) as ActivityDbRow | null;
    return r ? toActivity(r) : null;
  }
}
