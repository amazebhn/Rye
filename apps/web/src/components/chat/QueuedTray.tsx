import React, { useEffect, useId, useRef, useState } from "react";
import { ChevronUp, Clock, Pencil, X } from "lucide-react";
import { AgentMentionText } from "../agents/AgentHoverCard";

/** One message waiting to be sent, as the tray shows it. */
export interface QueuedPreview {
  text: string;
  /** Files and SOPs/tools/quotes going with it (a message may be only files). */
  files?: number;
  refs?: number;
}

interface Props {
  items: QueuedPreview[];
  /**
   * Why they're waiting. `reply`: a reply is being written, and the first goes when it finishes (Stop ends it now,
   * which sends the first at once). `answer`: the run stopped on a question; they go after the reply to the answer.
   */
  waitingFor: "reply" | "answer";
  onEdit?: (index: number) => void;
  onRemove?: (index: number) => void;
}

/** "2 files", "1 file and 1 SOP": what goes with a message that has no text, or after its text. */
function extras(item: QueuedPreview): string {
  const parts: string[] = [];
  if (item.files) parts.push(`${item.files} ${item.files === 1 ? "file" : "files"}`);
  if (item.refs) parts.push(`${item.refs} ${item.refs === 1 ? "reference" : "references"}`);
  return parts.join(" and ");
}

function Preview({ item }: { item: QueuedPreview }) {
  const more = extras(item);
  if (!item.text.trim()) return <span className="queued-tray-extra">{more || "Empty message"}</span>;
  return (
    <>
      <AgentMentionText text={item.text} />
      {more && <span className="queued-tray-extra"> · {more}</span>}
    </>
  );
}

/**
 * Messages typed while a reply is being written, on one fixed-height strip tucked against the composer's top edge
 * (like a code session's plan row): "Queued", the next message's text, when it goes, and Edit / Remove. Two or more
 * open as a numbered list above the strip, in the order they will be sent, so the composer never grows into the
 * conversation and nothing about them looks like a message already sent. The input box below never moves: the
 * strip takes its height from the space above it.
 */
export default function QueuedTray({ items, waitingFor, onEdit, onRemove }: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const popId = useId();
  const many = items.length > 1;
  const first = items[0];

  // One left: everything is on the strip again.
  useEffect(() => {
    if (!many) setOpen(false);
  }, [many]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (!rootRef.current?.contains(document.activeElement)) return;
      e.preventDefault();
      setOpen(false);
      toggleRef.current?.focus();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Said to screen readers when a message joins the queue (a send leaves it without a word: the reply says it).
  const [said, setSaid] = useState("");
  const count = useRef(items.length);
  useEffect(() => {
    if (items.length > count.current) {
      setSaid(waitingFor === "answer"
        ? `Message queued, number ${items.length}. It sends after you answer.`
        : `Message queued, number ${items.length}. It sends when this reply finishes.`);
    }
    count.current = items.length;
  }, [items.length, waitingFor]);

  // Focus mustn't fall to the page when the button it was on goes: the next row's, else the message field.
  const afterRemove = (index: number) => {
    const field = rootRef.current?.closest(".input-bar")?.querySelector<HTMLElement>(".chat-input");
    onRemove?.(index);
    requestAnimationFrame(() => {
      const left = rootRef.current?.querySelectorAll<HTMLElement>(".queued-pop .queued-remove");
      const next = left && left.length > 0 ? left[Math.min(index, left.length - 1)] : null;
      if (next) next.focus();
      else if (items.length > 1 && toggleRef.current) toggleRef.current.focus();
      else field?.focus({ preventScroll: true });
    });
  };

  if (!first) return null;

  // Stop ends the reply, and ending it sends the next queued message at once: said wherever there's room.
  const when = waitingFor === "answer" ? "Sends after you answer" : "Sends when this reply finishes";
  const whenShort = waitingFor === "answer" ? "After your answer" : "After this reply";
  const stopNote = waitingFor === "reply" ? (many ? "Stop the reply to send the next one now." : "Stop the reply to send it now.") : null;
  const stopShort = waitingFor === "reply" ? "or Stop to send now" : null;

  return (
    <div ref={rootRef} className="queued-tray" role="region" aria-label="Queued messages">
      <div className="queued-tray-row">
        <Clock size={13} className="queued-tray-icon" aria-hidden="true" />
        <span className="queued-tray-count">{many ? `${items.length} queued` : "Queued"}</span>
        <span className="queued-tray-text" title={first.text || undefined}>
          {many && <span className="queued-tray-next">Next: </span>}
          <Preview item={first} />
        </span>
        <span className="queued-tray-when" title={stopNote ? `${when}. ${stopNote}` : when}>
          <span className="queued-tray-when-long">
            {when}
            {stopShort && <span className="queued-tray-when-stop" aria-hidden="true">, {stopShort}</span>}
          </span>
          <span className="queued-tray-when-short" aria-hidden="true">{whenShort}</span>
          {stopNote && <span className="attach-sr-only">. {stopNote}</span>}
        </span>
        {many ? (
          <button
            ref={toggleRef}
            type="button"
            className="queued-tray-toggle"
            aria-expanded={open}
            aria-controls={popId}
            aria-label={open ? "Hide queued messages" : `Show all ${items.length} queued messages`}
            title={open ? "Hide" : "Show all"}
            onClick={() => setOpen((v) => !v)}
          >
            <ChevronUp size={14} aria-hidden="true" className={open ? "is-open" : undefined} />
          </button>
        ) : (
          <span className="queued-tray-actions">
            {onEdit && (
              <button type="button" className="queued-tray-btn" aria-label="Edit queued message" title="Edit: back into the message box" onClick={() => onEdit(0)}>
                <Pencil size={13} aria-hidden="true" />
              </button>
            )}
            {onRemove && (
              <button type="button" className="queued-tray-btn queued-remove" aria-label="Remove queued message" title="Remove" onClick={() => afterRemove(0)}>
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </span>
        )}
      </div>
      {open && many && (
        <div className="queued-pop" id={popId} role="group" aria-label="Queued messages, in the order they send">
          <div className="queued-pop-head">Queued: they send in this order, each after the reply before it</div>
          <ol className="queued-pop-list">
            {items.map((item, i) => (
              <li key={`${i}:${item.text}`} className="queued-pop-item">
                <span className="queued-pop-num" aria-hidden="true">{i + 1}</span>
                <span className="queued-pop-text">
                  <span className="attach-sr-only">{i === 0 ? "Next: " : `Number ${i + 1}: `}</span>
                  <Preview item={item} />
                </span>
                {onEdit && (
                  <button type="button" className="queued-tray-btn" aria-label={`Edit queued message ${i + 1}`} title="Edit: back into the message box" onClick={() => onEdit(i)}>
                    <Pencil size={13} aria-hidden="true" />
                  </button>
                )}
                {onRemove && (
                  <button type="button" className="queued-tray-btn queued-remove" aria-label={`Remove queued message ${i + 1}`} title="Remove" onClick={() => afterRemove(i)}>
                    <X size={14} aria-hidden="true" />
                  </button>
                )}
              </li>
            ))}
          </ol>
          <div className="queued-pop-foot">
            {waitingFor === "answer" ? "The first sends once you've answered the question and the reply finishes." : "The first sends when this reply finishes. Stop the reply to send it now."}
          </div>
        </div>
      )}
      <span className="attach-sr-only" aria-live="polite">{said}</span>
    </div>
  );
}
