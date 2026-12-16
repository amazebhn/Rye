import { useEffect, useState, useSyncExternalStore } from "react";
import {
  dayKey,
  dayNumber,
  type Task,
  type TaskActivity,
  type TaskComment,
  type TaskCommentPage,
  type TaskEvent,
  type TaskListResponse,
  type TaskParse,
  type TaskReminder,
  type TaskRun,
  type TaskRunNotice,
  type TaskWhen,
} from "@rye/shared";
import { clockOptions } from "./clock";
import { announceServerChange, useSyncRefresh } from "./sync";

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
      else {
        set({ tasks: data.tasks, labels: data.labels, timeZone: data.timeZone || systemZone(), loaded: true, failed: false });
        // Which chats the server is working in is heard as it changes (`chats` events); the list says it once,
        // when this tab starts listening or its stream was down, for what it missed.
        if (deriveRunning) {
          deriveRunning = false;
          setServerRunning(data.tasks.flatMap((t) => (t.run?.state === "running" ? [t.run.chatId] : [])));
        }
      }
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

/** Calls `listener` whenever the tab's list changes. Unlike `useTasks`, it never fetches. */
export function subscribeTasks(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const subscribe = subscribeTasks;

/** The tab's tasks. The first component to ask fetches them; all of them follow changes. */
export function useTasks(): TasksState {
  const current = useSyncExternalStore(subscribe, () => state);
  useEffect(() => { if (!state.loaded && !inflight) void refreshTasks(); }, []);
  useSyncRefresh("tasks", () => void refreshTasks());
  return current;
}

/**
 * The tab's tasks for something drawn far from the Tasks page and many times over (a "T-12" in a reply, the
 * composer's suggestions): it follows the list, and asks for it once, only when `wanted`, so a chat that never
 * names a task fetches nothing. The server's events keep it current after that.
 */
export function useTasksWhen(wanted: boolean): TasksState {
  const current = useSyncExternalStore(subscribe, () => state);
  useEffect(() => { if (wanted && !state.loaded && !inflight) void refreshTasks(); }, [wanted]);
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
export async function createTask(body: ({ line: string } & TaskPatch) | (TaskPatch & { title: string })): Promise<Task> {
  const { task } = await call<{ task: Task }>("/", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
  put(task);
  return task;
}

export type TaskPatch = Partial<Pick<Task, "title" | "notes" | "status" | "priority" | "assignee" | "dueAt" | "dueAllDay" | "remindAt" | "labels" | "links" | "position">>;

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

/** Takes back one logged change (an agent's edit to your task). Undoing a creation deletes the task. */
export async function undoTaskActivity(id: number, entryId: number): Promise<void> {
  const { task } = await call<{ task: Task | null }>(`/${id}/activity/${entryId}/undo`, { method: "POST", headers: JSON_HEADERS });
  if (task) put(task);
  else drop(id);
}

// ---------------------------------------------------------------------------
// Comments: a thread on each task, by you or an agent
// ---------------------------------------------------------------------------

/** A page of a task's comments, oldest first: the latest `limit`, or those before the comment `before`. */
export async function taskComments(id: number, options: { before?: number; limit?: number; signal?: AbortSignal } = {}): Promise<TaskCommentPage> {
  const query = new URLSearchParams();
  if (options.before !== undefined) query.set("before", String(options.before));
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  const qs = query.toString();
  return call<TaskCommentPage>(`/${id}/comments${qs ? `?${qs}` : ""}`, { signal: options.signal });
}

/** The task's count goes up at once, so its row and card don't wait for the server's event. */
function bumpComments(id: number, by: number) {
  const task = state.tasks.find((t) => t.id === id);
  if (task) put({ ...task, comments: Math.max(0, task.comments + by), commentsAt: Date.now() });
}

export async function addTaskComment(id: number, body: string): Promise<TaskComment> {
  const { comment } = await call<{ comment: TaskComment }>(`/${id}/comments`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ body }) });
  bumpComments(id, 1);
  return comment;
}

export async function editTaskComment(id: number, commentId: number, body: string): Promise<TaskComment> {
  const { comment } = await call<{ comment: TaskComment }>(`/${id}/comments/${commentId}`, { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ body }) });
  bumpComments(id, 0);
  return comment;
}

