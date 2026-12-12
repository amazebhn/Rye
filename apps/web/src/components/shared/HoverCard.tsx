import React, { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useKeepInView } from "../../utils/keepInView";

/**
 * A card for an element in the text (a pill, a bite's value): under it, above when there's no room below, portalled
 * to `body` in the hover cards' layer (400) and kept on screen (`useKeepInView`). It is measured hidden first, so it
 * never shows for a frame past an edge. Pointer over the card keeps it open (`onHold`).
 *
 * The shell `RefHoverCard` (pills) and `BiteCard` (bites) share; what goes in it is theirs.
 */
export function HoverCard({
  anchor,
  onHold,
  id,
  className = "ref-card",
  role = "tooltip",
  label,
  children,
  onKeyDown,
  cardRef,
}: {
  anchor: HTMLElement;
  onHold?: (holding: boolean) => void;
  id?: string;
  className?: string;
  role?: "tooltip" | "dialog";
  /** The dialog's name, when it is one. */
  label?: string;
  children: React.ReactNode;
  onKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  cardRef?: React.MutableRefObject<HTMLDivElement | null>;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const r = anchor.getBoundingClientRect();
    const height = ref.current?.offsetHeight ?? 140;
    const below = r.bottom + 6 + height <= window.innerHeight - 8;
    setPos({ left: r.left, top: below ? r.bottom + 6 : Math.max(8, r.top - 6 - height) });
  }, [anchor]);
  useKeepInView(ref, pos !== null);
  return createPortal(
    <div
      ref={(el) => {
        ref.current = el;
        if (cardRef) cardRef.current = el;
      }}
      id={id}
      role={role}
      aria-label={role === "dialog" ? label : undefined}
      className={className}
      style={pos ? { left: pos.left, top: pos.top } : { visibility: "hidden", left: 0, top: 0 }}
      onPointerEnter={() => onHold?.(true)}
      onPointerLeave={() => onHold?.(false)}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>,
    document.body,
  );
}
