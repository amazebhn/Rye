/**
 * Which animal walks about (Settings → Advanced → Companion): none, the capybara or the duck. Kept in this browser.
 * **Off unless one was chosen** (the user's call). Changes apply at once here and in other tabs (the storage event).
 */

import { useEffect, useState } from "react";

export type CompanionKind = "capybara" | "duck";
export type CompanionChoice = CompanionKind | "off";

export const COMPANION_CHOICES: Array<{ key: CompanionChoice; name: string }> = [
  { key: "off", name: "None" },
  { key: "capybara", name: "Capybara" },
  { key: "duck", name: "Duck" },
];

/** The key from when the capybara was the only animal; it now holds the choice. Nothing stored means off. */
const KEY = "rye-capybara";
const CHANGED = "rye-companion-changed";

export function readCompanion(): CompanionChoice {
  try {
    const stored = localStorage.getItem(KEY);
    return stored === "capybara" || stored === "duck" ? stored : "off";
  } catch {
    return "off";
  }
}

export function setCompanion(choice: CompanionChoice): void {
  try {
    if (choice === "off") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch {
    // Private mode: the change lasts for this page only.
  }
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: choice }));
}

export function useCompanion(): CompanionChoice {
  const [choice, setChoice] = useState(readCompanion);
  useEffect(() => {
    const here = (e: Event) => setChoice((e as CustomEvent<CompanionChoice>).detail);
    const elsewhere = (e: StorageEvent) => {
      if (e.key === KEY || e.key === null) setChoice(readCompanion());
    };
    window.addEventListener(CHANGED, here);
    window.addEventListener("storage", elsewhere);
    return () => {
      window.removeEventListener(CHANGED, here);
      window.removeEventListener("storage", elsewhere);
    };
  }, []);
  return choice;
}
