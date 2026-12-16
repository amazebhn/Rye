import React, { useEffect, useState } from "react";
import { Check, Copy, Download, ExternalLink, FileCode, FileJson, FileSpreadsheet, FileText, Maximize2, Printer } from "lucide-react";
import type { Artifact, ToolCall } from "../../utils/types";
import { useArtifactsPanel } from "./ArtifactsPanelContext";

const MARKER = /\[rye:artifact:(art_[a-f0-9]{8}):v(\d+)\]/;
export const ARTIFACT_MARKER_ALL = /\n?\[rye:artifact:art_[a-f0-9]{8}:v\d+\]/g;

/** Files written in these tool calls, one per artifact at its newest version. */
export function artifactRefs(toolCalls: ToolCall[]): Array<{ id: string; version: number }> {
  const byId = new Map<string, number>();
  for (const tc of toolCalls) {
    if (tc.name !== "write_artifact_tool") continue;
    const m = tc.result?.match(MARKER);
    if (m) byId.set(m[1], Math.max(byId.get(m[1]) ?? 0, Number(m[2])));
  }
  return [...byId].map(([id, version]) => ({ id, version }));
}

export function artifactUrl(id: string, sessionId: string, path: "" | "/content" | "/download" | "/view" = "", version?: number): string {
  const q = new URLSearchParams({ session_id: sessionId });
  if (version !== undefined) q.set("version", String(version));
  return `/artifact/${encodeURIComponent(id)}${path}?${q}`;
}

export async function fetchArtifactContent(id: string, sessionId: string, version?: number): Promise<string> {
  const res = await fetch(artifactUrl(id, sessionId, "/content", version));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return ((await res.json()) as { content: string }).content;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function ArtifactIcon({ format, size = 16 }: { format: Artifact["format"]; size?: number }) {
  const Icon = format === "csv" ? FileSpreadsheet : format === "json" ? FileJson : format === "html" ? FileCode : FileText;
  return <Icon size={size} aria-hidden="true" />;
}

// The page is served sandboxed (see the server's CSP), so it runs without access to the app.
export function OpenInBrowserLink({ id, sessionId, version }: { id: string; sessionId: string; version?: number }) {
  return (
    <a
      className="btn btn--sm btn--ghost"
      href={artifactUrl(id, sessionId, "/view", version)}
      target="_blank"
      rel="noopener noreferrer"
      title="Open in a new browser tab"
      aria-label="Open in a new browser tab"
    >
      <ExternalLink size={14} aria-hidden="true" />
      {/* An icon button everywhere (message cards, the panel, the maximized viewer); the word is for screen readers. */}
      <span className="artifact-btn-label">Open</span>
    </a>
  );
}

/**
 * Prints the HTML page shown beside this button (the panel's or the maximized viewer's preview). The page is
 * sandboxed, so the app can't print it itself: it asks, and a listener Rye adds to every served page (server.ts
 * `ARTIFACT_PRINT_LISTENER`) calls the page's own print(). The report kit's print styles then apply.
 */
export function PrintArtifactButton() {
  return (
    <button
      type="button"
      className="btn btn--sm btn--ghost"
      title="Print or save as PDF"
      onClick={(e) =>
        e.currentTarget
          .closest(".artifact-view, .artifact-viewer")
          ?.querySelector<HTMLIFrameElement>("iframe.artifact-sheet-frame")
          ?.contentWindow?.postMessage("rye:print", "*")
      }
    >
      <Printer size={14} aria-hidden="true" />
      <span className="artifact-btn-label">Print</span>
    </button>
  );
}

export function CopyArtifactButton({ id, sessionId, version, format }: { id: string; sessionId: string; version?: number; format: Artifact["format"] }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 1500);
    return () => clearTimeout(t);
  }, [state]);
  const label = state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : format === "docx" ? "Copy Markdown" : "Copy";
  return (
    <button
      type="button"
      className="btn btn--sm btn--ghost"
      title={label}
      onClick={() =>
        fetchArtifactContent(id, sessionId, version)
          .then((text) => navigator.clipboard.writeText(text))
          .then(() => setState("copied"), () => setState("failed"))
      }
    >
      {state === "copied" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      {/* Read by screen readers only: every place this button appears draws it as an icon. */}
      <span className="artifact-btn-label">{label}</span>
    </button>
  );
}

/** The one maximize control of the Artifacts panel's item view, for files and results alike (the last button of its toolbar). */
export function MaximizeArtifactButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="btn btn--sm btn--ghost artifact-maximize-btn" onClick={onClick} title="Maximize">
      <Maximize2 size={14} aria-hidden="true" />
      <span className="artifact-btn-label">Maximize</span>
    </button>
  );
}

interface Props {
  id: string;
  version: number;
  sessionId: string;
  /** Used where there is no Artifacts panel to open the file in (Quick chat downloads it). */
  onOpen: (id: string, version: number) => void;
}

// Download card for a file the agent wrote in this reply.
export default function ArtifactCard({ id, version, sessionId, onOpen }: Props) {
  const [meta, setMeta] = useState<Artifact | null>(null);
  const [missing, setMissing] = useState(false);
  // In a chat with an Artifacts panel the card says what format it is, so data opens maximized at once.
  const panel = useArtifactsPanel();

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    fetch(artifactUrl(id, sessionId))
      .then((res) => (res.ok ? (res.json() as Promise<Artifact>) : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((data) => { if (!cancelled) setMeta(data); })
      .catch(() => { if (!cancelled) setMissing(true); });
    return () => { cancelled = true; };
  }, [id, version, sessionId]);

  if (missing) {
    return (
      <div className="artifact-card artifact-card--missing">
        <span className="artifact-card-icon"><FileText size={16} aria-hidden="true" /></span>
        <span className="artifact-card-meta">This file is no longer available.</span>
      </div>
    );
  }
  if (!meta) return <div className="artifact-card artifact-card--loading" aria-busy="true" />;

  const latest = meta.versions[meta.versions.length - 1];
  // This reply's version may have expired; fall back to the latest.
  const shown = meta.versions.find((v) => v.version === version) ?? latest;
  const newer = latest.version > shown.version ? latest.version : undefined;
  const open = () => (panel ? panel.openFile(id, shown.version, meta.format) : onOpen(id, shown.version));

  return (
    <div className="artifact-card">
      <button type="button" className="artifact-card-main" onClick={open} title={`Preview ${meta.title}`}>
        <span className="artifact-card-icon">
          <ArtifactIcon format={meta.format} />
        </span>
        <span className="artifact-card-text">
          <span className="artifact-card-title">{meta.title}</span>
          <span className="artifact-card-meta">
            {meta.filename !== meta.title && <span className="artifact-card-filename">{meta.filename}</span>}
            <span>{formatBytes(shown.size)}</span>
            {meta.versions.length > 1 || shown.version > 1 ? <span>v{shown.version}</span> : null}
            {newer && <span className="artifact-card-newer">v{newer} available</span>}
          </span>
        </span>
      </button>
      {/* The card itself opens the file, so there is no Preview button: only what else it can do, as icons. */}
      <div className="artifact-card-actions">
        {meta.format === "html" ? (
          <OpenInBrowserLink id={id} sessionId={sessionId} version={shown.version} />
        ) : (
          <CopyArtifactButton id={id} sessionId={sessionId} version={shown.version} format={meta.format} />
        )}
        <a className="btn btn--sm btn--ghost" href={artifactUrl(id, sessionId, "/download", shown.version)} download title="Download">
          <Download size={14} aria-hidden="true" />
          <span className="artifact-btn-label">Download</span>
        </a>
      </div>
    </div>
  );
}
