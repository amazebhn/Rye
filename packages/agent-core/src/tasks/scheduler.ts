/**
 * Sends reminders when they come due (docs/design/tasks.md §6). Rye runs on the user's machine, so
 * the computer may be asleep, or Rye stopped, at the moment a reminder is set for; every such case
 * is handled here rather than left to a timer.
 *
 * - **It doesn't trust timers across sleep.** What is due is read from `tasks.db` every
 *   `intervalMs` (30 s). A tick that arrives much later than it was scheduled means the machine
 *   slept (or the clock was moved): the scheduler then checks straight away, after first pinging
 *   the open tabs so a connection that died in the meantime isn't counted as a listener. A precise
 *   timer for the next reminder is armed as well, so an awake machine fires on the minute, not up
 *   to 30 s after it.
 * - **Missed reminders fire once, marked late.** One that came due while asleep, or while Rye
 *   wasn't running (the same check runs at start), goes out when it is noticed, with `late` set when
 *   that is `lateAfterMs` or more past its time.
 * - **Nothing fires twice.** A reminder goes out only if `markReminded` could stamp it
 *   (`reminded_at IS NULL` in the same statement), so overlapping checks, the timer and the tick,
 *   and a restart all agree on who sent it.
 * - **Where it goes.** With a tab listening on `/tasks/events` it is an event the tab turns into a
 *   browser notification (the web app decides which one tab shows it). With none listening, the
 *   server shows a native notification (`notifier`). With neither (the platform has no notifier, it
 *   is turned off, or it failed) the reminder is held: it stays pending and goes to the next tab
 *   that connects.
 *
 * The clock, the timers and the notifier are injected. Tests pass `timers: null` and call `tick()`
 * and `check()` themselves; only the server (`TasksService` with `schedule`) starts real timers.
 */

import type { Task, TaskEvent, TaskReminder } from "@rye/shared";
import type { NativeNotice, NativeNotifier } from "./notify.js";
import type { TaskStore } from "./store.js";