export async function deleteTaskComment(id: number, commentId: number): Promise<void> {
  await call<unknown>(`/${id}/comments/${commentId}`, { method: "DELETE", headers: JSON_HEADERS });
  bumpComments(id, -1);
}

// ---------------------------------------------------------------------------
// Searching comments ("Search task comments", Settings → General → Search; per browser, off by default)
// ---------------------------------------------------------------------------

/** Why a task was found through its comments (`commentMatches` of `GET /tasks/?q=…&comments=1`). */
export interface TaskCommentMatch {
  taskId: number;
  commentId: number;
  /** "user", "rye" or an agent's id. */
  author: string;
  /** The comment's line holding the words. */
  line: string;
  at: number;
}

/**
 * Tasks whose words are all in their own text or, between them, in their comments (deleted comments never count),
 * and for each found through its comments the comment that did it. The list's own window: open tasks and the last
 * 30 days' done ones.
 */
export async function searchTasksWithComments(q: string, signal?: AbortSignal): Promise<{ tasks: Task[]; commentMatches: TaskCommentMatch[] }> {
  const data = await call<TaskListResponse & { commentMatches?: TaskCommentMatch[] }>(`/?q=${encodeURIComponent(q)}&comments=1`, { signal });
  return { tasks: data.tasks, commentMatches: data.commentMatches ?? [] };
}

const COMMENT_SEARCH_KEY = "rye-search-task-comments";
const COMMENT_SEARCH_CHANGED = "rye-search-task-comments-changed";

export function readSearchTaskComments(): boolean {
  try {
    return localStorage.getItem(COMMENT_SEARCH_KEY) === "on";
  } catch {
    return false;
  }
}

export function setSearchTaskComments(on: boolean): void {
  try {
    if (on) localStorage.setItem(COMMENT_SEARCH_KEY, "on");
    else localStorage.removeItem(COMMENT_SEARCH_KEY);
  } catch {
    // Private mode: the change lasts for this page only.
  }
  window.dispatchEvent(new CustomEvent(COMMENT_SEARCH_CHANGED, { detail: on }));
}

/** Whether ⌘K's Tasks also look in comments; follows changes here and in other tabs. */
export function useSearchTaskComments(): boolean {
  const [on, setOn] = useState(readSearchTaskComments);
  useEffect(() => {
    const here = (e: Event) => setOn((e as CustomEvent<boolean>).detail);
    const elsewhere = (e: StorageEvent) => {
      if (e.key === COMMENT_SEARCH_KEY || e.key === null) setOn(readSearchTaskComments());
    };
    window.addEventListener(COMMENT_SEARCH_CHANGED, here);
    window.addEventListener("storage", elsewhere);
    return () => {
      window.removeEventListener(COMMENT_SEARCH_CHANGED, here);
      window.removeEventListener("storage", elsewhere);
    };
  }, []);
  return on;
}

// ---------------------------------------------------------------------------
// Runs: a task given to Rye or an agent runs on the server, in a chat of its own
// ---------------------------------------------------------------------------

/** Run again: a fresh run of a task that has an agent on it and nothing going. */
export async function runTask(id: number): Promise<Task> {
  const { task } = await call<{ task: Task }>(`/${id}/run`, { method: "POST", headers: JSON_HEADERS });
  put(task);
  return task;
}

/** Stops the task's run, wherever it stands. */
export async function stopTask(id: number): Promise<Task> {
  const { task } = await call<{ task: Task }>(`/${id}/stop`, { method: "POST", headers: JSON_HEADERS });
  put(task);
  return task;
}

/** The task's runs, newest first. */
export async function taskRuns(id: number, signal?: AbortSignal): Promise<TaskRun[]> {
  return (await call<{ runs: TaskRun[] }>(`/${id}/runs`, { signal })).runs;
}

/** The task a chat is a run of, from the tab's list (the chat link the run added to it). */
export function taskOfRunChat(tasks: readonly Task[], chatId: string | undefined): Task | undefined {
  if (!chatId) return undefined;
  return tasks.find((task) => task.links.some((link) => link.type === "chat" && link.run !== undefined && link.ref === chatId));
}

/**
 * Opens a run's chat. The tab's chat list may not have heard of it yet (the server made it), so it goes through
 * the app's "open a chat by id" (App.tsx re-reads its list first). False when the chat is gone: the user deleted it.
 */
