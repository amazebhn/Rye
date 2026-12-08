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
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { TASK_STATUSES, type Task, type TaskActivity, type TaskLink, type TaskStatus } from "@rye/shared";

/** Bump when a migration step is added below. */
export const SCHEMA_VERSION = 1;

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
];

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
    title: r.title,
    notes: r.notes,
    status: (TASK_STATUSES as readonly string[]).includes(r.status) ? (r.status as TaskStatus) : "open",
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
  };
}

/** The fields a caller may set. Everything is already validated (tasks/service.ts). */
export interface TaskFields {
  title: string;
  notes: string;
  status: TaskStatus;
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
    `);
    this.addColumns("tasks", COLUMNS);
    this.addColumns("task_activity", ACTIVITY_COLUMNS);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tasks_remind ON tasks(remind_at) WHERE remind_at IS NOT NULL AND reminded_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, deleted_at);
      CREATE INDEX IF NOT EXISTS idx_task_activity_task ON task_activity(task_id, at);
    `);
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

  schemaVersion(): number {
    return Number(this.meta("schema_version") ?? 0);
  }

  /** Column names of a table, for tests that check the schema. */
  columns(table: "tasks" | "task_activity"): string[] {
    return (this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  /** A task that isn't deleted (or, with `deleted`, one that is and can still be restored). */
  get(id: number, deleted = false): Task | null {
    const r = this.db.query(`SELECT * FROM tasks WHERE id = ? AND deleted_at IS ${deleted ? "NOT " : ""}NULL`).get(id) as TaskDbRow | null;
    return r ? toTask(r) : null;
  }

  list(filter: TaskListFilter = {}): Task[] {
    const where = ["deleted_at IS NULL"];
    const args: Array<string | number> = [];
    if (filter.status === "open") where.push("status NOT IN ('done', 'cancelled')");
    if (filter.status === "done") where.push("status IN ('done', 'cancelled')");
    if (filter.doneSince !== undefined) {
      where.push("(status NOT IN ('done', 'cancelled') OR COALESCE(completed_at, updated_at) >= ?)");
      args.push(filter.doneSince);
    }
    let tasks = (this.db.query(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY position, id`).all(...args) as TaskDbRow[]).map(toTask);
    const label = filter.label?.trim().toLowerCase().replace(/^#/, "");
    if (label) tasks = tasks.filter((t) => t.labels.includes(label));
    const words = (filter.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length > 0) {
      tasks = tasks.filter((t) => {
        const text = `${t.title}\n${t.notes}\n${t.labels.map((l) => `#${l}`).join(" ")}`.toLowerCase();
        return words.every((w) => text.includes(w));
      });
    }
    return tasks;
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
      const { lastInsertRowid } = this.db.query(`INSERT INTO tasks (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...values);
      const id = Number(lastInsertRowid);
      this.log(id, now, createdBy, "created", {});
      return id;
    });
    return this.get(create())!;
  }

  /**
   * Changes the given fields and logs each one that actually changed. Closing a task stamps
   * `completedAt`; reopening clears it; a new `remindAt` makes the reminder pending again.
   * Returns null for a task that doesn't exist (or is deleted), and `changed: false` when the patch
   * changed nothing (nothing is logged then).
   */
  update(id: number, patch: Partial<TaskFields>, actor: string, now: number): { task: Task; changed: boolean } | null {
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
      this.log(id, now, actor, action, changes);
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

  // ── Activity ──────────────────────────────────────────────────────────────

  private log(taskId: number, at: number, actor: string, action: TaskActivity["action"], changes: object): void {
    this.db.query("INSERT INTO task_activity (task_id, at, actor, action, changes) VALUES (?, ?, ?, ?, ?)").run(taskId, at, actor, action, JSON.stringify(changes));
  }

  /** A task's change log, oldest first. */
  activity(taskId: number): TaskActivity[] {
    return (this.db.query("SELECT * FROM task_activity WHERE task_id = ? ORDER BY at, id").all(taskId) as ActivityDbRow[]).map((r) => ({
      id: r.id,
      taskId: r.task_id,
      at: r.at,
      actor: r.actor,
      action: r.action as TaskActivity["action"],
      changes: parseJson<TaskActivity["changes"]>(r.changes, {}),
    }));
  }
}
