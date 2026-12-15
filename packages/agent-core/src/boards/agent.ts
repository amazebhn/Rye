/**
 * What a board's chat gives its agent (docs/design/board.md §6–7): the board's outline in the turn's `<rye_context>`,
 * the hidden `board` tool group, and the cards the user pointed at this turn.
 *
 * - **Only in a board's chat.** `boardForTurn` answers null for any other chat, so an ordinary chat pays nothing:
 *   no tool, no group in the list, no context.
 * - **The outline, then only what changed.** A chat's first turn on the board (or a turn whose history no longer holds
 *   an outline: compaction, a rewind) gets the whole outline, cut at `BOARD_OUTLINE_CHARS` with a pointer to
 *   `board_read_tool`; later turns get the changes since the revision this chat was last shown (`seen`), leaving out
 *   its own agent's (it knows those), and nothing when nothing changed. Changes longer than the cap give the outline
 *   again. Moves are never changes: rearranging the board costs no tokens. Never in the system prompt.
 * - **PII mode.** The outline goes in the user message, which the guard masks like any other text before it leaves;
 *   every cut here is `piiCut` (masked, cut, restored) so no cut falls inside a value.
 */

import { cardKindWord, cardLabel, cardRef, coverFirst, linkSummary, outlineOrder, parseCardRef, type BoardAttachment, type BoardCard, type BoardCardKind, type BoardDetail, type BoardLink, type BoardResultData } from "@rye/shared";
import { piiCut } from "../pii/service.js";
import { GUIDES } from "../tools/guides.js";
import type { ReferencedBoardCard } from "../agent/references.js";
import { BoardError, type BoardOp, type BoardsService } from "./service.js";

export const BOARD_GROUP = "board";
/** The group of read_attachment_tool (tools/groups.ts), loaded beside the board's when it holds images or files. */
const ATTACHMENTS_GROUP = "attachments";
export const BOARD_TOOLS = ["board_read_tool", "board_edit_tool"] as const;
/** About 600 tokens: the most of the board the turn context carries. */
export const BOARD_OUTLINE_CHARS = 2_400;
/** Cards a board_read_tool page lists. */
export const READ_PAGE = 40;
const BODY_GIST = 140;
const TITLE_CHARS = 100;
/** The first line of every outline, which is also how a later turn knows the history still holds one. */
export const OUTLINE_MARKER = "Board outline";

interface Source {
  service: BoardsService;
  /** The chat a session belongs to (chats.db). */
  chatOfSession: (sessionId: string) => string | null;
  /** An image's description by the local vision model (chat/attachments.ts), once written: said in its card's line. */
  describe?: (attachmentId: string) => string | null;
}

let source: Source | null = null;
/** Set by server.ts only; tests set their own. */
export function setBoardAgentSource(next: Source | null): void {
  source = next;
}

export function boardAgentService(): BoardsService | null {
  return source?.service ?? null;
}

/** The board a session's chat is docked in, if any. */
export function boardOfSession(sessionId: string | undefined): { boardId: string; chatId: string } | null {
  if (!source || !sessionId) return null;
  const chatId = source.chatOfSession(sessionId);
  if (!chatId) return null;
  const boardId = source.service.boardForChat(chatId);
  return boardId ? { boardId, chatId } : null;
}

/** Card ids the user pointed at this turn, per session (set by the loop at the turn's start). */
const pointed = new Map<string, Set<number>>();

export function pointedCards(sessionId: string | undefined): ReadonlySet<number> {
  return (sessionId && pointed.get(sessionId)) || new Set();
}

// ── The outline ─────────────────────────────────────────────────────────────

const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const who = (actor: string) => (actor === "user" ? "user" : actor === "rye" ? "Rye" : `agent ${actor}`);

const sizeText = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

/**
 * An image or file card in one line: what it is, its size, the vision model's description of an image (when written),
 * and the id read_attachment_tool takes. Never the file's text (the agent reads it when it needs it).
 */