export interface SchedulerTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Timers that never keep the process alive. */
export const REAL_TIMERS: SchedulerTimers = {
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** What the scheduler needs from the service that owns it. */
export interface ReminderHost {
  /** The store, or null while no task has ever been made (then there is nothing to check). */
  store(): TaskStore | null;
  /** Tabs listening on `/tasks/events` right now. */
  listeners(): number;
  emit(event: TaskEvent): void;
}

export interface SchedulerOptions {
  now?: () => number;
  /** The server's own notification; null when the platform has none or it is turned off. */
  notifier?: NativeNotifier | null;
  /** null: no timers at all (tests drive `tick` and `check`). */
  timers?: SchedulerTimers | null;
  /** A reminder's time as the user reads it ("3:00 pm", "Mon 3:00 pm"), for a late notice's text. */
  describeTime?: (remindAt: number, now: number) => string;
  intervalMs?: number;
  /** How long past its time a reminder goes out before it is called late. */
  lateAfterMs?: number;
  /** After start, how long open tabs get to reconnect before reminders missed while stopped go out. */
  startDelayMs?: number;
  /** After a wake, how long dead connections get to drop before the check. */
  wakeGraceMs?: number;
  /** Where "the clock jumped" is noted (the server's log). */
  log?: (message: string) => void;
}

/** More reminders than this coming due together become one notice, not a stack of them. */
export const NOTICE_STACK_MAX = 3;

/** The notices for reminders that came due together: one each, or a single summary for a pile of them. */
export function reminderNotices(reminders: TaskReminder[], describeTime: (remindAt: number) => string): Array<{ notice: NativeNotice; reminders: TaskReminder[] }> {
  if (reminders.length > NOTICE_STACK_MAX) {
    const names = reminders.slice(0, NOTICE_STACK_MAX).map((r) => r.task.title).join(" · ");
    const more = reminders.length - NOTICE_STACK_MAX;
    const late = reminders.some((r) => r.late);
    return [{
      notice: { title: `${reminders.length} reminders${late ? " (late)" : ""}`, body: `${names} and ${more} more` },
      reminders,
    }];
  }
  return reminders.map((r) => ({
    notice: r.late
      ? { title: "Reminder (late)", body: `${r.task.title} · was due ${describeTime(r.remindAt)}` }
      : { title: "Reminder", body: r.task.title },
    reminders: [r],
  }));
}

const reminderKey = (task: Pick<Task, "id" | "remindAt">) => `${task.id}:${task.remindAt}`;

export class ReminderScheduler {
  private readonly now: () => number;
  private readonly notifier: NativeNotifier | null;
  private readonly timers: SchedulerTimers | null;
  private readonly describeTime: (remindAt: number, now: number) => string;
  readonly intervalMs: number;
  readonly lateAfterMs: number;
  private readonly startDelayMs: number;
  private readonly wakeGraceMs: number;
  private readonly log: (message: string) => void;

  private running = false;
  private interval: unknown;
  private nextTimer: unknown;
  private graceTimer: unknown;
  private lastTick: number;
  private lastPurge = 0;
  /** Reminders the native notifier couldn't show: not tried natively again, they wait for a tab. */
  private readonly nativeFailed = new Set<string>();

  constructor(private readonly host: ReminderHost, options: SchedulerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.notifier = options.notifier ?? null;
    this.timers = options.timers === undefined ? REAL_TIMERS : options.timers;
    this.describeTime = options.describeTime ?? ((at) => new Date(at).toISOString().slice(11, 16));
    this.intervalMs = options.intervalMs ?? 30_000;
    this.lateAfterMs = options.lateAfterMs ?? 90_000;
    this.startDelayMs = options.startDelayMs ?? 5_000;
    this.wakeGraceMs = options.wakeGraceMs ?? 2_000;
    this.log = options.log ?? ((message) => console.log(`[${new Date().toISOString()}] [tasks] ${message}`));
    this.lastTick = this.now();
  }

  get started(): boolean {
    return this.running;
  }

  /**
   * Begins watching the clock. Reminders that came due while Rye wasn't running go out after
   * `startDelayMs`, so tabs left open across the restart have reconnected and get them (instead of
   * a native notification going out beside an open tab).
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastTick = this.now();
    if (!this.timers) return;
    this.interval = this.timers.setInterval(() => this.tick(), this.intervalMs);
    this.graceTimer = this.timers.setTimeout(() => this.check(), this.startDelayMs);
  }

  stop(): void {
    this.running = false;
    if (!this.timers) return;
    this.timers.clearInterval(this.interval);
    this.timers.clearTimeout(this.nextTimer);
    this.timers.clearTimeout(this.graceTimer);
    this.interval = this.nextTimer = this.graceTimer = undefined;
  }

  /**
   * The regular look at the clock. A gap of two intervals or more since the last one means the
   * machine was asleep (or the clock was set forward): what came due in the gap goes out now, late.
   * Returns what was sent in this call (nothing when the check was put off for the wake grace).
   */
  tick(): TaskReminder[] {
    const now = this.now();
    const gap = now - this.lastTick;
    this.lastTick = now;
    const store = this.host.store();
    if (store && now - this.lastPurge >= 3_600_000) {
      this.lastPurge = now;
      store.purge(now);
    }
    if (gap >= this.intervalMs * 2) {
      this.log(`the clock jumped ${Math.round(gap / 1000)} s (the computer was asleep?): checking reminders`);
      // A tab whose connection died while asleep must not count as listening: writing to it finds out.
      if (this.host.listeners() > 0) this.host.emit({ type: "ping" });
      if (this.timers && this.wakeGraceMs > 0) {
        this.timers.clearTimeout(this.graceTimer);
        this.graceTimer = this.timers.setTimeout(() => this.check(), this.wakeGraceMs);
        return [];
      }
    }
    return this.check();
  }

  /** Sends every reminder that is due and hasn't gone out, and arms the timer for the next one. */
  check(): TaskReminder[] {
    const store = this.host.store();
    if (!store) return [];
    const now = this.now();
    const due = store.dueReminders(now);
    const fired: TaskReminder[] = [];
    if (due.length > 0) {
      const toTabs = this.host.listeners() > 0;
      const candidates = toTabs ? due : this.notifier ? due.filter((task) => !this.nativeFailed.has(reminderKey(task))) : [];
      for (const task of candidates) {
        const remindAt = task.remindAt!;
        const late = now - remindAt >= this.lateAfterMs;
        // The stamp is the claim: only the check that sets it sends the reminder.
        if (!store.markReminded(task.id, remindAt, now, late, toTabs ? "tab" : "native")) continue;
        fired.push({ task: { ...task, remindedAt: now, remindLate: late }, remindAt, late });
      }
      if (fired.length > 0) {
        if (toTabs) {
          this.host.emit({ type: "reminders", reminders: fired });
          this.host.emit({ type: "changed", ids: fired.map((r) => r.task.id) });
        } else {
          this.sendNative(store, fired, now);
        }
      }
    }
    this.arm(store, now);
    return fired;
  }

  private sendNative(store: TaskStore, fired: TaskReminder[], now: number): void {
    const notifier = this.notifier!;
    for (const { notice, reminders } of reminderNotices(fired, (at) => this.describeTime(at, now))) {
      const failed = () => {
        // Couldn't be shown: pending again, and held for the next tab rather than retried every tick.
        for (const r of reminders) {
          this.nativeFailed.add(reminderKey(r.task));
          store.unmarkReminded(r.task.id, now);
        }
      };
      let result: boolean | Promise<boolean>;
      try {
        result = notifier(notice);
      } catch {
        failed();
        continue;
      }
      if (typeof result === "boolean") {
        if (!result) failed();
      } else {
        result.then((ok) => { if (!ok) failed(); }, failed);
      }
    }
  }

  /** A timer for the next reminder still to come, so it fires at its time and not at the next tick. */
  private arm(store: TaskStore, now: number): void {
    if (!this.timers || !this.running) return;
    this.timers.clearTimeout(this.nextTimer);
    this.nextTimer = undefined;
    const next = store.nextReminderAt();
    // One already due is being held for a tab; the tick and the next connection look after it.
    if (next === null || next <= now) return;
    // Long waits are re-armed by the ticks in between (and a timer can't be longer than 2^31 ms).
    this.nextTimer = this.timers.setTimeout(() => this.check(), Math.min(next - now, 3_600_000));
  }
}
