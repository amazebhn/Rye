import { createContext, useContext } from "react";
import type { Artifact, StoredResultSummary } from "../../utils/types";

/** One thing a chat made: a file the agent wrote, or a stored query result. */
export type ArtifactItem =
  | { kind: "file"; id: string; version?: number }
  | { kind: "result"; id: string };

/** File formats that are a table. They are drawn by the data grid, which needs the window's width. */
const TABULAR_FORMATS: ReadonlySet<Artifact["format"]> = new Set<Artifact["format"]>(["csv"]);

export function isTabularFormat(format: Artifact["format"] | undefined): boolean {
  return format !== undefined && TABULAR_FORMATS.has(format);
}

/**
 * Whether an item opens straight in the maximized viewer instead of the panel: anything laid out for a page's
 * width. That is data (a table result, a tabular file: the panel is too narrow for a grid) and HTML pages (a
 * report with charts squeezed into the panel reads as its phone layout; the user found it too cramped). Text and
 * documents read fine in the panel. `hint` is what the caller already knows about the item, used when the
 * chat's lists don't have it yet.
 */
export function opensMaximized(
  item: ArtifactItem,
  lists: { files: Artifact[]; results: StoredResultSummary[] },
  hint?: { format?: Artifact["format"]; resultKind?: StoredResultSummary["kind"] },
): boolean {
  if (item.kind === "file") {
    const format = hint?.format ?? lists.files.find((f) => f.id === item.id)?.format;
    return isTabularFormat(format) || format === "html";
  }
  return (hint?.resultKind ?? lists.results.find((r) => r.id === item.id)?.kind) === "table";
}

/**
 * Opens one of the chat's artifacts: data and HTML pages maximized, documents in the Artifacts panel (see opensMaximized).
 * Null outside a chat (nothing to open it in). Pass the format or kind when known.
 */
export interface ArtifactsPanelControl {
  openFile: (id: string, version?: number, format?: Artifact["format"]) => void;
  openResult: (id: string, kind?: StoredResultSummary["kind"]) => void;
}

export const ArtifactsPanelContext = createContext<ArtifactsPanelControl | null>(null);

export function useArtifactsPanel(): ArtifactsPanelControl | null {
  return useContext(ArtifactsPanelContext);
}
