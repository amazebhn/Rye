import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, ExternalLink, MessageSquarePlus, Pencil, RotateCw } from "lucide-react";
import { IP_LOOKUP_SITE, ipLookupUrl, type BiteLookupResult, type BiteView } from "@rye/shared";
import Modal from "../shared/Modal";
import { addContextToChat } from "../../utils/contextRefs";
import { useClockOptions } from "../../utils/clock";
import { bitesEnv, openBiteEditor, useBiteLookup } from "../../utils/bitesApi";
import { allFields, answerForLookup, cardState, checkedAgo, formatCell, isStatusValue, kindLine, lookupTable, stateMessage, type CardField } from "../../utils/biteView";

/** Copies a value, with "Copied" shown for 1.5 s. */
export function useCopyValue(value: string): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return [copied, () => {
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    }, () => {});
  }];
}

/**
 * The value as a button that copies it, "Copied" swapped into the same grid cell so it keeps its width. The card's
 * head and the expanded view's both use it.
 */
export function BiteValueButton({ value, copied, onCopy, className = "" }: { value: string; copied: boolean; onCopy: () => void; className?: string }) {
  return (
    <button type="button" className={`bite-card-value${copied ? " is-copied" : ""}${className ? ` ${className}` : ""}`} onClick={onCopy} aria-label={copied ? "Copied" : `Copy ${value}`} title="Click to copy">
      <code>{value}</code>
      <span className="bite-card-copied" aria-hidden="true"><Check size={13} /> Copied</span>
    </button>
  );
}

/*
 * A bite's expanded view (the user: "clicking the underline [for] opening an expanded bite view"): the record in full.
 * The shared Modal (`modal--wide`; full screen on a phone), portalled to `body` so nothing in the reply moves or clips
 * it. Its head is the value (a click copies it, as in the card) and the card's actions as labelled buttons; then one
 * section per lookup, each saying where its answer came from (connection · database · table, how long it took, when
 * it was checked) and showing every field the answer has, not only the card's: one match as a field grid, several
 * as a table with a row per match (up to the lookup's limit, `BITE_LIMITS.rows`, with a line when there were more).
 *
 * Each lookup is asked for alone (`POST /bites/lookup` with its `lookup` index), through the tab's cache like the
 * card; the card's own answer stands in for the lookup that gave it (`answerForLookup`), so opening the view from a
 * card asks only for the others. A lookup whose connection this environment lacks is shown, and not asked.
 */
export function BiteExpanded({ bite, value, onClose }: { bite: BiteView; value: string; onClose: () => void }) {
  const [copied, copy] = useCopyValue(value);
  const [round, setRound] = useState(0);
  const headRef = useRef<HTMLDivElement>(null);
  const isIp = bite.recognizer.kind === "builtin" && bite.recognizer.type === "ip";
  const hasLookups = bite.lookups.length > 0 && !isIp;

  // Focus goes into the view (the value) when it opens; the mark takes it back when it closes (BiteMark).
  useEffect(() => {
    headRef.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }, []);

  const ask = () => {
    addContextToChat({ type: "bite", bite: bite.id, name: bite.name, value });
    onClose();
  };
  const edit = () => {
    onClose();
    openBiteEditor({ kind: "edit", id: bite.id });
  };

  return createPortal(
    // The view is portalled, but React still bubbles its events to the message it was opened from: keep them here.
    <div className="bite-x-root" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
      <Modal title={bite.name} description={kindLine(bite)} onClose={onClose} className="modal--wide bite-x">
        <div ref={headRef} className="bite-x-head">
          <BiteValueButton value={value} copied={copied} onCopy={copy} className="bite-x-value" />
          <div className="bite-x-actions">
            <button type="button" className="btn btn--ghost btn--sm" onClick={copy}>
              <Copy size={14} aria-hidden="true" /> Copy value
            </button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={ask} title="Add the value to your message, with what it is">
              <MessageSquarePlus size={14} aria-hidden="true" /> Ask about this
            </button>
            {hasLookups && (
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setRound((r) => r + 1)}>
                <RotateCw size={14} aria-hidden="true" /> Look up again
              </button>
            )}
            <button type="button" className="btn btn--ghost btn--sm" onClick={edit}>
              <Pencil size={14} aria-hidden="true" /> Edit this bite
            </button>
          </div>
        </div>
        {bite.description && <p className="bite-x-about">{bite.description}</p>}
        {isIp ? (
          <section className="bite-x-section">
            <a className="bite-card-link" href={ipLookupUrl(value)} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={13} aria-hidden="true" /> Look up {value} on {IP_LOOKUP_SITE}
            </a>
          </section>
        ) : bite.lookups.length === 0 ? (
          <section className="bite-x-section">
            <p className="bite-x-message">{bite.name} has no lookup yet. Add one with Edit this bite.</p>
          </section>
        ) : (
          bite.lookups.map((_, i) => <LookupSection key={i} bite={bite} value={value} index={i} round={round} />)
        )}
      </Modal>
    </div>,
    document.body,
  );
}

