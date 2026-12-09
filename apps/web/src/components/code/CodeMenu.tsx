import React, { useCallback, useEffect, useRef, useState } from "react";
import { useKeepInView } from "../../utils/keepInView";

const ITEMS = "[role=menuitem]:not(:disabled), [role=menuitemradio]:not(:disabled)";

/**
 * A small menu in the app's menu style (`.sidebar-dropdown`), anchored under its trigger: a ⋯ on a file
 * or a list, the branch chip's details. Closes on a click outside, Escape (taken, so a floating panel
 * around it stays open) or a choice; arrow keys move between items.
 */
export default function CodeMenu({
  label,
  title,
  trigger,
  triggerClassName = "artifacts-icon-btn",
  menuClassName = "",
  align = "right",
  above = false,
  rootClassName = "",
  onOpenChange,
  children,
}: {
  label: string;
  title?: string;
  trigger: React.ReactNode;
  triggerClassName?: string;
  menuClassName?: string;
  align?: "left" | "right";
  /** Opens over its trigger instead of under it (a trigger at the foot of a column). */
  above?: boolean;
  /** A class on the wrapper round trigger and menu (to let it fill a row). */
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
  // A menu opened from a trigger near an edge (the environment pill after a long title, a narrow window) is moved back
  // inside the window rather than running past it.
  useKeepInView(menuRef, open);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const wasOpen = useRef(false);

  useEffect(() => {
    if (wasOpen.current !== open) onOpenChangeRef.current?.(open);
    wasOpen.current = open;
    if (!open) return;
    const menu = rootRef.current?.querySelector<HTMLElement>("[role=menu]");
    menu?.querySelector<HTMLElement>(ITEMS)?.focus();
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      // ↑/↓ keep to the menu that has focus: the main one, or a submenu inside it (SubmenuRow), never moving between.
      const focused = document.activeElement as HTMLElement | null;
      const scope = (focused && rootRef.current?.contains(focused) ? focused.closest<HTMLElement>("[role=menu]") : null)
        ?? rootRef.current?.querySelector<HTMLElement>("[role=menu]");
      const items = Array.from(scope?.querySelectorAll<HTMLElement>(ITEMS) ?? []).filter((el) => el.closest("[role=menu]") === scope);
      if (items.length === 0) return;
      e.preventDefault();
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next = e.key === "ArrowDown" ? (at + 1) % items.length : (at <= 0 ? items.length : at) - 1;
      items[next].focus();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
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
      {open && (
        <div ref={menuRef} className={`sidebar-dropdown code-menu-pop code-menu-pop--${align}${above ? " code-menu-pop--above" : ""} ${menuClassName}`} role="menu" aria-label={label}>
          {children(close)}
        </div>
      )}
    </div>
  );
}
