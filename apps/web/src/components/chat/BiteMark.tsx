import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Copy, ExternalLink, Info, LoaderCircle, MessageSquarePlus, MoreHorizontal, Pencil, RotateCw, EyeOff } from "lucide-react";
import { IP_LOOKUP_SITE, ipLookupUrl, type BiteLookupError, type BiteLookupResult, type BiteSurface, type BiteView } from "@rye/shared";
import { HoverCard } from "../shared/HoverCard";
import CodeMenu from "../code/CodeMenu";
import { AgentMentionText } from "../agents/AgentHoverCard";
import { addContextToChat } from "../../utils/contextRefs";
import { useClockOptions } from "../../utils/clock";
import { cachedLookup, lookupBite, openBiteEditor, updateBite, useBiteMatcher, useBites, bitesEnv } from "../../utils/bitesApi";
import "../../styles/bites.css";
import { useKeepInView } from "../../utils/keepInView";
import { cardFields, cardState, formatCell, infoRows, isStatusValue, remarkBites, reservedLayout, splitBites, stateMessage, waitingFields, type RemarkBitesOptions } from "../../utils/biteView";

/*
 * Bites in the chat (docs/design/bites.md §3–§4): a recognised value is a quiet dotted underline (`.bite-mark`, a
 * button with no box, so nothing moves); its card says what the bite is and, after a short wait, what the lookup
 * found. The card is the shared `HoverCard` shell, at a fixed width with the answer's rows reserved, so it doesn't
 * grow when the answer arrives.
 *
 * - Hover: the card after 250 ms, the lookup 400 ms after that while the pointer stays on the value or the card.
 * - A click, a tap or Enter: the card pinned (a dialog), and the lookup at once. Keyboard focus alone opens it
 *   without a lookup. Escape closes it; a pinned card also closes on a press elsewhere.
 * - Closing the card stops waiting for its lookup (the request is aborted when no other card wants it).
 */

/** The remark plugin for a surface, with this tab's bites: added to a reply's `remarkPlugins`. */
export function useRemarkBites(surface: BiteSurface = "replies"): [typeof remarkBites, RemarkBitesOptions | undefined] {
  const matcher = useBiteMatcher(surface);
  return useMemo(() => [remarkBites, matcher ?? undefined], [matcher]);
}

/** A user's message text with bites' values underlined; the rest with agents' @tags (`AgentMentionText`). */
export function BiteText({ text }: { text: string }) {
  const matcher = useBiteMatcher("messages");
  const pieces = useMemo(() => (matcher ? splitBites(text, matcher.compiled, matcher.allowed) : [text]), [text, matcher]);
  if (pieces.length === 1 && typeof pieces[0] === "string") return <AgentMentionText text={text} />;
  return (
    <>
      {pieces.map((p, i) =>
        typeof p === "string" ? <AgentMentionText key={i} text={p} /> : <BiteMark key={i} bite={p.bite} value={p.value}>{p.value}</BiteMark>,
      )}
    </>
  );
}

const HOVER_OPEN_MS = 250;
const HOVER_LOOKUP_MS = 400;

