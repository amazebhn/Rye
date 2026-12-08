import { useEffect, useState, useSyncExternalStore } from "react";
import {
  dayKey,
  dayNumber,
  type Task,
  type TaskActivity,
  type TaskEvent,
  type TaskListResponse,
  type TaskParse,
  type TaskReminder,
  type TaskWhen,
} from "@rye/shared";
import { clockOptions } from "./clock";
import { useSyncRefresh } from "./sync";

/*
 * Tasks in this tab (docs/design/tasks.md): the list every surface reads (the Tasks page, Home's Today strip, the
 * search dialog), the calls that change it, and the server's event stream.
 *
 * - **One list per tab** (like utils/profile.ts): fetched on first use, changed in place by this tab's own edits
 *   (optimistically, so a ticked box doesn't wait for the server), and refetched when another tab changes a task
 *   (the "tasks" sync topic), when the server says so (`/tasks/events`), and when the window is shown again.
 * - **One event stream per browser, not per tab.** A stream holds a connection open for as long as it lives, and
 *   a browser allows only a handful per site, shared by every tab. So one tab leads: it holds a Web Lock
 *   ("rye-tasks-events") for its lifetime, keeps the stream, and repeats each event to the others over a
 *   BroadcastChannel. When it closes, the lock passes to another tab, which opens its own stream. The leader is
 *   also the one tab that shows a reminder's desktop notification. A browser without Web Locks gets a stream per
 *   tab, and notifications are then told apart by their tag.
 */

export interface TasksState {
  tasks: Task[];
  labels: Array<{ label: string; count: number }>;
  /** The zone the server reads times in (the profile's, else the computer's): the one days are told apart in. */
  timeZone: string;
  loaded: boolean;
  /** The last fetch failed (the list shown may be stale, or empty). */
  failed: boolean;
}

const systemZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

let state: TasksState = { tasks: [], labels: [], timeZone: systemZone(), loaded: false, failed: false };
const listeners = new Set<() => void>();
let inflight: Promise<void> | null = null;
/** Bumped by every local edit, so a fetch that started before it doesn't overwrite it. */
let editVersion = 0;

