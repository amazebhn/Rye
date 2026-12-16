/**
 * The quick-add reader (docs/design/tasks.md §2.1): turns one typed line into a task without a
 * model, so it is instant and always reads the same line the same way.
 *
 *   "call bank tomorrow 3pm"       → remind tomorrow 15:00, title "call bank"
 *   "review PR friday #work"       → due Friday, label work, title "review PR"
 *   "remind me to stretch in 2 hours"
 *   "send invoice by dec 12 5pm"   → due Dec 12 17:00 ("by"/"due" make a time a deadline)
 *
 * **What it reads:** one date ("today", "tomorrow", a weekday, "next monday", "dec 12", "12th of
 * december", "2026-12-24", "in 3 days", "next week", "eod", "eow"), one time of day ("3pm",
 * "3:30 pm", "15:00", "noon", "at 3", "tomorrow morning", "tonight", "in 2 hours") and any `#labels`.
 * A time of day, or "remind me", makes it a reminder (`remindAt`); a date alone is when it's due
 * (`dueAt`, all day). Times are the user's wall clock (`ParseContext.timeZone`).
 *
 * **What it leaves alone:** everything else stays in the title, untouched, and the answer says
 * exactly which pieces were read (`read`), so the page can show its reading before Enter. It is
 * deliberately cautious: a month needs a day ("may the force" is not May), short weekday names count
 * only where they can't be a word ("sat down" is not Saturday), a bare number is never a time
 * unless "at" leads it at the end of the line or beside the date.
 *
 * **Who it is for.** `@me`, `@rye` and a custom agent's `@tag` (the agents are passed in,
 * `ParseContext.assignees`) set the assignee; the first one counts, and an `@name` that is nobody's
 * tag stays in the title as a word.
 *
 * **Priority.** "!low", "!medium" ("!med"), "!high" or "!urgent", as one word; the first one counts.
 * Nothing without the "!" is read ("urgent call", "high priority", "p1" stay words).
 *
 * **A later phase plugs in here.** "every …" (a repeat rule) is not read yet: the phrase is fenced
 * off whole (`repeatPhrase`) so "every friday 9am" isn't mistaken for a reminder this Friday, and
 * stays in the title. Phase 4 turns that fenced phrase into the rule.
 */

import { zoneParts, zonedEpoch, type TaskParse, type TaskPriority, type TaskWhen } from "@rye/shared";

export interface ParseContext {
  /** Epoch milliseconds. */
  now: number;
  /** IANA zone the user's times are in. */
  timeZone: string;
  /**
   * The custom agents a line can give a task to with `@tag`: each agent's tag (no "@") and id.
   * `@me` and `@rye` are always read. Left out, no other `@name` is.
   */
  assignees?: ReadonlyArray<{ tag: string; id: string }>;
}

/** A reminder for a day with no time of day goes out in the morning. */
export const REMIND_DEFAULT_HOUR = 9;

interface Token {
  /** As typed, with any punctuation that trails it. */
  text: string;
  /** Lower case, without trailing punctuation: what the readers compare. */
  word: string;
  start: number;
  end: number;
}

interface Day {
  year: number;
  month: number;
  day: number;
}

interface Clock {
  hour: number;
  minute: number;
}

interface DateRead {
  from: number;
  /** Exclusive. */
  to: number;
  day?: Day;
  /** An exact moment ("in 2 hours"): no day or clock to combine. */
  instant?: number;
  /** A time of day the phrase implies ("tonight", "tomorrow morning", "eod"). */
  clock?: Clock;
  /** The phrase is a deadline by nature ("eod"). */
  due?: boolean;
  /** A bare weekday that is today's: today when a time still ahead comes with it, else next week's. */
  sameWeekday?: boolean;
}

interface TimeRead extends Clock {
  from: number;
  to: number;
}