/** A value of a bite: the underline, and its card while hovered, focused or pinned. */
export function BiteMark({ bite: biteId, value, children }: { bite: number; value: string; children: React.ReactNode }) {
  const { byId } = useBites();
  const bite = byId.get(biteId);
  const markRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState<null | { pinned: boolean; lookup: boolean; focus: boolean }>(null);
  const timer = useRef<number | undefined>(undefined);
  const holding = useRef(false);

  const clear = () => window.clearTimeout(timer.current);
  const close = (refocus = false) => {
    clear();
    setOpen(null);
    if (refocus) markRef.current?.focus({ preventScroll: true });
  };
  const hide = () => {
    clear();
    timer.current = window.setTimeout(() => {
      if (!holding.current) setOpen((o) => (o?.pinned ? o : null));
    }, 150);
  };
  useEffect(() => () => clear(), []);

  // A hovered card looks up once it has stayed open a moment.
  useEffect(() => {
    if (!open || open.lookup) return;
    if (open.pinned) return;
    if (open.focus) return;
    const t = window.setTimeout(() => setOpen((o) => (o && !o.lookup ? { ...o, lookup: true } : o)), HOVER_LOOKUP_MS);
    return () => window.clearTimeout(t);
  }, [open]);

  // A pinned card closes on a press anywhere else.
  useEffect(() => {
    if (!open?.pinned) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (markRef.current?.contains(t) || cardRef.current?.contains(t)) return;
      // Its ⋯ menu is portalled out of the card (CodeMenu), and a choice there is still a press in the card.
      if ((t as Element).closest?.(".code-menu-pop")) return;
      setOpen(null);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open?.pinned]);

  if (!bite) return <>{children}</>;
  const label = `${bite.name} ${value}`;
  return (
    <>
      <button
        ref={markRef}
        type="button"
        className={`bite-mark${open ? " is-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open?.pinned ?? false}
        aria-label={`${label}. Show what it is.`}
        onPointerEnter={(e) => {
          if (e.pointerType !== "mouse" || open?.pinned) return;
          clear();
          const el = e.currentTarget;
          timer.current = window.setTimeout(() => {
            if (el.isConnected) setOpen((o) => o ?? { pinned: false, lookup: false, focus: false });
          }, HOVER_OPEN_MS);
        }}
        onPointerLeave={(e) => e.pointerType === "mouse" && hide()}
        onFocus={(e) => {
          if (!e.currentTarget.matches(":focus-visible") || open) return;
          setOpen({ pinned: false, lookup: false, focus: true });
        }}
        onBlur={(e) => {
          // Into its own card (a pinned one's buttons) isn't leaving.
          if (cardRef.current?.contains(e.relatedTarget as Node)) return;
          setOpen((o) => (o?.pinned ? o : null));
        }}
        onClick={(e) => {
          clear();
          // A click from the keyboard (Enter) moves focus into the card, and back here when it closes.
          setOpen({ pinned: true, lookup: true, focus: e.detail === 0 });
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open) {
            e.stopPropagation();
            close();
          }
        }}
      >
        {children}
      </button>
      {open && markRef.current && (
        <HoverCard
          anchor={markRef.current}
          cardRef={cardRef}
          className="ref-card bite-card"
          role={open.pinned ? "dialog" : "tooltip"}
          label={label}
          onHold={(h) => {
            holding.current = h;
            if (h) clear();
            else if (!open.pinned) hide();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.defaultPrevented) {
              e.stopPropagation();
              close(true);
            }
          }}
        >
          <BiteCard bite={bite} value={value} lookup={open.lookup} focusFirst={open.pinned && open.focus} onClose={() => close(open.focus)} />
        </HoverCard>
      )}
    </>
  );
}

type Lookup = { loading: boolean; result?: BiteLookupResult; error?: BiteLookupError };

/** The lookup for a card: the tab's cached answer at once, else a request while `active`; aborted when the card goes. */
function useLookup(bite: BiteView, value: string, active: boolean): [Lookup | null, () => void] {
  const [state, setState] = useState<Lookup | null>(() => {
    const hit = cachedLookup(bite.id, value);
    return hit ? { loading: false, ...hit } : null;
  });
  const [round, setRound] = useState(0);
  const force = useRef(false);
  useEffect(() => {
    if (!active || bite.lookups.length === 0) return;
    if (round === 0 && state && !state.loading) return;
    const ctrl = new AbortController();
    setState((s) => ({ loading: true, result: s?.result, error: undefined }));
    lookupBite(bite.id, value, { signal: ctrl.signal, force: force.current })
      .then((answer) => !ctrl.signal.aborted && setState({ loading: false, ...answer }))
      .catch(() => !ctrl.signal.aborted && setState({ loading: false, error: { error: "The lookup couldn't be run.", code: "failed" } }));
    force.current = false;
    return () => ctrl.abort();
    // `state` is read only to skip a fresh cached answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, bite.id, value, round]);
  return [state, () => {
    force.current = true;
    setRound((r) => r + 1);
  }];
}

/** What the card holds: the bite, the value, the answer's rows (reserved from the start), and the actions. */
export function BiteCard({ bite, value, lookup: active, focusFirst, onClose }: { bite: BiteView; value: string; lookup: boolean; focusFirst: boolean; onClose: () => void }) {
  const [lookup, again] = useLookup(bite, value, active);
  const clock = useClockOptions();
  const [copied, setCopied] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const state = cardState(bite, lookup);
  const reserved = reservedLayout(bite);
  // Several rows: one record at a time, stepped through in the head, so the card keeps its size.
  const [at, setAt] = useState(0);
  const result = state.kind === "found" || state.kind === "empty" ? state.result : null;
  const rowCount = state.kind === "found" ? state.result.rows.length : 0;
  useEffect(() => setAt(0), [result]);

  useEffect(() => {
    if (focusFirst) rootRef.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }, [focusFirst]);

  const copy = () => {
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }, () => {});
  };

  // The bite's type, its description, where the answer came from and how long it took are in the ⓘ (`infoRows`).
  let body: React.ReactNode;
  if (state.kind === "ip") {
    body = (
      <div className="bite-card-message">
        <a className="bite-card-link" href={ipLookupUrl(value)} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={13} aria-hidden="true" /> Look up {value} on {IP_LOOKUP_SITE}
        </a>
      </div>
    );
  } else if (state.kind === "none") {
    body = (
      <div className="bite-card-message">
        <span className="ref-card-muted">{bite.name} has no lookup yet. Add one with Edit this bite.</span>
      </div>
    );
  } else if (state.kind === "found") {
    const row = state.result.rows[Math.min(at, rowCount - 1)];
    body = (
      <dl className="bite-card-fields">
        {cardFields(bite, state.result).map((f) => {
          const cell = row[f.column];
          const text = formatCell(cell, clock);
          const full = cell === null || cell === undefined ? "" : String(cell);
          return (
            <div key={f.column} className={`bite-card-field${f.wide ? " is-wide" : ""}`}>
              <dt title={f.label}>{f.label}</dt>
              <dd title={full.length > 0 ? full : undefined}>
                {isStatusValue(f, cell) ? <span className="skill-badge bite-card-tag">{text}</span> : text}
              </dd>
            </div>
          );
        })}
      </dl>
    );
  } else if (state.kind === "empty" || state.kind === "error") {
    const message = stateMessage(state, bite, value, bitesEnv());
    body = (
      <div className="bite-card-message">
        <span className={state.kind === "error" && state.error.code !== "no_connection" ? "bite-card-error" : "ref-card-muted"} title={message}>{message}</span>
        {state.kind === "error" && (state.error.code === "timeout" || state.error.code === "busy" || state.error.code === "failed") && (
          <button type="button" className="bite-card-text-btn" onClick={again}>Try again</button>
        )}
      </div>
    );
  } else {
    // Waiting or looking up: the fields the answer will fill, laid out as it will be, values as skeletons.
    body = (
      <dl className="bite-card-fields is-waiting" aria-busy={state.kind === "loading"}>
        {waitingFields(bite).map((f, i) => (
          <div key={i} className={`bite-card-field${f.wide ? " is-wide" : ""}`}>
            <dt>{f.label || <span className="bite-card-skeleton is-label" />}</dt>
            <dd><span className="bite-card-skeleton" /></dd>
          </div>
        ))}
      </dl>
    );
  }

  const pager =
    rowCount > 1 ? (
      <span className="bite-card-pager">
        <button type="button" className="bite-card-icon-btn" onClick={() => setAt((i) => (i + rowCount - 1) % rowCount)} aria-label="Previous match" title="Previous match">
          <ChevronLeft size={14} />
        </button>
        <span className="bite-card-pager-count" aria-live="polite">
          {Math.min(at, rowCount - 1) + 1} of {rowCount}
          {result?.more ? "+" : ""}
        </span>
        <button type="button" className="bite-card-icon-btn" onClick={() => setAt((i) => (i + 1) % rowCount)} aria-label="Next match" title="Next match">
          <ChevronRight size={14} />
        </button>
      </span>
    ) : null;
  const ask = () => {
    addContextToChat({ type: "bite", bite: bite.id, name: bite.name, value });
    onClose();
  };

  // One row and no foot: the value and its ⓘ (what kind of value, where the answer came from, how long it took),
  // then the pager when several rows matched, Ask about this and ⋯. The value itself copies when clicked (the user:
  // "Just click to copy the value"); "Copied" shows in its place, in the same box, so nothing moves.
  return (
    <div ref={rootRef} className="bite-card-inner">
      <div className="bite-card-head">
        <span className="bite-card-id">
          <button type="button" className={`bite-card-value${copied ? " is-copied" : ""}`} onClick={copy} aria-label={copied ? "Copied" : `Copy ${value}`} title="Click to copy">
            <code>{value}</code>
            <span className="bite-card-copied" aria-hidden="true"><Check size={13} /> Copied</span>
          </button>
          <BiteInfo rows={infoRows(bite, state)} busy={state.kind === "loading"} />
        </span>
        {pager}
        <button type="button" className="bite-card-icon-btn" onClick={ask} aria-label="Ask about this" title="Ask about this: add the value to your message, with what it is">
          <MessageSquarePlus size={14} />
        </button>
        <CodeMenu label="More for this value" trigger={<MoreHorizontal size={15} />} triggerClassName="bite-card-icon-btn" menuClassName="bite-card-menu">
          {(closeMenu) => (
            <>
              <button type="button" className="sidebar-dropdown-item" role="menuitem" onClick={() => { closeMenu(); copy(); }}>
                <Copy size={16} />
                <span>Copy value</span>
              </button>
              {bite.lookups.length > 0 && (
                <button type="button" className="sidebar-dropdown-item" role="menuitem" onClick={() => { closeMenu(); again(); }}>
                  <RotateCw size={16} />
                  <span>Look up again</span>
                </button>
              )}
              <button type="button" className="sidebar-dropdown-item" role="menuitem" onClick={() => { closeMenu(); onClose(); openBiteEditor({ kind: "edit", id: bite.id }); }}>
                <Pencil size={16} />
                <span>Edit this bite</span>
              </button>
              <button
                type="button"
                className="sidebar-dropdown-item"
                role="menuitem"
                title="Turn it on again in Settings → Bites"
                onClick={() => { closeMenu(); onClose(); void updateBite(bite.id, { enabled: false }).catch(() => {}); }}
              >
                <EyeOff size={16} />
                <span>Don't underline this bite</span>
              </button>
            </>
          )}
        </CodeMenu>
      </div>
      <div className="bite-card-body" style={{ "--bite-rows": reserved.rows, "--bite-fields": reserved.fields } as React.CSSProperties}>{body}</div>
    </div>
  );
}

/**
 * The ⓘ beside the value: a small popover with the bite's type, where the answer came from, how long it took and the
 * description. Hover or focus shows it, a click or tap pins it (touch has no hover), Escape or a press elsewhere
 * closes it. It sits inside the card (so the card stays open while the pointer is on it), in the card's layer, kept
 * on screen. While the lookup runs, its icon turns.
 */
function BiteInfo({ rows, busy }: { rows: Array<{ label: string; value: string }>; busy: boolean }) {
  const [hover, setHover] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [focused, setFocused] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const leaveTimer = useRef<number | undefined>(undefined);
  const id = useId();
  const open = hover || pinned || focused;
  useKeepInView(popRef, open);
  useEffect(() => {
    if (!pinned) return;
    const away = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setPinned(false);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [pinned]);
  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);
  return (
    <span
      ref={wrapRef}
      className="bite-card-info"
      onPointerEnter={(e) => {
        if (e.pointerType !== "mouse") return;
        window.clearTimeout(leaveTimer.current);
        setHover(true);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== "mouse") return;
        leaveTimer.current = window.setTimeout(() => setHover(false), 120);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          e.preventDefault();
          setPinned(false);
          setHover(false);
          setFocused(false);
        }
      }}
    >
      <button
        type="button"
        className={`bite-card-icon-btn bite-card-info-btn${pinned ? " active" : ""}`}
        aria-label="About this value"
        aria-expanded={open}
        aria-describedby={open ? id : undefined}
        onClick={() => setPinned((p) => !p)}
        onFocus={(e) => setFocused(e.currentTarget.matches(":focus-visible"))}
        onBlur={() => setFocused(false)}
      >
        {busy ? <LoaderCircle size={13} className="bite-card-spin" aria-hidden="true" /> : <Info size={13} aria-hidden="true" />}
      </button>
      {open && (
        <div ref={popRef} id={id} role="tooltip" className="bite-card-info-pop">
          <dl>
            {rows.map((r) => (
              <div key={r.label}>
                <dt>{r.label}</dt>
                <dd>{r.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </span>
  );
}
