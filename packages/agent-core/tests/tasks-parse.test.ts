import { describe, expect, test } from "bun:test";
import { zonedEpoch, type TaskParse } from "@rye/shared";
import { parseTaskLine, parseWhen } from "../src/tasks/parse.js";

const NY = "America/New_York";

/** "2026-12-09 15:00" in a zone, as an instant. */
function wall(text: string, timeZone = NY): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?$/.exec(text);
  if (!m) throw new Error(`bad wall time: ${text}`);
  return zonedEpoch({ year: Number(m[1]), month: Number(m[2]), day: Number(m[3]), hour: Number(m[4] ?? 0), minute: Number(m[5] ?? 0) }, timeZone);
}

interface Expected {
  title: string;
  /** Wall time in the row's zone, or an ISO instant (ending in "Z"). */
  remind?: string;
  due?: string;
  allDay?: boolean;
  labels?: string[];
  past?: boolean;
}

const instant = (text: string | undefined, zone: string) => (text === undefined ? null : text.endsWith("Z") ? Date.parse(text) : wall(text, zone));

function check(now: string, zone: string, rows: Array<[line: string, expected: Expected]>) {
  for (const [line, expected] of rows) {
    test(`${now} ${zone}: ${line}`, () => {
      const read = parseTaskLine(line, { now: wall(now, zone), timeZone: zone });
      const got: Pick<TaskParse, "title" | "remindAt" | "dueAt" | "dueAllDay" | "labels" | "past"> = {
        title: read.title,
        remindAt: read.remindAt,
        dueAt: read.dueAt,
        dueAllDay: read.dueAllDay,
        labels: read.labels,
        past: read.past,
      };
      expect(got).toEqual({
        title: expected.title,
        remindAt: instant(expected.remind, zone),
        dueAt: instant(expected.due, zone),
        dueAllDay: expected.allDay ?? false,
        labels: expected.labels ?? [],
        past: expected.past ?? false,
      });
    });
  }
}

