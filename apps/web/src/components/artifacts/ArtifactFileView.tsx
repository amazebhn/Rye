import React, { useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Download } from "lucide-react";
import type { Artifact } from "../../utils/types";
import { useResolvedTheme } from "../../utils/theme";
import { clockOptions } from "../../utils/clock";
import CodeBlock from "../chat/CodeBlock";
import { ChartSessionContext } from "../chat/ChartBlock";
import { ArtifactIcon, CopyArtifactButton, MaximizeArtifactButton, OpenInBrowserLink, PrintArtifactButton, artifactUrl, fetchArtifactContent, formatBytes } from "./ArtifactCard";

const MAX_CSV_ROWS = 2000;
/** The data grid pages its rows, so the maximized viewer takes far more than the panel's plain table. */
export const CSV_GRID_ROW_LIMIT = 100_000;

/** RFC 4180-ish: quoted fields, doubled quotes, CRLF or LF rows. Stops after `limit` rows under the heading row. */
function parseCsv(text: string, limit: number): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (rows.length > limit) break;
    } else field += ch;
  }
  if (field !== "" || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

export interface CsvTable {
  columns: string[];
  rows: Record<string, unknown>[];
  /** The file has more rows than the grid was given. */
  truncated: boolean;
}

/**
 * A CSV file as the data grid's columns and rows (the first row is the heading), or null for an empty file.
 * Headings are made unique and never blank, since the grid keys its cells by column name; values stay the
 * text they are in the file.
 */
export function csvTable(text: string): CsvTable | null {
  // One row more than the limit, to know whether the file goes on.
  const [header, ...body] = parseCsv(text.replace(/^﻿/, ""), CSV_GRID_ROW_LIMIT + 1);
  if (!header) return null;
  const used = new Set<string>();
  const columns = header.map((raw, i) => {
    const base = raw.trim() || `Column ${i + 1}`;
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base} (${n})`;
    used.add(name);
    return name;
  });
  const truncated = body.length > CSV_GRID_ROW_LIMIT;
  const rows = body
    .slice(0, CSV_GRID_ROW_LIMIT)
    // A blank line is not a row.
    .filter((cells) => cells.length > 1 || cells[0] !== "")
    .map((cells) => {
      const row: Record<string, unknown> = {};
      columns.forEach((column, j) => { row[column] = cells[j] ?? ""; });
      return row;
    });
  return { columns, rows, truncated };
}

function CsvPreview({ text }: { text: string }) {
  // One row more than is shown, so the note under the table knows the file goes on.
  const rows = useMemo(() => parseCsv(text, MAX_CSV_ROWS + 1), [text]);
  if (rows.length === 0) return <p className="artifact-sheet-state">Empty file.</p>;
  const [header, ...body] = rows;
  const shown = body.slice(0, MAX_CSV_ROWS);
  return (
    <>
      {/* md-body: drawn like a table in a reply or a Markdown file. */}
      <div className="artifact-sheet-table md-body">
        <table className="md-table-grid">
          <thead><tr>{header.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
          <tbody>
            {shown.map((r, i) => <tr key={i}>{header.map((_, j) => <td key={j}>{r[j] ?? ""}</td>)}</tr>)}
          </tbody>
        </table>
      </div>
      {body.length > MAX_CSV_ROWS && <p className="artifact-sheet-state">Showing the first {MAX_CSV_ROWS.toLocaleString()} rows. Download for the full file.</p>}
    </>
  );
}

function Preview({ format, text }: { format: Artifact["format"]; text: string }) {
  if (format === "md" || format === "docx") {
    return (
      <div className="md-body artifact-sheet-md">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            a: ({ children, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer">{children}</a>,
            // Same code blocks as chat replies, so a ```chart block in a document is drawn.
            pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
          }}
        >
          {text}
        </ReactMarkdown>
      </div>
    );
  }
  if (format === "csv") return <CsvPreview text={text} />;
  let body = text;
  if (format === "json") {
    try { body = JSON.stringify(JSON.parse(text), null, 2); } catch { /* show as written */ }
  }
  return <pre className="artifact-sheet-pre">{body}</pre>;
}

/** A file the agent wrote, as loaded for showing: its details, the version picked and that version's text. */
export interface ArtifactFile {
  meta: Artifact | null;
  /** Undefined until the details arrive. */
  version: number | undefined;
  setVersion: (version: number) => void;
  /** Null while it loads. */
  content: string | null;
  error: string | null;
}

/**
 * Loads a file's details and the text of one version (the latest unless `initialVersion` is still kept).
 * `id` null loads nothing; what was loaded for another file is never returned for this one.
 */
