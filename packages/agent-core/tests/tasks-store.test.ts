import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { checklistItems, checklistProgress, dayKey, findTaskRefs, formatTaskRef, groupTasks, parseTaskRef, suggestTasks, taskGroup, taskIsLate, toggleChecklistItem, typedTaskRef, zoneParts, zonedEpoch, type Task } from "@rye/shared";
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

    const notes = "Before the trip:\n- [ ] book flights\n- [x] renew passport\n```\n- [ ] in code\n```\n1. [ ] pack";
    expect(checklistItems(notes)).toEqual([
      { line: 1, checked: false, text: "book flights" },
      { line: 2, checked: true, text: "renew passport" },
      { line: 6, checked: false, text: "pack" },
    ]);
    // Ticking one changes only its box; a line that isn't an item is left alone.
    expect(toggleChecklistItem(notes, 1)).toBe(notes.replace("- [ ] book flights", "- [x] book flights"));
    expect(toggleChecklistItem(notes, 2)).toBe(notes.replace("- [x] renew", "- [ ] renew"));
    expect(toggleChecklistItem(notes, 6)).toBe(notes.replace("1. [ ] pack", "1. [x] pack"));
    expect(toggleChecklistItem(notes, 0)).toBe(notes);
    expect(toggleChecklistItem(notes, 4)).toBe(notes);
    expect(toggleChecklistItem(notes, 99)).toBe(notes);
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
      "completed_at", "deleted_at", "number", "priority",
    ]));
    expect(store.columns("task_activity")).toEqual(["id", "task_id", "at", "actor", "action", "changes"]);
    expect(store.columns("task_comments")).toEqual(["id", "task_id", "author", "body", "at", "edited_at", "deleted_at"]);
    store.close();
  }));

  test("schema 3 adds priority and comments to a database from before, keeping its rows", tasks((t) => {
    const service = t.service();
    service.create({ title: "Old" });
    service.close();
    // A version 2 database: no priority column, no comments table.
    const raw = new Database(t.dbPath);
    raw.exec("ALTER TABLE tasks DROP COLUMN priority");
    raw.exec("DROP TABLE task_comments");
    raw.exec("UPDATE meta SET value = '2' WHERE key = 'schema_version'");
    raw.close();
    const store = new TaskStore(t.dbPath);
    expect(store.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(store.list()).toMatchObject([{ title: "Old", priority: "none", comments: 0, commentsAt: 0 }]);
    store.close();
  }));

  test("a day's tasks list the more pressing first; days and the rest keep their order", tasks((t) => {
    const service = t.service();
    service.create({ title: "Today 9", remindAt: wall("2026-12-08 09:00") });
    service.create({ title: "Today 17 urgent", remindAt: wall("2026-12-08 17:00"), priority: "urgent" });
    service.create({ title: "Today all day high", dueAt: wall("2026-12-08"), dueAllDay: true, priority: "high" });
    service.create({ title: "Friday low", dueAt: wall("2026-12-11"), dueAllDay: true, priority: "low" });
    service.create({ title: "Thursday", dueAt: wall("2026-12-10"), dueAllDay: true });
    service.create({ title: "Undated" });
    service.create({ title: "Undated medium", priority: "medium" });
    const groups = groupTasks(service.list().tasks, t.clock.now, NY).map((g) => [g.id, g.tasks.map((x) => x.title)]);
    expect(groups).toEqual([
      ["today", ["Today 17 urgent", "Today all day high", "Today 9"]],
      ["week", ["Thursday", "Friday low"]],
      ["none", ["Undated medium", "Undated"]],
    ]);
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

describe("tasks: numbers (T-12)", () => {
  test("a reference is read from T-12, t12 and #T-12, and nothing else", () => {
    expect(formatTaskRef(12)).toBe("T-12");
    expect(formatTaskRef({ number: 7 })).toBe("T-7");
    for (const [text, number] of [["T-12", 12], ["t-12", 12], ["t12", 12], ["T12", 12], ["#T-12", 12], ["#t12", 12], ["  T-3 ", 3], ["T-007", 7], ["T-1234567", 1234567]] as const) {
      expect(parseTaskRef(text)).toBe(number);
    }
    for (const text of ["", "12", "#12", "T-", "T-0", "T-00", "T--12", "T 12", "T-12a", "aT-12", "T-12 now", "TT-12", "T-12345678", "T-1.5", "T-−1", "task 12", "##T-12"]) {
      expect(parseTaskRef(text)).toBeNull();
    }
  });

  test("references in running text: whole words written T-12", () => {
    const found = (text: string) => findTaskRefs(text).map((r) => text.slice(r.start, r.end));
    expect(findTaskRefs("See T-12 and (T-3), then T-40.")).toEqual([
      { number: 12, start: 4, end: 8 },
      { number: 3, start: 14, end: 17 },
      { number: 40, start: 25, end: 29 },
    ]);
    expect(found("T-1")).toEqual(["T-1"]);
    expect(found("**T-12**: done; T-13, T-14/T-15")).toEqual(["T-12", "T-13", "T-14", "T-15"]);
    // Not a task: lower case in prose, part of a longer word or code, a range of numbers, T-0.
    expect(found("t-12 t12 ST-12 UT-12 T-12a T-12_x T-12-3 xT-12 T-0 T- 12 T-12345678 T-shirt -T-12 _T-12")).toEqual([]);
  });

  test("a task being typed in a message: # at the start of a word, or T-", () => {
    // "#" opens the list at once; what follows on the line narrows it.
    expect(typedTaskRef("#")).toEqual({ via: "#", query: "", length: 1 });
    expect(typedTaskRef("where are we on #")).toEqual({ via: "#", query: "", length: 1 });
    expect(typedTaskRef("#12")).toEqual({ via: "#", query: "12", length: 3 });
    expect(typedTaskRef("is #T-12")).toEqual({ via: "#", query: "T-12", length: 5 });
    expect(typedTaskRef("see (#invoice")).toEqual({ via: "#", query: "invoice", length: 8 });
    expect(typedTaskRef("#wire fee")).toEqual({ via: "#", query: "wire fee", length: 9 });
    expect(typedTaskRef("#12 ")).toEqual({ via: "#", query: "12 ", length: 4 });
    expect(typedTaskRef("line one\n#in")).toEqual({ via: "#", query: "in", length: 3 });
    // The number itself is the second way in.
    expect(typedTaskRef("T-")).toEqual({ via: "T-", query: "", length: 2 });
    expect(typedTaskRef("is t-1")).toEqual({ via: "T-", query: "1", length: 3 });
    expect(typedTaskRef("see (T-12")).toEqual({ via: "T-", query: "12", length: 4 });
    expect(typedTaskRef("# Heading\nT-3")).toEqual({ via: "T-", query: "3", length: 3 });
    // Code that is closed again is not in the way.
    expect(typedTaskRef("run `ls` then #4")).toEqual({ via: "#", query: "4", length: 2 });
    expect(typedTaskRef("```\nx = 1\n```\n#4")).toEqual({ via: "#", query: "4", length: 2 });

    const never = [
      // A Markdown heading: "#" then a space, at any level.
      "# ", "# Heading", "## ", "##", "### Plan", "text\n# ",
      // Not the start of a word, or part of an address or an entity.
      "C#", "issue#3", "a_#x", "https://rye.dev/#top", "&#39", "#a#b",
      // Inside code: an open backtick, an open fence.
      "`#12", "see `x #in", "```\n#12", "```sql\nSELECT 1 -- #1", "``` \n`a` T-1",
      // Gone on too long to be a task, or just not one.
      `#${"x".repeat(41)}`, "", "T", "T-12 ", "T-12a", "ST-1", "the-T-1", "T-shirt", "x_T-1", "T--", "T-12345678", "12",
    ];
    for (const text of never) expect(typedTaskRef(text)).toBeNull();
  });

  test("the tasks offered for what is typed: open ones, a number, or words of a title", tasks((t) => {
    const service = t.service();
    const titles = ["Buy stamps", "Call the bank about the wire fee #money", "Renew the passport", "Send the invoices #money", "Reconcile the invoice ledger", "Plan the 2026 budget"];
    for (const line of titles) service.create({ line });
    for (const letter of "abcdefg") service.create({ title: `Chore ${letter}` });
    service.update(service.getByNumber(2).id, { dueAt: wall("2026-12-08"), dueAllDay: true });
    service.update(service.getByNumber(3).id, { status: "done" });
    const list = service.list().tasks;
    const offered = (query: string, limit?: number) => suggestTasks(list, query, t.clock.now, NY, limit).map((task) => task.number);
    const sorted = (query: string) => offered(query).sort((a, b) => a - b);

    // Nothing to narrow by ("#", "T-", "#T-"): the open tasks in the List's order (due today first), at most 8.
    expect(offered("")[0]).toBe(2);
    expect(offered("")).toHaveLength(8);
    expect(offered("", 20)).toHaveLength(12);
    expect(offered("", 20)).not.toContain(3);
    expect(offered("T-", 20)).toEqual(offered("", 20));
    // A number: exactly it, then the numbers that start with it, lowest first; a done task is found by its number.
    expect(offered("1")).toEqual([1, 10, 11, 12, 13]);
    expect(offered("T-1")).toEqual([1, 10, 11, 12, 13]);
    expect(offered("12")).toEqual([12]);
    expect(offered("t12")).toEqual([12]);
    expect(offered(" T-12 ")).toEqual([12]);
    expect(offered("3")).toEqual([3]);
    expect(offered("1", 2)).toEqual([1, 10]);
    expect(offered("0")).toEqual([]);
    expect(offered("14")).toEqual([]);
    // Bare digits are also words of a title; "T-…" is only ever a number.
    expect(offered("2026")).toEqual([6]);
    expect(offered("T-2026")).toEqual([]);
    // Words: each starts a word of the title, in any order; labels count; open ones before done.
    expect(sorted("invoice")).toEqual([4, 5]);
    expect(offered("inv led")).toEqual([5]);
    expect(offered("wire fee")).toEqual([2]);
    expect(offered("fee wire ")).toEqual([2]);
    expect(offered("BANK")).toEqual([2]);
    expect(sorted("money")).toEqual([2, 4]);
    expect(offered("pass")).toEqual([3]);
    expect(offered("the").at(-1)).toBe(3);
    expect(offered("chore")).toHaveLength(7);
    expect(offered("chore", 3)).toHaveLength(3);
    // Not the middle of a word, and every word must be there.
    expect(offered("voice")).toEqual([]);
    expect(offered("wire zzz")).toEqual([]);
    expect(offered("1 priority")).toEqual([]);
  }));

  test("numbers are given in order and found again", tasks((t) => {
    const service = t.service();
    const a = service.create({ title: "A" });
    const b = service.create({ title: "B" }, "agent-7");
    const c = service.create({ line: "c tomorrow" });
    expect([a.number, b.number, c.number]).toEqual([1, 2, 3]);
    expect(service.list().tasks.map((task) => task.number)).toEqual([3, 2, 1]);
    expect(service.get(b.id).number).toBe(2);
    expect(service.getByNumber(2).title).toBe("B");
    expect(service.find({ number: 3 })?.id).toBe(c.id);
    expect(service.find({ number: 9 })).toBeNull();
    expect(() => service.getByNumber(9)).toThrow("There is no task T-9.");
    // A change never touches it, and it isn't a field a caller can set.
    expect(service.update(b.id, { title: "B2", status: "done" }).number).toBe(2);
    expect(() => service.update(b.id, { number: 5 })).toThrow("Unknown field: number.");
    expect(() => service.create({ title: "D", number: 1 })).toThrow("Unknown field: number.");
  }));

  test("a number is never given out twice, not after a delete, a purge, or the ids starting over", tasks((t) => {
    const service = t.service();
    const a = service.create({ title: "A" });
    const b = service.create({ title: "B" });
    const c = service.create({ title: "C" });
    // Deleted: its number is not free, and it is not found by it.
    service.remove(c.id);
    expect(service.find({ number: 3 })).toBeNull();
    expect(() => service.getByNumber(3)).toThrow("There is no task T-3.");
    expect(service.create({ title: "D" }).number).toBe(4);
    // Restored: the same number as before.
    expect(service.restore(c.id).number).toBe(3);

    // The newest task deleted and purged for good: the next one still doesn't get its number.
    const e = service.create({ title: "E" });
    expect(e.number).toBe(5);
    service.remove(e.id);
    t.clock.now += DELETED_KEEP_MS + HOUR;
    service.scheduler.tick();
    expect(() => service.restore(e.id)).toThrow("There is no deleted task with that id.");
    expect(service.create({ title: "F" }).number).toBe(6);

    // Even if the database handed an id out again, the number would be new: it is counted apart from the rows.
    const f = service.getByNumber(6);
    service.remove(f.id);
    t.clock.now += DELETED_KEEP_MS + HOUR;
    service.scheduler.tick();
    service.close();
    const raw = new Database(t.dbPath);
    raw.exec("DELETE FROM sqlite_sequence WHERE name = 'tasks'");
    expect((raw.query("SELECT value FROM meta WHERE key = 'last_task_number'").get() as { value: string }).value).toBe("6");
    raw.close();
    const again = t.service();
    const g = again.create({ title: "G" });
    // E's old id comes round again (E and F are gone for good), but not E's number, nor F's.
    expect(g.id).toBe(e.id);
    expect(g.number).toBe(7);
    expect(again.list().tasks.map((task) => task.number).sort()).toEqual([1, 2, 3, 4, 7]);
    expect([a.number, b.number]).toEqual([1, 2]);
  }));

  test("tasks from before numbers get theirs by when they were made, deleted ones too, once", tasks((t) => {
    const first = t.service();
    for (const title of ["Third made", "First made", "Deleted, second made", "Fourth made"]) first.create({ title });
    first.remove(3);
    first.close();
    // What an earlier build left: no number column, no count.
    const raw = new Database(t.dbPath);
    raw.exec("DROP INDEX idx_tasks_number");
    raw.exec("ALTER TABLE tasks DROP COLUMN number");
    raw.exec("DELETE FROM meta");
    const at = t.clock.now;
    for (const [id, created] of [[1, at + 3000], [2, at + 1000], [3, at + 2000], [4, at + 3000]]) raw.query("UPDATE tasks SET created_at = ? WHERE id = ?").run(created, id);
    raw.close();

    const service = t.service();
    // Oldest first; two made at the same moment go by id.
    const numbers = () => Object.fromEntries(service.list().tasks.map((task) => [task.title, task.number]));
    expect(numbers()).toEqual({ "First made": 1, "Third made": 3, "Fourth made": 4 });
    expect(service.restore(3)).toMatchObject({ title: "Deleted, second made", number: 2 });
    expect(service.create({ title: "New" }).number).toBe(5);
    const store = new TaskStore(t.dbPath);
    expect(store.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(store.columns("tasks")).toContain("number");
    expect(store.meta("last_task_number")).toBe("5");
    store.close();
    service.close();

    // Opening again changes nothing.
    const later = t.service();
    expect(Object.fromEntries(later.list().tasks.map((task) => [task.title, task.number]))).toEqual({
      "First made": 1, "Deleted, second made": 2, "Third made": 3, "Fourth made": 4, New: 5,
    });
    // A row written without one (an older build still running beside this one) is numbered at the next open.
    later.close();
    const beside = new Database(t.dbPath);
    beside.query("INSERT INTO tasks (title, created_at, updated_at) VALUES ('From the old build', ?, ?)").run(at + 9000, at + 9000);
    beside.close();
    expect(t.service().list().tasks.find((task) => task.title === "From the old build")?.number).toBe(6);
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

  test("reordering isn't activity: a reorder logs nothing, a move to another column logs only its status", tasks((t) => {
    const service = t.service();
    const task = service.create({ title: "Card" });
    const updatedAt = task.updatedAt;
    t.clock.now += MINUTE;
    const moved = service.update(task.id, { position: 5 });
    expect(moved.position).toBe(5);
    expect(moved.updatedAt).toBeGreaterThan(updatedAt);
    service.update(task.id, { position: 2, status: "doing" });
    expect(service.activity(task.id).map((a) => [a.action, Object.keys(a.changes)])).toEqual([
      ["created", []],
      ["updated", ["status"]],
    ]);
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