describe("quick add: dates and times", () => {
  // Tuesday 8 December 2026, 10:15 in New York.
  check("2026-12-08 10:15", NY, [
    ["call bank tomorrow 3pm", { title: "call bank", remind: "2026-12-09 15:00" }],
    ["Call the bank tomorrow at 3pm.", { title: "Call the bank", remind: "2026-12-09 15:00" }],
    ["3pm tomorrow call bank", { title: "call bank", remind: "2026-12-09 15:00" }],
    ["at 3pm call bank tomorrow", { title: "call bank", remind: "2026-12-09 15:00" }],
    ["review PR friday", { title: "review PR", due: "2026-12-11", allDay: true }],
    ["review PR on Friday", { title: "review PR", due: "2026-12-11", allDay: true }],
    ["next monday 9:30 standup", { title: "standup", remind: "2026-12-14 09:30" }],
    ["remind me to stretch in 2 hours", { title: "stretch", remind: "2026-12-08 12:15" }],
    ["stretch in 30 min", { title: "stretch", remind: "2026-12-08 10:45" }],
    ["stretch in half an hour", { title: "stretch", remind: "2026-12-08 10:45" }],
    ["check the oven in 2h", { title: "check the oven", remind: "2026-12-08 12:15" }],
    ["send invoice dec 12", { title: "send invoice", due: "2026-12-12", allDay: true }],
    ["send invoice December 12th, 2027", { title: "send invoice", due: "2027-12-12", allDay: true }],
    ["party 12 dec", { title: "party", due: "2026-12-12", allDay: true }],
    ["pay rent on the 1st of january", { title: "pay rent", due: "2027-01-01", allDay: true }],
    ["renew passport 2027-01-05", { title: "renew passport", due: "2027-01-05", allDay: true }],
    ["taxes dec 1", { title: "taxes", due: "2027-12-01", allDay: true }],
    ["movie tonight", { title: "movie", remind: "2026-12-08 20:00" }],
    ["movie tonight 9pm", { title: "movie", remind: "2026-12-08 21:00" }],
    ["finish report eod", { title: "finish report", due: "2026-12-08 17:00" }],
    ["finish report by end of day", { title: "finish report", due: "2026-12-08 17:00" }],
    ["ship it eow", { title: "ship it", due: "2026-12-11 17:00" }],
    ["run tomorrow morning", { title: "run", remind: "2026-12-09 09:00" }],
    ["groceries this evening", { title: "groceries", remind: "2026-12-08 18:00" }],
    ["lunch noon", { title: "lunch", remind: "2026-12-08 12:00" }],
    ["plan q1 next week", { title: "plan q1", due: "2026-12-14", allDay: true }],
    ["check logs in 3 days", { title: "check logs", due: "2026-12-11", allDay: true }],
    ["check logs in a week", { title: "check logs", due: "2026-12-15", allDay: true }],
    ["renew domain in 2 months", { title: "renew domain", due: "2027-02-08", allDay: true }],
    // A time alone is today's while it is still ahead, tomorrow's once it has passed.
    ["dinner 7pm", { title: "dinner", remind: "2026-12-08 19:00" }],
    ["standup 9am", { title: "standup", remind: "2026-12-09 09:00" }],
    ["standup 9:30", { title: "standup", remind: "2026-12-09 09:30" }],
    ["call at 2:30", { title: "call", remind: "2026-12-08 14:30" }],
    ["backup 02:30", { title: "backup", remind: "2026-12-09 02:30" }],
    ["deploy 15:00", { title: "deploy", remind: "2026-12-08 15:00" }],
    ["sync 3:30 pm", { title: "sync", remind: "2026-12-08 15:30" }],
    ["sync 12am", { title: "sync", remind: "2026-12-09 00:00" }],
    ["sync 12pm", { title: "sync", remind: "2026-12-08 12:00" }],
    // "at N" with nothing else to say it's a time: only at the end, beside the date, or after "remind me".
    ["meet sam at 3", { title: "meet sam", remind: "2026-12-08 15:00" }],
    ["tomorrow at 9 call bank", { title: "call bank", remind: "2026-12-09 09:00" }],
    ["remind me at 4 to leave", { title: "leave", remind: "2026-12-08 16:00" }],
    // Today, said explicitly, stays today even when the time has gone.
    ["standup today 9am", { title: "standup", remind: "2026-12-08 09:00", past: true }],
    ["report today", { title: "report", due: "2026-12-08", allDay: true }],
  ]);
});

describe("quick add: reminders and deadlines", () => {
  check("2026-12-08 10:15", NY, [
    // "remind me" makes a day a reminder, in the morning.
    ["remind me friday to water the plants", { title: "water the plants", remind: "2026-12-11 09:00" }],
    ["remind me to water the plants friday", { title: "water the plants", remind: "2026-12-11 09:00" }],
    ["remind me in 3 days to check logs", { title: "check logs", remind: "2026-12-11 09:00" }],
    ["remind me about the demo tomorrow 2pm", { title: "the demo", remind: "2026-12-09 14:00" }],
    // "by" and "due" make a time a deadline, not a reminder.
    ["send invoice by dec 12 5pm #money", { title: "send invoice", due: "2026-12-12 17:00", labels: ["money"] }],
    ["essay due tomorrow 5pm", { title: "essay", due: "2026-12-09 17:00" }],
    ["by friday finish the deck", { title: "finish the deck", due: "2026-12-11", allDay: true }],
    ["finish the deck before friday", { title: "finish the deck", due: "2026-12-11", allDay: true }],
    // Without a time there is nothing to remind at: the line is left alone.
    ["remind me to call mom", { title: "remind me to call mom" }],
  ]);
});

describe("quick add: labels", () => {
  check("2026-12-08 10:15", NY, [
    ["dinner 7pm #home #Family", { title: "dinner", remind: "2026-12-08 19:00", labels: ["home", "family"] }],
    ["#work review the q4-plan #q4-plan", { title: "review the q4-plan", labels: ["work", "q4-plan"] }],
    ["buy milk #errands, then lunch", { title: "buy milk then lunch", labels: ["errands"] }],
    ["same twice #a #A", { title: "same twice", labels: ["a"] }],
    // Not labels: a number, a bare "#", a "#" inside a word.
    ["fix issue #123", { title: "fix issue #123" }],
    ["we are # 1", { title: "we are # 1" }],
    ["see c#sharp docs", { title: "see c#sharp docs" }],
  ]);
});

