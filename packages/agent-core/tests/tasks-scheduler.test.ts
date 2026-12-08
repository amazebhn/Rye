import { describe, expect, test } from "bun:test";
import type { TaskEvent, TaskReminder } from "@rye/shared";
import { appleScriptString, nativeNotifyCommand, plainLine } from "../src/tasks/notify.js";
import { reminderNotices } from "../src/tasks/scheduler.js";
import { DAY, HOUR, MINUTE, awake, fakeTimers, settle, tasks, wall } from "./tasks-test-utils.js";

const reminders = (events: TaskEvent[]): TaskReminder[] => events.flatMap((e) => (e.type === "reminders" ? e.reminders : []));
const brief = (list: TaskReminder[]) => list.map((r) => [r.task.title, r.late]);

describe("reminders: going out when due", () => {
  test("a due reminder goes to the listening tab, on time, once", tasks(async (t) => {
    const service = t.service();
    const tab = t.tab(service);
    await settle();
    const task = service.create({ line: "call the bank in 1 hour" });
    expect(task.remindAt).toBe(t.clock.now + HOUR);
    tab.events.length = 0;

    expect(awake(service, t.clock, 59 * MINUTE + 59_000)).toEqual([]);
    expect(tab.events).toEqual([]);

    t.clock.now += 1_000;
    const fired = service.scheduler.tick();
    expect(brief(fired)).toEqual([["call the bank", false]]);
    expect(fired[0].remindAt).toBe(task.remindAt!);
    expect(tab.events).toEqual([
      { type: "reminders", reminders: fired },
      { type: "changed", ids: [task.id] },
    ]);
    expect(service.get(task.id)).toMatchObject({ remindedAt: t.clock.now, remindLate: false, status: "open" });
    // A tab was listening: the operating system's notifier stays out of it.
    expect(t.notices).toEqual([]);

    // Never twice: not at the next tick, not on a direct check, not much later.
    tab.events.length = 0;
    t.clock.now += 30_000;
    expect(service.scheduler.tick()).toEqual([]);
    expect(service.scheduler.check()).toEqual([]);
    t.clock.now += DAY;
    expect(service.scheduler.tick()).toEqual([]);
    expect(reminders(tab.events)).toEqual([]);
    expect(t.notices).toEqual([]);
    tab.close();
  }));

  test("with no tab listening the server sends a native notification instead", tasks((t) => {
    const service = t.service();
    const task = service.create({ title: "Call the bank", remindAt: t.clock.now + HOUR });
    t.clock.now += HOUR;
    expect(brief(service.scheduler.tick())).toEqual([["Call the bank", false]]);
    expect(t.notices).toEqual([{ title: "Reminder", body: "Call the bank" }]);
    expect(service.get(task.id)).toMatchObject({ remindedAt: t.clock.now, remindLate: false });
    expect(service.activity(task.id).at(-1)).toMatchObject({ action: "reminded", changes: { late: false, via: "native" } });

    t.clock.now += 30_000;
    service.scheduler.tick();
    service.scheduler.check();
    expect(t.notices).toHaveLength(1);
  }));

  test("native only when no tab is listening: a tab that opens later gets nothing sent natively", tasks(async (t) => {
    const service = t.service();
    service.create({ title: "First", remindAt: t.clock.now + HOUR });
    service.create({ title: "Second", remindAt: t.clock.now + 2 * HOUR });
    t.clock.now += HOUR;
    service.scheduler.tick();
    expect(t.notices.map((n) => n.body)).toEqual(["First"]);

    const tab = t.tab(service);
    await settle();
    // The one already sent natively isn't sent again to the tab.
    expect(reminders(tab.events)).toEqual([]);
    t.clock.now += HOUR;
    service.scheduler.tick();
    expect(brief(reminders(tab.events))).toEqual([["Second", false]]);
    expect(t.notices).toHaveLength(1);

    // The tab closes: the next one is the server's again.
    tab.close();
    service.create({ title: "Third", remindAt: t.clock.now + MINUTE });
    t.clock.now += MINUTE;
    service.scheduler.tick();
    expect(t.notices.map((n) => n.body)).toEqual(["First", "Third"]);
  }));

  test("two checks at once, or two servers on one database, send it once", tasks((t) => {
    const a = t.service();
    a.create({ title: "Once", remindAt: t.clock.now + HOUR });
    const b = t.service();
    t.clock.now += HOUR;
    const sent = [...a.scheduler.check(), ...b.scheduler.check(), ...a.scheduler.tick(), ...b.scheduler.tick()];
    expect(brief(sent)).toEqual([["Once", false]]);
    expect(t.notices).toEqual([{ title: "Reminder", body: "Once" }]);
  }));

  test("only open tasks remind; a moved reminder is a new one", tasks((t) => {
    const service = t.service();
    const at = t.clock.now + HOUR;
    const done = service.create({ title: "Done before its time", remindAt: at });
    const cancelled = service.create({ title: "Cancelled", remindAt: at });
    const deleted = service.create({ title: "Deleted", remindAt: at });
    const reopened = service.create({ title: "Reopened in time", remindAt: at });
    const cleared = service.create({ title: "Reminder taken off", remindAt: at });
    const moved = service.create({ title: "Moved", remindAt: at });
    service.update(done.id, { status: "done" });
    service.update(cancelled.id, { status: "cancelled" });
    service.remove(deleted.id);
    service.update(reopened.id, { status: "done" });
    service.update(reopened.id, { status: "open" });
    service.update(cleared.id, { remindAt: null });
    service.update(moved.id, { remindAt: at + HOUR });

    t.clock.now = at;
    expect(brief(service.scheduler.tick())).toEqual([["Reopened in time", false]]);
    t.clock.now = at + HOUR;
    expect(brief(service.scheduler.tick())).toEqual([["Moved", false]]);

    // Set again after it went out: it goes out again at the new time, once.
    service.update(moved.id, { remindAt: at + 2 * HOUR });
    expect(service.get(moved.id).remindedAt).toBeNull();
    t.clock.now = at + 2 * HOUR;
    expect(brief(service.scheduler.tick())).toEqual([["Moved", false]]);
    expect(service.scheduler.tick()).toEqual([]);
    // Finishing a task after its reminder, then reopening it, doesn't remind again.
    service.update(moved.id, { status: "done" });
    service.update(moved.id, { status: "open" });
    t.clock.now += HOUR;
    expect(service.scheduler.tick()).toEqual([]);
    expect(t.notices.map((n) => n.body)).toEqual(["Reopened in time", "Moved", "Moved"]);
  }));

  test("a reminder set in the past goes out at once", tasks((t) => {
    const service = t.service();
    service.create({ title: "Just missed", remindAt: t.clock.now - 10_000 });
    expect(t.notices).toEqual([{ title: "Reminder", body: "Just missed" }]);
  }));
});

