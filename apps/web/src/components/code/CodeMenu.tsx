import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { fitInView, useKeepInView } from "../../utils/keepInView";

const ITEMS = "[role=menuitem]:not(:disabled), [role=menuitemradio]:not(:disabled), [role=menuitemcheckbox]:not(:disabled)";
/** The menu's distance from the window's edges when it chooses a side. */
const EDGE = 8;

/**
 * A small menu in the app's menu style (`.sidebar-dropdown`), anchored under its trigger: a ⋯ on a file
 * or a list, the branch chip's details. Closes on a click outside, Escape (taken, so a floating panel
 * around it stays open), Tab (focus goes on from the trigger) or a choice; arrow keys move between items.
 *
 * The open menu is portalled to `body` and placed against the window (fixed, in the menus' layer, 500) from the
 * trigger's rect, so no scrolling list, card or panel round its trigger can clip it, and no stacking context there can
 * hide it (the user found the MCP servers list cutting off its last rows' ⋯ menus). It opens under the trigger, or over
 * it when asked (`above`) or when only there is there room, and is kept on screen (`useKeepInView`). When anything
 * holding the trigger scrolls, it follows the trigger, and closes once the trigger has scrolled out of that view; a
 * window resize places it again. In React it is still
 * the trigger's child, so its events bubble to the trigger's ancestors as before (a card's `stopPropagation`, a
 * modal's handlers), and a click in it is not "outside" the menu. Containers with their own click-outside check that
 * reads the DOM count `.sidebar-dropdown` / `[role=menu]` as theirs (the task sheet, the Artifacts card, a bite card).
 */