function attachmentGist(a: BoardAttachment): string {
  const what = a.kind === "image" ? "image" : a.kind === "pdf" ? `PDF${a.pages ? `, ${a.pages} page${a.pages === 1 ? "" : "s"}` : ""}` : "text file";
  const described = a.kind === "image" ? source?.describe?.(a.id) : null;
  return `${what}, ${sizeText(a.size)}${described ? ` · ${piiCut(flat(described), BODY_GIST)}` : ""} (read_attachment_tool id ${a.id})`;
}

function resultGist(r: BoardResultData): string {
  const sql = r.origin?.sql ? ` · ${flat(r.origin.sql).slice(0, 120)}` : r.origin?.tool ? ` · from ${r.origin.tool}` : "";
  const cols = r.columns.slice(0, 6).join(", ") + (r.columns.length > 6 ? ", …" : "");
  return `${r.totalRows} rows × ${r.columns.length} columns (${cols})${sql}`;
}

/** One card as a line of the outline. */
export function cardLine(card: BoardCard, cards: readonly BoardCard[], links: readonly BoardLink[], gist = true): string {
  const linked = linkSummary(card, cards, links);
  // A note without a title is just its text: the gist says it, and a line without one names it by its first line.
  const name = card.title ? piiCut(flat(card.title), TITLE_CHARS) : gist ? "" : piiCut(flat(cardLabel(card, 400)), TITLE_CHARS);
  // A card piled with others (the user's stack): named with them, a few at most, so the line stays short; a stack the
  // user named says its name (at most 30 characters). The mates are in the stack's order, its cover first.
  const mates = card.stack ? cards.filter((c) => c.stack === card.stack && c.id !== card.id).sort(coverFirst).map((c) => c.number) : [];
  const stackName = mates.length && card.stackName?.trim() ? piiCut(flat(card.stackName), 30) : "";
  const stacked = mates.length ? ` · in ${stackName ? `stack "${stackName}"` : "a stack"} with ${mates.slice(0, 4).map(cardRef).join(", ")}${mates.length > 4 ? ` and ${mates.length - 4} more` : ""}` : "";
  const head = `${cardRef(card.number)} ${cardKindWord(card)}${name ? ` "${name}"` : ""}${linked ? ` · ${linked}` : ""}${stacked} · by ${who(card.createdBy)}`;
  if (!gist) return head;
  let tail = "";
  if (card.data.result) tail = resultGist(card.data.result);
  else if (card.data.link) tail = `${card.data.link.type}: ${flat(card.data.link.label ?? card.data.link.ref).slice(0, 120)}`;
  else if (card.data.attachment) tail = attachmentGist(card.data.attachment);
  else if (card.data.chart) {
    try {
      const spec = JSON.parse(card.data.chart) as { type?: string; title?: string };
      tail = `${spec.type ?? "chart"}${spec.title ? `: ${flat(spec.title)}` : ""}`;
    } catch {
      tail = "chart";
    }
  }
  if (card.body.trim()) tail = [tail, piiCut(flat(card.body), BODY_GIST)].filter(Boolean).join(" · ");
  return tail ? `${head}: ${tail}` : head;
}

/** The outline: a line per card in reading order (questions with their answers, the other notes, data, files and links). */
export function outline(board: BoardDetail, opts: { offset?: number; limit?: number; maxChars?: number; contains?: string } = {}): string {
  let order = outlineOrder(board.cards, board.links);
  // A note answering several questions is listed whole once and by name after that.
  const listed = new Set<number>();
  const words = (opts.contains ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length) order = order.filter(({ card }) => words.every((w) => `${card.title} ${card.body} ${card.data.result?.label ?? ""} ${card.data.link?.label ?? ""}`.toLowerCase().includes(w)));
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = opts.limit ?? READ_PAGE;
  const page = order.slice(offset, offset + limit);
  const head = `${OUTLINE_MARKER} "${flat(board.title)}": ${board.cards.length} card${board.cards.length === 1 ? "" : "s"}, ${board.links.length} link${board.links.length === 1 ? "" : "s"}${words.length ? `, ${order.length} matching` : ""}.`;
  const lines = [head];
  if (board.cards.length === 0) lines.push("(empty: nothing on the board yet)");
  let used = head.length;
  let shown = 0;
  for (const { card, depth } of page) {
    const pad = depth ? "  " : "";
    const line = `${pad}- ${listed.has(card.id) ? `${cardRef(card.number)} (above)` : cardLine(card, board.cards, board.links)}`;
    listed.add(card.id);
    if (opts.maxChars && used + line.length + 1 > opts.maxChars) break;
    lines.push(line);
    used += line.length + 1;
    shown++;
  }
  const next = offset + shown;
  if (next < order.length) lines.push(`(${order.length - next} more: board_read_tool(offset=${next}))`);
  return lines.join("\n");
}

