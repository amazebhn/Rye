/**
 * Artifact tools — let the agent hand the user a file (handoff doc, CSV export,
 * report) instead of pasting it into the chat. The tool result carries a
 * [rye:artifact:<id>:v<N>] marker the web UI turns into a download card.
 */

import type { Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  ARTIFACT_FORMATS,
  ArtifactError,
  MAX_ARTIFACT_BYTES,
  artifactFilename,
  findArtifactByFilename,
  isArtifactFormat,
  listArtifacts,
  readArtifactSource,
  saveArtifact,
  type Artifact,
  type ArtifactVersion,
} from "../artifacts/store.js";
import { getResult, type StoredResult } from "../results/store.js";

export const WRITE_ARTIFACT_TOOL_NAME = "write_artifact_tool";
export const READ_ARTIFACT_TOOL_NAME = "read_artifact_tool";
const READ_MAX_CHARS = 100_000;

/**
 * How to make an HTML file look good: the report kit (artifacts/html-kit.ts) and the few layout and chart rules
 * that matter. Kept to what changes the result; change it together with the kit.
 */
const HTML_KIT_GUIDE =
  "HTML pages: build on Rye's report kit instead of styling from nothing. " +
  'Put <link rel="stylesheet" href="rye:report.css"> in <head> (Rye inlines it). It styles plain h1–h3, p, lists, tables and code ' +
  "in the app's light and dark themes, as a document built from rules and space rather than boxes, and gives these classes: " +
  ".lede (one-line summary under the h1); .kpis (one ruled strip of 3–5 .kpi, each holding .kpi-label, .kpi-value and an optional .kpi-delta); " +
  ".chart (holds only one <canvas>, no frame); .grid (side-by-side columns, e.g. two charts each under its own h3); .badge; " +
  ".callout (a ruled note: start it with <strong>a few words.</strong>); .card (a plain bordered box, only when something must be set apart); " +
  "th.num / td.num (right-aligned numbers); .muted; <footer> for sources and caveats. " +
  "Add good, warn or bad to .kpi-delta, .badge or .callout when the value means that. " +
  "Colours are variables (--bg --surface --border --fg --muted --accent --good --warn --bad, series --c1 to --c8): use them, never hard-coded " +
  "colours, so the page also works in dark mode. " +
  'Icons: <i data-icon="trending-up"></i> draws that Lucide icon at the text\'s size and colour (class good, warn or bad colours it); ' +
  "use one where it helps reading, e.g. in a .kpi-label or opening a .callout, never as decoration or bullets, and no emoji. " +
  'For charts add <script src="rye:chart.js"></script> (Chart.js 4, inlined by Rye and already themed: font, grid, tooltips and series colours), ' +
  'then new Chart(canvas, {type, data, options}); leave dataset colours unset unless a colour carries meaning (then use rye.palette.good / .warn / .bad). ' +
  "Shape a report as: h1 and .lede stating the conclusion, the .kpis strip, then sections that each open with what the chart or table shows. " +
  "One idea per chart; bars for comparing categories, lines for change over time; at most 8 series; no pie beyond 5 slices; never two y-axes; " +
  "name units in titles or axis labels. Keep tables to about 30 rows and export the rest as csv. " +
  "Add no styling of your own for looks: no rounded cards, coloured side stripes, gradients, shadows or entrance animations. ";

export const artifactTools: Tool[] = [
  {
    name: WRITE_ARTIFACT_TOOL_NAME,
    description:
      "Save a file the user can preview, copy and download from the chat: a handoff doc, report, runbook draft, CSV export, etc. " +
      "Use it when the user asks for a document/file/export, or when the output is long enough that they will want to keep or share it. " +
      "Write the complete file in one call. Calling again with the same name and format saves a new version (older versions are kept for 7 days). " +
      "Formats: md (Markdown), csv, txt, json, docx (Word — write Markdown in content; it is converted on download), " +
      "html (a single self-contained page the user can preview and open in the browser, e.g. a visual report or dashboard; " +
      "inline all CSS, JS and data; images may be https URLs or data: URLs, but other external URLs, CDNs and network requests are blocked; " +
      'the page font defaults to the variable sans "Allo" (weights 100–900), so leave font-family unset unless you need monospace). ' +
      HTML_KIT_GUIDE +
      "For a CSV of a stored result (res_…), pass result_id instead of content so the rows don't pass through the conversation. " +
      "The user sees a card for the file under your reply, so don't paste the content again — summarise it in a sentence or two.",
    parameters: Type.Object({
      name: Type.String({ description: 'File name without extension, e.g. "incident-handoff" or "failed-orders".' }),
      format: Type.Union(ARTIFACT_FORMATS.map((f) => Type.Literal(f)), { description: "File format." }),
      title: Type.Optional(Type.String({ description: "Human-readable title; defaults to the name." })),
      content: Type.Optional(Type.String({ description: "Full file content. Markdown for md and docx." })),
      result_id: Type.Optional(Type.String({ description: "csv only: export this stored result (res_…) instead of content." })),
    }),
  },
  {
    name: READ_ARTIFACT_TOOL_NAME,
    description:
      "Read back a file saved with write_artifact_tool in this chat (latest version), e.g. to revise it. Omit name to list this chat's files.",
    parameters: Type.Object({
      name: Type.Optional(Type.String({ description: 'File name, e.g. "incident-handoff.md" or "incident-handoff" with format.' })),
      format: Type.Optional(Type.Union(ARTIFACT_FORMATS.map((f) => Type.Literal(f)))),
    }),
  },
];

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const s = value instanceof Date ? value.toISOString() : typeof value === "object" ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function rowsToCsv(columns: string[], rows: Record<string, unknown>[]): string {
  return [columns.map(csvCell).join(","), ...rows.map((r) => columns.map((c) => csvCell(r[c])).join(","))].join("\r\n") + "\r\n";
}

