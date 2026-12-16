import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronLeft, ExternalLink, FileDiff, MessageSquarePlus, MoreHorizontal, RotateCcw, X, Zap } from "lucide-react";
import { openQuickChat } from "../../utils/quickChat";
import type { ChangesSince, ChangesUntil, CodeChangesResponse, DiffFile, SnapshotRef } from "@rye/shared";
import { codeApi } from "../../utils/codeApi";
import type { QuoteContextRef, QuoteSource } from "../../utils/attachments";
import { quoteRef } from "../../utils/contextRefs";
import Modal, { ModalCancelButton } from "../shared/Modal";
import SelectionActions, { type SelectionAction } from "../shared/SelectionActions";
import CodeMenu from "./CodeMenu";
import Stat from "./Stat";
import DiffView, { readDiffSelection, type DiffMode, type DiffSelection, type DiffSide } from "./DiffView";
import { SENSITIVE_LABEL, SENSITIVE_WHY, STATUS_LETTER, STATUS_WORD, shortPath } from "./codeFormat";

/**
 * A modified file's diff is split side by side when the diff has about 900px (and no choice was made):
 * at 1440px with the sidebar open it has 880px, which still gives each side ~390px of code.
 */
const SPLIT_MIN_WIDTH = 860;
const modeKey = (sessionId: string) => `rye.code-diff-mode.${sessionId}`;
const reviewedKey = (sessionId: string) => `rye.code-reviewed.${sessionId}`;

function readMode(sessionId: string): DiffMode | null {
  try {
    const v = window.localStorage.getItem(modeKey(sessionId));
    return v === "split" || v === "unified" ? v : null;
  } catch {
    return null;
  }
}

/**
 * The files marked reviewed in this session, each with the contents it was reviewed at. A file that
 * changes again has other contents, so its mark no longer counts (and is dropped at the next write).
 */
