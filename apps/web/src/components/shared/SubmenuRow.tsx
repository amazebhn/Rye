import React, { useLayoutEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useKeepInView } from "../../utils/keepInView";

const GAP = 4;
const EDGE = 8;
/** How long the pointer may rest on another part of the menu, while heading for the submenu, before it closes. */
const AIM_MS = 400;
/** How soon it closes once the pointer is on another part of the menu, not heading for it. */
const LEAVE_MS = 120;

type Place = { left: number; top?: number; bottom?: number; maxHeight: number };
type Point = { x: number; y: number };

/**
 * Whether a move from `from` to `to` heads into the submenu: `to` inside the triangle from `from` to the corners of the
 * submenu's edge nearest the row (a few pixels of slack round it). A submenu drawn over its row (a phone) has no such
 * edge.
 */
export function towardSubmenu(from: Point, to: Point, sub: Pick<DOMRect, "left" | "right" | "top" | "bottom">, row: Pick<DOMRect, "left" | "right">): boolean {
  const SLACK = 4;
  const edge = sub.right <= row.left + 1 ? sub.right : sub.left >= row.right - 1 ? sub.left : null;
  if (edge === null) return false;
  // The apex sits a little behind where the pointer was, so a move straight along the row still counts.
  const back = edge < from.x ? SLACK : -SLACK;
  const a = { x: from.x + back, y: from.y };
  const b = { x: edge, y: sub.top - SLACK };
  const c = { x: edge, y: sub.bottom + SLACK };
  const side = (p: Point, q: Point, r: Point) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = side(a, b, to);
  const d2 = side(b, c, to);
  const d3 = side(c, a, to);
  const negative = d1 < 0 || d2 < 0 || d3 < 0;
  const positive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(negative && positive);
}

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

  // The pointer settling anywhere else in the same menu closes the submenu, as native menus do: another row, but also
  // a heading, a separator or rows that aren't items (the environment menu's connections; the user found the list of
  // environments staying open over them, since only items used to count). On its way to the submenu the pointer
  // crosses other rows, so a move heading into it (inside the triangle from the last point to the submenu's near
  // corners, `towardSubmenu`) only closes it if the pointer then rests there for `AIM_MS`; any other move closes it
  // after `LEAVE_MS`, unless the pointer is back on the row or in the submenu by then. Only the menu's own area counts:
  // leaving the menu altogether (the gap before the submenu, the page) changes nothing. The submenu is inside the
  // menu's element (both are in `CodeMenu`'s portal, or the sidebar's menu), so events in it reach the menu too and are
  // told apart with `contains`. Mouse only; keys are unchanged.
  useLayoutEffect(() => {
    if (!open) return;
    const menu = rowRef.current?.closest<HTMLElement>("[role=menu]");
    if (!menu) return;
    let last: Point | null = null;
    let timer = 0;
    let pending: "aim" | "leave" | null = null;
    const cancel = () => {
      window.clearTimeout(timer);
      pending = null;
    };
    const closeAfter = (kind: "aim" | "leave") => {
      cancel();
      pending = kind;
      timer = window.setTimeout(() => {
        pending = null;
        setOpen(false);
      }, kind === "aim" ? AIM_MS : LEAVE_MS);
    };
    // On the document, since the pointer leaving the menu (into the gap before the submenu) must stop a close too.
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const point = { x: e.clientX, y: e.clientY };
      const from = last;
      last = point;
      const t = e.target as Node;
      if (rowRef.current?.contains(t) || subRef.current?.contains(t) || !menu.contains(t)) {
        cancel();
        return;
      }
      const sub = subRef.current?.getBoundingClientRect();
      const row = rowRef.current?.getBoundingClientRect();
      // Heading for the submenu: wait while it keeps coming (each such move starts the wait again).
      if (from && sub && row && towardSubmenu(from, point, sub, row)) closeAfter("aim");
      // Anywhere else in the menu: close soon, and moving about there doesn't put that off.
      else if (pending !== "leave") closeAfter("leave");
    };
    document.addEventListener("pointermove", onMove);
    return () => {
      cancel();
      document.removeEventListener("pointermove", onMove);
    };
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