/** A card read whole (board_read_tool with `cards`). */
export function cardDetail(card: BoardCard, board: BoardDetail): string {
  const out = [`${cardLine(card, board.cards, board.links, false)}`];
  if (card.body.trim()) out.push(card.body.trim());
  const r = card.data.result;
  if (r) {
    out.push(`Result "${flat(r.label)}": ${r.totalRows} rows × ${r.columns.length} columns, taken ${new Date(r.takenAt).toISOString().slice(0, 16).replace("T", " ")}${r.resultId ? ` (copied from ${r.resultId})` : ""}.`);
    if (r.origin?.sql) out.push(`SQL${r.origin.connection ? ` on ${r.origin.connection}${r.origin.database ? `/${r.origin.database}` : ""}` : ""}:\n${r.origin.sql}`);
    else if (r.origin?.tool) out.push(`From ${r.origin.tool}${r.origin.args ? ` ${JSON.stringify(r.origin.args).slice(0, 400)}` : ""}.`);
    const rows = r.rows.slice(0, 20);
    out.push(`| ${r.columns.join(" | ")} |`);
    for (const row of rows) out.push(`| ${r.columns.map((c) => flat(String(row[c] ?? "")).slice(0, 60)).join(" | ")} |`);
    if (r.rows.length > rows.length) out.push(`(${r.rows.length - rows.length} more rows on the card)`);
  }
  if (card.data.chart) out.push(`Chart spec: ${card.data.chart.slice(0, 1500)}`);
  if (card.data.link) out.push(`Link: ${card.data.link.type} ${card.data.link.ref}${card.data.link.label ? ` (${card.data.link.label})` : ""}`);
  const a = card.data.attachment;
  if (a) out.push(`File: ${a.name}, ${attachmentGist(a)}. Read it with read_attachment_tool(id="${a.id}").`);
  return out.join("\n");
}

// ── The turn ───────────────────────────────────────────────────────────────

/** Whether the history still holds an outline (a compaction or a rewind may have taken it). */
function historyHasOutline(history: readonly unknown[]): boolean {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i] as { role?: string; content?: unknown };
    if (m?.role !== "user") continue;
    const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
    if (text.includes(OUTLINE_MARKER)) return true;
  }
  return false;
}

export interface BoardTurn {
  boardId: string;
  /** For the turn's `<rye_context>`; "" when nothing changed. */
  note: string;
  groups: string[];
}

/**
 * For a board's chat: the context note and the board group. Null for every other chat, a low-context agent and an
 * authoring chat. `refs` are this turn's references; board cards among them become `pointed`.
 */
export function boardForTurn(input: {
  sessionId: string;
  lean: boolean;
  authoring: boolean;
  history: readonly unknown[];
  refs: ReadonlyArray<{ type: string; board?: string; card?: number }>;
}): BoardTurn | null {
  if (input.lean || input.authoring) return null;
  const where = boardOfSession(input.sessionId);
  if (!where || !source) return null;
  const service = source.service;
  let board: BoardDetail;
  try {
    board = service.get(where.boardId);
  } catch {
    return null;
  }
  const ids = new Set<number>();
  for (const r of input.refs) {
    if (r.type !== "board_card" || r.board !== where.boardId || !r.card) continue;
    const card = board.cards.find((c) => c.number === r.card);
    if (card) ids.add(card.id);
  }
  pointed.set(input.sessionId, ids);
  const seen = service.seen(where.boardId, where.chatId);
  let note = "";
  const full = () => outline(board, { maxChars: BOARD_OUTLINE_CHARS });
  if (seen === null || !historyHasOutline(input.history)) {
    note = `${full()}\nThis chat is docked in this board. Use board_edit_tool to add cards and links (Rye places them; give no positions); board_read_tool reads cards whole.`;
  } else if (board.revision > seen) {
    const changes = service.changesSince(where.boardId, seen, where.chatId);
    const text = changes.map((c) => `- ${piiCut(c, 240)}`).join("\n");
    note = changes.length === 0 ? "" : text.length > BOARD_OUTLINE_CHARS - 200 ? full() : `Board changes since your last turn (${OUTLINE_MARKER.toLowerCase()} above still holds otherwise):\n${text}`;
  }
  service.setSeen(where.boardId, where.chatId, board.revision);
  // Images and files on the board are read with the attachment tool, so it comes with the board's while there are any.
  const files = board.cards.some((c) => c.data.attachment);
  return { boardId: where.boardId, note, groups: files ? [BOARD_GROUP, ATTACHMENTS_GROUP] : [BOARD_GROUP] };
}