describe("quick add: lines it reads nothing from", () => {
  const untouched = [
    "buy 2 apples",
    "look at 3 options",
    "may the force be with you",
    "5 may be enough",
    "march for science",
    "sat down with bob about the sun cream",
    "they wed in june",
    "chapter 12",
    "version 2.0 notes",
    "in 2 minds about it",
    "call 555-1234",
    "the 5 whys",
    "feb 30 nothing",
    "second draft of the essay",
    "top 10 list",
    "read about monday.com",
    "ask about 3 or 4 options",
    // Later phases: an assignee and a repeat rule are left in the title, the repeat's own day and time with it.
    "@marvin check error rates every weekday 9am",
    "every friday review metrics",
    "water plants every 2 days",
    "standup every mon and thu at 10:30",
    "@jibbles summarise the incident",
  ];
  check("2026-12-08 10:15", NY, untouched.map((line) => [line, { title: line }]));

  test("a line that reads nothing has no pieces", () => {
    for (const line of untouched) expect(parseTaskLine(line, { now: wall("2026-12-08 10:15"), timeZone: NY }).read).toEqual([]);
  });

  test("an every-phrase fences only itself", () => {
    const read = parseTaskLine("review metrics every friday, first one tomorrow 3pm", { now: wall("2026-12-08 10:15"), timeZone: NY });
    expect(read.title).toBe("review metrics every friday, first one");
    expect(read.remindAt).toBe(wall("2026-12-09 15:00"));
  });

  test("empty and odd input", () => {
    const ctx = { now: wall("2026-12-08 10:15"), timeZone: NY };
    expect(parseTaskLine("", ctx)).toEqual({ title: "", dueAt: null, dueAllDay: false, remindAt: null, labels: [], assignee: null, priority: "none", past: false, read: [] });
    expect(parseTaskLine("   ", ctx).title).toBe("");
    expect(parseTaskLine("line\nbreak\ttab tomorrow", ctx).title).toBe("line break tab");
    // All date: the words stay as the title, since a task needs one.
    expect(parseTaskLine("tomorrow 3pm", ctx)).toMatchObject({ title: "tomorrow 3pm", remindAt: wall("2026-12-09 15:00") });
    expect(parseTaskLine("#home", ctx)).toMatchObject({ title: "#home", labels: ["home"] });
  });
});

describe("quick add: priority", () => {
  const ctx = { now: wall("2026-12-08 10:15"), timeZone: NY };
  const read = (line: string) => {
    const { title, priority, dueAt, labels } = parseTaskLine(line, ctx);
    return { title, priority, dueAt, labels };
  };

  test("!low, !medium (or !med), !high and !urgent set it, anywhere in the line, and leave the title", () => {
    expect(read("call the bank !high")).toEqual({ title: "call the bank", priority: "high", dueAt: null, labels: [] });
    expect(read("!urgent fix the login page friday #web")).toEqual({ title: "fix the login page", priority: "urgent", dueAt: wall("2026-12-11"), labels: ["web"] });
    expect(read("tidy the garage !low")).toMatchObject({ title: "tidy the garage", priority: "low" });
    expect(read("water plants !med")).toMatchObject({ title: "water plants", priority: "medium" });
    expect(read("water plants !Medium")).toMatchObject({ title: "water plants", priority: "medium" });
    expect(read("renew passport !high.")).toMatchObject({ title: "renew passport", priority: "high" });
    // The first one counts; a second stays a word.
    expect(read("this !high or !low")).toMatchObject({ title: "this or !low", priority: "high" });
    // It is said in what was read, so the page can show it.
    expect(parseTaskLine("call the bank !high", ctx).read).toEqual([{ kind: "priority", text: "!high", start: 14, end: 19 }]);
  });

  test("ordinary words are never a priority", () => {
    for (const line of [
      "urgent: call the plumber",
      "call the plumber, urgent!",
      "high five the team",
      "low battery on the remote",
      "p1 incident review",
      "fix the !important css",
      "wow!high scores",
      "!! read this",
      "medium rare steak",
      "!highest score board",
    ]) {
      expect(parseTaskLine(line, ctx)).toMatchObject({ priority: "none", title: line.replace(/\s+/g, " ") });
    }
  });

  test("a date field never takes one", () => {
    expect(parseWhen("friday !high", "due", ctx)).toBeNull();
  });
});

