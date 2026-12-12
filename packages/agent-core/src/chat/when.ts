/**
 * Dates for looking back (search_chats_tool's `since` and `until`): what the agent writes, read as a span of the
 * user's wall clock. Past-facing where the task reader (tasks/parse.ts) is future-facing: "monday" is the Monday
 * just gone (or today), "dec 9" the most recent Dec 9, "november" the most recent November.
 *
 *   "2026-12-01", "2026-12-01 15:00"   that day (or that minute)
 *   "today", "yesterday"
 *   "3 days ago", "2 weeks ago", "a month ago"
 *   "last week", "this week", "last month", "this month", "last year", "this year"   (weeks start on Monday)
 *   "past 3 days", "last 2 weeks"       from that long ago until now
 *   "monday", "last friday", "dec 9", "9 december", "december 9th", "november"
 *
 * `since` takes the span's start and `until` its end, so `since: "last week"` means from last Monday and
 * `until: "last week"` up to the end of last Sunday.
 */

import { zoneParts, zonedEpoch } from "@rye/shared";

export interface Span {
  /** Epoch ms, inclusive. */
  from: number;
  /** Epoch ms, exclusive. */
  to: number;
}

const MONTHS = "january february march april may june july august september october november december".split(" ");
const WEEKDAYS = "sunday monday tuesday wednesday thursday friday saturday".split(" ");
const UNIT_DAYS: Record<string, number> = { day: 1, week: 7, month: 30, year: 365 };

/** 1–12 for a month's name or its start ("dec", "sept"), at least three letters. */
const monthOf = (word: string): number | null => {
  if (word.length < 3) return null;
  const i = MONTHS.findIndex((m) => m.startsWith(word));
  return i >= 0 ? i + 1 : null;
};
/** 0 (Sunday) – 6 for a weekday's name or its start ("mon", "tues"), at least three letters. */
const weekdayOf = (word: string): number | null => {
  if (word.length < 3) return null;
  const i = WEEKDAYS.findIndex((d) => d.startsWith(word));
  return i >= 0 ? i : null;
};
const amount = (word: string): number | null => (/^\d+$/.test(word) ? Number(word) : word === "a" || word === "an" || word === "one" ? 1 : null);

interface Day {
  year: number;
  month: number;
  day: number;
}

/** A wall-clock day moved by `days` (calendar arithmetic, independent of the zone). */
function shift(d: Day, days: number): Day {
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day + days));
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