type Reviewed = Record<string, string>;
function readReviewed(sessionId: string): Reviewed {
  try {
    const raw = JSON.parse(window.localStorage.getItem(reviewedKey(sessionId)) ?? "{}") as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}
/** What a "reviewed" mark is kept against: the file's contents (its object id), or that it is gone. */
const contentsOf = (f: Pick<DiffFile, "blob" | "status" | "additions" | "deletions">) => f.blob ?? `${f.status}:${f.additions}:${f.deletions}`;

/** Added and deleted files have one side only: split would leave half the width empty. */
function oneSided(f: Pick<DiffFile, "status">) {
  return f.status === "added" || f.status === "deleted";
}
function canDiscard(f: DiffFile) {
  return f.stage !== "committed";
}

export { Stat };

/**
 * What the Changes tab compares:
 * - `turn`: what the latest turn changed (from where it started to the workspace now);
 * - `all`: everything since the session's base;
 * - `since`: everything since the end of an earlier turn (the compare menu);
 * - `only`: one earlier turn's own changes, up to its snapshot (opened from that turn's card).
 */
export type ChangesScope =
  | { kind: "turn" }
  | { kind: "all" }
  | { kind: "since"; since: ChangesSince }
  | { kind: "only"; turn: number; since: ChangesSince };

function StatusBadge({ file }: { file: Pick<DiffFile, "status"> }) {
  return (
    <span className={`code-file-status code-file-status--${file.status}`} title={STATUS_WORD[file.status]} aria-label={STATUS_WORD[file.status]}>
      {STATUS_LETTER[file.status]}
    </span>
  );
}

/** A path as the list shows it: the folder dim (cut from its start when narrow), the file's name bright. */
function PathText({ path, oldPath }: { path: string; oldPath?: string }) {
  const { dir, name } = shortPath(path);
  return (
    <span className="code-file-path">
      {/* The folder is cut from its start (rtl), its text kept in order inside (ltr). */}
      {dir && <span className="code-file-dir"><bdi dir="ltr">{oldPath ? `${oldPath} → ${dir}` : dir}</bdi></span>}
      <span className="code-file-name">{name}</span>
    </span>
  );
}

function flagText(file: DiffFile): string {
  return file.sensitive.map((s) => `${SENSITIVE_WHY[s.kind]}${s.detail ? ` (${s.detail})` : ""}`).join("\n");
}

/**
 * One changed file as a row: status letter, folder + name, review flag, ± counts. The Changes list adds
 * a "reviewed" check at the end (`reviewed` given: its place is kept either way, so marking moves
 * nothing); a turn's summary card names the flag beside its mark (`flagLabel`).
 */
export function FileRow({
  file,
  selected = false,
  onOpen,
  reviewed,
  flagLabel = false,
}: {
  file: DiffFile;
  selected?: boolean;
  onOpen: () => void;
  reviewed?: boolean;
  flagLabel?: boolean;
}) {
  return (
    <li className="code-file-item" data-code-file={file.path}>
      <button
        type="button"
        className={`code-file-row${selected ? " is-selected" : ""}${reviewed ? " is-reviewed" : ""}`}
        onClick={onOpen}
        aria-current={selected ? "true" : undefined}
        title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
      >
        <StatusBadge file={file} />
        <PathText path={file.path} oldPath={file.oldPath} />
        {file.sensitive.length > 0 && (
          <span className="code-flag" title={flagText(file)}>
            <AlertTriangle size={13} aria-hidden="true" />
            {flagLabel ? <span className="code-flag-label">{SENSITIVE_LABEL[file.sensitive[0].kind]}</span> : <span className="diff-sr">{SENSITIVE_LABEL[file.sensitive[0].kind]}: review closely</span>}
          </span>
        )}
        <Stat file={file} />
        {reviewed !== undefined && (
          <span className="code-file-reviewed" data-on={reviewed ? "" : undefined}>
            <Check size={13} aria-hidden="true" />
            {reviewed && <span className="diff-sr">Reviewed</span>}
          </span>
        )}
      </button>
    </li>
  );
}

interface Props {
  sessionId: string;
  /** Bumped when the session's state changed (code_status): everything here refetches. */
  version: number;
  base?: string;
  editorUrl?: string;
  /** Phone: the list, then one file with ‹ back; review and notes only (no discard) and unified diffs. */
  phone: boolean;
  archived: boolean;
  /** What is compared; null until the reader picks: This turn when it changed something, else All. */
  scope?: ChangesScope | null;
  onScope?: (scope: ChangesScope) => void;
  /** Where the latest turn's changes start (`useTurnChanges`), and whether that is known yet. */
  current?: ChangesSince;
  currentKnown?: boolean;
  /** The turn snapshots, for the compare menu. */
  snapshots?: SnapshotRef[];
  /** Files changed since the base, so an empty "This turn" can offer the rest. */
  totalFiles?: number;
  /** The file shown (null: none yet; on a wider screen the first file is picked). */
  selected: string | null;
  onSelect: (path: string | null) => void;
  /** Code picked in the diff (a selection, or a line's "+"), quoted with its file, lines and side; left out, neither is offered. */
  onQuote?: (ref: QuoteContextRef) => void;
  /** The quotes waiting in the chat's draft: their lines keep a mark in the diff. */
  quotes?: QuoteContextRef[];
  /** The note composer docked under the diff (the chat's own draft), and how many chips it holds. */
  composer?: React.ReactNode;
  draftChips?: number;
}

// `describe` and `textOf` are asked about the same range one after the other: read it once.
const readCache = new WeakMap<Range, DiffSelection | null>();
function readOnce(range: Range): DiffSelection | null {
  if (!readCache.has(range)) readCache.set(range, readDiffSelection(range));
  return readCache.get(range) ?? null;
}
const diffSelectionText = (range: Range) => readOnce(range)?.text ?? "";
const sourceOf = (read: DiffSelection): QuoteSource => ({ kind: "diff", label: shortPath(read.path).name, path: read.path, lines: read.lines, ...(read.side ? { side: read.side } : {}) });
function describeDiffSelection(range: Range): QuoteSource | null {
  const read = readOnce(range);
  return read ? sourceOf(read) : null;
}

const QUOTE_ACTIONS = (onQuote: (ref: QuoteContextRef) => void): SelectionAction<QuoteSource>[] => [
  { id: "add-to-chat", label: "Add to chat", icon: MessageSquarePlus, onSelect: (sel) => onQuote(quoteRef(sel.text, sel.meta)) },
  { id: "ask-quick-chat", label: "Ask in quick chat", icon: Zap, onSelect: (sel) => openQuickChat({ quote: quoteRef(sel.text, sel.meta) }) },
];

/**
 * The Changes tab: the changed files on the left and the chosen file's diff filling the rest.
 *
 * - **The list's two header lines**: "N files · +a −d" with This turn / All, then "1 of 2 reviewed" with
 *   the compare menu (since the base, or since the end of an earlier turn).
 * - **The file's head**: its path, a Reviewed check, and one ⋯ menu (Unified / Split, Open in editor,
 *   Discard…). Discard asks first and is undoable from the snapshot the server takes before it.
 * - **Notes**: selecting code, or the "+" in a line's gutter, quotes it into the composer docked under
 *   the diff, which sends the quotes with an optional message; the view stays where it is.
 *
 * On a phone the list comes first and a file opens in its place with ‹ back.
 */
export default function ChangesView({
  sessionId,
  version,
  base,
  editorUrl,
  phone,
  archived,
  scope = null,
  onScope,
  current = "base",
  currentKnown = true,
  snapshots = [],
  totalFiles = 0,
  selected,
  onSelect,
  onQuote,
  quotes,
  composer,
  draftChips = 0,
}: Props) {
  const diffBodyRef = useRef<HTMLDivElement>(null);
  const quoteActions = useMemo(() => (onQuote ? QUOTE_ACTIONS(onQuote) : []), [onQuote]);
  const [changes, setChanges] = useState<{ key: string; data: CodeChangesResponse } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ key: string; file: DiffFile } | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  // The layout picked for files with both sides, remembered per session; null: chosen by the room there is.
  const [choice, setChoice] = useState<DiffMode | null>(() => readMode(sessionId));
  // A layout picked for one added or deleted file (not remembered: it says nothing about the others).
  const [fileChoice, setFileChoice] = useState<{ path: string; mode: DiffMode } | null>(null);
  const [reviewed, setReviewed] = useState<Reviewed>(() => readReviewed(sessionId));
  const [paneWidth, setPaneWidth] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<DiffFile | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  // Nothing was picked and the latest turn changed no files: everything since the base is shown instead.
  const [autoAll, setAutoAll] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  // Phone: the row a file was opened from, focused again on the way back.
  const returnRef = useRef<string | null>(null);

  useEffect(() => {
    setChoice(readMode(sessionId));
    setFileChoice(null);
    setReviewed(readReviewed(sessionId));
  }, [sessionId]);
  // A new turn: "This turn" is tried first again.
  useEffect(() => setAutoAll(false), [sessionId, current]);

  // What is compared with what.
  const shown: ChangesScope = scope ?? (autoAll ? { kind: "all" } : { kind: "turn" });
  const since: ChangesSince = shown.kind === "turn" ? current : shown.kind === "all" ? "base" : shown.since;
  const until: ChangesUntil | undefined = shown.kind === "only" ? `turn-${shown.turn}` : undefined;
  // "This turn" needs to know where the turn starts.
  const ready = shown.kind !== "turn" || currentKnown;
  const listKey = `${sessionId}|${since}|${until ?? ""}`;

  // The diff's width decides the default layout; measured before paint so a diff never flips once shown.
  const observer = useRef<ResizeObserver | null>(null);
  const paneRef = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    setPaneWidth(el.getBoundingClientRect().width);
    const ro = new ResizeObserver(([entry]) => setPaneWidth(entry.contentRect.width));
    ro.observe(el);
    observer.current = ro;
  }, []);
  useEffect(() => () => observer.current?.disconnect(), []);

  useEffect(() => {
    if (archived || !ready) return;
    const ctrl = new AbortController();
    codeApi.changes(sessionId, since, ctrl.signal, until).then(
      (c) => {
        setChanges({ key: listKey, data: c });
        setError(null);
      },
      (e: Error) => { if (!ctrl.signal.aborted) setError(e.message); },
    );
    return () => ctrl.abort();
  }, [sessionId, since, until, listKey, version, reload, archived, ready]);

  // While another comparison loads, the list just left stays on screen (no flash of "Loading"); `fresh`
  // says whether what is shown is the comparison asked for.
  const fresh = changes?.key === listKey;
  const list = changes?.key.startsWith(`${sessionId}|`) ? changes.data : null;
  const files = list?.files ?? [];
  const currentFile = selected ? files.find((f) => f.path === selected) ?? null : null;

  useEffect(() => {
    if (scope === null && !autoAll && shown.kind === "turn" && fresh && list && list.files.length === 0 && current !== "base" && totalFiles > 0) setAutoAll(true);
  }, [scope, autoAll, shown.kind, fresh, list, current, totalFiles]);

  // A file no longer changed (discarded, or not in this comparison) is let go of; on a wider screen the
  // first file is shown whenever none is.
  useEffect(() => {
    if (!list || !fresh) return;
    if (selected && !list.files.some((f) => f.path === selected)) onSelect(phone ? null : list.files[0]?.path ?? null);
    else if (!selected && !phone && list.files.length > 0) onSelect(list.files[0].path);
  }, [selected, list, fresh, onSelect, phone]);

  // Phone, back on the list: focus the row the file was opened from.
  useEffect(() => {
    if (selected || !returnRef.current) return;
    const path = returnRef.current;
    returnRef.current = null;
    rootRef.current?.querySelector<HTMLButtonElement>(`[data-code-file="${CSS.escape(path)}"] .code-file-row`)?.focus();
  }, [selected]);

  const diffKey = selected ? `${selected}|${listKey}|${version}|${reload}` : null;
  useEffect(() => {
    if (!selected || !diffKey || !ready) return;
    const ctrl = new AbortController();
    setDiffError(null);
    codeApi.diff(sessionId, selected, since, ctrl.signal, until).then(
      (d) => setDiff({ key: diffKey, file: d.file }),
      (e: Error) => { if (!ctrl.signal.aborted) setDiffError(e.message); },
    );
    return () => ctrl.abort();
  }, [sessionId, selected, since, until, diffKey, ready]);

  const discard = useCallback(async (file: DiffFile) => {
    setBusy(true);
    try {
      const res = await codeApi.discard(sessionId, [file.path]);
      setNotice(`Discarded ${shortPath(file.path).name}. Turn ${res.snapshot.turn}’s snapshot can bring it back.`);
      setReload((n) => n + 1);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [sessionId]);

  const isReviewed = useCallback((f: DiffFile) => reviewed[f.path] === contentsOf(f), [reviewed]);
  const setFileReviewed = useCallback((file: DiffFile, on: boolean) => {
    setReviewed((prev) => {
      const next = { ...prev };
      if (on) next[file.path] = contentsOf(file);
      else delete next[file.path];
      try {
        window.localStorage.setItem(reviewedKey(sessionId), JSON.stringify(next));
      } catch {
        // Kept for this page only.
      }
      return next;
    });
  }, [sessionId]);

  // Lines already quoted in the draft keep a mark in the diff.
  const noted = useMemo(() => {
    const here = (quotes ?? []).filter((q) => q.source.kind === "diff" && q.source.path === selected && q.source.lines);
    if (here.length === 0) return undefined;
    return (side: DiffSide, line: number) => here.some((q) => (q.source.side ?? "new") === side && line >= q.source.lines!.start && line <= q.source.lines!.end);
  }, [quotes, selected]);
  const quoteLine = useMemo(() => (onQuote ? (line: DiffSelection) => onQuote(quoteRef(line.text, sourceOf(line))) : undefined), [onQuote]);

  if (archived) {
    return (
      <div className="code-tab-empty">
        <FileDiff size={20} aria-hidden="true" />
        <p className="artifacts-empty-title">This session is archived</p>
        <p className="artifacts-empty-text">Its workspace was removed. Restore it from Settings → Code to see its changes again.</p>
      </div>
    );
  }

  const open = (path: string) => {
    if (phone) returnRef.current = path;
    onSelect(path);
  };

  const mode: DiffMode = !currentFile || phone
    ? "unified"
    : oneSided(currentFile)
      ? fileChoice?.path === currentFile.path ? fileChoice.mode : "unified"
      : choice ?? (paneWidth >= SPLIT_MIN_WIDTH ? "split" : "unified");
  const setMode = (m: DiffMode) => {
    if (!currentFile) return;
    if (oneSided(currentFile)) {
      setFileChoice({ path: currentFile.path, mode: m });
      return;
    }
    setChoice(m);
    try {
      window.localStorage.setItem(modeKey(sessionId), m);
    } catch {
      // Not remembered in private mode.
    }
  };

  const shownDiff = diff && diff.key === diffKey ? diff.file : null;
  const turnOf = (s: ChangesSince) => s.slice(5);
  const sinceLabel = until ? `turn ${turnOf(until)} only` : since === "base" ? (base ? `since ${base}` : "since the base") : `since turn ${turnOf(since)}`;
  const emptyLabel = shown.kind === "turn" ? "this turn" : until ? `in turn ${turnOf(until)}` : sinceLabel;
  const totals = list?.stat;
  // Which half of This turn / All the comparison is (neither for an earlier turn picked from the menu or a card).
  const half: "turn" | "all" | null =
    shown.kind === "turn" || (shown.kind === "since" && shown.since === current && current !== "base") ? "turn" : shown.kind === "all" || (shown.kind === "since" && shown.since === "base") ? "all" : null;
  const reviewedCount = files.filter(isReviewed).length;

  const compareMenu = (
    <CodeMenu
      label={`Compare with: ${sinceLabel}`}
      title="Compare with…"
      trigger={<><span>{sinceLabel}</span><ChevronDown size={13} aria-hidden="true" /></>}
      triggerClassName="code-compare-btn"
      menuClassName="code-compare-menu"
    >
      {(close) => (
        <>
          <p className="code-menu-heading">Compare with</p>
          {([["base", base ? `Base (${base})` : "Base"], ...snapshots.map((s) => [`turn-${s.turn}`, `End of turn ${s.turn}`])] as Array<[ChangesSince, string]>).map(([value, label]) => {
            const on = !until && since === value;
            return (
              <button
                key={value}
                type="button"
                role="menuitemradio"
                aria-checked={on}
                className="sidebar-dropdown-item code-menu-check"
                onClick={() => { close(); onScope?.(value === "base" ? { kind: "all" } : { kind: "since", since: value }); }}
              >
                <span>{label}</span>
                {on && <Check size={15} aria-hidden="true" />}
              </button>
            );
          })}
        </>
      )}
    </CodeMenu>
  );

  const summary = (
    <div className="code-changes-head">
      <div className="code-changes-summary">
        <span className="code-changes-total">
          {totals ? (
            <>
              <span>{totals.files} file{totals.files === 1 ? "" : "s"}</span>
              <span className="code-changes-sep" aria-hidden="true">·</span>
              <Stat file={{ ...totals, binary: false }} />
            </>
          ) : null}
        </span>
        <div className="sop-diff-tabs code-seg code-scope" role="group" aria-label="Which changes">
          {([["turn", "This turn"], ["all", "All"]] as const).map(([kind, label]) => (
            <button key={kind} type="button" className={`sop-diff-tab${half === kind ? " active" : ""}`} aria-pressed={half === kind} onClick={() => onScope?.({ kind })}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="code-changes-sub">
        <span className="code-changes-reviewed">{list && files.length > 0 ? `${reviewedCount} of ${files.length} reviewed` : ""}</span>
        {compareMenu}
      </div>
    </div>
  );

  if (error && !list) return <p className="diff-note" role="alert">{error}</p>;
  // Nothing to list (yet): the same two columns, so the list's header stays where it is.
  if (!list || files.length === 0) {
    const nothing = !list ? (
      <p className="diff-note">Loading changes…</p>
    ) : (
      <div className="code-tab-empty">
        <FileDiff size={20} aria-hidden="true" />
        <p className="artifacts-empty-title">No changes {emptyLabel}</p>
        <p className="artifacts-empty-text">Files the agent edits in its workspace are listed here for review.</p>
        {half !== "all" && totalFiles > 0 && (
          <button type="button" className="code-btn" onClick={() => onScope?.({ kind: "all" })}>Show all {totalFiles} changed file{totalFiles === 1 ? "" : "s"}</button>
        )}
      </div>
    );
    return (
      <div className={`code-changes${phone ? " code-changes--phone" : ""}`} ref={rootRef}>
        <nav className="code-files" aria-label="Changed files">
          {summary}
          {phone && nothing}
        </nav>
        {!phone && <div className="code-diff-pane code-diff-pane--empty" ref={paneRef}>{nothing}</div>}
      </div>
    );
  }

  const fileList = (
    <nav className="code-files" aria-label="Changed files">
      {summary}
      <ul className="code-file-list">
        {files.map((f) => (
          <FileRow key={f.path} file={f} selected={!phone && f.path === selected} onOpen={() => open(f.path)} reviewed={isReviewed(f)} />
        ))}
      </ul>
      {phone && <p className="code-phone-note">Creating branches, merging and discarding need a larger screen.</p>}
    </nav>
  );

  const pathTitle = currentFile ? (currentFile.oldPath ? `${currentFile.oldPath} → ${currentFile.path}` : currentFile.path) : "";
  const fileEditorUrl = currentFile && editorUrl ? `${editorUrl.replace(/\/$/, "")}/${currentFile.path}` : undefined;
  // Discarding acts on the workspace as it is now, so not while an earlier turn's own changes are shown.
  const discardable = !!currentFile && !until && canDiscard(currentFile);
  const item = currentFile && (
    <section className="code-diff-pane" ref={paneRef} aria-label={`Changes to ${currentFile.path}`}>
      {phone && (
        <button type="button" className="artifacts-back code-item-back" onClick={() => onSelect(null)} aria-label="Back to the changed files">
          <ChevronLeft size={16} aria-hidden="true" />
          <span>Changes</span>
        </button>
      )}
      <div className="code-item-head">
        <span className="code-item-path" title={pathTitle}>
          <StatusBadge file={currentFile} />
          <PathText path={currentFile.path} oldPath={currentFile.oldPath} />
          {phone && <Stat file={currentFile} />}
        </span>
        <span className="code-item-actions">
          <label className="code-reviewed-check">
            <input type="checkbox" checked={isReviewed(currentFile)} onChange={(e) => setFileReviewed(currentFile, e.target.checked)} />
            <span>Reviewed</span>
          </label>
          {!phone && (
            <CodeMenu label={`More for ${shortPath(currentFile.path).name}`} title="Layout, editor, discard" trigger={<MoreHorizontal size={16} aria-hidden="true" />} triggerClassName="code-btn code-btn--icon" menuClassName="code-file-menu">
              {(close) => (
                <>
                  <p className="code-menu-heading">Diff layout</p>
                  {(["unified", "split"] as const).map((m) => (
                    <button key={m} type="button" role="menuitemradio" aria-checked={mode === m} className="sidebar-dropdown-item code-menu-check" onClick={() => { close(); setMode(m); }}>
                      <span>{m === "unified" ? "Unified" : "Split"}</span>
                      {mode === m && <Check size={15} aria-hidden="true" />}
                    </button>
                  ))}
                  {(fileEditorUrl || discardable) && <div className="sidebar-dropdown-separator" role="separator" />}
                  {fileEditorUrl && (
                    <a role="menuitem" className="sidebar-dropdown-item" href={fileEditorUrl} onClick={close} title="Open this file in your editor">
                      <ExternalLink size={17} aria-hidden="true" />
                      <span>Open in editor</span>
                    </a>
                  )}
                  {discardable && (
                    <button type="button" role="menuitem" className="sidebar-dropdown-item code-menu-danger" disabled={busy} onClick={() => { close(); setConfirmDiscard(currentFile); }} title="Drop this file's uncommitted changes">
                      <RotateCcw size={17} aria-hidden="true" />
                      <span>Discard…</span>
                    </button>
                  )}
                </>
              )}
            </CodeMenu>
          )}
        </span>
      </div>
      {currentFile.sensitive.length > 0 && (
        <ul className="code-flags" aria-label="Review flags">
          {currentFile.sensitive.map((s, i) => (
            <li key={i} className="code-flags-item">
              <AlertTriangle size={13} aria-hidden="true" />
              <span>
                <strong>{SENSITIVE_WHY[s.kind]}</strong>
                {s.detail && <span className="code-flags-detail"> · {s.detail}</span>}
              </span>
            </li>
          ))}
          {currentFile.resolvedHosts && currentFile.resolvedHosts.length > 0 && (
            <li className="code-flags-item code-flags-hosts">
              <span className="code-flags-detail">Packages from: {currentFile.resolvedHosts.join(", ")}</span>
            </li>
          )}
        </ul>
      )}
      <div className="code-diff-body" ref={diffBodyRef}>
        {diffError ? (
          <p className="diff-note" role="alert">{diffError}</p>
        ) : shownDiff ? (
          <DiffView file={shownDiff} mode={mode} onQuoteLine={quoteLine} noted={noted} />
        ) : (
          <p className="diff-note">Loading diff…</p>
        )}
      </div>
      {composer && (
        // Its height is kept whether or not the draft holds chips: they take the hint's line.
        <div className={`code-note-dock${draftChips > 0 ? " has-chips" : ""}`}>
          <p className="code-note-hint" aria-hidden={draftChips > 0}>
            {phone ? "Select code to quote it for the agent" : "Select code, or press + beside a line, to quote it for the agent"}
          </p>
          {composer}
        </div>
      )}
      {onQuote && shownDiff && (
        <SelectionActions
          containerRef={diffBodyRef}
          actions={quoteActions}
          describe={describeDiffSelection}
          textOf={diffSelectionText}
          label="Diff selection"
        />
      )}
    </section>
  );

  return (
    <div className={`code-changes${phone ? " code-changes--phone" : ""}`} ref={rootRef}>
      {phone ? item || fileList : (
        <>
          {fileList}
          {item || <div className="code-diff-pane" ref={paneRef} />}
        </>
      )}
      {notice && (
        <div className="artifacts-notice code-notice" role="status">
          <span className="artifacts-notice-text">{notice}</span>
          <button type="button" className="artifacts-notice-close" onClick={() => setNotice(null)} aria-label="Dismiss"><X size={13} aria-hidden="true" /></button>
        </div>
      )}
      {confirmDiscard && (
        <Modal
          title={`Discard changes to ${shortPath(confirmDiscard.path).name}?`}
          description="Its uncommitted changes in the session's workspace are dropped. Rye takes a snapshot first, so this can be undone from it."
          className="modal--compact"
          onClose={() => setConfirmDiscard(null)}
          footer={
            <>
              <ModalCancelButton autoFocus />
              <button
                type="button"
                className="btn btn--danger btn--sm"
                onClick={() => {
                  const f = confirmDiscard;
                  setConfirmDiscard(null);
                  void discard(f);
                }}
              >
                Discard changes
              </button>
            </>
          }
        >
          {null}
        </Modal>
      )}
    </div>
  );
}