export function useArtifactFile(id: string | null, sessionId: string, initialVersion?: number): ArtifactFile {
  const [loaded, setLoaded] = useState<{ id: string; meta: Artifact } | null>(null);
  const [picked, setPicked] = useState<{ id: string; version: number } | null>(null);
  const [text, setText] = useState<{ key: string; content: string } | null>(null);
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    fetch(artifactUrl(id, sessionId))
      .then((res) => (res.ok ? (res.json() as Promise<Artifact>) : Promise.reject(new Error("This file is no longer available."))))
      .then((data) => { if (!cancelled) setLoaded({ id, meta: data }); })
      .catch((err: Error) => { if (!cancelled) setFailure({ id, message: err.message }); });
    return () => { cancelled = true; };
  }, [id, sessionId]);

  const meta = loaded && loaded.id === id ? loaded.meta : null;
  const wanted = picked && picked.id === id ? picked.version : initialVersion;
  const version = meta
    ? wanted !== undefined && meta.versions.some((v) => v.version === wanted)
      ? wanted
      : meta.versions[meta.versions.length - 1]?.version
    : undefined;

  useEffect(() => {
    if (!id || version === undefined) return;
    let cancelled = false;
    fetchArtifactContent(id, sessionId, version)
      .then((content) => { if (!cancelled) setText({ key: `${id}:${version}`, content }); })
      .catch(() => { if (!cancelled) setFailure({ id, message: "Couldn’t load this version." }); });
    return () => { cancelled = true; };
  }, [id, sessionId, version]);

  return {
    meta,
    version,
    setVersion: (next) => { if (id) setPicked({ id, version: next }); },
    content: text && id && text.key === `${id}:${version}` ? text.content : null,
    error: failure && failure.id === id ? failure.message : null,
  };
}

/** The muted line under a file's title: its name (when the title differs), size, and what a Word file downloads as. */
export function FileMeta({ file }: { file: ArtifactFile }) {
  const { meta, version } = file;
  const current = meta?.versions.find((v) => v.version === version);
  return (
    <>
      {meta && meta.filename !== meta.title && <span className="artifact-card-filename">{meta.filename}</span>}
      {current && <span>{formatBytes(current.size)}</span>}
      {meta?.format === "docx" && <span>Downloads as Word</span>}
    </>
  );
}

/** A file's actions, the same in the panel and in the maximized viewer: versions, open in the browser (HTML), copy, download. */
export function FileToolbar({ file, id, sessionId }: { file: ArtifactFile; id: string; sessionId: string }) {
  const { meta, version, setVersion } = file;
  if (!meta || version === undefined) return null;
  return (
    <>
      {meta.versions.length > 1 && (
        <select
          className="artifact-sheet-version"
          aria-label="Version"
          value={version}
          onChange={(e) => setVersion(Number(e.target.value))}
        >
          {[...meta.versions].reverse().map((v, i) => (
            <option key={v.version} value={v.version}>
              v{v.version}{i === 0 ? " (latest)" : ""} · {new Date(v.createdAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", ...clockOptions() })}
            </option>
          ))}
        </select>
      )}
      <span className="artifact-sheet-spacer" />
      {meta.format === "html" && <OpenInBrowserLink id={id} sessionId={sessionId} version={version} />}
      {meta.format === "html" && <PrintArtifactButton />}
      <CopyArtifactButton id={id} sessionId={sessionId} version={version} format={meta.format} />
      <a className="btn btn--sm btn--ghost" href={artifactUrl(id, sessionId, "/download", version)} download title="Download">
        <Download size={14} aria-hidden="true" />
        <span className="artifact-btn-label">Download</span>
      </a>
    </>
  );
}

/** Whether the file's preview is a page in a frame, which fills its box instead of scrolling in it. */
export function isFramedFile(file: ArtifactFile): boolean {
  return file.meta?.format === "html" && !file.error;
}

/** The file itself: an HTML page in a sandboxed frame, a document, a plain table for a CSV, or text. */
export function FilePreview({ file, id, sessionId }: { file: ArtifactFile; id: string; sessionId: string }) {
  const { meta, version, content, error } = file;
  // The page can't see the app (it is sandboxed), so it is told the app's theme: a report built on Rye's kit
  // then matches the app rather than the system setting.
  const theme = useResolvedTheme();
  if (error) return <p className="artifact-sheet-state">{error}</p>;
  if (meta?.format === "html" && version !== undefined) {
    return (
      <iframe
        key={version}
        className="artifact-sheet-frame"
        title={`Preview of ${meta.filename}`}
        src={`${artifactUrl(id, sessionId, "/view", version)}&theme=${theme}`}
        sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals"
        referrerPolicy="no-referrer"
      />
    );
  }
  if (content === null || !meta) return <p className="artifact-sheet-state">Loading…</p>;
  return (
    <ChartSessionContext.Provider value={sessionId}>
      <Preview format={meta.format} text={content} />
    </ChartSessionContext.Provider>
  );
}

interface Props {
  id: string;
  sessionId: string;
  version?: number;
  /** Opens this file, at the version shown, in the maximized viewer. Absent where the panel already fills the window (a phone). */
  onMaximize?: (version: number) => void;
}

/** A file the agent wrote, in the Artifacts panel: its name, version history, copy/download, maximize and a preview. */
export default function ArtifactFileView({ id, sessionId, version: initialVersion, onMaximize }: Props) {
  const file = useArtifactFile(id, sessionId, initialVersion);
  const { meta, version } = file;

  return (
    <div className="artifact-view">
      {/* One row under the panel's bar (which carries the file's title): its details on the left, its actions as
          icons on the right. Always drawn (empty while loading), so the preview below doesn't move. */}
      <div className="artifact-sheet-toolbar">
        <span className="artifact-card-meta artifact-view-meta-line">
          {meta && <ArtifactIcon format={meta.format} size={14} />}
          <FileMeta file={file} />
        </span>
        <FileToolbar file={file} id={id} sessionId={sessionId} />
        {onMaximize && meta && version !== undefined && <MaximizeArtifactButton onClick={() => onMaximize(version)} />}
      </div>
      <div className={`artifact-sheet-body${isFramedFile(file) ? " artifact-sheet-body--frame" : ""}`}>
        <FilePreview file={file} id={id} sessionId={sessionId} />
      </div>
    </div>
  );
}