describe("quick add: who it is for", () => {
  const ctx = {
    now: wall("2026-12-08 10:15"),
    timeZone: NY,
    assignees: [{ tag: "marvin", id: "agt_marvin" }, { tag: "DB-Specialist", id: "agt_db" }],
  };
  const read = (line: string) => {
    const { title, assignee, remindAt, dueAt, labels } = parseTaskLine(line, ctx);
    return { title, assignee, remindAt, dueAt, labels };
  };

  test("@me, @rye and an agent's @tag set the assignee and leave the title", () => {
    expect(read("@me renew the passport friday")).toEqual({ title: "renew the passport", assignee: "me", remindAt: null, dueAt: wall("2026-12-11"), labels: [] });
    expect(read("summarise the incident @rye")).toMatchObject({ title: "summarise the incident", assignee: "rye" });
    expect(read("@marvin check error rates tomorrow 9am #ops")).toEqual({
      title: "check error rates", assignee: "agt_marvin", remindAt: wall("2026-12-09 09:00"), dueAt: null, labels: ["ops"],
    });
    expect(read("check the slow queries, @db-specialist.")).toMatchObject({ title: "check the slow queries", assignee: "agt_db" });
    expect(read("@Marvin look at this")).toMatchObject({ title: "look at this", assignee: "agt_marvin" });
  });

  test("the first one counts; anyone else's name is a word", () => {
    expect(read("@marvin ask @me about the budget")).toMatchObject({ title: "ask @me about the budget", assignee: "agt_marvin" });
    expect(read("@zaphod steal the ship")).toMatchObject({ title: "@zaphod steal the ship", assignee: null });
    expect(read("email sam@example.com")).toMatchObject({ title: "email sam@example.com", assignee: null });
    expect(read("meet @ 3")).toMatchObject({ title: "meet @ 3", assignee: null });
  });

  test("the piece says what was read, and an every-phrase still stays whole", () => {
    const parsed = parseTaskLine("@marvin check error rates every weekday 9am", ctx);
    expect(parsed).toMatchObject({ title: "check error rates every weekday 9am", assignee: "agt_marvin", remindAt: null });
    expect(parsed.read).toEqual([{ kind: "assignee", text: "@marvin", start: 0, end: 7 }]);
  });

  test("without the agents, only @me and @rye are read", () => {
    const bare = { now: ctx.now, timeZone: NY };
    expect(parseTaskLine("@marvin check it", bare)).toMatchObject({ title: "@marvin check it", assignee: null });
    expect(parseTaskLine("@me check it", bare)).toMatchObject({ title: "check it", assignee: "me" });
  });

  test("a date field takes no assignee", () => {
    expect(parseWhen("friday @me", "due", ctx)).toBeNull();
  });
});

describe("quick add: short weekday names", () => {
  check("2026-12-08 10:15", NY, [
    ["lunch with sam sat", { title: "lunch with sam", due: "2026-12-12", allDay: true }],
    ["lunch with sam sat #food", { title: "lunch with sam", due: "2026-12-12", allDay: true, labels: ["food"] }],
    ["lunch sat 1pm with sam", { title: "lunch with sam", remind: "2026-12-12 13:00" }],
    ["hand in on fri the report", { title: "hand in the report", due: "2026-12-11", allDay: true }],
    ["next thu review", { title: "review", due: "2026-12-17", allDay: true }],
    ["buy sun cream fri", { title: "buy sun cream", due: "2026-12-11", allDay: true }],
  ]);
});

