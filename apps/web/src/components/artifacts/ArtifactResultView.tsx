import React, { useEffect, useState } from "react";
import { Check, Copy, Download, FileCheck2, FilePlus2, FileText, Table2, X } from "lucide-react";
import type { Artifact, StoredResultSummary } from "../../utils/types";
import ResultDataGrid from "../results/ResultDataGrid";
import { copiedResult, downloadText, toCsv, useResultCopyLabel, type StoredResult } from "../results/ResultTable";
import { MaximizeArtifactButton } from "./ArtifactCard";

const DAY = 24 * 60 * 60 * 1000;
const RESULT_RETENTION_MS = 7 * DAY;

export function ago(ts: number): string {
  const elapsed = Math.max(0, Date.now() - ts);
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** "7d left" / "3h left": the row's short form of expiresIn. */
export function expiresShort(result: { createdAt: number; expiresAt?: number }): string {
  const left = (result.expiresAt ?? result.createdAt + RESULT_RETENTION_MS) - Date.now();
  if (left <= 60 * 60 * 1000) return "<1h left";
  if (left < DAY) return `${Math.floor(left / (60 * 60 * 1000))}h left`;
  return `${Math.max(1, Math.round(left / DAY))}d left`;
}

export function expiresIn(result: { createdAt: number; expiresAt?: number }): string {
  const left = (result.expiresAt ?? result.createdAt + RESULT_RETENTION_MS) - Date.now();
  if (left <= 60 * 60 * 1000) return "expires within the hour";
  if (left < DAY) {
    const hours = Math.floor(left / (60 * 60 * 1000));
    return `expires in ${hours} hour${hours === 1 ? "" : "s"}`;
  }
  const days = Math.max(1, Math.round(left / DAY));
  return `expires in ${days} day${days === 1 ? "" : "s"}`;
}

export function sourceLabel(source: string): string {
  return source.replace(/_tool$/, "").replace(/_/g, " ");
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function shapeLabel(r: { kind: "table" | "text"; rowCount: number; columns: string[] }): string {
  if (r.kind === "text") return `${r.rowCount.toLocaleString()} line${r.rowCount === 1 ? "" : "s"}`;
  const cols = r.columns.length;
  return `${r.rowCount.toLocaleString()} row${r.rowCount === 1 ? "" : "s"} × ${cols} col${cols === 1 ? "" : "s"}`;
}

/** POST /result/:id/save: the result as a CSV file in the same chat (it then no longer expires). */
export async function saveResultAsFile(sessionId: string, resultId: string): Promise<{ artifact: Artifact; existing: boolean }> {
  const res = await fetch(`/result/${encodeURIComponent(resultId)}/save?session_id=${encodeURIComponent(sessionId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  const body = (await res.json().catch(() => ({}))) as { artifact?: Artifact; existing?: boolean; error?: string };
  if (!res.ok || !body.artifact) throw new Error(body.error ?? `Couldn’t save the file (HTTP ${res.status}).`);
  return { artifact: body.artifact, existing: !!body.existing };
}

/** The file "Save as file" made from this result, if any (the server names it <stem>-<result id>.csv). */
export function savedFileFor(files: Artifact[], resultId: string): Artifact | undefined {
  const suffix = `-${resultId.replace(/^res_/, "")}.csv`;
  return files.find((f) => f.format === "csv" && f.filename.endsWith(suffix));
}

export type Notice = { tone: "ok" | "error"; text: string; file?: Artifact; token: number };

export function savedText(saved: { artifact: Artifact; existing: boolean }): string {
  return saved.existing ? `Already saved as ${saved.artifact.filename}` : `Saved as ${saved.artifact.filename}`;
}

/** Confirms "Save as file" (or says why it failed), at the foot of the panel or the maximized viewer. */
export function NoticeBar({ notice, onOpenFile, onDismiss }: { notice: Notice; onOpenFile: (a: Artifact) => void; onDismiss: () => void }) {
  useEffect(() => {
    if (notice.tone === "error") return;
    const t = window.setTimeout(onDismiss, 6000);
    return () => window.clearTimeout(t);
  }, [notice, onDismiss]);
  return (
    <div className={`artifacts-notice artifacts-notice--${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"}>
      {notice.tone === "ok" && <Check size={14} aria-hidden="true" />}
      <span className="artifacts-notice-text">{notice.text}</span>
      {notice.file && (
        <button type="button" className="artifacts-notice-action" onClick={() => onOpenFile(notice.file!)}>
          Open
        </button>
      )}
      <button type="button" className="artifacts-notice-close" onClick={onDismiss} aria-label="Dismiss">
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

/** One stored result with its rows (GET /result/:id). `null` asks for nothing. */
export function useStoredResult(sessionId: string, resultId: string | null): { result: StoredResult | null; error: string | null } {
  const [loaded, setLoaded] = useState<{ id: string; result?: StoredResult; error?: string } | null>(null);

  useEffect(() => {
    if (!resultId) return;
    let cancelled = false;
    void fetch(`/result/${encodeURIComponent(resultId)}?session_id=${encodeURIComponent(sessionId)}`)
      .then((r) => {
        if (!r.ok) throw new Error(r.status === 404 ? "This result has expired and is no longer available." : `Couldn’t load this result (HTTP ${r.status}).`);
        return r.json() as Promise<StoredResult>;
      })
      .then((d) => { if (!cancelled) setLoaded({ id: resultId, result: d }); })
      .catch((e: Error) => { if (!cancelled) setLoaded({ id: resultId, error: e.message }); });
    return () => { cancelled = true; };
  }, [resultId, sessionId]);

  // What was loaded for another result is never shown for this one.
  const mine = loaded && loaded.id === resultId ? loaded : null;
  return { result: mine?.result ?? null, error: mine?.error ?? null };
}

/** Where a result came from, its shape, its age and when it goes: the muted line under its title. */
export function ResultMeta({ result, summary }: { result: StoredResult | null; summary?: StoredResultSummary }) {
  const shown = result ?? summary;
  if (!shown) return null;
  const shape = result ? shapeLabel({ kind: result.kind, rowCount: result.rows.length, columns: result.columns }) : summary ? shapeLabel(summary) : "";
  return (
    <>
      <span>{sourceLabel(shown.source)}</span>
      {shape && <span>{shape}</span>}
      <span>{ago(shown.createdAt)}</span>
      <span className="artifacts-expiry">{expiresIn({ createdAt: shown.createdAt, expiresAt: summary?.expiresAt })}</span>
    </>
  );
}

/** A result's actions, the same in the panel and in the maximized viewer: Save as file (or the saved file), copy, download. */
export function ResultToolbar({ sessionId, result, savedFile, onSaved, onError, onOpenFile }: {
  sessionId: string;
  result: StoredResult;
  savedFile?: Artifact;
  onSaved: (saved: { artifact: Artifact; existing: boolean }) => void;
  onError: (message: string) => void;
  onOpenFile: (file: Artifact) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyLabel = useResultCopyLabel(result);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(t);
  }, [copied]);

  const save = () => {
    setSaving(true);
    saveResultAsFile(sessionId, result.id)
      .then(onSaved, (e: Error) => onError(e.message))
      .finally(() => setSaving(false));
  };

  return (
    <>
      {savedFile ? (
        <button type="button" className="btn btn--sm btn--ghost" onClick={() => onOpenFile(savedFile)} title={`Saved as ${savedFile.filename}`}>
          <FileCheck2 size={14} aria-hidden="true" />
          Open saved file
        </button>
      ) : (
        <button type="button" className="btn btn--sm btn--ghost" onClick={save} disabled={saving} title="Keep it as a CSV file in this chat, so it doesn’t expire">
          <FilePlus2 size={14} aria-hidden="true" />
          {saving ? "Saving…" : "Save as file"}
        </button>
      )}
      <span className="artifact-sheet-spacer" />
      <button
        type="button"
        className="btn btn--sm btn--ghost"
        onClick={() => void navigator.clipboard.writeText(copiedResult(result)).then(() => setCopied(true), () => {})}
        title={copyLabel}
        aria-label={copied ? "Copied" : copyLabel}
      >
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        <span className="artifact-btn-label">{copied ? "Copied" : "Copy"}</span>
      </button>
      <button
        type="button"
        className="btn btn--sm btn--ghost"
        onClick={() => downloadText(toCsv(result), `${result.id}.csv`, "text/csv;charset=utf-8")}
        title="Download CSV"
        aria-label="Download CSV"
      >
        <Download size={14} aria-hidden="true" />
        <span className="artifact-btn-label">Download</span>
      </button>
    </>
  );
}

interface Props {
  sessionId: string;
  resultId: string;
  summary?: StoredResultSummary;
  savedFile?: Artifact;
  onSaved: (saved: { artifact: Artifact; existing: boolean }) => void;
  onError: (message: string) => void;
  onOpenFile: (file: Artifact) => void;
  /** Absent where the panel already fills the window (a phone). */
  onMaximize?: () => void;
}

/** A stored result in the Artifacts panel: what it is, its actions, and its rows (a table's open maximized instead). */
export default function ArtifactResultView({ sessionId, resultId, summary, savedFile, onSaved, onError, onOpenFile, onMaximize }: Props) {
  const { result, error } = useStoredResult(sessionId, resultId);
  const shown = result ?? summary;

  return (
    <div className="artifact-view">
      {/* One row under the panel's bar (which carries the result's title): details left, actions as icons right.
          Drawn from the first frame (empty while loading), so nothing below moves. */}
      <div className="artifact-sheet-toolbar">
        <span className="artifact-card-meta artifact-view-meta artifact-view-meta-line" title={shown?.label}>
          {shown?.kind === "text" ? <FileText size={14} aria-hidden="true" /> : <Table2 size={14} aria-hidden="true" />}
          <ResultMeta result={result} summary={summary} />
        </span>
        {result && (
          <>
            <ResultToolbar sessionId={sessionId} result={result} savedFile={savedFile} onSaved={onSaved} onError={onError} onOpenFile={onOpenFile} />
            {onMaximize && <MaximizeArtifactButton onClick={onMaximize} />}
          </>
        )}
      </div>
      <div className="artifact-sheet-body artifact-sheet-body--grid">
        {error ? (
          <p className="artifact-sheet-state">{error}</p>
        ) : !result ? (
          <p className="artifact-sheet-state">Loading…</p>
        ) : result.kind === "table" ? (
          <ResultDataGrid columns={result.columns} rows={result.rows} pageSize={200} />
        ) : (
          <pre className="artifact-sheet-pre">{result.rows.map((row) => String(row.line ?? "")).join("\n")}</pre>
        )}
      </div>
    </div>
  );
}