function set(next: Partial<TasksState>) {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

const JSON_HEADERS = { "Content-Type": "application/json" };

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/tasks${path}`, init);
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

/** Fetches the list (open tasks and the last 30 days' done ones). Calls made while one is running share it. */
export function refreshTasks(): Promise<void> {
  inflight ??= (async () => {
    const version = editVersion;
    try {
      const data = await call<TaskListResponse>("/");
      // An edit made while this was in flight is newer than what came back: fetch again rather than undo it.
      if (version !== editVersion) queueMicrotask(() => void refreshTasks());
      else set({ tasks: data.tasks, labels: data.labels, timeZone: data.timeZone || systemZone(), loaded: true, failed: false });
    } catch {
      set({ loaded: true, failed: true });
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

let refreshTimer: number | undefined;
/** A refetch shortly, however many events ask for one. */
function refreshSoon() {
  window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => void refreshTasks(), 150);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The tab's tasks. The first component to ask fetches them; all of them follow changes. */
export function useTasks(): TasksState {
  const current = useSyncExternalStore(subscribe, () => state);
  useEffect(() => { if (!state.loaded && !inflight) void refreshTasks(); }, []);
  useSyncRefresh("tasks", () => void refreshTasks());
  return current;
}

/** The list as last fetched, for code outside React. */
export const currentTasks = (): TasksState => state;

function labelCounts(tasks: Task[]): TasksState["labels"] {
  const counts = new Map<string, number>();
  for (const task of tasks) for (const label of task.labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

function put(task: Task) {
  editVersion += 1;
  const tasks = state.tasks.some((t) => t.id === task.id) ? state.tasks.map((t) => (t.id === task.id ? task : t)) : [task, ...state.tasks];
  set({ tasks, labels: labelCounts(tasks) });
}

function drop(id: number) {
  editVersion += 1;
  const tasks = state.tasks.filter((t) => t.id !== id);
  set({ tasks, labels: labelCounts(tasks) });
}

/** A new task from a quick-add line (the server reads it) or from fields. */
export async function createTask(body: { line: string } | Partial<Task>): Promise<Task> {
  const { task } = await call<{ task: Task }>("/", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
  put(task);
  return task;
}

export type TaskPatch = Partial<Pick<Task, "title" | "notes" | "status" | "dueAt" | "dueAllDay" | "remindAt" | "labels" | "links">>;

/** Changes a task: shown at once, then saved. A save that fails puts the server's version back and throws. */
export async function updateTask(id: number, patch: TaskPatch): Promise<Task> {
  const before = state.tasks.find((t) => t.id === id);
  if (before) {
    const closing = patch.status !== undefined && (patch.status === "done" || patch.status === "cancelled");
    put({
      ...before,
      ...patch,
      ...(patch.status !== undefined ? { completedAt: closing ? Date.now() : null } : {}),
      ...(patch.remindAt !== undefined && patch.remindAt !== before.remindAt ? { remindedAt: null, remindLate: false } : {}),
    });
  }
  try {
    const { task } = await call<{ task: Task }>(`/${id}`, { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify(patch) });
    put(task);
    return task;
  } catch (err) {
    void refreshTasks();
    throw err;
  }
}

/** Deletes a task. The server keeps it for a week, so `restoreTask` can bring it back. */
export async function deleteTask(id: number): Promise<void> {
  const before = state.tasks;
  drop(id);
  try {
    await call<unknown>(`/${id}`, { method: "DELETE", headers: JSON_HEADERS });
  } catch (err) {
    editVersion += 1;
    set({ tasks: before, labels: labelCounts(before) });
    throw err;
  }
}

export async function restoreTask(id: number): Promise<Task> {
  const { task } = await call<{ task: Task }>(`/${id}/restore`, { method: "POST", headers: JSON_HEADERS });
  put(task);
  return task;
}

export async function taskActivity(id: number, signal?: AbortSignal): Promise<TaskActivity[]> {
  return (await call<{ activity: TaskActivity[] }>(`/${id}/activity`, { signal })).activity;
}

/** How a quick-add line will be read. Stores nothing. */
export function parseTaskLine(line: string, signal?: AbortSignal): Promise<TaskParse> {
  return call<TaskParse>("/parse", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ line }), signal });
}

/** A date or time typed into the due or remind field; null when the text isn't one. */
export async function parseTaskWhen(text: string, field: "due" | "remind", signal?: AbortSignal): Promise<TaskWhen | null> {
  return (await call<{ when: TaskWhen | null }>("/parse", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ line: text, field }), signal })).when;
}

// ---------------------------------------------------------------------------
// The server's events, shared between tabs
// ---------------------------------------------------------------------------

type ReminderListener = (reminders: TaskReminder[], leader: boolean) => void;
const reminderListeners = new Set<ReminderListener>();
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("rye-tasks");
let started = false;

function handle(event: TaskEvent, leader: boolean) {
  if (event.type === "changed") refreshSoon();
  else if (event.type === "reminders") {
    refreshSoon();
    for (const listener of reminderListeners) listener(event.reminders, leader);
  }
}

function connect() {
  const source = new EventSource("/tasks/events");
  source.onmessage = (e) => {
    let event: TaskEvent;
    try {
      event = JSON.parse(String(e.data)) as TaskEvent;
    } catch {
      return;
    }
    if (event.type === "ping") return;
    channel?.postMessage(event);
    handle(event, true);
  };
  // A dropped stream reconnects by itself; the list catches up then, in case something was missed.
  source.onopen = () => { if (state.loaded) refreshSoon(); };
}

/**
 * Starts following the server's task events in this tab (once; App calls it). `onReminders` runs in every tab
 * when reminders come due; `leader` is true in the one tab that should show the desktop notification.
 */
export function followTaskEvents(onReminders: ReminderListener): () => void {
  reminderListeners.add(onReminders);
  if (!started && typeof EventSource !== "undefined") {
    started = true;
    channel?.addEventListener("message", (e: MessageEvent<TaskEvent>) => handle(e.data, false));
    const locks = (navigator as Navigator & { locks?: LockManager }).locks;
    // The lock is held (the promise never settles) for as long as this tab lives.
    if (locks && channel) void locks.request("rye-tasks-events", () => new Promise<void>(() => connect())).catch(() => connect());
    else connect();
  }
  return () => { reminderListeners.delete(onReminders); };
}

// ---------------------------------------------------------------------------
// Showing times
// ---------------------------------------------------------------------------

/** The current time, re-read every `everyMs` (and when the window is shown again), so "Today" stays today. */
export function useNow(everyMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, everyMs);
    const onShow = () => { if (!document.hidden) tick(); };
    document.addEventListener("visibilitychange", onShow);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [everyMs]);
  return now;
}

/**
 * A day as the lists say it: "Today", "Tomorrow", "Yesterday", the weekday for the six days after ("Fri"), else
 * the date ("Dec 18", with the year when it isn't this one).
 */
export function dayLabel(at: number, now: number, timeZone: string): string {
  const diff = dayNumber(dayKey(at, timeZone)) - dayNumber(dayKey(now, timeZone));
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  const date = new Date(at);
  if (diff > 1 && diff <= 6) return date.toLocaleDateString(undefined, { weekday: "short", timeZone });
  const sameYear = dayKey(at, timeZone).slice(0, 4) === dayKey(now, timeZone).slice(0, 4);
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), timeZone });
}

/** A time of day in the user's clock (12- or 24-hour, Settings → Profile), in the tasks' zone. */
export function clockLabel(at: number, timeZone: string): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", ...clockOptions(), timeZone });
}

/** A due or remind time on a row: "3:00 PM" for today's, "Tomorrow 3:00 PM", "Fri", "Dec 18". */
export function whenLabel(at: number, allDay: boolean, now: number, timeZone: string): string {
  const day = dayLabel(at, now, timeZone);
  if (allDay) return day;
  return day === "Today" ? clockLabel(at, timeZone) : `${day} ${clockLabel(at, timeZone)}`;
}

/** The same, always with its day ("Today 3:00 PM"), for places that have no group heading to say it. */
export function whenLabelFull(at: number, allDay: boolean, now: number, timeZone: string): string {
  const day = dayLabel(at, now, timeZone);
  return allDay ? day : `${day} ${clockLabel(at, timeZone)}`;
}
