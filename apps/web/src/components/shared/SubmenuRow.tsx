import React, { useLayoutEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useKeepInView } from "../../utils/keepInView";

const GAP = 4;
const EDGE = 8;

type Place = { left: number; top?: number; bottom?: number; maxHeight: number };

/**
 * A row of one of the app's menus (`.sidebar-dropdown`, `CodeMenu`) that opens a submenu beside it: the profile menu's
 * Theme, the environment pill's list of environments. The row names the current choice; the submenu is placed against
 * the window (fixed), on the preferred side of the menu if it fits there, else the other, else over the row (a phone),
 * kept on screen, and scrolls when it is taller than the room it has. It stays inside the menu's DOM, so a click in it
 * is a click inside the menu.
 *
 * Keys: → / Enter / Space open it and focus its chosen item, ← and Escape close it and go back to the row
 * (`CodeMenu`'s ↑/↓ keep to whichever menu has focus). The mouse opens it on hover and pointing at another row of the
 * same menu closes it.
 */
export default function SubmenuRow({
  icon,
  label,
  value,
  valueTitle,
  menuLabel,
  className = "",
  subClassName = "",
  side = "right",
  anchor = "top",
  children,
}: {
  icon: React.ReactNode;
  label: string;
  /** The current choice, after the label. */
  value?: React.ReactNode;
  valueTitle?: string;
  /** The submenu's accessible name. */
  menuLabel: string;
  className?: string;
  subClassName?: string;
  /** Which side of the menu it opens on when both fit: right for a menu at a left edge, left for one at the right. */
  side?: "right" | "left";
  /** `top`: its first item level with the row, growing down (a menu that opened downward). `bottom`: its last item
   *  level with the row, growing up (a menu that opened upward, from the sidebar's foot). */
  anchor?: "top" | "bottom";
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rowRef = useRef<HTMLButtonElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<Place | null>(null);

  const close = () => {
    setOpen(false);
    rowRef.current?.focus();
  };

  // Placed once it is drawn (hidden), so its real width decides the side.
  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return;
    }
    const rowEl = rowRef.current;
    const sub = subRef.current;
    if (!rowEl || !sub) return;
    const row = rowEl.getBoundingClientRect();
    const menu = rowEl.closest<HTMLElement>("[role=menu]")?.getBoundingClientRect() ?? row;
    const width = sub.offsetWidth;
    const right = menu.right + GAP;
    const left = menu.left - GAP - width;
    const fitsRight = right + width <= window.innerWidth - EDGE;
    const fitsLeft = left >= EDGE;
    const beside = side === "right" ? (fitsRight ? right : fitsLeft ? left : null) : fitsLeft ? left : fitsRight ? right : null;
    const over = beside === null;
    const x = over ? Math.max(EDGE, Math.min(row.left, window.innerWidth - EDGE - width)) : beside;
    if (anchor === "top") {
      const top = over ? row.bottom + GAP : row.top - GAP;
      setPlace({ left: x, top, maxHeight: Math.max(120, window.innerHeight - top - EDGE) });
    } else {
      const bottom = window.innerHeight - (over ? row.top - GAP : row.bottom + GAP);
      setPlace({ left: x, bottom, maxHeight: Math.max(120, window.innerHeight - bottom - EDGE) });
    }
  }, [open, side, anchor]);
  useKeepInView(subRef, open && place !== null);

  // Pointing at another row of the same menu closes the submenu, as menus do.
  useLayoutEffect(() => {
    if (!open) return;
    const menu = rowRef.current?.closest<HTMLElement>("[role=menu]");
    if (!menu) return;
    const onOver = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const t = e.target as HTMLElement;
      if (rowRef.current?.contains(t) || subRef.current?.contains(t)) return;
      if (t.closest?.("[role=menuitem], [role=menuitemradio]")) setOpen(false);
    };
    menu.addEventListener("pointerover", onOver);
    return () => menu.removeEventListener("pointerover", onOver);
  }, [open]);

  const focusInside = () =>
    requestAnimationFrame(() => {
      const sub = subRef.current;
      (sub?.querySelector<HTMLElement>("[data-submenu-focus]") ?? sub?.querySelector<HTMLElement>("[aria-checked=true]") ?? sub?.querySelector<HTMLElement>("[role=menuitem], [role=menuitemradio]"))?.focus();
    });

  return (
    <>
      <button
        ref={rowRef}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        className={`sidebar-dropdown-item submenu-row${open ? " is-open" : ""} ${className}`}
        onPointerEnter={(e) => { if (e.pointerType === "mouse") setOpen(true); }}
        onClick={() => { setOpen(true); focusInside(); }}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight" || e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen(true);
            focusInside();
          }
        }}
      >
        {icon}
        <span className="submenu-row-label">{label}</span>
        {value !== undefined && <span className="submenu-row-value" title={valueTitle}>{value}</span>}
        <ChevronRight size={14} className="submenu-row-chevron" aria-hidden="true" />
      </button>
      {open && (
        <div
          ref={subRef}
          className={`sidebar-dropdown submenu ${subClassName}`}
          role="menu"
          aria-label={menuLabel}
          style={place ? { left: place.left, top: place.top, bottom: place.bottom, maxHeight: place.maxHeight } : { visibility: "hidden" }}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" && !(e.target instanceof HTMLInputElement)) {
              e.preventDefault();
              close();
            } else if (e.key === "Escape") {
              // Only the submenu: the menu it belongs to stays open.
              e.preventDefault();
              e.stopPropagation();
              close();
            }
          }}
        >
          {children(close)}
        </div>
      )}
    </>
  );
}
