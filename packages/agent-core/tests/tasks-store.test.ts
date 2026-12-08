import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { checklistProgress, dayKey, groupTasks, taskGroup, taskIsLate, zoneParts, zonedEpoch, type Task } from "@rye/shared";
import { DONE_KEEP_MS, TaskError, cleanLabel, describeReminderTime } from "../src/tasks/service.js";
import { DELETED_KEEP_MS, SCHEMA_VERSION, TaskStore } from "../src/tasks/store.js";
import { DAY, HOUR, MINUTE, NY, tasks, wall } from "./tasks-test-utils.js";

describe("the clock in a zone", () => {
  test("wall time to an instant and back, across clock changes", () => {
    expect(zonedEpoch({ year: 2026, month: 12, day: 8, hour: 10, minute: 15 }, NY)).toBe(Date.parse("2026-12-08T15:15:00Z"));
    expect(zonedEpoch({ year: 2026, month: 7, day: 1, hour: 10 }, NY)).toBe(Date.parse("2026-07-01T14:00:00Z"));
    // Spring forward: 02:30 on 8 March doesn't exist and reads as 03:30.
    expect(zonedEpoch({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, NY)).toBe(Date.parse("2026-03-08T07:30:00Z"));
    expect(zonedEpoch({ year: 2026, month: 3, day: 8, hour: 1, minute: 59 }, NY)).toBe(Date.parse("2026-03-08T06:59:00Z"));
    expect(zonedEpoch({ year: 2026, month: 3, day: 8, hour: 3 }, NY)).toBe(Date.parse("2026-03-08T07:00:00Z"));
    // Fall back: 01:30 on 1 November happens twice; the first is meant.
    expect(zonedEpoch({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, NY)).toBe(Date.parse("2026-11-01T05:30:00Z"));
    expect(zonedEpoch({ year: 2026, month: 11, day: 1, hour: 2 }, NY)).toBe(Date.parse("2026-11-01T07:00:00Z"));
    expect(zonedEpoch({ year: 2026, month: 12, day: 8, hour: 9 }, "Asia/Kolkata")).toBe(Date.parse("2026-12-08T03:30:00Z"));
    expect(zonedEpoch({ year: 2026, month: 12, day: 8 }, "UTC")).toBe(Date.parse("2026-12-08T00:00:00Z"));
    // Day overflow is a later day.
    expect(zonedEpoch({ year: 2026, month: 12, day: 32 }, NY)).toBe(zonedEpoch({ year: 2027, month: 1, day: 1 }, NY));

    expect(zoneParts(Date.parse("2026-12-09T04:30:00Z"), NY)).toEqual({ year: 2026, month: 12, day: 8, hour: 23, minute: 30, second: 0, weekday: 2 });
    expect(zoneParts(Date.parse("2026-12-09T05:00:00Z"), NY)).toMatchObject({ day: 9, hour: 0, weekday: 3 });
    expect(dayKey(Date.parse("2026-12-09T04:30:00Z"), NY)).toBe("2026-12-08");
    expect(dayKey(Date.parse("2026-12-09T04:30:00Z"), "Asia/Tokyo")).toBe("2026-12-09");
  });
});

describe("where a task sits in the List", () => {
  const task = (over: Partial<Task>): Task => ({
    id: 1, title: "t", notes: "", status: "open", assignee: null, dueAt: null, dueAllDay: false, remindAt: null, remindedAt: null,
    remindLate: false, labels: [], links: [], createdBy: "user", position: 0, createdAt: 0, updatedAt: 0, completedAt: null, ...over,
  });
  // Tuesday 8 December 2026, 10:15.
  const now = wall("2026-12-08 10:15");
  const group = (over: Partial<Task>, at = now) => taskGroup(task(over), at, NY);

  test("groups by the user's days", () => {
    expect(group({})).toBe("none");
    expect(group({ status: "done", dueAt: wall("2026-12-01"), dueAllDay: true })).toBe("done");
    expect(group({ status: "cancelled" })).toBe("done");
    expect(group({ dueAt: wall("2026-12-07"), dueAllDay: true })).toBe("overdue");
    expect(group({ remindAt: wall("2026-12-07 23:59") })).toBe("overdue");
    expect(group({ dueAt: wall("2026-12-08"), dueAllDay: true })).toBe("today");
    // Timed for earlier today: still Today (but late), not Overdue.
    expect(group({ remindAt: wall("2026-12-08 09:00") })).toBe("today");
    expect(group({ remindAt: wall("2026-12-08 23:59") })).toBe("today");
    expect(group({ remindAt: wall("2026-12-09 00:00") })).toBe("tomorrow");
    expect(group({ dueAt: wall("2026-12-10"), dueAllDay: true })).toBe("week");
    expect(group({ dueAt: wall("2026-12-13"), dueAllDay: true })).toBe("week");
    expect(group({ dueAt: wall("2026-12-14"), dueAllDay: true })).toBe("later");
    // Due decides the day when both are set.
    expect(group({ dueAt: wall("2026-12-14"), dueAllDay: true, remindAt: wall("2026-12-09 09:00") })).toBe("later");
  });

  test("this week ends on Sunday", () => {
    const saturday = wall("2026-12-12 09:00");
    expect(group({ dueAt: wall("2026-12-13"), dueAllDay: true }, saturday)).toBe("tomorrow");
    expect(group({ dueAt: wall("2026-12-14"), dueAllDay: true }, saturday)).toBe("later");
    const sunday = wall("2026-12-13 09:00");
    expect(group({ dueAt: wall("2026-12-14"), dueAllDay: true }, sunday)).toBe("tomorrow");
    expect(group({ dueAt: wall("2026-12-15"), dueAllDay: true }, sunday)).toBe("later");
    const monday = wall("2026-12-14 09:00");
    expect(group({ dueAt: wall("2026-12-20"), dueAllDay: true }, monday)).toBe("week");
    expect(group({ dueAt: wall("2026-12-21"), dueAllDay: true }, monday)).toBe("later");
  });

  test("late: a day before today for a date, the moment for a time", () => {
    expect(taskIsLate(task({ dueAt: wall("2026-12-08"), dueAllDay: true }), now, NY)).toBe(false);
    expect(taskIsLate(task({ dueAt: wall("2026-12-07"), dueAllDay: true }), now, NY)).toBe(true);
    expect(taskIsLate(task({ remindAt: wall("2026-12-08 09:00") }), now, NY)).toBe(true);
    expect(taskIsLate(task({ remindAt: wall("2026-12-08 11:00") }), now, NY)).toBe(false);
    expect(taskIsLate(task({ status: "done", remindAt: wall("2026-12-08 09:00") }), now, NY)).toBe(false);
    expect(taskIsLate(task({}), now, NY)).toBe(false);
  });

  test("groups come in order, each sorted, empty ones left out", () => {
    const list = [
      task({ id: 1, title: "no date, older", position: 2 }),
      task({ id: 2, title: "no date, newer", position: 1 }),
      task({ id: 3, title: "today 3pm", remindAt: wall("2026-12-08 15:00") }),
      task({ id: 4, title: "today all day", dueAt: wall("2026-12-08"), dueAllDay: true }),
      task({ id: 5, title: "overdue", dueAt: wall("2026-12-01"), dueAllDay: true }),
      task({ id: 6, title: "done first", status: "done", completedAt: now - HOUR }),
      task({ id: 7, title: "done later", status: "done", completedAt: now - MINUTE }),
      task({ id: 8, title: "later", dueAt: wall("2027-01-05"), dueAllDay: true }),
    ];
    expect(groupTasks(list, now, NY).map((g) => [g.id, g.tasks.map((t) => t.id)])).toEqual([
      ["overdue", [5]],
      ["today", [4, 3]],
      ["later", [8]],
      ["none", [2, 1]],
      ["done", [7, 6]],
    ]);
  });

  test("a checklist in the notes counts as subtasks", () => {
    expect(checklistProgress("")).toBeNull();
    expect(checklistProgress("Just words.\n- a plain item")).toBeNull();
    expect(checklistProgress("- [ ] one\n- [x] two\n  * [X] three\n1. [ ] four")).toEqual({ done: 2, total: 4 });
    expect(checklistProgress("```\n- [ ] in code\n```\n- [x] real")).toEqual({ done: 1, total: 1 });
  });
});

describe("tasks: off until used", () => {
  test("looking creates nothing", tasks((t) => {
    const service = t.service();
    expect(service.list()).toEqual({ tasks: [], labels: [], timeZone: NY });
    expect(() => service.get(1)).toThrow(TaskError);
    expect(service.scheduler.check()).toEqual([]);
    expect(service.scheduler.tick()).toEqual([]);
    service.start();
    expect(service.used).toBe(false);
    expect(existsSync(t.dbPath)).toBe(false);
    // Reading a line stores nothing either.
    expect(service.parse("call bank tomorrow 3pm").remindAt).toBe(wall("2026-12-09 15:00"));
    expect(existsSync(t.dbPath)).toBe(false);
    // A refused create doesn't make the database.
    expect(() => service.create({ title: "   " })).toThrow("A task needs a title.");
    expect(() => service.create({})).toThrow("A task needs a title.");
    expect(existsSync(t.dbPath)).toBe(false);

    service.create({ title: "First" });
    expect(existsSync(t.dbPath)).toBe(true);
    expect(service.used).toBe(true);
  }));

  test("the scheduler starts with the database, and only when asked to", tasks((t) => {
    const quiet = t.service();
    quiet.create({ title: "A" });
    expect(quiet.scheduler.started).toBe(false);
    quiet.close();

    const scheduled = t.service({ schedule: true });
    expect(scheduled.scheduler.started).toBe(false);
    scheduled.start();
    expect(scheduled.scheduler.started).toBe(true);
  }));
});

describe("tasks: the store", () => {
  test("the schema has every column, the later phases' too, and a version", tasks((t) => {
    t.service().create({ title: "A" });
    const store = new TaskStore(t.dbPath);
    expect(store.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(store.columns("tasks")).toEqual(expect.arrayContaining([
      "id", "title", "notes", "status", "assignee", "due_at", "due_all_day", "remind_at", "reminded_at", "remind_late", "remind_via",
      "start_at", "repeat_rule", "if_missed", "next_run_at", "labels", "links", "created_by", "position", "created_at", "updated_at",
      "completed_at", "deleted_at",
    ]));
    expect(store.columns("task_activity")).toEqual(["id", "task_id", "at", "actor", "action", "changes"]);
    store.close();
  }));

  test("a database from an older version gains the missing columns and keeps its rows", tasks((t) => {
    t.service().create({ title: "Kept" });
    // What an earlier build might have left: no remind or schedule columns.
    const raw = new Database(t.dbPath);
    for (const column of ["remind_via", "next_run_at", "if_missed"]) raw.exec(`ALTER TABLE tasks DROP COLUMN ${column}`);
    raw.exec("DELETE FROM meta");
    raw.close();
    const store = new TaskStore(t.dbPath);
    expect(store.columns("tasks")).toEqual(expect.arrayContaining(["remind_via", "next_run_at", "if_missed"]));
    expect(store.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(store.list().map((task) => task.title)).toEqual(["Kept"]);
    store.close();
  }));

  test("create: fields, a line, or both; a field wins over the line", tasks((t) => {
    const service = t.service();
    const todo = service.create({ title: "  Buy\tmilk \n" });
    expect(todo).toMatchObject({
      id: 1, title: "Buy milk", notes: "", status: "open", assignee: null, dueAt: null, dueAllDay: false, remindAt: null, remindedAt: null,
      remindLate: false, labels: [], links: [], createdBy: "user", createdAt: t.clock.now, updatedAt: t.clock.now, completedAt: null,
    });

    const reminder = service.create({ line: "call bank tomorrow 3pm #Money" });
    expect(reminder).toMatchObject({ id: 2, title: "call bank", remindAt: wall("2026-12-09 15:00"), dueAt: null, labels: ["money"] });

    const due = service.create({ line: "review PR friday" });
    expect(due).toMatchObject({ title: "review PR", dueAt: wall("2026-12-11"), dueAllDay: true, remindAt: null });

    const both = service.create({ line: "review PR friday #work", title: "Review the PR", labels: ["Urgent!"], notes: "- [ ] read\n- [ ] comment", dueAt: null });
    expect(both).toMatchObject({ title: "Review the PR", dueAt: null, dueAllDay: false, labels: ["work", "urgent"], notes: "- [ ] read\n- [ ] comment" });

    const agent = service.create({ title: "Made by an agent", links: [{ type: "chat", ref: "c1", title: " The\nchat " }] }, "agent-7");
    expect(agent).toMatchObject({ createdBy: "agent-7", links: [{ type: "chat", ref: "c1", title: "The chat" }] });

    // Newest first where nothing else orders them.
    expect(service.list().tasks.map((task) => task.id)).toEqual([5, 4, 3, 2, 1]);
  }));

  test("what is refused", tasks((t) => {
    const service = t.service();
    const id = service.create({ title: "A" }).id;
    const bad = (input: unknown, message: string | RegExp) => {
      expect(() => service.create(input)).toThrow(message);
      if (typeof input === "object" && input !== null && !("line" in input)) expect(() => service.update(id, input)).toThrow(message);
    };
    bad({ title: "x".repeat(301) }, /300 characters/);
    bad({ title: "A", status: "started" }, /status/);
    bad({ title: "A", dueAt: "friday" }, /dueAt/);
    bad({ title: "A", remindAt: -1 }, /remindAt/);
    bad({ title: "A", remindAt: 1.5 }, /remindAt/);
    bad({ title: "A", labels: "work" }, /labels/);
    bad({ title: "A", labels: Array.from({ length: 21 }, (_, i) => `l${i}`) }, /20 labels/);
    bad({ title: "A", links: [{ type: "ftp", ref: "x" }] }, /links/);
    bad({ title: "A", remind_at: 5 }, "Unknown field: remind_at.");
    bad({ title: "A", id: 9 }, "Unknown field: id.");
    bad({ title: "A", createdBy: "someone" }, "Unknown field: createdBy.");
    bad("a string", /object|Expected/i);
    expect(() => service.update(id, { title: "" })).toThrow("A task needs a title.");
    expect(() => service.update(999, { title: "B" })).toThrow("There is no such task.");
    expect(service.list().tasks).toHaveLength(1);
  }));

  test("labels are stored clean", () => {
    expect(cleanLabel("#Work")).toBe("work");
    expect(cleanLabel("  Q4 plan!  ")).toBe("q4-plan");
    expect(cleanLabel("##")).toBe("");
    expect(cleanLabel("été_2026")).toBe("été_2026");
  });

  test("update: closing stamps the time, reopening clears it, a new remind time is pending again", tasks((t) => {
    const service = t.service();
    const tab = t.tab(service);
    const task = service.create({ title: "Call", remindAt: t.clock.now - MINUTE });
    // The past reminder went straight out to the listening tab.
    expect(service.get(task.id).remindedAt).toBe(t.clock.now);

    t.clock.now += HOUR;
    const done = service.update(task.id, { status: "done" });
    expect(done).toMatchObject({ status: "done", completedAt: t.clock.now, updatedAt: t.clock.now });
    t.clock.now += HOUR;
    expect(service.update(task.id, { status: "open" })).toMatchObject({ status: "open", completedAt: null });
    expect(service.update(task.id, { status: "cancelled" })).toMatchObject({ status: "cancelled", completedAt: t.clock.now });

    const moved = service.update(task.id, { status: "open", remindAt: t.clock.now + HOUR });
    expect(moved).toMatchObject({ remindAt: t.clock.now + HOUR, remindedAt: null, remindLate: false });

    // A due day needs its flag; clearing the day clears the flag.
    expect(service.update(task.id, { dueAt: wall("2026-12-11"), dueAllDay: true })).toMatchObject({ dueAt: wall("2026-12-11"), dueAllDay: true });
    expect(service.update(task.id, { dueAt: wall("2026-12-11 15:00") })).toMatchObject({ dueAllDay: false });
    expect(service.update(task.id, { dueAt: wall("2026-12-11"), dueAllDay: true })).toMatchObject({ dueAllDay: true });
    expect(service.update(task.id, { dueAt: null })).toMatchObject({ dueAt: null, dueAllDay: false });
    tab.close();
  }));

  test("a patch that changes nothing is not a change", tasks((t) => {
    const service = t.service();
    const task = service.create({ title: "Same", labels: ["a"] });
    const tab = t.tab(service);
    t.clock.now += HOUR;
    expect(service.update(task.id, { title: "Same", labels: ["A"], notes: "" }).updatedAt).toBe(task.updatedAt);
    expect(tab.events).toEqual([]);
    expect(service.activity(task.id).map((a) => a.action)).toEqual(["created"]);
    tab.close();
  }));

  test("list: the last 30 days' done tasks, and the filters", tasks((t) => {
    const service = t.service();
    const old = service.create({ title: "Done long ago", status: "done" });
    t.clock.now += DONE_KEEP_MS + DAY;
    const recent = service.create({ title: "Done lately #home", status: "done", labels: ["home"] });
    const open = service.create({ title: "Paint the fence", notes: "Use the green paint", labels: ["home", "garden"] });
    const other = service.create({ title: "File taxes", labels: ["money"] });

    expect(service.list().tasks.map((task) => task.id)).toEqual([other.id, open.id, recent.id]);
    expect(service.list({ doneSince: 0 }).tasks.map((task) => task.id)).toContain(old.id);
    expect(service.list({ status: "open" }).tasks.map((task) => task.id)).toEqual([other.id, open.id]);
    expect(service.list({ status: "done" }).tasks.map((task) => task.id)).toEqual([recent.id]);
    expect(service.list({ label: "#Home" }).tasks.map((task) => task.id)).toEqual([open.id, recent.id]);
    expect(service.list({ q: "green FENCE" }).tasks.map((task) => task.id)).toEqual([open.id]);
    expect(service.list({ q: "#money" }).tasks.map((task) => task.id)).toEqual([other.id]);
    expect(service.list({ q: "nothing like it" }).tasks).toEqual([]);
    // Labels count every task that isn't deleted, most used first.
    expect(service.list().labels).toEqual([{ label: "home", count: 2 }, { label: "garden", count: 1 }, { label: "money", count: 1 }]);
  }));
});

describe("tasks: delete is soft for a week", () => {
  test("a deleted task leaves every list, can be restored, then is gone", tasks((t) => {
    const service = t.service();
    const keep = service.create({ title: "Keep" });
    const gone = service.create({ title: "Gone", labels: ["x"], remindAt: t.clock.now + HOUR });
    service.remove(gone.id);

    expect(service.list().tasks.map((task) => task.id)).toEqual([keep.id]);
    expect(service.list().labels).toEqual([]);
    expect(() => service.get(gone.id)).toThrow("There is no such task.");
    expect(() => service.update(gone.id, { title: "Back?" })).toThrow("There is no such task.");
    expect(() => service.remove(gone.id)).toThrow("There is no such task.");
    expect(() => service.restore(keep.id)).toThrow("There is no deleted task with that id.");
    // A deleted task's reminder doesn't go out.
    t.clock.now += 2 * HOUR;
    expect(service.scheduler.check()).toEqual([]);
    expect(t.notices).toEqual([]);

    // Still there six days on.
    t.clock.now += 6 * DAY;
    service.scheduler.tick();
    const back = service.restore(gone.id);
    expect(back).toMatchObject({ id: gone.id, title: "Gone", labels: ["x"] });
    expect(service.list().tasks.map((task) => task.id)).toEqual([gone.id, keep.id]);

    // Deleted again and left for more than a week: the hourly purge takes it, and its activity.
    service.update(gone.id, { remindAt: null });
    service.remove(gone.id);
    t.clock.now += DELETED_KEEP_MS - HOUR;
    service.scheduler.tick();
    expect(service.restore(gone.id).id).toBe(gone.id);
    service.remove(gone.id);
    t.clock.now += DELETED_KEEP_MS + HOUR;
    service.scheduler.tick();
    expect(() => service.restore(gone.id)).toThrow("There is no deleted task with that id.");
    const store = new TaskStore(t.dbPath);
    expect(store.count()).toBe(1);
    expect(store.activity(gone.id)).toEqual([]);
    expect(store.activity(keep.id)).toHaveLength(1);
    store.close();
    // Ids are never reused.
    expect(service.create({ title: "New" }).id).toBe(3);
  }));
});

describe("tasks: the activity log", () => {
  test("who changed what, in order", tasks((t) => {
    const service = t.service();
    const task = service.create({ line: "call bank friday #money" });
    t.clock.now += MINUTE;
    service.update(task.id, { title: "Call the bank", notes: "Ask about the fee" });
    t.clock.now += MINUTE;
    service.update(task.id, { labels: ["money", "calls"], dueAt: wall("2026-12-12"), dueAllDay: true }, "agent-7");
    t.clock.now += MINUTE;
    service.update(task.id, { status: "done" });
    t.clock.now += MINUTE;
    service.update(task.id, { status: "open" });
    t.clock.now += MINUTE;
    service.update(task.id, { status: "cancelled" }, "agent-7");
    t.clock.now += MINUTE;
    service.remove(task.id);
    service.restore(task.id);

    const start = wall("2026-12-08 10:15");
    expect(service.activity(task.id).map(({ id: _id, taskId: _task, ...rest }) => rest)).toEqual([
      { at: start, actor: "user", action: "created", changes: {} },
      { at: start + MINUTE, actor: "user", action: "updated", changes: { title: { from: "call bank", to: "Call the bank" }, notes: { from: "", to: "Ask about the fee" } } },
      {
        at: start + 2 * MINUTE,
        actor: "agent-7",
        action: "updated",
        changes: { dueAt: { from: wall("2026-12-11"), to: wall("2026-12-12") }, labels: { from: ["money"], to: ["money", "calls"] } },
      },
      { at: start + 3 * MINUTE, actor: "user", action: "completed", changes: { status: { from: "open", to: "done" } } },
      { at: start + 4 * MINUTE, actor: "user", action: "reopened", changes: { status: { from: "done", to: "open" } } },
      { at: start + 5 * MINUTE, actor: "agent-7", action: "cancelled", changes: { status: { from: "open", to: "cancelled" } } },
      { at: start + 6 * MINUTE, actor: "user", action: "deleted", changes: {} },
      { at: start + 6 * MINUTE, actor: "user", action: "restored", changes: {} },
    ]);
    expect(() => service.activity(999)).toThrow("There is no such task.");
  }));

  test("a reminder going out is logged as Rye's doing", tasks((t) => {
    const service = t.service();
    const task = service.create({ title: "Call", remindAt: t.clock.now + HOUR });
    t.clock.now += HOUR + 10 * MINUTE;
    service.scheduler.tick();
    expect(service.activity(task.id).at(-1)).toMatchObject({ at: t.clock.now, actor: "rye", action: "reminded", changes: { late: true, via: "native" } });
  }));
});

describe("a reminder's time, in words", () => {
  test("today's is a time, another day's has its weekday, in the user's clock", () => {
    const now = wall("2026-12-08 10:15");
    expect(describeReminderTime(wall("2026-12-08 15:00"), now, NY, "12h")).toBe("3:00 PM");
    expect(describeReminderTime(wall("2026-12-08 15:00"), now, NY, "24h")).toBe("15:00");
    expect(describeReminderTime(wall("2026-12-07 09:30"), now, NY, "12h")).toBe("Mon 9:30 AM");
    expect(describeReminderTime(wall("2026-12-08 15:00"), now, "Europe/London", "24h")).toBe("20:00");
  });
});