/** A card the user selected, for the references' note. */
export function referencedCard(boardId: string, number: number): ReferencedBoardCard | null {
  const service = source?.service;
  if (!service) return null;
  let board: BoardDetail;
  try {
    board = service.get(boardId);
  } catch {
    return null;
  }
  const card = board.cards.find((c) => c.number === number);
  if (!card) return null;
  let body = card.body;
  if (card.data.result) body = `${body}\n${cardDetail(card, board).split("\n").slice(1).join("\n")}`.trim();
  if (card.data.attachment) body = `${body}\n${card.kind === "image" ? "Image" : "File"}: ${attachmentGist(card.data.attachment)}`.trim();
  return { ref: cardRef(card.number), boardTitle: board.title, line: cardLine(card, board.cards, board.links, false), body };
}

// ── The tools ──────────────────────────────────────────────────────────────

const refList = (v: unknown): Array<string | number> => (Array.isArray(v) ? v : v === undefined || v === null || v === "" ? [] : [v]).filter((x): x is string | number => typeof x === "string" || typeof x === "number");

/**
 * The mark the tool's flags give (`question`, `answered`, `ruled_out`, `claim`), or undefined when none is given. The
 * old kinds' `status` is still read ("answered", "refuted"), and a `mark` written as such is taken as it is.
 */
function markOf(raw: Record<string, unknown>): string | undefined {
  if (typeof raw.mark === "string") return raw.mark;
  if (raw.ruled_out === true) return "ruled-out";
  if (raw.answered === true) return "answered";
  if (raw.answered === false || raw.question === true) return "question";
  if (raw.claim === true) return "claim";
  if (raw.claim === false || raw.question === false || raw.ruled_out === false) return "";
  if (typeof raw.status === "string") {
    const s = raw.status.toLowerCase();
    if (s === "answered") return "answered";
    if (s === "open") return "question";
    if (s === "refuted") return "ruled-out";
    if (s === "supported" || s === "unsupported") return "claim";
  }
  return undefined;
}

/**
 * The tool's flat operation (what a model writes) as the service's: one, or for an update that adds sources, the
 * update and a source link per card. The old kinds (question, finding) and links (evidence, answers, relates) are
 * still understood.
 */
