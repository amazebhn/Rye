/**
 * Which face a card is drawn with, and its TYPE line, as plain functions (tested from packages/agent-core/tests/
 * boards-web.test.ts). The faces are Wren's Explore cards (2026-12-14; the user: "I like the whole card impl we have
 * there"): every card is a title block (title, then a TYPE or host line) over a preview inset in the card, except a
 * note (its Markdown on a white or toned card), a picture (the picture alone) and a text label (bold words, no card).
 */
import type { BoardAttachment, BoardCard, BoardLinkTarget, BoardResultData } from "@rye/shared";

export type CardFace =
  /** Rendered Markdown on a white or toned card. */
  | "note"
  /** Bold words straight on the board. */
  | "label"
  /** The picture alone, its name over its foot on hover. */
  | "photo"
  /** A small page beside the file's name and TYPE (Wren's `.face.row`). */
  | "file-row"
  /** The file's name and TYPE over its first lines in an inset (Wren's `.face.doc`), for a taller card. */
  | "file-doc"
  /** A web address: title and host over the page's picture, or a plate with its icon (Wren's link). */
  | "link"
  /** A web address in a short card: title and host only (Wren's `.compact`). */
  | "link-compact"
  /** A chat, note, task or artifact: title over a TYPE line. */
  | "ref"
  /** A result's title block over its table, inset. */
  | "result"
  /** A chart's title block over the chart, inset. */
  | "chart"
  /** Anything else: the title block over its text. */
  | "plain";

/** Under this height a card has no room for a preview, and shows its title block alone (Wren's 150). */
export const COMPACT_H = 150;

export function cardFace(card: Pick<BoardCard, "kind" | "data" | "h">, opts: { compact?: boolean; chart?: boolean } = {}): CardFace {
  if (card.kind === "note") return "note";
  if (card.kind === "text") return "label";
  const file = card.data.attachment;
  if (card.kind === "image" && file) return "photo";
  if (card.kind === "file" && file) return file.preview && card.h >= COMPACT_H && !opts.compact ? "file-doc" : "file-row";
  if (card.data.result) return "result";
  if (card.data.chart || opts.chart) return "chart";
  const target = card.data.link;
  if (target?.type === "url") return card.h < COMPACT_H || opts.compact ? "link-compact" : "link";
  if (target) return "ref";
  return "plain";
}

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

/** A result's TYPE line: "Result · 1,204 rows · 4 columns · shop". */
export function resultType(result: BoardResultData): string {
  return ["Result", plural(result.totalRows, "row"), plural(result.columns.length, "column"), result.origin?.connection ?? ""].filter(Boolean).join(" · ");
}

/** A file's TYPE: "PDF · 3 pages · 1.2 MB", "CSV · 4 KB" (`size`: its size in words). */
export function fileType(a: Pick<BoardAttachment, "kind" | "name" | "pages">, size: string): string {
  const what = a.kind === "pdf" ? "PDF" : a.kind === "image" ? "Image" : (a.name.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toUpperCase() ?? "Text");
  return [what, a.pages ? plural(a.pages, "page") : "", size].filter(Boolean).join(" · ");
}

/** A linked thing's TYPE: "Chat", "Note · Projects/Plan", "Artifact"; a task's comes from the task list (`TaskHead` in BoardCardView). */
export function refType(target: BoardLinkTarget): string {
  if (target.type === "chat") return "Chat";
  if (target.type === "note") {
    const folder = target.ref.replace(/\.md$/i, "").split("/").slice(0, -1).join("/");
    return folder ? `Note · ${folder}` : "Note";
  }
  if (target.type === "task") return "Task";
  if (target.type === "artifact") return "Artifact";
  return "Link";
}

/** An address's host as a card shows it: "example.com/docs" without the scheme or "www.". */
export function hostLine(ref: string): string {
  try {
    const u = new URL(ref);
    const path = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
    return `${u.host.replace(/^www\./, "")}${path}`;
  } catch {
    return ref;
  }
}
