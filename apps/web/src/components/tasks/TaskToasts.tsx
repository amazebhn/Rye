import React, { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Bell, CircleAlert, CircleCheck, ListPlus, MessageCircleQuestion, Trash2, X } from "lucide-react";
import { isClosed, type TaskReminder, type TaskRunNotice } from "@rye/shared";
import { notifyReminders, notifyServerRun, type ReminderNotice } from "../../utils/notifications";
import { openAppPath, PANEL_PATHS, taskPath } from "../../utils/routes";
import { clockLabel, currentTasks, dayLabel, followTaskEvents, onRunNotice as onRunNoticeEvent, openRunChat, subscribeTasks, updateTask } from "../../utils/tasksApi";

/*
 * Tasks' small notices in the window's corner (the folder toast's place and look), and the tab's end of reminders:
 *
 * - **A reminder that comes due** shows here in every open tab, whatever the notification settings, so one is
 *   never lost for want of a permission: the task, when it was due if it is late, and Done / Open. It stays until
 *   it is answered. The tab that leads the task event stream (utils/tasksApi.ts) also shows the desktop
 *   notification, when those are on (Settings → General → Notifications → Reminders).
 * - **"Deleted" with Undo**, for a few seconds after a task is deleted (the server keeps it for a week).
 * - **A task's run that needs you, finished or failed** (a task given to Rye or an agent runs on the server): who,
 *   which task, the question or the outcome, with Answer / Open. A question stays until it is answered.
 *
 * More than three reminders at once (the computer was asleep) are one notice, not a stack.
 */

/**
 * Lift the notices above a chat composer only when one is really under them: a docked composer (not Home's or a
 * compact one) that is drawn, has size, and spans the notices' column. The lift is its top edge plus a 12px gap,
 * set as `--task-toast-bottom` on the region; with none, the CSS default (the corner) applies. It used to be a
 * fixed 152px whenever such a composer existed anywhere in the page, hidden or off to the side, which left a
 * notice floating halfway up a page with no composer under it. Measured only while a notice shows.
 */
function useComposerClearance(regionRef: React.RefObject<HTMLDivElement>, active: boolean) {
  useLayoutEffect(() => {
    const region = regionRef.current;
    if (!region || !active) return;
    let frame = 0;
    let last = "";
    const watched = new Set<Element>();
    const resize = new ResizeObserver(() => schedule());
    function measure() {
      const box = region!.getBoundingClientRect();
      let lift = 0;
      for (const el of document.querySelectorAll(".input-bar-wrap:not(.input-bar-wrap--hero):not(.input-bar-wrap--compact)")) {
        if (!watched.has(el)) {
          watched.add(el);
          resize.observe(el);
        }
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.right <= box.left || rect.left >= box.right) continue;
        if (rect.top >= window.innerHeight || rect.bottom <= 0) continue;
        if ((el as HTMLElement).closest("[hidden], [inert], .chat-search-overlay")) continue;
        lift = Math.max(lift, Math.round(window.innerHeight - rect.top + 12));
      }
      const value = lift > 0 ? `${lift}px` : "";
      if (value === last) return;
      last = value;
      if (value) region!.style.setProperty("--task-toast-bottom", value);
      else region!.style.removeProperty("--task-toast-bottom");
    }
    function schedule() {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    }
    measure();
    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden", "style"] });
    window.addEventListener("resize", schedule);
    return () => {
      window.cancelAnimationFrame(frame);
      resize.disconnect();
      mutations.disconnect();
      window.removeEventListener("resize", schedule);
      region.style.removeProperty("--task-toast-bottom");
    };
  }, [regionRef, active]);
}

interface ToastAction {
  label: string;
  onClick: () => void;
  primary?: boolean;
}

interface Toast {
  key: string;
  icon: "bell" | "trash" | "plus" | "wait" | "done" | "alert";
  title: string;
  /** A muted second line. */
  detail?: string;
  actions: ToastAction[];
  /** Goes by itself after this long; without it, it stays until dismissed. */
  timeoutMs?: number;
  /** The page that shows what the notice is about (a run's chat): opening it there answers the notice. */
  path?: string;
}

const ICONS = { bell: Bell, trash: Trash2, plus: ListPlus, wait: MessageCircleQuestion, done: CircleCheck, alert: CircleAlert } as const;
const MAX_SHOWN = 4;
const STACK_MAX = 3;