describe("reminders: asleep, or Rye not running", () => {
  test("a clock jump is noticed, and what came due in it goes out once, marked late", tasks(async (t) => {
    const service = t.service();
    const tab = t.tab(service);
    await settle();
    service.create({ title: "During the nap", remindAt: t.clock.now + HOUR });
    service.create({ title: "After waking", remindAt: t.clock.now + 4 * HOUR });
    expect(service.scheduler.tick()).toEqual([]);
    tab.events.length = 0;

    // The lid closes for three hours: no ticks, then one that arrives far later than 30 s.
    t.clock.now += 3 * HOUR;
    const fired = service.scheduler.tick();
    expect(brief(fired)).toEqual([["During the nap", true]]);
    expect(t.log).toEqual(["the clock jumped 10800 s (the computer was asleep?): checking reminders"]);
    // The tabs are pinged first, so a connection that died while asleep stops counting.
    expect(tab.events[0]).toEqual({ type: "ping" });
    expect(brief(reminders(tab.events))).toEqual([["During the nap", true]]);
    expect(service.list().tasks.find((task) => task.title === "During the nap")).toMatchObject({ remindLate: true, remindedAt: t.clock.now });

    // Awake from here on: the next one is on time, and no further jump is seen.
    expect(brief(awake(service, t.clock, HOUR))).toEqual([["After waking", false]]);
    expect(t.clock.now).toBe(wall("2026-12-08 10:15") + 4 * HOUR);
    expect(t.log).toHaveLength(1);
    expect(t.notices).toEqual([]);
    tab.close();
  }));

  test("asleep with no tab: one native notice on wake, saying when it was due", tasks((t) => {
    const service = t.service();
    service.create({ title: "Stand-up", remindAt: wall("2026-12-08 11:00") });
    t.clock.now = wall("2026-12-08 13:30");
    service.scheduler.tick();
    // 11:00 is 660 minutes into the day (the test's describeTime).
    expect(t.notices).toEqual([{ title: "Reminder (late)", body: "Stand-up · was due T660" }]);
    t.clock.now += 30_000;
    service.scheduler.tick();
    expect(t.notices).toHaveLength(1);
  }));

  test("a short delay is not late; a minute and a half is", tasks((t) => {
    const service = t.service();
    service.create({ title: "A", remindAt: t.clock.now + HOUR });
    t.clock.now += HOUR + 29_000;
    expect(brief(service.scheduler.tick())).toEqual([["A", false]]);
    service.create({ title: "B", remindAt: t.clock.now + HOUR });
    t.clock.now += HOUR + 90_000;
    expect(brief(service.scheduler.tick())).toEqual([["B", true]]);
  }));

  test("a pile of missed reminders is one native notice, not a stack", tasks((t) => {
    const service = t.service();
    for (const [i, title] of ["One", "Two", "Three", "Four", "Five"].entries()) service.create({ title, remindAt: t.clock.now + (i + 1) * HOUR });
    // A weekend with the lid closed.
    t.clock.now += 2 * DAY;
    const fired = service.scheduler.tick();
    expect(brief(fired)).toEqual([["One", true], ["Two", true], ["Three", true], ["Four", true], ["Five", true]]);
    expect(t.notices).toEqual([{ title: "5 reminders (late)", body: "One · Two · Three and 2 more" }]);
    t.clock.now += 30_000;
    expect(service.scheduler.tick()).toEqual([]);
    expect(t.notices).toHaveLength(1);
  }));

  test("start-up with overdue reminders: they go out once, late, after the tabs had time to reconnect", tasks((t) => {
    const before = t.service();
    before.create({ title: "Missed while stopped", remindAt: t.clock.now + HOUR });
    before.create({ title: "Still to come", remindAt: t.clock.now + DAY });
    before.close();

    // Rye is started again the next morning.
    t.clock.now += 20 * HOUR;
    const timers = fakeTimers();
    const service = t.service({ schedule: true, scheduler: { timers } });
    service.start();
    expect(service.scheduler.started).toBe(true);
    expect(timers.intervals.map((i) => i.ms)).toEqual([30_000]);
    expect(timers.timeouts.map((x) => x.ms)).toEqual([5_000]);
    // Nothing yet: the open tabs get five seconds to reconnect.
    expect(t.notices).toEqual([]);

    t.clock.now += 5_000;
    timers.timeouts[0].fn();
    expect(t.notices).toEqual([{ title: "Reminder (late)", body: "Missed while stopped · was due T675" }]);
    // The next one has a timer of its own, to the millisecond.
    const next = timers.timeouts.filter((x) => !x.cleared).at(-1)!;
    expect(next.ms).toBe(HOUR);

    // The regular tick finds nothing more to send.
    t.clock.now += 30_000;
    timers.intervals[0].fn();
    expect(t.notices).toHaveLength(1);

    service.close();
    expect(timers.intervals[0].cleared).toBe(true);
  }));

  test("start-up: a tab that reconnects in time gets the missed reminder, and the OS none", tasks(async (t) => {
    const before = t.service();
    before.create({ title: "Missed while stopped", remindAt: t.clock.now + HOUR });
    before.close();
    t.clock.now += 20 * HOUR;
    const timers = fakeTimers();
    const service = t.service({ schedule: true, scheduler: { timers } });
    service.start();

    const tab = t.tab(service);
    await settle();
    expect(brief(reminders(tab.events))).toEqual([["Missed while stopped", true]]);
    timers.timeouts[0].fn();
    expect(reminders(tab.events)).toHaveLength(1);
    expect(t.notices).toEqual([]);
    tab.close();
  }));

  test("waking: a connection that died in its sleep doesn't swallow the reminder", tasks(async (t) => {
    const timers = fakeTimers();
    const service = t.service({ schedule: true, scheduler: { timers } });
    service.create({ title: "Nap", remindAt: t.clock.now + HOUR });
    // A tab whose stream breaks on the next write, as a dead socket's does.
    const seen: TaskEvent[] = [];
    const close = service.subscribe((event) => {
      seen.push(event);
      close();
    });
    await settle();
    expect(service.listening).toBe(1);

    t.clock.now += 3 * HOUR;
    timers.intervals[0].fn();
    expect(seen).toEqual([{ type: "ping" }]);
    expect(service.listening).toBe(0);
    // The check waits two seconds for exactly this.
    expect(t.notices).toEqual([]);
    const grace = timers.timeouts.filter((x) => !x.cleared).at(-1)!;
    expect(grace.ms).toBe(2_000);
    t.clock.now += 2_000;
    grace.fn();
    expect(t.notices).toEqual([{ title: "Reminder (late)", body: "Nap · was due T675" }]);
  }));

  test("an awake machine fires on the minute: a timer is armed for the next reminder", tasks((t) => {
    const timers = fakeTimers();
    const service = t.service({ schedule: true, scheduler: { timers } });
    service.create({ title: "Soon", remindAt: t.clock.now + 10 * MINUTE });
    service.create({ title: "Sooner", remindAt: t.clock.now + 4 * MINUTE });
    const live = () => timers.timeouts.filter((x) => !x.cleared && x.ms !== 5_000);
    expect(live().map((x) => x.ms)).toEqual([4 * MINUTE]);

    t.clock.now += 4 * MINUTE;
    live()[0].fn();
    expect(t.notices.map((n) => n.body)).toEqual(["Sooner"]);
    expect(live().at(-1)!.ms).toBe(6 * MINUTE);

    t.clock.now += 6 * MINUTE;
    live().at(-1)!.fn();
    expect(t.notices.map((n) => n.body)).toEqual(["Sooner", "Soon"]);
    // Nothing left to wait for.
    expect(timers.timeouts.at(-1)!.cleared || timers.timeouts.at(-1)!.ms !== 0).toBe(true);
    const armedAfter = timers.timeouts.length;
    service.scheduler.check();
    expect(timers.timeouts.length).toBe(armedAfter);
  }));
});