/** Reads `text` as a span of the user's wall clock; null when it isn't a date this reader knows. */
export function readPastSpan(text: string, now: number, timeZone: string): Span | null {
  const raw = text.trim().toLowerCase().replace(/[,.]+$/g, "");
  if (!raw) return null;
  const p = zoneParts(now, timeZone);
  const today: Day = { year: p.year, month: p.month, day: p.day };
  const startOf = (d: Day) => zonedEpoch(d, timeZone);
  const days = (from: Day, count: number): Span => ({ from: startOf(from), to: startOf(shift(from, count)) });
  const weekday = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
  // Monday of this week (weeks start on Monday, as in Tasks).
  const monday = shift(today, -((weekday + 6) % 7));

  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[t ](\d{1,2}):(\d{2})(?::\d{2})?)?$/.exec(raw);
  if (iso) {
    const d = { year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]) };
    const real = new Date(Date.UTC(d.year, d.month - 1, d.day));
    if (real.getUTCMonth() !== d.month - 1 || real.getUTCDate() !== d.day) return null;
    if (iso[4] === undefined) return days(d, 1);
    const at = zonedEpoch({ ...d, hour: Number(iso[4]), minute: Number(iso[5]) }, timeZone);
    return { from: at, to: at + 60_000 };
  }
  if (raw === "today" || raw === "now") return days(today, 1);
  if (raw === "yesterday") return days(shift(today, -1), 1);

  const words = raw.split(/\s+/);
  // "3 days ago", "a week ago"
  if (words.length === 3 && words[2] === "ago") {
    const n = amount(words[0]);
    const unit = words[1].replace(/s$/, "");
    if (n !== null && unit in UNIT_DAYS) {
      if (unit === "day") return days(shift(today, -n), 1);
      if (unit === "week") return days(shift(monday, -7 * n), 7);
      if (unit === "month") return monthSpan(p.year, p.month - n, timeZone);
      return yearSpan(p.year - n, timeZone);
    }
  }
  // "past 3 days", "last 2 weeks": from that long ago until now.
  if (words.length === 3 && (words[0] === "past" || words[0] === "last")) {
    const n = amount(words[1]);
    const unit = words[2].replace(/s$/, "");
    if (n !== null && unit in UNIT_DAYS) return { from: startOf(shift(today, -n * UNIT_DAYS[unit] + 1)), to: now + 1 };
  }
  if (words.length === 2 && (words[0] === "last" || words[0] === "this" || words[0] === "past")) {
    const unit = words[1];
    const last = words[0] !== "this";
    if (unit === "week") return days(last ? shift(monday, -7) : monday, 7);
    if (unit === "month") return monthSpan(p.year, p.month - (last ? 1 : 0), timeZone);
    if (unit === "year") return yearSpan(p.year - (last ? 1 : 0), timeZone);
    const wd = weekdayOf(unit);
    // "last friday": the Friday before this week's (or before today's when today is Friday).
    if (wd !== null) {
      const back = (weekday - wd + 7) % 7 || 7;
      return days(shift(today, -back), 1);
    }
  }
  if (words.length === 1) {
    const wd = weekdayOf(words[0]);
    if (wd !== null) return days(shift(today, -((weekday - wd + 7) % 7)), 1);
    const m = monthOf(words[0]);
    if (m !== null) return monthSpan(m > p.month ? p.year - 1 : p.year, m, timeZone);
  }
  // "dec 9", "9 december", "december 9th", "dec 9 2025"
  const md = /^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s+(\d{4}))?$/.exec(raw) ?? null;
  const dm = /^(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([a-z]+)(?:\s+(\d{4}))?$/.exec(raw) ?? null;
  const pick = md ? { month: monthOf(md[1]), day: Number(md[2]), year: md[3] } : dm ? { month: monthOf(dm[2]), day: Number(dm[1]), year: dm[3] } : null;
  if (pick && pick.month !== null) {
    let year = pick.year ? Number(pick.year) : p.year;
    // Without a year: the most recent such day.
    if (!pick.year && (pick.month > p.month || (pick.month === p.month && pick.day > p.day))) year -= 1;
    const d = { year, month: pick.month, day: pick.day };
    const real = new Date(Date.UTC(d.year, d.month - 1, d.day));
    if (real.getUTCMonth() !== d.month - 1) return null;
    return days(d, 1);
  }
  return null;
}

function monthSpan(year: number, month: number, timeZone: string): Span {
  const start = new Date(Date.UTC(year, month - 1, 1));
  const end = new Date(Date.UTC(year, month, 1));
  return {
    from: zonedEpoch({ year: start.getUTCFullYear(), month: start.getUTCMonth() + 1, day: 1 }, timeZone),
    to: zonedEpoch({ year: end.getUTCFullYear(), month: end.getUTCMonth() + 1, day: 1 }, timeZone),
  };
}

function yearSpan(year: number, timeZone: string): Span {
  return { from: zonedEpoch({ year, month: 1, day: 1 }, timeZone), to: zonedEpoch({ year: year + 1, month: 1, day: 1 }, timeZone) };
}

/** "Dec 9" (this year) or "Dec 9, 2025", in the user's zone. */
export function shortDate(ms: number, now: number, timeZone: string): string {
  const sameYear = zoneParts(ms, timeZone).year === zoneParts(now, timeZone).year;
  return new Date(ms).toLocaleDateString("en-US", { timeZone, month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}