let toasts: Toast[] = [];
const listeners = new Set<() => void>();
const timers = new Map<string, number>();
/** When each notice went up: the list a notice is checked against may be a moment older than the notice. */
const shownAt = new Map<string, number>();

function emit() {
  for (const l of listeners) l();
}

export function dismissTaskToast(key: string): void {
  window.clearTimeout(timers.get(key));
  timers.delete(key);
  if (!toasts.some((t) => t.key === key)) return;
  toasts = toasts.filter((t) => t.key !== key);
  emit();
}

/** Shows a notice (replacing one with the same key). */
export function showTaskToast(toast: Toast): void {
  window.clearTimeout(timers.get(toast.key));
  shownAt.set(toast.key, Date.now());
  toasts = [...toasts.filter((t) => t.key !== toast.key), toast];
  if (toast.timeoutMs) timers.set(toast.key, window.setTimeout(() => dismissTaskToast(toast.key), toast.timeoutMs));
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** "3:00 PM" for a time today, "Mon 3:00 PM" otherwise. */
function dueText(remindAt: number, now: number, timeZone: string): string {
  const day = dayLabel(remindAt, now, timeZone);
  return day === "Today" ? clockLabel(remindAt, timeZone) : `${day} ${clockLabel(remindAt, timeZone)}`;
}

function onReminders(reminders: TaskReminder[], leader: boolean) {
  if (reminders.length === 0) return;
  const now = Date.now();
  const { timeZone } = currentTasks();
  const late = reminders.some((r) => r.late);

  if (reminders.length > STACK_MAX) {
    const names = `${reminders.slice(0, STACK_MAX).map((r) => r.task.title).join(" · ")} and ${reminders.length - STACK_MAX} more`;
    const title = `${reminders.length} reminders${late ? " came due while you were away" : ""}`;
    if (leader) notifyReminders([{ taskId: reminders[0].task.id, title, body: names }], () => openAppPath(PANEL_PATHS.tasks));
    const key = `reminders-${now}`;
    showTaskToast({
      key,
      icon: "bell",
      title,
      detail: names,
      actions: [
        { label: "Open Tasks", primary: true, onClick: () => { dismissTaskToast(key); openAppPath(PANEL_PATHS.tasks); } },
        { label: "Dismiss", onClick: () => dismissTaskToast(key) },
      ],
    });
    return;
  }

  const notices: ReminderNotice[] = [];
  for (const { task, remindAt, late: isLate } of reminders) {
    const detail = isLate ? `Reminder · was due ${dueText(remindAt, now, timeZone)}` : "Reminder";
    notices.push({ taskId: task.id, title: isLate ? "Reminder (late)" : "Reminder", body: isLate ? `${task.title} · was due ${dueText(remindAt, now, timeZone)}` : task.title });
    const key = `reminder-${task.id}`;
    showTaskToast({
      key,
      icon: "bell",
      title: task.title,
      detail,
      actions: [
        { label: "Done", primary: true, onClick: () => { dismissTaskToast(key); void updateTask(task.id, { status: "done" }).catch(() => {}); } },
        { label: "Open", onClick: () => { dismissTaskToast(key); openAppPath(taskPath(task.id)); } },
      ],
    });
  }
  if (leader) notifyReminders(notices, (id) => openAppPath(taskPath(id)));
}

const RUN_KIND = { waiting: "waiting", done: "reply", failed: "error" } as const;

/**
 * A task's run needs the user, finished or failed. Every tab shows the notice in its corner, except one that
 * has the run's chat on screen (it can see for itself); the leading tab also shows the desktop notification,
 * unless some tab is looking at the chat.
 */
function onRunNotice(notice: TaskRunNotice, leader: boolean) {
  const chatPath = `/c/${encodeURIComponent(notice.chatId)}`;
  if (leader) void notifyServerRun({ chatId: notice.chatId, kind: RUN_KIND[notice.kind], title: `${notice.by} · ${notice.title}`, body: notice.body });
  const key = `run-${notice.taskId}`;
  if (window.location.pathname === chatPath && !document.hidden) {
    dismissTaskToast(key);
    return;
  }
  const openChat = () => {
    dismissTaskToast(key);
    void openRunChat(notice.chatId);
  };
  const openTask = () => {
    dismissTaskToast(key);
    openAppPath(taskPath(notice.taskId));
  };
  showTaskToast({
    key,
    path: chatPath,
    icon: notice.kind === "waiting" ? "wait" : notice.kind === "done" ? "done" : "alert",
    title: notice.kind === "waiting" ? `${notice.by} needs you` : notice.kind === "done" ? `${notice.by} finished “${notice.title}”` : `${notice.by} couldn't finish “${notice.title}”`,
    detail: notice.kind === "waiting" ? `${notice.title}: ${notice.body}` : notice.body,
    actions: notice.kind === "waiting"
      ? [{ label: "Answer", primary: true, onClick: openChat }, { label: "Open task", onClick: openTask }]
      : [{ label: "Open task", primary: true, onClick: openTask }, { label: "Open chat", onClick: openChat }],
    // A question stays until it is answered; an ending goes by itself.
    ...(notice.kind === "waiting" ? {} : { timeoutMs: 12_000 }),
  });
}

/** Mounted once, in App: follows the server's task events in this tab and draws the notices. */
export default function TaskToasts() {
  const shown = useSyncExternalStore(subscribe, () => toasts);
  useEffect(() => followTaskEvents(onReminders), []);
  useEffect(() => onRunNoticeEvent(onRunNotice), []);
  // Going to a run's chat, however one gets there, is seeing what its notice says.
  useEffect(() => {
    const seen = (path: string) => {
      for (const toast of toasts) if (toast.path === path) dismissTaskToast(toast.key);
    };
    const onNavigate = () => seen(window.location.pathname);
    // The app's "open this chat" (a card's Answer, a link in the sheet) changes the address without a popstate.
    const onOpenChat = (e: Event) => {
      const chatId = (e as CustomEvent<{ chatId?: string }>).detail?.chatId;
      if (chatId) seen(`/c/${encodeURIComponent(chatId)}`);
    };
    window.addEventListener("popstate", onNavigate);
    window.addEventListener("rye:open-chat", onOpenChat);
    return () => {
      window.removeEventListener("popstate", onNavigate);
      window.removeEventListener("rye:open-chat", onOpenChat);
    };
  }, []);
  // A reminder answered somewhere else (ticked off in the list, in another tab, deleted) needs no notice here.
  useEffect(() => subscribeTasks(() => {
    const { tasks, loaded } = currentTasks();
    if (!loaded) return;
    for (const toast of toasts) {
      const id = /^reminder-(\d+)$/.exec(toast.key)?.[1];
      // A run's question that was answered (or whose run was stopped) is no longer waiting for anyone.
      const asked = toast.icon === "wait" ? /^run-(\d+)$/.exec(toast.key)?.[1] : undefined;
      if (asked !== undefined && Date.now() - (shownAt.get(toast.key) ?? 0) > 2_000) {
        const task = tasks.find((t) => t.id === Number(asked));
        if (!task || task.run?.state !== "waiting") dismissTaskToast(toast.key);
      }
      if (id === undefined) continue;
      const task = tasks.find((t) => t.id === Number(id));
      if (!task || isClosed(task)) dismissTaskToast(toast.key);
    }
  }), []);
  const visible = shown.slice(-MAX_SHOWN);
  const regionRef = useRef<HTMLDivElement>(null);
  useComposerClearance(regionRef, visible.length > 0);
  return (
    <div ref={regionRef} className="task-toast-region" role="status" aria-live="polite">
      {visible.map((toast) => (
        <div key={toast.key} className="folder-toast task-toast" role="group" aria-label={toast.title}>
          {React.createElement(ICONS[toast.icon], { size: 16, className: "folder-toast-icon", "aria-hidden": true })}
          <div className="folder-toast-body">
            <p className="folder-toast-text task-toast-title">{toast.title}</p>
            {toast.detail && <span className="folder-toast-countdown task-toast-detail">{toast.detail}</span>}
          </div>
          <button type="button" className="icon-btn faint task-toast-close" onClick={() => dismissTaskToast(toast.key)} aria-label="Dismiss" title="Dismiss">
            <X size={14} aria-hidden="true" />
          </button>
          <div className="folder-toast-actions">
            {toast.actions.map((action) => (
              <button key={action.label} type="button" className={`btn btn--sm ${action.primary ? "btn--primary" : "btn--ghost"}`} onClick={action.onClick}>
                {action.label}
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