describe("quick add: week boundaries", () => {
  // Monday: "friday" is this week's, "next friday" next week's.
  check("2026-12-07 09:00", NY, [
    ["demo friday", { title: "demo", due: "2026-12-11", allDay: true }],
    ["demo this friday", { title: "demo", due: "2026-12-11", allDay: true }],
    ["demo next friday", { title: "demo", due: "2026-12-18", allDay: true }],
    ["demo next monday", { title: "demo", due: "2026-12-14", allDay: true }],
    // The day it is: next week's, unless a time still ahead says today.
    ["demo monday", { title: "demo", due: "2026-12-14", allDay: true }],
    ["demo this monday", { title: "demo", due: "2026-12-07", allDay: true }],
    ["demo monday 3pm", { title: "demo", remind: "2026-12-07 15:00" }],
    ["demo monday 8am", { title: "demo", remind: "2026-12-14 08:00" }],
    ["plan next week", { title: "plan", due: "2026-12-14", allDay: true }],
    ["ship eow", { title: "ship", due: "2026-12-11 17:00" }],
  ]);
  // Saturday: "next friday" and "friday" are the same day, in the week that starts on Monday.
  check("2026-12-12 09:00", NY, [
    ["demo friday", { title: "demo", due: "2026-12-18", allDay: true }],
    ["demo next friday", { title: "demo", due: "2026-12-18", allDay: true }],
    ["demo sunday", { title: "demo", due: "2026-12-13", allDay: true }],
    ["demo next sunday", { title: "demo", due: "2026-12-20", allDay: true }],
    ["ship eow", { title: "ship", due: "2026-12-18 17:00" }],
  ]);
  // Sunday, the week's last day: tomorrow is next week.
  check("2026-12-13 09:00", NY, [
    ["demo monday", { title: "demo", due: "2026-12-14", allDay: true }],
    ["demo next monday", { title: "demo", due: "2026-12-14", allDay: true }],
    ["demo sunday", { title: "demo", due: "2026-12-20", allDay: true }],
    ["demo next sunday", { title: "demo", due: "2026-12-20", allDay: true }],
    ["plan next week", { title: "plan", due: "2026-12-14", allDay: true }],
  ]);
  // The year's last day.
  check("2026-12-31 22:00", NY, [
    ["hangover cure tomorrow", { title: "hangover cure", due: "2027-01-01", allDay: true }],
    ["gym next monday", { title: "gym", due: "2027-01-04", allDay: true }],
    ["dentist jan 5", { title: "dentist", due: "2027-01-05", allDay: true }],
    ["review dec 30", { title: "review", due: "2027-12-30", allDay: true }],
    ["toast in 3 hours", { title: "toast", remind: "2027-01-01 01:00" }],
    ["leap day feb 29", { title: "leap day feb 29" }],
  ]);
  check("2027-12-01 09:00", NY, [["leap day feb 29", { title: "leap day", due: "2028-02-29", allDay: true }]]);
});

describe("quick add: time zones and clock changes", () => {
  // The day before clocks go forward in New York (8 March 2026, 02:00 → 03:00).
  check("2026-03-07 10:00", NY, [
    ["call tomorrow 3pm", { title: "call", remind: "2026-03-08T19:00:00Z" }],
    // 02:30 doesn't happen that night: the reminder goes out at 03:30, not an hour early.
    ["call tomorrow 2:30am", { title: "call", remind: "2026-03-08T07:30:00Z" }],
    // A count of hours is exact, so the wall clock reads an hour later.
    ["call in 24 hours", { title: "call", remind: "2026-03-08T15:00:00Z" }],
    ["call tomorrow", { title: "call", due: "2026-03-08T05:00:00Z", allDay: true }],
    ["call monday", { title: "call", due: "2026-03-09T04:00:00Z", allDay: true }],
  ]);
  // The day before they go back (1 November 2026): 01:30 happens twice, and the first one is meant.
  check("2026-10-31 12:00", NY, [
    ["call tomorrow 1:30am", { title: "call", remind: "2026-11-01T05:30:00Z" }],
    ["call tomorrow 3am", { title: "call", remind: "2026-11-01T08:00:00Z" }],
    ["call tomorrow", { title: "call", due: "2026-11-01T04:00:00Z", allDay: true }],
    ["call monday", { title: "call", due: "2026-11-02T05:00:00Z", allDay: true }],
  ]);
  check("2026-03-28 12:00", "Europe/London", [
    ["call tomorrow 9am", { title: "call", remind: "2026-03-29T08:00:00Z" }],
    ["call tomorrow 1:30am", { title: "call", remind: "2026-03-29T01:30:00Z" }],
  ]);
  check("2026-12-08 10:15", "Asia/Kolkata", [["call tomorrow 9am", { title: "call", remind: "2026-12-09T03:30:00Z" }]]);
  // Sydney, the day clocks go back (5 April 2026, 03:00 → 02:00).
  check("2026-04-04 12:00", "Australia/Sydney", [["call tomorrow 2:30am", { title: "call", remind: "2026-04-04T15:30:00Z" }]]);

  test("today is the user's day, not UTC's", () => {
    // 23:30 on the 8th in Los Angeles is already the 9th in UTC.
    const zone = "America/Los_Angeles";
    const now = Date.parse("2026-12-09T07:30:00Z");
    expect(parseTaskLine("report today", { now, timeZone: zone }).dueAt).toBe(Date.parse("2026-12-08T08:00:00Z"));
    expect(parseTaskLine("report tomorrow", { now, timeZone: zone }).dueAt).toBe(Date.parse("2026-12-09T08:00:00Z"));
    // The same instant read in Tokyo, where it is the afternoon of the 9th.
    expect(parseTaskLine("report today", { now, timeZone: "Asia/Tokyo" }).dueAt).toBe(Date.parse("2026-12-08T15:00:00Z"));
  });
});

