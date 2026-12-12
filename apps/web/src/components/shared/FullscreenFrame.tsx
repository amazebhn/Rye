import React, { createContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, X } from "lucide-react";

/** Where a table shown full screen should draw its controls: a slot in the viewer's header bar. Null elsewhere. */
export const TableToolbarSlot = createContext<HTMLElement | null>(null);

/** A title that reads like a query (SQL, a log filter) rather than a name: shown as code. */
const looksLikeQuery = (text: string) =>
  text.includes("\n") || /^\s*(select|with|show|describe|explain|fields|filter|stats|search|index=|\{)/i.test(text) || text.length > 90;

/**
 * The full-screen viewer's title: one line with an ellipsis, so it never pushes into the controls.
 * A long or multi-line one (usually the query behind the table) can be opened in full and copied.
 * An optional muted line under it says what the thing is (a file's name and size, when a result expires).
 */
function FullscreenTitle({ title, subtitle }: { title?: string; subtitle?: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const lineRef = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  const text = title?.trim() ?? "";
  const query = text ? looksLikeQuery(text) : false;

  // Offer "Show query" only when the line doesn't fit or the text has more than one line.
  useEffect(() => {
    const el = lineRef.current;
    if (!el) return;
    const measure = () => setCut(el.scrollWidth > el.clientWidth + 1 || text.includes("\n"));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);

  const sub = subtitle !== undefined && <div className="table-fullscreen-subtitle">{subtitle}</div>;
  // No title (a reply's table opened full screen): `is-empty` lets the bar put the table's controls on its one row.
  if (!text) return <div className={`table-fullscreen-title${sub ? "" : " is-empty"}`}><div className="table-fullscreen-title-row">{sub}</div></div>;
  const oneLine = text.replace(/\s+/g, " ");
  return (
    <div className={`table-fullscreen-title${query ? " is-query" : ""}${open ? " is-open" : ""}`}>
      {/* One line: the title, then its details in muted text, which give way first. */}
      <div className="table-fullscreen-title-row">
        <div className="table-fullscreen-title-line">
          <span ref={lineRef} className="table-fullscreen-title-text" title={open ? undefined : text}>
            {oneLine}
          </span>
          {(cut || open) && (
            <button type="button" className="table-fullscreen-title-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
              {open ? "Hide" : query ? "Show query" : "Show all"}
            </button>
          )}
        </div>
        {sub}
      </div>
      {open && (
        <div className="table-fullscreen-title-full">
          <pre>{text}</pre>
          <button
            type="button"
            className="table-frame-action"
            onClick={() => {
              void navigator.clipboard.writeText(text).then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1400);
              });
            }}
            aria-label={query ? "Copy query" : "Copy title"}
            title={query ? "Copy query" : "Copy title"}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </button>
        </div>
      )}
    </div>
  );
}

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface FullscreenFrameProps {
  /** What is shown: a name, or often the query behind a table. */
  title?: string;
  /** One muted line under the title. Pass it (even empty) from the start when it will arrive, so its line is kept. */
  subtitle?: React.ReactNode;
  /** The dialog's accessible name. */
  label: string;
  /** Drawn before the title (a previous/next switcher). */
  lead?: React.ReactNode;
  /** Drawn after the title, before the close button. */
  actions?: React.ReactNode;
  closeLabel?: string;
  className?: string;
  onClose: () => void;
  children: React.ReactNode;
}

/**
 * The app's full-screen viewer: a dialog over the whole window (layer 700). Its header is the chat header's bar
 * (55px, 30px controls): the title and its details on one line, then the viewer's actions and close. Under it
 * is a slot (TableToolbarSlot) a table inside draws its own controls into, which collapses when nothing does. Escape closes it; Tab stays inside; closing hands focus back
 * to whatever had it. Mount it to open, unmount to close. Used by TableFrame (tables) and the Artifacts viewer.
 */
export default function FullscreenFrame({ title, subtitle, label, lead, actions, closeLabel = "Close full-screen view", className, onClose, children }: FullscreenFrameProps) {
  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  // Read through a ref, so a parent re-rendering with a new callback never re-runs the effect below
  // (which would hand focus back and take it again).
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.style.overflow = "hidden";
    const focusFrame = window.requestAnimationFrame(() => closeButtonRef.current?.focus());
    const handleDialogKey = (event: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (event.key === "Escape") {
        // A menu open in it (CodeMenu, portalled out of the frame) takes Escape first and marks it handled.
        if (event.defaultPrevented) return;
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      // Focus that ended up outside (the control it was on went away) comes back in.
      if (!dialog.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && (active === first || active === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handleDialogKey);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleDialogKey);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, []);

  return createPortal(
    <div
      ref={dialogRef}
      className={`table-fullscreen${className ? ` ${className}` : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      tabIndex={-1}
    >
      <header className="table-fullscreen-header">
        {/* Row 1: what this is (a name, or often the query that made a table) and the viewer's actions. */}
        <div className="table-fullscreen-top">
          {lead}
          <FullscreenTitle key={title ?? ""} title={title} subtitle={subtitle} />
          {actions}
          <button
            type="button"
            ref={closeButtonRef}
            className="table-frame-action table-fullscreen-close"
            onClick={() => onCloseRef.current()}
            aria-label={closeLabel}
            title="Close (Esc)"
          >
            <X size={16} />
          </button>
        </div>
        {/* Row 2: a table's own controls (search, group, chart), drawn here by the table itself. */}
        <div ref={setToolbarSlot} className="table-fullscreen-tools" />
      </header>
      <div className="table-fullscreen-content">
        {/* Rendered once the header slot exists, so the controls never flash in the wrong place. */}
        {toolbarSlot && <TableToolbarSlot.Provider value={toolbarSlot}>{children}</TableToolbarSlot.Provider>}
      </div>
    </div>,
    document.body,
  );
}
