/**
 * Rye's keyboard shortcuts, changeable per browser (Settings → General → Keyboard shortcuts) and kept in
 * localStorage. A shortcut is written as a spec: modifiers then the key, joined by "+", e.g. "Mod+J" or
 * "Alt+Shift+Q". `Mod` is ⌘ on a Mac and Ctrl elsewhere; `Ctrl` is the Control key itself (⌃ on a Mac, the same as
 * Mod elsewhere). Letters and digits are matched by `KeyboardEvent.code`, so ⌥ or Shift changing the typed
 * character doesn't matter; other keys by their `code` ("Slash", "F5", "ArrowUp").
 */

import { useEffect, useState } from "react";

export type ShortcutId = "quickChat" | "voiceMode" | "selectionBar";

export const SHORTCUTS: ReadonlyArray<{ id: ShortcutId; name: string; desc: string; fallback: string | null }> = [
  { id: "quickChat", name: "Quick chat", desc: "Open or hide the quick chat card.", fallback: "Mod+J" },
  { id: "voiceMode", name: "Voice mode", desc: "Start or end voice mode in the open chat.", fallback: null },
  { id: "selectionBar", name: "Selection actions", desc: "With text selected, move focus to its action bar.", fallback: "Alt+Shift+Q" },
];

export const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

const KEY = "rye-shortcuts";
const CHANGED = "rye-shortcuts-changed";

export interface Combo {
  mod: boolean;
  /** The Control key itself, on a Mac (elsewhere Ctrl is Mod). */
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  /** Lowercase letter or digit, or a `code` name ("Slash", "F5", "Enter"). */
  key: string;
}

export function parseShortcut(spec: string | null | undefined): Combo | null {
  if (!spec) return null;
  const parts = spec.split("+").map((p) => p.trim()).filter(Boolean);
  const key = parts.pop();
  if (!key) return null;
  const mods = parts.map((p) => p.toLowerCase());
  const ctrl = mods.includes("ctrl");
  return {
    // Off a Mac, Ctrl is the platform's modifier.
    mod: mods.includes("mod") || (!IS_MAC && ctrl),
    ctrl: IS_MAC && ctrl,
    alt: mods.includes("alt"),
    shift: mods.includes("shift"),
    key: key.length === 1 ? key.toLowerCase() : key,
  };
}

export function formatSpec(c: Combo): string {
  return [c.mod ? "Mod" : "", c.ctrl ? "Ctrl" : "", c.alt ? "Alt" : "", c.shift ? "Shift" : "", c.key].filter(Boolean).join("+");
}

/** The key an event is for: a letter or digit from `code`, else the `code` itself (function keys, punctuation…). */
export function eventKey(e: KeyboardEvent): string {
  const letter = /^Key([A-Z])$/.exec(e.code)?.[1];
  if (letter) return letter.toLowerCase();
  const digit = /^Digit(\d)$/.exec(e.code)?.[1];
  if (digit) return digit;
  return e.code || e.key;
}

export function matchesShortcut(e: KeyboardEvent, spec: string | null | undefined): boolean {
  const c = parseShortcut(spec);
  if (!c) return false;
  const mod = IS_MAC ? e.metaKey : e.ctrlKey;
  const ctrl = IS_MAC ? e.ctrlKey : false;
  if (mod !== c.mod || ctrl !== c.ctrl || e.shiftKey !== c.shift || e.altKey !== c.alt) return false;
  if (!IS_MAC && e.metaKey) return false;
  return eventKey(e) === c.key;
}

const KEY_SYMBOLS: Record<string, string> = {
  Slash: "/", Backslash: "\\", Comma: ",", Period: ".", Semicolon: ";", Quote: "'", Backquote: "`", Minus: "-", Equal: "=",
  BracketLeft: "[", BracketRight: "]", Space: "Space", Enter: "↵", Escape: "Esc", Tab: "Tab", Backspace: "⌫",
  ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→",
};
const keyLabel = (key: string) => (key.length === 1 ? key.toUpperCase() : KEY_SYMBOLS[key] ?? key.replace(/^Numpad/, "Num "));

/** The key caps for a shortcut: ["⌘", "J"] on a Mac, ["Ctrl", "J"] elsewhere; [] when it's off. */
export function shortcutKeys(spec: string | null | undefined): string[] {
  const c = parseShortcut(spec);
  if (!c) return [];
  const caps = IS_MAC
    ? [c.ctrl ? "⌃" : "", c.alt ? "⌥" : "", c.shift ? "⇧" : "", c.mod ? "⌘" : ""]
    : [c.mod ? "Ctrl" : "", c.alt ? "Alt" : "", c.shift ? "Shift" : ""];
  return [...caps.filter(Boolean), keyLabel(c.key)];
}

/** "⌘J" on a Mac, "Ctrl+J" elsewhere; "" when off. */
export function shortcutLabel(spec: string | null | undefined): string {
  return shortcutKeys(spec).join(IS_MAC ? "" : "+");
}

