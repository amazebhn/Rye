import { useLayoutEffect, type RefObject } from "react";

/**
 * Keeps an open popover inside the visible screen: after it renders (and on resize, or the phone's keyboard
 * changing the visible area), it is moved back in from any edge it crosses, by its real size, `margin` px from
 * the edge. It uses the CSS `translate` property, which adds to wherever the popover was placed (by CSS or by
 * `top`/`left`) and leaves `transform` to its animations. Added after popovers spilled off a phone's screen and
 * past the bottom of the window (the goal popover, the agent card).
 */
export function useKeepInView(ref: RefObject<HTMLElement | null>, open: boolean, margin = 8): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!open || !el) return;
    const fit = () => fitInView(el, margin);
    fit();
    window.addEventListener("resize", fit);
    window.visualViewport?.addEventListener("resize", fit);
    return () => {
      window.removeEventListener("resize", fit);
      window.visualViewport?.removeEventListener("resize", fit);
    };
  }, [ref, open, margin]);
}

/** One pass of `useKeepInView`, for a popover that is placed again (CodeMenu following its trigger). */
export function fitInView(el: HTMLElement, margin = 8): void {
  el.style.translate = "";
  const r = el.getBoundingClientRect();
  const vv = window.visualViewport;
  const width = vv?.width ?? document.documentElement.clientWidth;
  const height = vv?.height ?? window.innerHeight;
  const top = vv?.offsetTop ?? 0;
  const left = vv?.offsetLeft ?? 0;
  let dx = 0;
  let dy = 0;
  if (r.right > left + width - margin) dx = left + width - margin - r.right;
  if (r.left + dx < left + margin) dx = left + margin - r.left;
  if (r.bottom > top + height - margin) dy = top + height - margin - r.bottom;
  if (r.top + dy < top + margin) dy = top + margin - r.top;
  if (dx || dy) el.style.translate = `${Math.round(dx)}px ${Math.round(dy)}px`;
}