export async function openRunChat(chatId: string): Promise<boolean> {
  try {
    const res = await fetch(`/chat/history/${encodeURIComponent(chatId)}`);
    if (res.status === 404) return false;
  } catch {
    // Offline: let the app try, and say what it can't load.
  }
  window.dispatchEvent(new CustomEvent("rye:open-chat", { detail: { chatId } }));
  return true;
}

let serverRunning: ReadonlySet<string> = new Set();
/** The next list fetched says which chats are being worked in (see `refreshTasks`). */
let deriveRunning = true;
const runningListeners = new Set<() => void>();

function setServerRunning(ids: readonly string[]) {
  if (ids.length === serverRunning.size && ids.every((id) => serverRunning.has(id))) return;
  serverRunning = new Set(ids);
  for (const l of runningListeners) l();
}

/**
 * The chats the server is working in right now (a task's run). Such a chat is busy in every tab, as one another
 * tab runs is: it shows as working, and can't be sent into until the turn ends.
 */
export function useServerRunningChats(): ReadonlySet<string> {
  return useSyncExternalStore(
    (listener) => {
      runningListeners.add(listener);
      return () => { runningListeners.delete(listener); };
    },
    () => serverRunning,
  );
}

/**
 * A turn this tab was following has ended, so its chat isn't busy, whatever was last heard: the stream's own end
 * and the server's event travel separately, and the reply must not show as still being written for a moment.
 */
export function settleServerRun(chatId: string): void {
  if (serverRunning.has(chatId)) setServerRunning([...serverRunning].filter((id) => id !== chatId));
}

type RunChatListener = (chatId: string) => void;
const runChatListeners = new Set<RunChatListener>();
/** Calls `listener` when the server wrote to a chat it runs (a new step, a question, its end): the chat list is stale. */
export function onRunChatChanged(listener: RunChatListener): () => void {
  runChatListeners.add(listener);
  return () => { runChatListeners.delete(listener); };
}

type RunNoticeListener = (notice: TaskRunNotice, leader: boolean) => void;
const runNoticeListeners = new Set<RunNoticeListener>();
/** Calls `listener` when a run needs the user, finished or failed; `leader` as for reminders. */
export function onRunNotice(listener: RunNoticeListener): () => void {
  runNoticeListeners.add(listener);
  return () => { runNoticeListeners.delete(listener); };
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
  } else if (event.type === "chats") {
    setServerRunning(event.running);
    for (const listener of runChatListeners) listener(event.chatId);
  } else if (event.type === "run_notice") {
    refreshSoon();
    for (const listener of runNoticeListeners) listener(event.notice, leader);
  } else if (event.type === "mcp") {
    // Not a task: an MCP server's state changed. Views that show it follow the `mcp` sync topic.
    announceServerChange("mcp");
  }
}

let retryMs = 2_000;

/** The server says it is alive every 10 s (a `ping`); a stream silent for this long is taken for dead. */
const SILENT_MS = 25_000;

function connect() {
  const source = new EventSource("/tasks/events");
  let heard = Date.now();
  // A stream can die without the browser hearing of it: a dev proxy keeps the page's side open when Rye
  // restarts behind it. Nothing would arrive again, and no other tab would take over (this one holds the lock).
  const watchdog = window.setInterval(() => {
    if (Date.now() - heard < SILENT_MS) return;
    window.clearInterval(watchdog);
    source.close();
    connect();
  }, 5_000);
  source.onmessage = (e) => {
    heard = Date.now();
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
  source.onopen = () => {
    heard = Date.now();
    retryMs = 2_000;
    deriveRunning = true;
    if (state.loaded) refreshSoon();
    // Whatever was announced while the stream was down (Rye restarting reconnects every MCP server) was missed.
    const mcp: TaskEvent = { type: "mcp" };
    channel?.postMessage(mcp);
    handle(mcp, true);
  };
  // The browser reconnects a stream that drops, but gives up for good when the answer isn't a stream at all,
  // which is what a proxy says while Rye restarts. This tab holds the lock, so no other tab would take over:
  // it tries again itself, a little later each time.
  source.onerror = () => {
    if (source.readyState !== EventSource.CLOSED) return;
    window.clearInterval(watchdog);
    window.setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 30_000);
  };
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