const WEEKDAYS: Record<string, number> = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};
/** Short forms, read only where they can't be an ordinary word (`shortWeekdayOk`). */
const SHORT_WEEKDAYS: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, weds: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6,
};
const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11,
  dec: 12, december: 12,
};
const DAYPARTS: Record<string, Clock> = {
  morning: { hour: 9, minute: 0 },
  afternoon: { hour: 15, minute: 0 },
  evening: { hour: 18, minute: 0 },
  night: { hour: 20, minute: 0 },
};
const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};
type Unit = "minute" | "hour" | "day" | "week" | "month";
const UNITS: Record<string, Unit> = {
  min: "minute", mins: "minute", minute: "minute", minutes: "minute",
  hr: "hour", hrs: "hour", hour: "hour", hours: "hour",
  day: "day", days: "day",
  wk: "week", wks: "week", week: "week", weeks: "week",
  month: "month", months: "month",
};
/** "2h", "30min", "3d" written as one word after "in". */
const COMPACT_UNITS: Record<string, Unit> = { m: "minute", min: "minute", mins: "minute", h: "hour", hr: "hour", hrs: "hour", d: "day", w: "week", wk: "week" };
/** Words that lead into a date or time and go with it. The last four make it a deadline. */
const CONNECTORS = new Set(["on", "at", "by", "due", "before", "until", "till"]);
const DUE_WORDS = new Set(["by", "due", "before", "until", "till"]);
const END_OF_DAY: Clock = { hour: 17, minute: 0 };

function tokenize(line: string): Token[] {
  const tokens: Token[] = [];
  for (const m of line.matchAll(/\S+/g)) {
    const text = m[0];
    const start = m.index ?? 0;
    tokens.push({ text, word: text.toLowerCase().replace(/[,.;:!?]+$/, ""), start, end: start + text.length });
  }
  return tokens;
}