describe("quick add: what it says it read", () => {
  test("pieces carry their kind, text and place in the line", () => {
    const line = "Send invoice by Dec 12 5pm #Money";
    const read = parseTaskLine(line, { now: wall("2026-12-08 10:15"), timeZone: NY });
    expect(read.read).toEqual([
      { kind: "due", text: "by Dec 12", start: 13, end: 22 },
      { kind: "due", text: "5pm", start: 23, end: 26 },
      { kind: "label", text: "#money", start: 27, end: 33 },
    ]);
    for (const piece of read.read.filter((p) => p.kind !== "label")) expect(line.slice(piece.start, piece.end)).toBe(piece.text);
  });

  test("only the first date and the first time are read", () => {
    const read = parseTaskLine("move friday meeting to monday 2pm or 3pm", { now: wall("2026-12-08 10:15"), timeZone: NY });
    expect(read.title).toBe("move meeting to monday or 3pm");
    expect(read.remindAt).toBe(wall("2026-12-11 14:00"));
  });
});

describe("a date typed into one field", () => {
  const ctx = { now: wall("2026-12-08 10:15"), timeZone: NY };
  test("due: a day is the whole day, a time is kept", () => {
    expect(parseWhen("friday", "due", ctx)).toEqual({ at: wall("2026-12-11"), allDay: true });
    expect(parseWhen("fri", "due", ctx)).toEqual({ at: wall("2026-12-11"), allDay: true });
    expect(parseWhen("dec 24 2027", "due", ctx)).toEqual({ at: wall("2027-12-24"), allDay: true });
    expect(parseWhen("tomorrow 3pm", "due", ctx)).toEqual({ at: wall("2026-12-09 15:00"), allDay: false });
    expect(parseWhen("by friday", "due", ctx)).toEqual({ at: wall("2026-12-11"), allDay: true });
  });
  test("remind: a day alone is that morning", () => {
    expect(parseWhen("friday", "remind", ctx)).toEqual({ at: wall("2026-12-11 09:00"), allDay: false });
    expect(parseWhen("in 2 hours", "remind", ctx)).toEqual({ at: wall("2026-12-08 12:15"), allDay: false });
    expect(parseWhen("tomorrow at 9", "remind", ctx)).toEqual({ at: wall("2026-12-09 09:00"), allDay: false });
    expect(parseWhen("3pm", "remind", ctx)).toEqual({ at: wall("2026-12-08 15:00"), allDay: false });
  });
  test("anything left over means it isn't a date", () => {
    expect(parseWhen("", "due", ctx)).toBeNull();
    expect(parseWhen("soon", "due", ctx)).toBeNull();
    expect(parseWhen("friday maybe", "due", ctx)).toBeNull();
    expect(parseWhen("friday #work", "due", ctx)).toBeNull();
    expect(parseWhen("every friday", "remind", ctx)).toBeNull();
  });
});
