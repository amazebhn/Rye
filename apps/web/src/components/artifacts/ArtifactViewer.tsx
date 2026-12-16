import React, { useCallback, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { Artifact } from "../../utils/types";
import ResultDataGrid from "../results/ResultDataGrid";
import { FullscreenResultContent } from "../results/ResultTable";
import FullscreenFrame from "../shared/FullscreenFrame";
import { CSV_GRID_ROW_LIMIT, FileMeta, FilePreview, FileToolbar, csvTable, isFramedFile, useArtifactFile } from "./ArtifactFileView";
import { NoticeBar, ResultMeta, ResultToolbar, oneLine, savedFileFor, savedText, useStoredResult, type Notice } from "./ArtifactResultView";
import { isTabularFormat, type ArtifactItem } from "./ArtifactsPanelContext";
import type { ChatArtifacts } from "./useChatArtifacts";

interface Props {
  sessionId: string;
  /** The chat's files and results: the items to move between, and where a saved result's file is found. */
  data: ChatArtifacts;
  item: ArtifactItem;
  onItemChange: (item: ArtifactItem) => void;
  onClose: () => void;
}

function short(text: string): string {
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

/**
 * One of a chat's artifacts filling the window, in the app's full-screen viewer (FullscreenFrame): its title,
 * the same actions it has in the Artifacts panel, and its content with room to read. Tables (a query result,
 * a CSV file) are the data grid, with its controls in the header's second row; documents keep a readable
 * measure; an HTML page fills the frame. Previous/next moves through the chat's other artifacts in the
 * panel's order, without going back to the panel. It never changes the panel: closing leaves the panel
 * (open or not, on whatever it showed) and the chat exactly as they were.
 */
export default function ArtifactViewer({ sessionId, data, item, onItemChange, onClose }: Props) {
  const fileId = item.kind === "file" ? item.id : null;
  const resultId = item.kind === "result" ? item.id : null;
  const file = useArtifactFile(fileId, sessionId, item.kind === "file" ? item.version : undefined);
  const { result, error: resultError } = useStoredResult(sessionId, resultId);
  const [notice, setNotice] = useState<Notice | null>(null);
  const dismissNotice = useCallback(() => setNotice(null), []);

  const listed = data.sessionId === sessionId;
  const listedFile = listed && fileId ? data.files.find((f) => f.id === fileId) : undefined;
  const summary = listed && resultId ? data.results.find((r) => r.id === resultId) : undefined;

  // The panel's order: files, then query results, newest first.
  const items = useMemo<Array<{ kind: ArtifactItem["kind"]; id: string; label: string }>>(
    () => (listed
      ? [
          ...data.files.map((f) => ({ kind: "file" as const, id: f.id, label: f.title })),
          ...data.results.map((r) => ({ kind: "result" as const, id: r.id, label: oneLine(r.label) || r.id })),
        ]
      : []),
    [listed, data.files, data.results],
  );
  const index = items.findIndex((i) => i.kind === item.kind && i.id === item.id);
  const go = (next: ArtifactItem) => {
    setNotice(null);
    onItemChange(next);
  };
  // Wraps round, so neither button is ever disabled (a disabled button would drop keyboard focus).
  const neighbour = (by: number) => items[(index + by + items.length) % items.length];
  // A pager: previous, "2 of 6", next. The count sits between the arrows at a fixed width, so neither arrow moves.
  const step = (by: number, word: string, Icon: typeof ChevronLeft) => {
    const to = neighbour(by);
    return (
      <button
        type="button"
        className="table-frame-action"
        onClick={() => go({ kind: to.kind, id: to.id })}
        title={`${word}: ${short(to.label)}`}
        aria-label={`${word} artifact: ${short(to.label)}`}
      >
        <Icon size={16} aria-hidden="true" />
      </button>
    );
  };
  const lead = items.length > 1 && index >= 0 && (
    <div className="artifact-viewer-nav" role="group" aria-label="Artifacts in this chat">
      {step(-1, "Previous", ChevronLeft)}
      <span className="artifact-viewer-count" aria-live="polite">{index + 1} of {items.length}</span>
      {step(1, "Next", ChevronRight)}
    </div>
  );

  const onSaved = (saved: { artifact: Artifact; existing: boolean }) => {
    setNotice({ tone: "ok", text: savedText(saved), file: saved.artifact, token: Date.now() });
    data.refresh();
  };
  const openFile = (f: Artifact) => go({ kind: "file", id: f.id });

  const format = file.meta?.format ?? listedFile?.format;
  // A CSV file gets the same grid a stored result gets (sorting, search, grouping, the Chart panel).
  const table = useMemo(
    () => (isTabularFormat(file.meta?.format) && file.content !== null ? csvTable(file.content) : null),
    [file.meta?.format, file.content],
  );

  let title: string;
  let subtitle: React.ReactNode;
  let actions: React.ReactNode;
  let body: React.ReactNode;
  if (item.kind === "file") {
    title = file.meta?.title ?? listedFile?.title ?? "File";
    subtitle = (
      <>
        <FileMeta file={file} />
        {table?.truncated && <span>first {CSV_GRID_ROW_LIMIT.toLocaleString()} rows shown, download for the rest</span>}
      </>
    );
    actions = <FileToolbar file={file} id={item.id} sessionId={sessionId} />;
    body = table && !file.error ? (
      <ResultDataGrid key={`${item.id}:${file.version}`} columns={table.columns} rows={table.rows} pageSize={500} />
    ) : isFramedFile(file) ? (
      <FilePreview file={file} id={item.id} sessionId={sessionId} />
    ) : (
      <div className={`artifact-viewer-doc${format === "md" || format === "docx" ? "" : " artifact-viewer-doc--wide"}`}>
        {isTabularFormat(file.meta?.format) && file.content !== null && !file.error ? (
          <p className="artifact-sheet-state">Empty file.</p>
        ) : (
          <FilePreview file={file} id={item.id} sessionId={sessionId} />
        )}
      </div>
    );
  } else {
    title = (result ?? summary)?.label ?? item.id;
    subtitle = <ResultMeta result={result} summary={summary} />;
    actions = result && (
      <ResultToolbar
        sessionId={sessionId}
        result={result}
        savedFile={listed ? savedFileFor(data.files, item.id) : undefined}
        onSaved={onSaved}
        onError={(message) => setNotice({ tone: "error", text: message, token: Date.now() })}
        onOpenFile={openFile}
      />
    );
    body = resultError || !result ? (
      <div className="artifact-viewer-doc artifact-viewer-doc--wide">
        <p className="artifact-sheet-state">{resultError ?? "Loading…"}</p>
      </div>
    ) : (
      <FullscreenResultContent key={result.id} result={result} />
    );
  }

  return (
    <FullscreenFrame
      className="artifact-viewer"
      title={title}
      subtitle={<span className="artifact-card-meta">{subtitle}</span>}
      label={`${oneLine(title) || "Artifact"}, maximized`}
      lead={lead}
      actions={<div className="artifact-viewer-actions">{actions}</div>}
      closeLabel="Close the maximized view"
      onClose={onClose}
    >
      {body}
      {notice && <NoticeBar key={notice.token} notice={notice} onDismiss={dismissNotice} onOpenFile={openFile} />}
    </FullscreenFrame>
  );
}
