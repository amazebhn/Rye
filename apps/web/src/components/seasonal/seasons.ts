/**
 * Which seasonal decoration is up today (Settings → Advanced → Seasonal decorations). Plain functions, no React or
 * DOM, so they are tested on their own (packages/agent-core/tests/seasonal-decorations.test.ts).
 *
 * "Today" is the user's: the profile's time zone, else this computer's. Each season is a range of calendar days,
 * inclusive at both ends, and may run across the new year.
 */

export type SeasonId = "halloween" | "christmas" | "newyear";

/** Whether the decorations are up (Settings → Advanced → Seasonal decorations): `on` (the default) or `off`. */
export type SeasonalMode = "off" | "on";
export const SEASONAL_MODES: SeasonalMode[] = ["off", "on"];

/**
 * The choice kept in `localStorage["rye-seasonal"]`: only "off" is off. Nothing stored is on, and so is anything else,
 * including "lively" and "calm" from the version that had three choices.
 */
export function seasonalModeFrom(stored: string | null | undefined): SeasonalMode {
  return stored === "off" ? "off" : "on";
}

export interface Season {
  id: SeasonId;
  /** What is showing, for the setting's description ("Christmas lights until Jan 6"). */
  showing: string;
}

interface MonthDay {
  month: number; // 1-12
  day: number;
}

interface SeasonRange {
  id: SeasonId;
  from: MonthDay;
  to: MonthDay;
  showing: string;
  /** How it is named while it isn't up ("Halloween bats from Oct 24"). */
  name: string;
}

/**
 * The calendar, most specific first: New Year's two days sit inside the Christmas lights' run and win there (the lights
 * stay up, with a little confetti).
 */
const RANGES: SeasonRange[] = [
  { id: "newyear", from: { month: 12, day: 31 }, to: { month: 1, day: 1 }, showing: "Christmas lights until Jan 6, and confetti for the New Year", name: "New Year confetti" },
  { id: "christmas", from: { month: 12, day: 1 }, to: { month: 1, day: 6 }, showing: "Christmas lights until Jan 6", name: "Christmas lights" },
  { id: "halloween", from: { month: 10, day: 24 }, to: { month: 10, day: 31 }, showing: "Halloween bats until Oct 31", name: "Halloween bats" },
];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The calendar day of `date` in `timeZone` ("" or an unknown zone: this computer's). */
export function wallDay(date: Date | number, timeZone = ""): MonthDay {
  const at = typeof date === "number" ? new Date(date) : date;
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", { timeZone, month: "numeric", day: "numeric" }).formatToParts(at);
      const month = Number(parts.find((p) => p.type === "month")?.value);
      const day = Number(parts.find((p) => p.type === "day")?.value);
      if (month && day) return { month, day };
    } catch {
      // An unknown zone: the computer's below.
    }
  }
  return { month: at.getMonth() + 1, day: at.getDate() };
}

const ordinal = (d: MonthDay) => d.month * 100 + d.day;

function inRange(day: MonthDay, from: MonthDay, to: MonthDay): boolean {
  const n = ordinal(day);
  const a = ordinal(from);
  const b = ordinal(to);
  return a <= b ? n >= a && n <= b : n >= a || n <= b; // a range across the new year wraps round
}

/** The decoration for `date` in the user's time zone, or null when nothing is up. */
export function seasonFor(date: Date | number, timeZone = ""): Season | null {
  const day = wallDay(date, timeZone);
  const range = RANGES.find((r) => inRange(day, r.from, r.to));
  return range ? { id: range.id, showing: range.showing } : null;
}

/** The setting's description of what is up today, or when the next decoration starts. */
export function seasonalSummary(date: Date | number, timeZone = ""): string {
  const now = seasonFor(date, timeZone);
  if (now) return `Showing now: ${now.showing}.`;
  const day = ordinal(wallDay(date, timeZone));
  // The next start after today, wrapping into next year. New Year is inside Christmas, so it is never "next".
  const starts = RANGES.filter((r) => r.id !== "newyear").sort((a, b) => ordinal(a.from) - ordinal(b.from));
  const next = starts.find((r) => ordinal(r.from) > day) ?? starts[0];
  return `Nothing up today. ${next.name} from ${MONTHS[next.from.month - 1]} ${next.from.day}.`;
}
