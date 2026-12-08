import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zonedEpoch, type TaskEvent, type TaskReminder } from "@rye/shared";
import type { NativeNotice } from "../src/tasks/notify.js";
import type { SchedulerTimers } from "../src/tasks/scheduler.js";
import { TasksService, type TasksServiceOptions } from "../src/tasks/service.js";

export const NY = "America/New_York";

/** "2026-12-09 15:00" in a zone (New York unless said), as an instant. */
export function wall(text: string, timeZone = NY): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?$/.exec(text);
  if (!m) throw new Error(`bad wall time: ${text}`);
  return zonedEpoch({ year: Number(m[1]), month: Number(m[2]), day: Number(m[3]), hour: Number(m[4] ?? 0), minute: Number(m[5] ?? 0) }, timeZone);
}

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export interface TempTasks {
  /** Where `tasks.db` goes; not created until the first task is. */
  dbPath: string;
  /** The test's clock. Set `clock.now` to move it. */
  clock: { now: number };
  /** Native notices sent so far. */
  notices: NativeNotice[];
  /** What the injected notifier answers (false: it couldn't be shown). */
  native: { works: boolean };
  /** What the scheduler logged ("the clock jumped…"). */
  log: string[];
  /** A service on the test's clock, with no timers and a recording notifier unless told otherwise. */
  service: (options?: Partial<TasksServiceOptions>) => TasksService;
  /** Listens like a tab on `/tasks/events`; `events` fills as they arrive. */
  tab: (service: TasksService) => { events: TaskEvent[]; close: () => void };
}

/**
 * A throwaway data dir under the system temp directory, never the user's. The clock starts at
 * Tuesday 8 December 2026, 10:15 in New York; the notifier only records.
 */
export async function withTasks(fn: (t: TempTasks) => Promise<void> | void): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rye-tasks-test-")));
  const dbPath = join(root, "data", "tasks.db");
  const clock = { now: wall("2026-12-08 10:15") };
  const notices: NativeNotice[] = [];
  const native = { works: true };
  const log: string[] = [];
  const services: TasksService[] = [];
  try {
    await fn({
      dbPath,
      clock,
      notices,
      native,
      log,
      service: (options = {}) => {
        const service = new TasksService({
          dbPath,
          now: () => clock.now,
          timeZone: () => NY,
          notifier: (notice) => {
            notices.push(notice);
            return native.works;
          },
          ...options,
          scheduler: {
            timers: null,
            // Minutes since midnight on the 8th: "T615" is 10:15 that day.
            describeTime: (at) => `T${Math.round((at - wall("2026-12-08")) / MINUTE)}`,
            log: (message) => log.push(message),
            ...options.scheduler,
          },
        });
        services.push(service);
        return service;
      },
      tab: (service) => {
        const events: TaskEvent[] = [];
        const close = service.subscribe((event) => events.push(event));
        return { events, close };
      },
    });
  } finally {
    for (const service of services) service.close();
    rmSync(root, { recursive: true, force: true });
  }
}

/** For `test("…", tasks(async (t) => {…}))`. */
export const tasks = (fn: (t: TempTasks) => Promise<void> | void) => () => withTasks(fn);

/** Timers that only record what was asked for, and run it when told. */
export function fakeTimers(): SchedulerTimers & { timeouts: Array<{ fn: () => void; ms: number; cleared: boolean }>; intervals: Array<{ fn: () => void; ms: number; cleared: boolean }> } {
  const timeouts: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const intervals: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  return {
    timeouts,
    intervals,
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      timeouts.push(entry);
      return entry;
    },
    clearTimeout: (handle) => {
      if (handle) (handle as { cleared: boolean }).cleared = true;
    },
    setInterval: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      intervals.push(entry);
      return entry;
    },
    clearInterval: (handle) => {
      if (handle) (handle as { cleared: boolean }).cleared = true;
    },
  };
}

/**
 * Time passing on an awake machine: the clock moves `ms` on in the scheduler's 30-second steps, with
 * a tick at each. (Moving `clock.now` in one go and ticking once is what a sleeping computer does.)
 * Returns every reminder sent on the way.
 */
export function awake(service: TasksService, clock: { now: number }, ms: number): TaskReminder[] {
  const sent: TaskReminder[] = [];
  const end = clock.now + ms;
  while (clock.now < end) {
    clock.now = Math.min(end, clock.now + service.scheduler.intervalMs);
    sent.push(...service.scheduler.tick());
  }
  return sent;
}

/** Lets a `queueMicrotask` (a new listener's first check) run. */
export const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