describe("reminders: when nothing can show them", () => {
  test("no tab and no notifier: held, then given to the next tab that connects", tasks(async (t) => {
    const service = t.service({ notifier: null });
    const task = service.create({ title: "Held", remindAt: t.clock.now + HOUR });
    t.clock.now += 2 * HOUR;
    expect(service.scheduler.tick()).toEqual([]);
    expect(service.scheduler.tick()).toEqual([]);
    expect(service.get(task.id).remindedAt).toBeNull();

    const tab = t.tab(service);
    await settle();
    expect(brief(reminders(tab.events))).toEqual([["Held", true]]);
    expect(service.get(task.id)).toMatchObject({ remindedAt: t.clock.now, remindLate: true });
    // A second tab gets nothing more.
    const second = t.tab(service);
    await settle();
    expect(reminders(second.events)).toEqual([]);
    tab.close();
    second.close();
  }));

  test("a native notice that can't be shown is taken back, not retried every tick, and waits for a tab", tasks(async (t) => {
    const service = t.service();
    t.native.works = false;
    const task = service.create({ title: "Unshown", remindAt: t.clock.now + HOUR });
    t.clock.now += HOUR;
    service.scheduler.tick();
    expect(t.notices).toHaveLength(1);
    expect(service.get(task.id).remindedAt).toBeNull();
    expect(service.activity(task.id).map((a) => a.action)).toEqual(["created"]);

    t.native.works = true;
    t.clock.now += 30_000;
    service.scheduler.tick();
    t.clock.now += 30_000;
    service.scheduler.tick();
    expect(t.notices).toHaveLength(1);

    const tab = t.tab(service);
    await settle();
    expect(brief(reminders(tab.events))).toEqual([["Unshown", false]]);
    expect(service.activity(task.id).map((a) => a.action)).toEqual(["created", "reminded"]);
    tab.close();
  }));

  test("a notifier that fails later (a rejected promise, a false) is taken back too", tasks(async (t) => {
    for (const notifier of [() => Promise.resolve(false), () => Promise.reject(new Error("no display")), () => { throw new Error("spawn failed"); }]) {
      const service = t.service({ notifier });
      const task = service.create({ title: "Unshown", remindAt: t.clock.now + HOUR });
      t.clock.now += HOUR;
      service.scheduler.tick();
      await settle();
      expect(service.get(task.id).remindedAt).toBeNull();
      service.remove(task.id);
      service.close();
    }
  }));
});