export default function CodeMenu({
  label,
  title,
  trigger,
  triggerClassName = "artifacts-icon-btn",
  menuClassName = "",
  align = "right",
  above = false,
  gap = 6,
  rootClassName = "",
  onOpenChange,
  children,
}: {
  label: string;
  title?: string;
  trigger: React.ReactNode;
  triggerClassName?: string;
  menuClassName?: string;
  /** Which edge of the trigger the menu lines up with. */
  align?: "left" | "right";
  /** Opens over its trigger instead of under it (a trigger at the foot of a column). Either way it takes the other
   *  side when its own has no room for it and the other has more. */
  above?: boolean;
  /** Space between trigger and menu, px. */
  gap?: number;
  /** A class on the wrapper round the trigger (to let it fill a row). */
  rootClassName?: string;
  /** Told when the menu opens or closes (to refresh what it shows). */
  onOpenChange?: (open: boolean) => void;
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);

  // Where it goes, from the trigger's rect. Written as custom properties the stylesheet reads (`.code-menu-pop`), so a
  // menu that places itself in CSS (the environment menu on a phone, a card under the header) still can.
  const place = useCallback((keepSide = false) => {
    const button = buttonRef.current;
    const menu = menuRef.current;
    if (!button || !menu) return;
    const r = button.getBoundingClientRect();
    const s = menu.style;
    s.setProperty("--code-menu-trigger-width", `${Math.round(r.width)}px`);
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const roomBelow = window.innerHeight - r.bottom - gap - EDGE;
    const roomAbove = r.top - gap - EDGE;
    const up = keepSide && menu.dataset.side
      ? menu.dataset.side === "above"
      : above ? !(height > roomAbove && roomBelow > roomAbove) : height > roomBelow && roomAbove > roomBelow;
    s.setProperty("--code-menu-left", `${Math.round(align === "right" ? r.right - width : r.left)}px`);
    if (up) {
      s.setProperty("--code-menu-top", "auto");
      s.setProperty("--code-menu-bottom", `${Math.round(window.innerHeight - r.top + gap)}px`);
    } else {
      s.setProperty("--code-menu-top", `${Math.round(r.bottom + gap)}px`);
      s.setProperty("--code-menu-bottom", "auto");
    }
    menu.dataset.side = up ? "above" : "below";
  }, [above, align, gap]);

  // Placed before it paints (and before useKeepInView below measures it), and again when the window changes size.
  useLayoutEffect(() => {
    if (!open) return;
    place();
    const onResize = () => place();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open, place]);
  // A menu opened from a trigger near an edge (the environment pill after a long title, a narrow window) is moved back
  // inside the window rather than running past it.
  useKeepInView(menuRef, open);
  const placeRef = useRef(place);
  placeRef.current = place;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const wasOpen = useRef(false);

  useEffect(() => {
    if (wasOpen.current !== open) onOpenChangeRef.current?.(open);
    wasOpen.current = open;
    if (!open) return;
    const inMenu = (node: Node | null) => !!node && (!!rootRef.current?.contains(node) || !!menuRef.current?.contains(node));
    menuRef.current?.querySelector<HTMLElement>(ITEMS)?.focus({ preventScroll: true });
    const onDown = (e: PointerEvent) => {
      if (!inMenu(e.target as Node)) setOpen(false);
    };
    // Keys are taken before anything else hears them (capture): a dialog or panel round the menu then sees Escape as
    // handled (`defaultPrevented`), a focus trap sees focus back on the trigger after Tab, and a wrapper in the React
    // tree that stops key events (a card's) can't keep the arrows from the menu.
    const onKey = (e: KeyboardEvent) => {
      const focused = document.activeElement;
      if (e.key === "Escape") {
        // A submenu (SubmenuRow) closes itself first.
        if (focused && menuRef.current?.contains(focused) && focused.closest("[role=menu]") !== menuRef.current) return;
        e.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
        return;
      }
      // Tab leaves the menu as it leaves a native one: closed, the browser moving focus on from the trigger.
      if (e.key === "Tab" && focused && menuRef.current?.contains(focused)) {
        setOpen(false);
        buttonRef.current?.focus();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      // ↑/↓ keep to the menu that has focus: the main one, or a submenu inside it (SubmenuRow), never moving between.
      const scope = (focused && menuRef.current?.contains(focused) ? focused.closest<HTMLElement>("[role=menu]") : null) ?? menuRef.current;
      const items = Array.from(scope?.querySelectorAll<HTMLElement>(ITEMS) ?? []).filter((el) => el.closest("[role=menu]") === scope);
      if (items.length === 0) return;
      e.preventDefault();
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next = e.key === "ArrowDown" ? (at + 1) % items.length : (at <= 0 ? items.length : at) - 1;
      items[next].focus();
    };
    // Its trigger's list or panel scrolled: the menu follows the trigger while the trigger is still in view there, and
    // closes once it has scrolled out. Following rather than always closing, since a list may scroll by itself (a
    // thread loading, a panel settling) just as a menu opens. A scroll inside the menu (a long one, a submenu) or of
    // the page itself (a phone's keyboard) doesn't count.
    const onScroll = (e: Event) => {
      const target = e.target;
      const button = buttonRef.current;
      const menu = menuRef.current;
      if (!(target instanceof Element) || !button || !menu || menu.contains(target) || !target.contains(button)) return;
      const r = button.getBoundingClientRect();
      const view = target.getBoundingClientRect();
      if (r.bottom <= view.top || r.top >= view.bottom || r.right <= view.left || r.left >= view.right) {
        setOpen(false);
        return;
      }
      placeRef.current(true);
      fitInView(menu);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  return (
    <div className={`code-menu ${rootClassName}`} ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className={`${triggerClassName}${open ? " active" : ""}`}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={title ?? label}
      >
        {trigger}
      </button>
      {open && createPortal(
        <div ref={menuRef} className={`sidebar-dropdown code-menu-pop code-menu-pop--${align}${above ? " code-menu-pop--above" : ""} ${menuClassName}`} role="menu" aria-label={label}>
          {children(close)}
        </div>,
        document.body,
      )}
    </div>
  );
}
