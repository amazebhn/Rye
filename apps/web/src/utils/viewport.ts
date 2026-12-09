import { useSyncExternalStore } from "react";

/**
 * Below this width the app is laid out for a phone: the sidebar becomes a drawer over the content,
 * and the stylesheets switch to their `@media (max-width: 767px)` rules. Keep the two in step.
 */
export const MOBILE_BREAKPOINT = 768;
export const MOBILE_QUERY = `(max-width: ${MOBILE_BREAKPOINT - 1}px)`;

/**
 * The layout the page had when printing started, held until it ends. Paper is narrower than the breakpoint, so the
 * query matches while printing; were React to switch to the phone layout then, the page's tree would change under the
 * printer after it was laid out (a note's print copy was remounted empty and printed blank sheets). The stylesheets'
 * phone rules still apply on paper; only components keep their layout.
 */
let heldForPrint: boolean | null = null;
const printListeners = new Set<() => void>();

if (typeof window !== "undefined") {
  window.addEventListener("beforeprint", () => {
    if (heldForPrint === null) heldForPrint = window.matchMedia(MOBILE_QUERY).matches;
  });
  window.addEventListener("afterprint", () => {
    heldForPrint = null;
    for (const listener of printListeners) listener();
  });
}

function subscribe(onChange: () => void): () => void {
  const media = window.matchMedia(MOBILE_QUERY);
  media.addEventListener("change", onChange);
  printListeners.add(onChange);
  return () => {
    media.removeEventListener("change", onChange);
    printListeners.delete(onChange);
  };
}

export function isMobileViewport(): boolean {
  if (typeof window === "undefined") return false;
  return heldForPrint ?? window.matchMedia(MOBILE_QUERY).matches;
}

/** True while the window is phone-sized (narrower than MOBILE_BREAKPOINT); while printing, what it was before. */
export function useIsMobile(): boolean {
  return useSyncExternalStore(subscribe, isMobileViewport, () => false);
}