/** For `aria-keyshortcuts`: "Meta+J" on a Mac, "Control+J" elsewhere. */
export function ariaShortcut(spec: string | null | undefined): string {
  const c = parseShortcut(spec);
  if (!c) return "";
  return [c.mod ? (IS_MAC ? "Meta" : "Control") : "", c.ctrl ? "Control" : "", c.alt ? "Alt" : "", c.shift ? "Shift" : "", keyLabel(c.key)]
    .filter(Boolean)
    .join("+");
}

let cache: Partial<Record<ShortcutId, string | null>> | null = null;

function stored(): Partial<Record<ShortcutId, string | null>> {
  if (cache) return cache;
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as unknown;
    cache = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<Record<ShortcutId, string | null>>) : {};
  } catch {
    cache = {};
  }
  return cache;
}

/** The shortcut's spec, or null when it's off. */
export function readShortcut(id: ShortcutId): string | null {
  const own = stored();
  if (Object.hasOwn(own, id)) {
    const value = own[id];
    return value && parseShortcut(value) ? value : null;
  }
  return SHORTCUTS.find((s) => s.id === id)?.fallback ?? null;
}

/** Sets a shortcut (a spec), turns it off (null), or resets it to its default (undefined). */
export function setShortcut(id: ShortcutId, spec: string | null | undefined): void {
  const next = { ...stored() };
  if (spec === undefined) delete next[id];
  else next[id] = spec;
  cache = next;
  try {
    if (Object.keys(next).length) localStorage.setItem(KEY, JSON.stringify(next));
    else localStorage.removeItem(KEY);
  } catch {
    // Private mode: the change lasts for this page.
  }
  window.dispatchEvent(new CustomEvent(CHANGED));
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY && e.key !== null) return;
    cache = null;
    window.dispatchEvent(new CustomEvent(CHANGED));
  });
}

/** A shortcut's current spec; updates when it's changed here or in another tab. */
export function useShortcut(id: ShortcutId): string | null {
  const [spec, setSpec] = useState(() => readShortcut(id));
  useEffect(() => {
    const update = () => setSpec(readShortcut(id));
    window.addEventListener(CHANGED, update);
    return () => window.removeEventListener(CHANGED, update);
  }, [id]);
  return spec;
}

/** Calls `handler` on the shortcut (window, capture phase, so the page sees it first); preventDefault only on a match. */
export function useShortcutHandler(id: ShortcutId, handler: (e: KeyboardEvent) => void): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || !matchesShortcut(e, readShortcut(id))) return;
      e.preventDefault();
      handler(e);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [id, handler]);
}

const MODIFIER_CODES = /^(Meta|Control|Alt|Shift|OS)(Left|Right)?$/;

/**
 * A recorded key press as a spec, or why it can't be one: still only modifiers (wait for the key), or no modifier
 * (allowed only for function keys, since a plain key would fire while typing).
 */
export function specFromEvent(e: KeyboardEvent): { spec: string } | { wait: true } | { error: string } {
  if (MODIFIER_CODES.test(e.code) || ["Meta", "Control", "Alt", "Shift"].includes(e.key)) return { wait: true };
  const key = eventKey(e);
  const combo: Combo = {
    mod: IS_MAC ? e.metaKey : e.ctrlKey,
    ctrl: IS_MAC && e.ctrlKey,
    alt: e.altKey,
    shift: e.shiftKey,
    key,
  };
  const functionKey = /^F([1-9]|1\d|2[0-4])$/.test(key);
  if (!combo.mod && !combo.ctrl && !combo.alt && !functionKey) {
    return { error: `Use ${IS_MAC ? "⌘, ⌥ or ⌃" : "Ctrl or Alt"} with a key (or a function key), so it doesn't fire while you type.` };
  }
  if (!combo.mod && !combo.ctrl && combo.alt && !combo.shift && /^[a-z0-9]$/.test(key) && IS_MAC) {
    return { error: "⌥ with a letter types a character on a Mac; add ⌘, ⌃ or ⇧." };
  }
  return { spec: formatSpec(combo) };
}

/** Browser shortcuts a page usually never sees, or shouldn't take. */
const BROWSER_KEYS = ["Mod+T", "Mod+W", "Mod+N", "Mod+L", "Mod+R", "Mod+Q", "Mod+Tab", "Mod+Shift+T", "Mod+Shift+N", "Mod+Shift+W", "Mod+P", "Mod+F", "Mod+D", "Mod+H", "Mod+M", "Mod+S", "Mod+O", "Mod+C", "Mod+V", "Mod+X", "Mod+Z", "Mod+A", "Mod+Shift+A", "F5", "F11", "F12"];

/** Something to warn about for a spec: a browser shortcut, or another Rye shortcut using it. */
export function shortcutWarning(id: ShortcutId, spec: string): string | null {
  const norm = (s: string) => formatSpec(parseShortcut(s)!);
  const mine = norm(spec);
  const other = SHORTCUTS.find((s) => s.id !== id && readShortcut(s.id) && norm(readShortcut(s.id)!) === mine);
  if (other) return `${other.name} uses ${shortcutLabel(spec)} too; only one of them will work.`;
  if (BROWSER_KEYS.some((b) => norm(b) === mine)) return `${shortcutLabel(spec)} is a browser shortcut; it may never reach Rye.`;
  return null;
}
