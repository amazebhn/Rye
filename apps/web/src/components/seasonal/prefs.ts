/**
 * Seasonal decorations (Settings → Advanced): on (the default) or off, kept in this browser like the companion's
 * choice. Changes apply at once here and in other tabs (the storage event). Which decoration is up comes from
 * `seasonFor`.
 *
 * Read by other features (the pets' seasonal hats): keep `useSeason`, `useSeasonalMode` and `useSeasonalOn` stable.
 */

import { useEffect, useState } from "react";
import { useUserProfile } from "../../utils/profile";
import { seasonFor, seasonalModeFrom, type Season, type SeasonalMode, type SeasonId } from "./seasons";

/** Only "off" is stored; nothing stored (or an older "calm" or "lively") is on. */
const KEY = "rye-seasonal";
const CHANGED = "rye-seasonal-changed";
/**
 * Development only: `localStorage["rye-season-preview"] = "halloween" | "christmas" | "newyear"` shows that decoration
 * whatever the date (for checking each one in a browser). Ignored in a build.
 */
const PREVIEW_KEY = "rye-season-preview";
const SEASON_IDS: SeasonId[] = ["halloween", "christmas", "newyear"];

export function readSeasonalMode(): SeasonalMode {
  try {
    return seasonalModeFrom(localStorage.getItem(KEY));
  } catch {
    return "on";
  }
}

export function setSeasonalMode(mode: SeasonalMode): void {
  try {
    if (mode === "off") localStorage.setItem(KEY, "off");
    else localStorage.removeItem(KEY);
  } catch {
    // Private mode: the change lasts for this page only.
  }
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: mode }));
}

/** Turns the decorations on or off. */
export function setSeasonalOn(on: boolean): void {
  setSeasonalMode(on ? "on" : "off");
}

/** "on" or "off", following changes here and in other tabs. */
export function useSeasonalMode(): SeasonalMode {
  const [mode, setMode] = useState(readSeasonalMode);
  useEffect(() => {
    const here = (e: Event) => setMode((e as CustomEvent<SeasonalMode>).detail);
    const elsewhere = (e: StorageEvent) => {
      if (e.key === KEY || e.key === null) setMode(readSeasonalMode());
    };
    window.addEventListener(CHANGED, here);
    window.addEventListener("storage", elsewhere);
    return () => {
      window.removeEventListener(CHANGED, here);
      window.removeEventListener("storage", elsewhere);
    };
  }, []);
  return mode;
}

/** Whether the decorations are on. */
export function useSeasonalOn(): boolean {
  return useSeasonalMode() !== "off";
}

/** Whether the system asks for reduced motion, following it as it changes. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const changed = () => setReduced(query.matches);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  return reduced;
}

function previewSeason(): Season | null {
  if (!import.meta.env.DEV) return null;
  try {
    const id = localStorage.getItem(PREVIEW_KEY) as SeasonId | null;
    return id && SEASON_IDS.includes(id) ? { id, showing: `${id} (preview)` } : null;
  } catch {
    return null;
  }
}

/** The user's time zone: the profile's, else "" (this computer's). */
export function useUserTimeZone(): string {
  return useUserProfile().timeZone;
}

/**
 * Today's decoration in the user's time zone, checked again every few minutes so it comes and goes at midnight. This
 * is the season whatever the setting; combine it with `useSeasonalOn` to know whether anything is shown.
 */
export function useSeason(): Season | null {
  const timeZone = useUserTimeZone();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5 * 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return previewSeason() ?? seasonFor(now, timeZone);
}