/** One lookup's section: where its answer came from, then the answer in full. */
function LookupSection({ bite, value, index, round }: { bite: BiteView; value: string; index: number; round: number }) {
  const lookupDef = bite.lookups[index];
  const available = lookupDef.available !== false;
  const { lookup, at, refreshing, again } = useBiteLookup({ bite: bite.id, value, lookup: index, hasLookups: available }, available, (any) => answerForLookup(any, index));
  const clock = useClockOptions();
  const state = cardState(bite, lookup);

  // "Look up again" in the head asks every lookup afresh.
  const seen = useRef(round);
  useEffect(() => {
    if (round === seen.current) return;
    seen.current = round;
    if (available) again();
  }, [round, available, again]);

  const result = state.kind === "found" || state.kind === "empty" ? state.result : null;
  const where = [result?.connection ?? lookupDef.connection, result?.database ?? lookupDef.database, lookupTable(bite, index)].filter(Boolean).join(" · ");
  const timing = result ? `${result.ms.toLocaleString()} ms${at !== undefined ? ` · checked ${checkedAgo(at, Date.now())}` : ""}${refreshing ? " · checking again…" : ""}` : state.kind === "loading" ? "looking up…" : "";

  let body: React.ReactNode;
  if (!available) {
    body = <p className="bite-x-message">This environment has no {lookupDef.connection} connection, so this lookup isn't run here.</p>;
  } else if (state.kind === "found") {
    body = <Answer bite={bite} result={state.result} clock={clock} />;
  } else if (state.kind === "empty" || state.kind === "error") {
    const message = stateMessage(state, bite, value, bitesEnv());
    body = (
      <div className="bite-x-message-row">
        <p className={`bite-x-message${state.kind === "error" && state.error.code !== "no_connection" ? " is-error" : ""}`}>{message}</p>
        {state.kind === "error" && (state.error.code === "timeout" || state.error.code === "busy" || state.error.code === "failed") && (
          <button type="button" className="bite-card-text-btn" onClick={again}>Try again</button>
        )}
      </div>
    );
  } else {
    body = (
      <div className="bite-x-waiting" aria-busy={state.kind === "loading"}>
        {[0, 1, 2].map((i) => (
          <span key={i} className="bite-card-skeleton" />
        ))}
      </div>
    );
  }

  return (
    <section className="bite-x-section" aria-label={`Lookup ${index + 1}`}>
      <header className="bite-x-section-head">
        <h4>{bite.lookups.length > 1 ? `Lookup ${index + 1}` : "Lookup"}</h4>
        <span className="bite-x-source" title={where}>{where}</span>
        {timing && <span className="bite-x-timing">{timing}</span>}
      </header>
      {body}
    </section>
  );
}

/** An answer in full: one match as every field, several as a table with a row per match. */
function Answer({ bite, result, clock }: { bite: BiteView; result: BiteLookupResult; clock: Intl.DateTimeFormatOptions }) {
  const fields = allFields(bite, result);
  if (result.rows.length === 1) {
    const row = result.rows[0];
    return (
      <dl className="bite-x-fields">
        {fields.map((f) => (
          <div key={f.column} className={`bite-x-field${f.wide ? " is-wide" : ""}`}>
            <dt>{f.label}</dt>
            <dd><Cell field={f} value={row[f.column]} clock={clock} /></dd>
          </div>
        ))}
      </dl>
    );
  }
  // A column of figures is right-aligned, heading included.
  const numeric = new Set(
    fields
      .filter((f) => result.rows.some((r) => typeof r[f.column] === "number") && result.rows.every((r) => r[f.column] == null || typeof r[f.column] === "number"))
      .map((f) => f.column),
  );
  return (
    <>
      <div className="bite-x-table-wrap">
        <table className="bite-x-table">
          <thead>
            <tr>
              {fields.map((f) => (
                <th key={f.column} scope="col" className={numeric.has(f.column) ? "is-num" : undefined}>{f.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.rows.map((row, i) => (
              <tr key={i}>
                {fields.map((f) => (
                  <td key={f.column} className={numeric.has(f.column) ? "is-num" : undefined}>
                    <Cell field={f} value={row[f.column]} clock={clock} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="bite-x-count">
        {result.more ? `More than ${result.rows.length} matched; the first ${result.rows.length} are shown.` : `${result.rows.length} matches.`}
      </p>
    </>
  );
}

function Cell({ field, value, clock }: { field: CardField; value: BiteLookupResult["rows"][number][string] | undefined; clock: Intl.DateTimeFormatOptions }) {
  const text = formatCell(value, clock);
  const full = value === null || value === undefined ? undefined : String(value);
  if (isStatusValue(field, value)) return <span className="skill-badge bite-card-tag" title={full}>{text}</span>;
  return <span title={full && full !== text ? full : undefined}>{text}</span>;
}