export function toBoardOps(raw: Record<string, unknown>): BoardOp[] {
  const op = String(raw.op ?? "");
  if (raw.x !== undefined || raw.y !== undefined || raw.position !== undefined) throw new BoardError("Give no position: Rye places cards next to what they link to.");
  const mark = markOf(raw);
  const sources = [...refList(raw.sources), ...refList(raw.evidence)];
  if (op === "add") {
    const links: Array<{ to: string | number; kind: string }> = [];
    for (const to of sources) links.push({ to, kind: "source" });
    for (const to of refList(raw.answers)) links.push({ to, kind: "arrow" });
    for (const to of refList(raw.draws)) links.push({ to, kind: "from" });
    for (const to of refList(raw.relates)) links.push({ to, kind: "arrow" });
    const data: Record<string, unknown> = {};
    if (raw.chart !== undefined) data.chart = raw.chart;
    if (raw.link !== undefined) data.link = raw.link;
    const kind = raw.kind === "question" ? "note" : raw.kind === "finding" ? "note" : (raw.kind ?? "note");
    const legacyMark = mark ?? (raw.kind === "question" ? "question" : raw.kind === "finding" ? "claim" : undefined);
    return [{
      op: "add",
      kind: kind as BoardCardKind,
      title: typeof raw.title === "string" ? raw.title : "",
      ...(typeof raw.body === "string" ? { body: raw.body } : {}),
      ...(legacyMark !== undefined ? { mark: legacyMark } : {}),
      ...(typeof raw.as === "string" ? { as: raw.as } : {}),
      ...(typeof raw.result_id === "string" ? { resultId: raw.result_id } : {}),
      ...(Object.keys(data).length ? { data } : {}),
      ...(links.length ? { links } : {}),
    } as BoardOp];
  }
  if (op === "update") {
    const data: Record<string, unknown> = {};
    if (raw.chart !== undefined) data.chart = raw.chart;
    if (raw.link !== undefined) data.link = raw.link;
    const fields = {
      ...(typeof raw.title === "string" ? { title: raw.title } : {}),
      ...(typeof raw.body === "string" ? { body: raw.body } : {}),
      ...(mark !== undefined ? { mark } : {}),
      ...(Object.keys(data).length ? { data } : {}),
    };
    const card = raw.card as string;
    const out: BoardOp[] = [];
    if (Object.keys(fields).length || sources.length === 0) out.push({ op: "update", card, ...fields });
    for (const to of sources) out.push({ op: "link", from: card, to, kind: "source" });
    return out;
  }
  if (op === "remove") return [{ op: "remove", card: raw.card as string }];
  if (op === "link") {
    return [{ op: "link", from: raw.from as string, to: raw.to as string, kind: String(raw.kind ?? "arrow"), ...(typeof raw.label === "string" ? { label: raw.label } : {}) }];
  }
  if (op === "unlink") return [{ op: "unlink", from: raw.from as string, to: raw.to as string }];
  throw new BoardError(`Unknown op "${op}": use add, update, remove, link or unlink.`);
}

export interface BoardToolContext {
  sessionId?: string;
  agentId?: string;
}

/** Runs board_read_tool or board_edit_tool, only in a board's chat. */
export function runBoardTool(name: string, args: Record<string, unknown>, ctx: BoardToolContext): string {
  const where = boardOfSession(ctx.sessionId);
  if (!where || !source) return "Error: this chat isn't docked in a board. The board tools work only in a board's own chat.";
  const service = source.service;
  try {
    if (name === "board_read_tool") {
      if (args.guide === true) return readBoardGuide();
      const board = service.get(where.boardId);
      const wanted = refList(args.cards);
      if (wanted.length) {
        return wanted
          .slice(0, 10)
          .map((ref) => {
            const n = parseCardRef(ref);
            const card = n === null ? undefined : board.cards.find((c) => c.number === n);
            return card ? cardDetail(card, board) : `${String(ref)}: no such card on this board.`;
          })
          .join("\n\n");
      }
      return outline(board, { offset: typeof args.offset === "number" ? args.offset : 0, contains: typeof args.contains === "string" ? args.contains : undefined });
    }
    if (name === "board_edit_tool") {
      const raw = Array.isArray(args.ops) ? (args.ops as Array<Record<string, unknown>>) : null;
      if (!raw || raw.length === 0) return "Error: give ops: a list of operations. Nothing was changed.";
      const ops = raw.flatMap((o, i) => {
        try {
          return toBoardOps(o && typeof o === "object" ? o : {});
        } catch (err) {
          throw new BoardError(`Operation ${i + 1}: ${(err as Error).message}`);
        }
      });
      const res = service.apply(where.boardId, ops, {
        actor: ctx.agentId ?? "rye",
        chatId: where.chatId,
        sessionId: ctx.sessionId,
        agent: { pointed: pointedCards(ctx.sessionId) },
      });
      return `${res.lines.join("\n")}\nThe board now has revision ${res.revision}.`;
    }
    return `Error: unknown board tool ${name}.`;
  } catch (err) {
    if (err instanceof BoardError) return `Error: ${err.message} Nothing was changed.`;
    throw err;
  }
}

/** The how-to, read only from a board's chat (it is not in guide_tool's list, so other chats pay nothing). */
export function readBoardGuide(): string {
  return GUIDES.board.text;
}
