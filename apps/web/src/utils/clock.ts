import { currentProfile, useUserProfile, type UserProfile } from "./profile";

// Clock times follow Settings → Profile: the user's time zone (else this computer's) and 12- or 24-hour form (else the
// locale's own). Spread these options into any toLocaleString/toLocaleTimeString that shows a time of day, so every
// time in the app reads the same way, and matches the clock the agent is given.

type ClockOptions = Pick<Intl.DateTimeFormatOptions, "hour12" | "timeZone">;

export function clockOptionsFor(p: Pick<UserProfile, "timeZone" | "timeFormat">): ClockOptions {
  const out: ClockOptions = {};
  if (p.timeFormat === "12h") out.hour12 = true;
  if (p.timeFormat === "24h") out.hour12 = false;
  if (p.timeZone) out.timeZone = p.timeZone;
  return out;
}

/** For code outside React: the profile as last fetched. */
export function clockOptions(): ClockOptions {
  return clockOptionsFor(currentProfile());
}

/** In a component: re-renders when the user changes their clock settings. */
export function useClockOptions(): ClockOptions {
  const p = useUserProfile();
  return clockOptionsFor(p);
}

/** Every IANA zone this browser knows, for the Profile picker (a short list when the browser can't say). */
export function timeZones(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  try {
    const zones = intl.supportedValuesOf?.("timeZone");
    if (zones && zones.length > 0) return zones;
  } catch {
    /* fall through */
  }
  return ["UTC", "America/Los_Angeles", "America/Denver", "America/Chicago", "America/New_York", "Europe/London", "Europe/Paris", "Europe/Berlin", "Asia/Kolkata", "Asia/Singapore", "Asia/Tokyo", "Australia/Sydney"];
}

/** This computer's own zone. */
export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
