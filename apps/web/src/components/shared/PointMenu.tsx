import React, { useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { fitInView, useKeepInView } from "../../utils/keepInView";
import { focusFirstMenuItem, moveMenuFocus } from "../code/CodeMenu";

/** Space between the pointer and the menu, and its distance from the window's edges. */
const OFFSET = 2;
const EDGE = 8;

/**
 * A context menu opened at a point, with no trigger of its own: a right-click (a trackpad's two-finger click), or
 * Shift+F10 / the ContextMenu key on something focused. It is `CodeMenu`'s menu (the app's `.sidebar-dropdown`, portalled
 * to `body`, fixed, in the menus' layer) placed with its top-left corner at the point, or its right or bottom edge there
 * when there is no room past it (as an operating system's menu does), then kept on screen (`useKeepInView`).
 *
 * Closes on a choice, a press outside (a second right-click elsewhere closes it before the next opens), Escape (taken,
 * so a dialog round it stays open), Tab, a scroll or wheel in what it was opened on (`scope`: a board pans under it), a
 * window resize or the window losing focus. ↑/↓ step through its items (`moveMenuFocus`); the first item takes focus when it opens. Focus
 * goes back to `returnFocus` (what had it before) when it closes by key.
 */
export default function PointMenu({
  at,
  label,
  menuClassName = "",
  onClose,
  returnFocus,
  scope,
  children,
}: {
  /** What the menu was opened on (a board): a scroll or wheel in it, or in something holding it, closes the menu.
   *  Without it, any scroll or wheel outside the menu does. */
  scope?: HTMLElement | null;
  /** Where it opens, in window coordinates. */
  at: { x: number; y: number };
  label: string;
  menuClassName?: string;
  onClose: () => void;
  returnFocus?: HTMLElement | null;
  children: (close: () => void) => React.ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const returnRef = useRef(returnFocus);
  returnRef.current = returnFocus;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  // Placed before it paints: past the point when it fits, flipped to the point's other side when it doesn't.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const w = menu.offsetWidth;
    const h = menu.offsetHeight;
    const left = at.x + OFFSET + w > window.innerWidth - EDGE && at.x - OFFSET - w >= EDGE ? at.x - OFFSET - w : at.x + OFFSET;
    const top = at.y + OFFSET + h > window.innerHeight - EDGE && at.y - OFFSET - h >= EDGE ? at.y - OFFSET - h : at.y + OFFSET;
    menu.style.setProperty("--code-menu-left", `${Math.round(left)}px`);
    menu.style.setProperty("--code-menu-top", `${Math.round(top)}px`);
    menu.style.setProperty("--code-menu-bottom", "auto");
    fitInView(menu);
  }, [at.x, at.y]);
  useKeepInView(menuRef, true);

  useEffect(() => {
    const menu = menuRef.current;
    focusFirstMenuItem(menu);
    const inside = (t: EventTarget | null) => t instanceof Node && !!menu?.contains(t);
    const close = (refocus: boolean) => {
      onCloseRef.current();
      if (refocus) returnRef.current?.focus({ preventScroll: true });
    };
    const onDown = (e: PointerEvent) => {
      if (!inside(e.target)) close(false);
    };
    // Taken before anything else hears them (capture), as CodeMenu does. Nothing is stopped here: a submenu
    // (SubmenuRow) handles its own →, ← and Escape, and what is behind the menu ignores keys from inside it.
    const onKey = (e: KeyboardEvent) => {
      const focused = document.activeElement;
      if (e.key === "Escape") {
        // A submenu closes itself first.
        if (focused && menu?.contains(focused) && focused.closest("[role=menu]") !== menu) return;
        e.preventDefault();
        close(true);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        close(true);
        return;
      }
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && moveMenuFocus(menu, e.key)) e.preventDefault();
    };
    // Only a scroll or wheel that moves what the point is on: other parts of the page settle by themselves as a menu
    // opens (a chip added to a composer scrolls it), and closing on those closed the menu as it opened.
    const onScroll = (e: Event) => {
      const t = e.target;
      if (inside(t)) return;
      const scope = scopeRef.current;
      if (!scope || t === document || (t instanceof globalThis.Node && (t.contains(scope) || scope.contains(t)))) close(false);
    };
    const onBlur = () => close(false);
    const onResize = () => close(false);
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("wheel", onScroll, { capture: true, passive: true });
    window.addEventListener("blur", onBlur);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("wheel", onScroll, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  return createPortal(
    <div
      ref={menuRef}
      className={`sidebar-dropdown code-menu-pop point-menu ${menuClassName}`}
      role="menu"
      aria-label={label}
      // A right-click on the menu itself shows neither the browser's menu nor another of ours.
      onContextMenu={(e) => e.preventDefault()}
    >
      {children(() => onCloseRef.current())}
    </div>,
    document.body,
  );
}