/** A short file stem for a stored result: the table a query reads, else the tool that made it. */
function resultStem(result: StoredResult): string {
  const table = result.kind === "table" ? /\bfrom\s+[`"[]?([a-z0-9_$.]+)/i.exec(result.label)?.[1] : undefined;
  const base = table ?? result.source.replace(/_tool$/, "");
  // The result id keeps two exports of the same table apart; saving the same result twice reuses its file.
  return `${base.split(".").pop() || "result"}-${result.id.replace(/^res_/, "")}`;
}

export class ResultExportError extends Error {
  constructor(message: string, readonly status: 404 | 413) {
    super(message);
  }
}

/**
 * Save a stored result (which expires) as a CSV file in the same chat (which doesn't).
 * Text results become one column. Saving the same result again returns the existing file.
 */
export function saveResultAsArtifact(resultId: string, sessionId: string): { artifact: Artifact; version: ArtifactVersion; existing: boolean } {
  const result = getResult(resultId, sessionId);
  if (!result) throw new ResultExportError("No such result in this chat; it may have expired.", 404);
  const content = rowsToCsv(result.columns, result.rows);
  const size = Buffer.byteLength(content, "utf8");
  if (size > MAX_ARTIFACT_BYTES) {
    throw new ResultExportError(
      `This result is ${formatSize(size)} as CSV, over the ${formatSize(MAX_ARTIFACT_BYTES)} limit for a file. Download it instead.`,
      413,
    );
  }
  let filename: string;
  try {
    filename = artifactFilename(resultStem(result), "csv");
  } catch {
    filename = artifactFilename(result.id.replace(/_/g, "-"), "csv");
  }
  const existing = findArtifactByFilename(sessionId, filename);
  if (existing) {
    const latest = readArtifactSource(existing);
    if (latest && latest.content === content) return { artifact: existing, version: latest.version, existing: true };
  }
  const label = result.label.replace(/\s+/g, " ").trim();
  const title = label ? (label.length > 120 ? `${label.slice(0, 119)}…` : label) : filename;
  return { ...saveArtifact({ sessionId, filename, title, format: "csv", content }), existing: false };
}

function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function writeArtifact(args: Record<string, unknown>, sessionId: string | undefined): string {
  if (!sessionId) return "Error: artifacts can only be saved inside a chat session.";
  const { name, format, title, content, result_id } = args as {
    name?: unknown; format?: unknown; title?: unknown; content?: unknown; result_id?: unknown;
  };
  if (!isArtifactFormat(format)) return `Error: format must be one of ${ARTIFACT_FORMATS.join(", ")}.`;
  if (typeof name !== "string" || !name.trim()) return "Error: name is required.";

  let body: string;
  if (typeof result_id === "string" && result_id) {
    if (format !== "csv") return "Error: result_id is only supported with format csv.";
    const result = getResult(result_id, sessionId);
    if (!result) return `Error: no stored result ${result_id} in this chat (results expire after 7 days).`;
    body = rowsToCsv(result.columns, result.rows);
  } else if (typeof content === "string" && content.trim()) {
    body = content;
  } else {
    return "Error: content is required (or result_id for a csv export).";
  }
  if (format === "json") {
    try {
      JSON.parse(body);
    } catch (err) {
      return `Error: content is not valid JSON (${err instanceof Error ? err.message : String(err)}).`;
    }
  }

  try {
    const filename = artifactFilename(name, format);
    const displayTitle = typeof title === "string" && title.trim() ? title.trim() : filename;
    const { artifact, version } = saveArtifact({ sessionId, filename, title: displayTitle, format, content: body });
    const revised = version.version > 1 ? ` (version ${version.version}; previous versions kept for 7 days)` : "";
    return (
      `Saved ${filename}${revised}, ${formatSize(version.size)}. ` +
      `The user has a preview/download card for it under your reply.\n[rye:artifact:${artifact.id}:v${version.version}]`
    );
  } catch (err) {
    if (err instanceof ArtifactError) return `Error: ${err.message}`;
    throw err;
  }
}

export function readArtifact(args: Record<string, unknown>, sessionId: string | undefined): string {
  if (!sessionId) return "Error: artifacts are only available inside a chat session.";
  const { name, format } = args as { name?: unknown; format?: unknown };
  const all = listArtifacts(sessionId);
  if (typeof name !== "string" || !name.trim()) {
    if (all.length === 0) return "No files saved in this chat yet.";
    return all.map((a) => `- ${a.filename} — "${a.title}", v${a.versions.at(-1)?.version}`).join("\n");
  }

  let meta = all.find((a) => a.filename === name.trim().toLowerCase()) ?? null;
  if (!meta) {
    try {
      if (isArtifactFormat(format)) meta = findArtifactByFilename(sessionId, artifactFilename(name, format));
      else meta = all.find((a) => a.filename === artifactFilename(name, a.format)) ?? null;
    } catch {
      meta = null;
    }
  }
  if (!meta) return `Error: no file named ${JSON.stringify(name)} in this chat. Files: ${all.map((a) => a.filename).join(", ") || "none"}.`;

  const source = readArtifactSource(meta);
  if (!source) return `Error: ${meta.filename} could not be read.`;
  const text = source.content.length > READ_MAX_CHARS
    ? `${source.content.slice(0, READ_MAX_CHARS)}\n[… ${(source.content.length - READ_MAX_CHARS).toLocaleString("en-US")} more chars]`
    : source.content;
  return `${meta.filename} (v${source.version.version}${meta.format === "docx" ? ", Markdown source" : ""}):\n\n${text}`;
}
