import { useSyncExternalStore } from "react";
import { CARD_TILT_KEY, clampTilt, readCardTilt } from "./boardTilt";

/** "Card tilt" (boardTilt.ts), per browser: read by the board and its opened stacks, set from the dock's ⓘ. */
const listeners = new Set<() => void>();
let current = typeof window === "undefined" ? 0.3 : readCardTilt();

function subscribe(fn: () => void) {
  listeners.add(fn);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== CARD_TILT_KEY) return;
    current = readCardTilt();
    fn();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", onStorage);
  };
}

export function setCardTilt(value: number): void {
  current = clampTilt(value);
  try {
    localStorage.setItem(CARD_TILT_KEY, String(current));
  } catch {
    // Private mode: for this page only.
  }
  for (const fn of listeners) fn();
}

export function useCardTilt(): number {
  return useSyncExternalStore(subscribe, () => current, () => current);
}