function addDays(day: Day, days: number): Day {
  const d = new Date(Date.UTC(day.year, day.month - 1, day.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** The same day `months` later, or that month's last day when it is shorter. */
function addMonths(day: Day, months: number): Day {
  const first = new Date(Date.UTC(day.year, day.month - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return { year: first.getUTCFullYear(), month: first.getUTCMonth() + 1, day: Math.min(day.day, last) };
}

const realDay = (year: number, month: number, day: number): Day | null => {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? { year, month, day } : null;
};

const compareDays = (a: Day, b: Day) => Date.UTC(a.year, a.month - 1, a.day) - Date.UTC(b.year, b.month - 1, b.day);

/** A count: digits, or a small number in words ("a", "two"). */
function count(word: string | undefined): number | null {
  if (word === undefined) return null;
  if (/^\d{1,4}$/.test(word)) return Number(word);
  return NUMBER_WORDS[word] ?? null;
}

class Reader {
  readonly tokens: Token[];
  /** Tokens no date or time reader may take: labels, and a fenced "every …" phrase. */
  private readonly taken: boolean[];
  private readonly today: Day;
  /** 0 = Sunday. */
  private readonly weekday: number;

  constructor(readonly line: string, private readonly ctx: ParseContext) {
    this.tokens = tokenize(line);
    this.taken = this.tokens.map(() => false);
    const now = zoneParts(ctx.now, ctx.timeZone);
    this.today = { year: now.year, month: now.month, day: now.day };
    this.weekday = now.weekday;
  }

  word(i: number): string | undefined {
    return this.taken[i] ? undefined : this.tokens[i]?.word;
  }

  take(from: number, to: number): void {
    for (let i = from; i < to; i++) this.taken[i] = true;
  }

  // ── Labels ────────────────────────────────────────────────────────────────

  /** `#work`, `#q4-plan`. A number alone ("issue #123") is not a label. */
  readLabel(i: number): string | null {
    const m = /^#([\p{L}\p{N}][\p{L}\p{N}_-]*)$/u.exec(this.tokens[i].word);
    if (!m || !/\p{L}/u.test(m[1])) return null;
    return m[1].toLowerCase();
  }

  // ── Who it is for ─────────────────────────────────────────────────────────

  /** `@me`, `@rye`, or a custom agent's `@tag`: who the task is given to. Any other `@name` is just a word. */
  readAssignee(i: number): string | null {
    const m = /^@([a-z0-9][a-z0-9._-]*)$/.exec(this.tokens[i].word);
    if (!m) return null;
    if (m[1] === "me" || m[1] === "rye") return m[1];
    return this.ctx.assignees?.find((a) => a.tag.toLowerCase() === m[1])?.id ?? null;
  }

  // ── Priority ──────────────────────────────────────────────────────────────

  /**
   * "!low", "!medium" (or "!med"), "!high", "!urgent": a "!" right before the level, as one word. Nothing else is
   * read ("urgent!", "!important", "!!", "p1" and a plain "high" stay words), so an ordinary line never sets one.
   */
  readPriority(i: number): Exclude<TaskPriority, "none"> | null {
    const m = /^!(low|med|medium|high|urgent)$/.exec(this.tokens[i].word);
    if (!m) return null;
    return m[1] === "med" ? "medium" : (m[1] as Exclude<TaskPriority, "none">);
  }

  // ── "every …" (phase 4's seam) ────────────────────────────────────────────

  /**
   * The extent of a repeat phrase starting at token `i` ("every weekday 9am", "every 2 hours",
   * "every mon and thu at 10:30"), or 0. Not read yet: the caller fences it off so its day and time
   * aren't taken for a one-off reminder, and it stays in the title.
   */
  repeatPhrase(i: number): number {
    if (this.tokens[i].word !== "every") return 0;
    let end = i + 1;
    let named = false;
    for (; end < this.tokens.length; end++) {
      const w = this.tokens[end].word;
      const unit = w in UNITS || w === "weekday" || w === "weekdays" || w === "weekend" || w === "weekends" || w === "year";
      const dayName = w in WEEKDAYS || w in SHORT_WEEKDAYS || w.replace(/s$/, "") in WEEKDAYS;
      if (unit || dayName) named = true;
      else if (!(count(w) !== null || w === "other" || w === "and" || w === "at" || w in DAYPARTS || w === "noon" || this.clockAt(end, false))) break;
    }
    // Trailing joiners belong to the sentence, not the phrase.
    while (end > i + 1 && ["and", "at", "a", "an"].includes(this.tokens[end - 1].word)) end--;
    return named ? end - i : 0;
  }

  // ── Dates ─────────────────────────────────────────────────────────────────

  /** A short weekday name is a day only where it can't be a word: led into, followed by a time, or last on the line. */
  private shortWeekdayOk(i: number): boolean {
    const before = this.tokens[i - 1]?.word;
    if (before !== undefined && (CONNECTORS.has(before) || before === "next" || before === "this")) return true;
    if (this.clockAt(i + 1, true) || this.tokens[i + 1]?.word === "at") return true;
    for (let j = i + 1; j < this.tokens.length; j++) if (!this.taken[j]) return false;
    return true;
  }

  private weekdayAt(i: number): number | null {
    const w = this.word(i);
    if (w === undefined) return null;
    if (w in WEEKDAYS) return WEEKDAYS[w];
    if (w in SHORT_WEEKDAYS && this.shortWeekdayOk(i)) return SHORT_WEEKDAYS[w];
    return null;
  }

  /** A date starting at token `i`, with the day part that may follow it ("tomorrow morning"). */
  dateAt(i: number): DateRead | null {
    const read = this.plainDateAt(i);
    if (!read || read.instant !== undefined || read.clock) return read;
    const part = this.word(read.to);
    if (part !== undefined && part in DAYPARTS) return { ...read, to: read.to + 1, clock: DAYPARTS[part] };
    return read;
  }

  private plainDateAt(i: number): DateRead | null {
    const w = this.word(i);
    if (w === undefined) return null;
    const next = this.word(i + 1);
    const today = this.today;

    if (w === "today") return { from: i, to: i + 1, day: today };
    if (w === "tonight") return { from: i, to: i + 1, day: today, clock: DAYPARTS.night };
    if (w === "tomorrow" || w === "tmrw" || w === "tmr") return { from: i, to: i + 1, day: addDays(today, 1) };
    if (w === "eod" || w === "cob") return { from: i, to: i + 1, day: today, clock: END_OF_DAY, due: true };
    if (w === "eow") return { from: i, to: i + 1, day: this.endOfWeek(), clock: END_OF_DAY, due: true };
    if (w === "end" && next === "of") {
      const the = this.word(i + 2) === "the" ? 1 : 0;
      const what = this.word(i + 2 + the);
      if (what === "day") return { from: i, to: i + 3 + the, day: today, clock: END_OF_DAY, due: true };
      if (what === "week") return { from: i, to: i + 3 + the, day: this.endOfWeek(), clock: END_OF_DAY, due: true };
      return null;
    }

    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(w);
    if (iso) {
      const day = realDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
      return day ? { from: i, to: i + 1, day } : null;
    }

    // Monday = 0 … Sunday = 6: weeks start on Monday.
    const mondayIndex = (this.weekday + 6) % 7;
    if (w === "this" && next !== undefined && next in DAYPARTS) return { from: i, to: i + 2, day: today, clock: DAYPARTS[next] };
    if (w === "next" && next === "week") return { from: i, to: i + 2, day: addDays(today, 7 - mondayIndex) };
    if (w === "next" || w === "this") {
      const target = this.weekdayAt(i + 1);
      if (target === null) return null;
      // "next friday" is the Friday of next week, whatever today is; "this friday" is the one coming (or today).
      const days = w === "next" ? 7 - mondayIndex + ((target + 6) % 7) : (target - this.weekday + 7) % 7;
      return { from: i, to: i + 2, day: addDays(today, days) };
    }
    const target = this.weekdayAt(i);
    if (target !== null) {
      const days = (target - this.weekday + 7) % 7;
      return days === 0
        ? { from: i, to: i + 1, day: addDays(today, 7), sameWeekday: true }
        : { from: i, to: i + 1, day: addDays(today, days) };
    }

    if (w === "in") return this.relativeAt(i);
    return this.monthDayAt(i);
  }

  /** Friday of this week; next week's when this week's has passed (a weekend). */
  private endOfWeek(): Day {
    const mondayIndex = (this.weekday + 6) % 7;
    return addDays(this.today, mondayIndex <= 4 ? 4 - mondayIndex : 11 - mondayIndex);
  }

  /** "in 2 hours", "in 30 min", "in 3 days", "in a week", "in half an hour", "in 2h". */
  private relativeAt(i: number): DateRead | null {
    const first = this.word(i + 1);
    if (first === undefined) return null;
    let amount: number | null = null;
    let unit: Unit | undefined;
    let to = i + 2;
    const compact = /^(\d{1,4})([a-z]+)$/.exec(first);
    if (compact && compact[2] in COMPACT_UNITS) {
      amount = Number(compact[1]);
      unit = COMPACT_UNITS[compact[2]];
    } else if (first === "half" && (this.word(i + 2) === "an" || this.word(i + 2) === "a") && this.word(i + 3) === "hour") {
      amount = 30;
      unit = "minute";
      to = i + 4;
    } else {
      amount = count(first);
      const unitWord = this.word(i + 2);
      unit = unitWord === undefined ? undefined : UNITS[unitWord];
      to = i + 3;
    }
    if (amount === null || amount <= 0 || !unit) return null;
    if (unit === "minute" || unit === "hour") {
      // To the minute: a reminder "in 2 hours" shouldn't carry the seconds it was typed at.
      const at = this.ctx.now + amount * (unit === "minute" ? 60_000 : 3_600_000);
      return { from: i, to, instant: Math.floor(at / 60_000) * 60_000 };
    }
    const day = unit === "month" ? addMonths(this.today, amount) : addDays(this.today, amount * (unit === "week" ? 7 : 1));
    return { from: i, to, day };
  }

  /** "dec 12", "december 12th, 2027", "12 dec", "12th of december". The next such day when no year is given. */
  private monthDayAt(i: number): DateRead | null {
    const w = this.word(i);
    if (w === undefined) return null;
    const dayOf = (word: string | undefined): { day: number; ordinal: boolean } | null => {
      const m = word === undefined ? null : /^(\d{1,2})(st|nd|rd|th)?$/.exec(word);
      return m && Number(m[1]) >= 1 && Number(m[1]) <= 31 ? { day: Number(m[1]), ordinal: !!m[2] } : null;
    };
    const yearOf = (word: string | undefined) => (word !== undefined && /^20\d{2}$/.test(word) ? Number(word) : null);

    let month: number;
    let dayNumber: number;
    let to: number;
    if (w in MONTHS) {
      const d = dayOf(this.word(i + 1));
      if (!d) return null;
      month = MONTHS[w];
      dayNumber = d.day;
      to = i + 2;
    } else {
      const d = dayOf(w);
      if (!d) return null;
      const of = this.word(i + 1) === "of" ? 1 : 0;
      const name = this.word(i + 1 + of);
      if (name === undefined || !(name in MONTHS)) return null;
      to = i + 2 + of;
      // "5 may be enough": "may" after a plain number is a month only when the phrase says so.
      if (name === "may" && !d.ordinal && !of && to < this.tokens.length && yearOf(this.word(to)) === null) return null;
      month = MONTHS[name];
      dayNumber = d.day;
    }
    const year = yearOf(this.word(to));
    if (year !== null) {
      const day = realDay(year, month, dayNumber);
      return day ? { from: i, to: to + 1, day } : null;
    }
    const thisYear = realDay(this.today.year, month, dayNumber);
    if (thisYear && compareDays(thisYear, this.today) >= 0) return { from: i, to, day: thisYear };
    const nextYear = realDay(this.today.year + 1, month, dayNumber);
    if (nextYear) return { from: i, to, day: nextYear };
    // 29 February, said in a year before a leap year that isn't the next one.
    return thisYear ? { from: i, to, day: thisYear } : null;
  }

  // ── Times ─────────────────────────────────────────────────────────────────

  /**
   * A time of day written at token `i`: "3pm", "3:30pm", "3 pm", "15:00", "9:30", "noon".
   * Without am or pm, an unpadded hour from 1 to 6 is the afternoon ("2:30" is 14:30; "02:30" is not).
   */
  clockAt(i: number, skipTaken: boolean): (Clock & { length: number }) | null {
    const w = skipTaken ? this.word(i) : this.tokens[i]?.word;
    if (w === undefined) return null;
    if (w === "noon" || w === "midday") return { hour: 12, minute: 0, length: 1 };
    const m = /^(\d{1,2})(?::(\d{2}))?(am|pm|a\.m|p\.m)?$/.exec(w);
    if (!m) return null;
    let hour = Number(m[1]);
    const minute = m[2] === undefined ? 0 : Number(m[2]);
    let half = m[3]?.[0];
    let length = 1;
    if (!half) {
      const nextWord = (skipTaken ? this.word(i + 1) : this.tokens[i + 1]?.word) ?? "";
      const split = /^(am|pm|a\.m|p\.m)$/.exec(nextWord);
      if (split) {
        half = split[1][0];
        length = 2;
      }
    }
    if (minute > 59) return null;
    if (half) {
      if (hour < 1 || hour > 12) return null;
      hour = (hour % 12) + (half === "p" ? 12 : 0);
      return { hour, minute, length };
    }
    // No am/pm: only "H:MM" is a time by itself (a bare number never is; see `bareHourAt`).
    if (m[2] === undefined || hour > 23) return null;
    if (hour >= 1 && hour <= 6 && m[1].length === 1) hour += 12;
    return { hour, minute, length };
  }

  /** "at 3": an hour with nothing but "at" to mark it. 1–6 is the afternoon, 7–11 the morning. */
  bareHourAt(i: number): (Clock & { length: number }) | null {
    if (this.word(i) !== "at") return null;
    const w = this.word(i + 1);
    if (w === undefined || !/^\d{1,2}$/.test(w)) return null;
    const hour = Number(w);
    if (hour < 1 || hour > 23) return null;
    return { hour: hour <= 6 ? hour + 12 : hour, minute: 0, length: 2 };
  }
}

interface LineRead {
  reader: Reader;
  labels: Array<{ label: string; index: number }>;
  /** The first `@tag` that names someone; a second one is left in the title. */
  assignee: { id: string; index: number } | null;
  /** The first "!high" (or another level); a second one is left in the title. */
  priority: { level: Exclude<TaskPriority, "none">; index: number } | null;
  date: DateRead | null;
  time: TimeRead | null;
  /** Tokens consumed besides the date and time: connectors and "remind me (to)". */
  consumed: Array<{ from: number; to: number; kind: "when" | "intent" }>;
  remind: boolean;
  due: boolean;
}

function readLine(line: string, ctx: ParseContext): LineRead {
  const reader = new Reader(line, ctx);
  const { tokens } = reader;
  const consumed: LineRead["consumed"] = [];

  // "every …" first, so nothing below takes its words.
  for (let i = 0; i < tokens.length; i++) {
    const length = reader.repeatPhrase(i);
    if (length > 0) {
      reader.take(i, i + length);
      i += length - 1;
    }
  }

  const labels: LineRead["labels"] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (reader.word(i) === undefined) continue;
    const label = reader.readLabel(i);
    if (label !== null) {
      labels.push({ label, index: i });
      reader.take(i, i + 1);
    }
  }

  let assignee: LineRead["assignee"] = null;
  for (let i = 0; i < tokens.length && !assignee; i++) {
    if (reader.word(i) === undefined) continue;
    const id = reader.readAssignee(i);
    if (id !== null) {
      assignee = { id, index: i };
      reader.take(i, i + 1);
    }
  }

  let priority: LineRead["priority"] = null;
  for (let i = 0; i < tokens.length && !priority; i++) {
    if (reader.word(i) === undefined) continue;
    const level = reader.readPriority(i);
    if (level !== null) {
      priority = { level, index: i };
      reader.take(i, i + 1);
    }
  }

  // "remind me to …" opens the line.
  let remind = false;
  if (reader.word(0) === "remind" && reader.word(1) === "me") {
    remind = true;
    const lead = reader.word(2);
    consumed.push({ from: 0, to: lead === "to" || lead === "about" || lead === "that" ? 3 : 2, kind: "intent" });
  }

  let date: DateRead | null = null;
  for (let i = 0; i < tokens.length && !date; i++) date = reader.dateAt(i);
  if (date) reader.take(date.from, date.to);

  let time: TimeRead | null = null;
  if (date?.instant === undefined) {
    // Whether everything after token `i` is already spoken for (labels, the date).
    const endsLine = (i: number) => {
      for (let j = i; j < tokens.length; j++) if (reader.word(j) !== undefined) return false;
      return true;
    };
    for (let i = 0; i < tokens.length && !time; i++) {
      if (reader.word(i) === undefined) continue;
      const clock = reader.clockAt(i, true);
      if (clock) {
        time = { from: i, to: i + clock.length, hour: clock.hour, minute: clock.minute };
        break;
      }
      const bare = reader.bareHourAt(i);
      // "look at 3 options" is not a time: a bare hour counts beside the date, at the end, or after "remind me".
      if (bare && (remind || endsLine(i + 2) || (date !== null && (date.to === i || date.from === i + 2)))) {
        time = { from: i, to: i + 2, hour: bare.hour, minute: bare.minute };
      }
    }
    if (time) reader.take(time.from, time.to);
  }

  // The words that lead into what was read ("on friday", "at 3pm", "due by dec 12") go with it.
  let due = date?.due === true;
  for (const read of [date, time]) {
    if (!read) continue;
    let from = read.from;
    // "on the 1st of january": the article goes too.
    if (read === date && from > 0 && reader.word(from - 1) === "the" && /^\d{1,2}(st|nd|rd|th)$/.test(tokens[from].word)) from -= 1;
    while (from > 0) {
      const before = reader.word(from - 1);
      if (before === undefined || !CONNECTORS.has(before)) break;
      if (DUE_WORDS.has(before)) due = true;
      from -= 1;
    }
    if (from < read.from) {
      consumed.push({ from, to: read.from, kind: "when" });
      reader.take(from, read.from);
    }
  }

  return { reader, labels, assignee, priority, date, time, consumed, remind, due };
}

/** The moment the date and time read name, and whether it is a whole day. */
function resolve(read: LineRead, ctx: ParseContext): { at: number; allDay: boolean } | null {
  const { date, time } = read;
  if (!date && !time) return null;
  if (date?.instant !== undefined) return { at: date.instant, allDay: false };
  const clock: Clock | null = time ? { hour: time.hour, minute: time.minute } : date?.clock ?? null;
  const now = zoneParts(ctx.now, ctx.timeZone);
  const today: Day = { year: now.year, month: now.month, day: now.day };
  let day = date?.day ?? today;
  if (clock) {
    const todayAt = zonedEpoch({ ...today, ...clock }, ctx.timeZone);
    // "friday 3pm" said on a Friday morning is today; a time alone that has passed is tomorrow's.
    if (date?.sameWeekday && todayAt > ctx.now) day = today;
    else if (!date && todayAt <= ctx.now) day = addDays(today, 1);
    return { at: zonedEpoch({ ...day, ...clock }, ctx.timeZone), allDay: false };
  }
  return { at: zonedEpoch(day, ctx.timeZone), allDay: true };
}

const spanText = (line: string, tokens: Token[], from: number, to: number) => ({
  text: line.slice(tokens[from].start, tokens[to - 1].end),
  start: tokens[from].start,
  end: tokens[to - 1].end,
});

/** `line` without the character ranges that were read, tidied: what's left is the title. */
function remainder(line: string, ranges: Array<{ start: number; end: number }>): string {
  let out = "";
  let at = 0;
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    out += line.slice(at, range.start);
    at = Math.max(at, range.end);
  }
  out += line.slice(at);
  return out
    .replace(/\s+/g, " ")
    // A space left before punctuation ("call bank , ok") closes up; not before a word that starts with it ("!low").
    .replace(/\s+([,.;:!?]+)(?=\s|$)/g, "$1")
    .replace(/^[\s,;:–—-]+|[\s,;:–—-]+$/g, "");
}

/** How a quick-add line reads at `ctx.now`. Never throws; a line it can't read is all title. */
export function parseTaskLine(line: string, ctx: ParseContext): TaskParse {
  const text = line.replace(/[\u0000-\u001f\u007f]/g, " ");
  const read = readLine(text, ctx);
  const { reader, date, time, labels, consumed } = read;
  const { tokens } = reader;
  const when = resolve(read, ctx);

  // A time of day (or "remind me") notifies; a date alone, or anything "by"/"due", is a deadline.
  const asReminder = when !== null && !read.due && (read.remind || !when.allDay);
  let remindAt: number | null = null;
  let dueAt: number | null = null;
  let dueAllDay = false;
  if (when && asReminder) {
    if (when.allDay) {
      const p = zoneParts(when.at, ctx.timeZone);
      remindAt = zonedEpoch({ year: p.year, month: p.month, day: p.day, hour: REMIND_DEFAULT_HOUR }, ctx.timeZone);
    } else remindAt = when.at;
  } else if (when) {
    dueAt = when.at;
    dueAllDay = when.allDay;
  }

  const kind = asReminder ? "remind" : "due";
  const pieces: TaskParse["read"] = [];
  const ranges: Array<{ start: number; end: number }> = [];
  // A connector joins the piece it leads into ("by" + "friday" reads as one: "by friday").
  const leadIn = new Map(consumed.filter((c) => c.kind === "when").map((c) => [c.to, c.from]));
  for (const part of [date, time]) {
    if (!part) continue;
    const span = spanText(text, tokens, leadIn.get(part.from) ?? part.from, part.to);
    pieces.push({ kind, ...span });
    ranges.push(span);
  }
  const intent = when ? consumed.find((c) => c.kind === "intent") : undefined;
  if (intent) ranges.push(spanText(text, tokens, intent.from, intent.to));
  for (const { label, index } of labels) {
    const span = spanText(text, tokens, index, index + 1);
    pieces.push({ kind: "label", ...span, text: `#${label}` });
    ranges.push(span);
  }
  if (read.assignee) {
    const span = spanText(text, tokens, read.assignee.index, read.assignee.index + 1);
    pieces.push({ kind: "assignee", ...span, text: tokens[read.assignee.index].word });
    ranges.push(span);
  }
  if (read.priority) {
    const span = spanText(text, tokens, read.priority.index, read.priority.index + 1);
    pieces.push({ kind: "priority", ...span, text: `!${read.priority.level}` });
    ranges.push(span);
  }
  pieces.sort((a, b) => a.start - b.start);

  // "remind me friday to water the plants": with the day gone, the "to" that joined them goes too.
  const rest = intent ? remainder(text, ranges).replace(/^(?:to|about|that)\s+/i, "") : remainder(text, ranges);
  const at = remindAt ?? dueAt;
  const past = at !== null && (dueAllDay ? at + 86_400_000 <= ctx.now : at < ctx.now);
  return {
    // A line that was all date ("tomorrow 3pm") keeps its words as the title: a task needs one.
    title: rest || text.replace(/\s+/g, " ").trim(),
    dueAt,
    dueAllDay,
    remindAt,
    labels: [...new Set(labels.map((l) => l.label))],
    assignee: read.assignee?.id ?? null,
    priority: read.priority?.level ?? "none",
    past,
    read: pieces,
  };
}

/**
 * A date or time typed into one field of an opened task ("friday", "tomorrow 3pm", "in 2 hours"):
 * the whole text must be a date, a time or both. `field` decides what a bare day means: a whole day
 * for "due", that morning for "remind".
 */
export function parseWhen(text: string, field: "due" | "remind", ctx: ParseContext): TaskWhen | null {
  const cleaned = text.replace(/[\u0000-\u001f\u007f]/g, " ");
  const read = readLine(cleaned, ctx);
  const when = resolve(read, ctx);
  if (!when || read.labels.length > 0 || read.assignee || read.priority) return null;
  const ranges = [read.date, read.time]
    .filter((part): part is DateRead | TimeRead => part !== null)
    .map((part) => spanText(cleaned, read.reader.tokens, part.from, part.to));
  for (const c of read.consumed) ranges.push(spanText(cleaned, read.reader.tokens, c.from, c.to));
  if (remainder(cleaned, ranges) !== "") return null;
  if (field === "remind" && when.allDay) {
    const p = zoneParts(when.at, ctx.timeZone);
    return { at: zonedEpoch({ year: p.year, month: p.month, day: p.day, hour: REMIND_DEFAULT_HOUR }, ctx.timeZone), allDay: false };
  }
  return when;
}