describe("reminders: the native notice", () => {
  const reminder = (title: string, late = false): TaskReminder => ({
    task: {
      id: 1, title, notes: "", status: "open", assignee: null, dueAt: null, dueAllDay: false, remindAt: 0, remindedAt: 0, remindLate: late,
      labels: [], links: [], createdBy: "user", position: 0, createdAt: 0, updatedAt: 0, completedAt: null,
    },
    remindAt: 0,
    late,
  });

  test("one each up to three, then a summary", () => {
    const time = () => "3:00 PM";
    expect(reminderNotices([reminder("A"), reminder("B", true)], time).map((n) => n.notice)).toEqual([
      { title: "Reminder", body: "A" },
      { title: "Reminder (late)", body: "B · was due 3:00 PM" },
    ]);
    expect(reminderNotices([reminder("A"), reminder("B"), reminder("C"), reminder("D")], time).map((n) => n.notice)).toEqual([
      { title: "4 reminders", body: "A · B · C and 1 more" },
    ]);
  });

  test("the text can't break out of the AppleScript string", () => {
    expect(appleScriptString('say "hi"')).toBe('"say \\"hi\\""');
    expect(appleScriptString("back\\slash")).toBe('"back\\\\slash"');
    expect(appleScriptString('x" & (do shell script "id") & "')).toBe('"x\\" & (do shell script \\"id\\") & \\""');
    expect(appleScriptString("line\none\r\ttab")).toBe('"line one tab"');
    expect(appleScriptString(`sep${String.fromCharCode(0x2028)}arated${String.fromCharCode(0x2029)}`)).toBe('"sep arated "');
    expect(appleScriptString('ends with a backslash\\')).toBe('"ends with a backslash\\\\"');
    // Every quote in the result is escaped except the two that delimit it.
    const hostile = appleScriptString('"; display dialog "gotcha" --\\"');
    expect(hostile.slice(1, -1).replace(/\\\\/g, "").replace(/\\"/g, "")).not.toContain('"');
  });

  test("the command per platform, as an argument list", () => {
    const notice = { title: "Reminder", body: 'Call "the bank"\nnow' };
    expect(nativeNotifyCommand(notice, "darwin")).toEqual(["osascript", "-e", 'display notification "Call \\"the bank\\" now" with title "Reminder"']);
    expect(nativeNotifyCommand(notice, "linux", () => "/usr/bin/notify-send")).toEqual(["notify-send", "--app-name=Rye", "--", "Reminder", 'Call "the bank" now']);
    expect(nativeNotifyCommand(notice, "linux", () => null)).toBeNull();
    expect(nativeNotifyCommand(notice, "win32")).toBeNull();
    // Long text is cut; an empty title falls back to the app's name.
    const long = nativeNotifyCommand({ title: "", body: "x".repeat(500) }, "linux", () => "/usr/bin/notify-send")!;
    expect(long[3]).toBe("Rye");
    expect(long[4]).toHaveLength(240);
    expect(plainLine("  a \n b  ", 80)).toBe("a b");
  });
});
