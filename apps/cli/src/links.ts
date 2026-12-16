import { spawn } from "node:child_process";
import { splitCommand } from "./notes.js";

/**
 * What a terminal can't draw becomes a link to that message in the web app (docs/design/cli.md §3.4): `chart`,
 * `mermaid` and `ui` blocks, tables wider than the terminal, images, files the agent wrote and stored query results.
 * The reply's text is filtered as it streams: a line that may open one of those blocks or be a table row is held
 * until it is whole, a linked block is held until its fence closes and replaced by one line, and a table is held
 * until it ends and printed whole, or cut to the columns that fit.
 */

export type LinkKind = "chart" | "diagram" | "summary" | "table" | "image" | "file" | "result";

export interface LinkItem {
  kind: LinkKind;
  /** What it is, in a few words ("Revenue by month", "flowchart TD", "report.html"). */
  label: string;
}

/** A piece of the reply as the terminal shows it: text, or a link line in place of something it can't draw. */
export type ReplyPiece = { text: string } | { link: LinkItem };

/** The web app's address for one message of a chat (`/c/<id>?m=<index>`, App.tsx `messageFromLocation`). */
export function messageUrl(webUrl: string, chatId: string, index?: number): string {
  const base = `${webUrl.replace(/\/+$/, "")}/c/${encodeURIComponent(chatId)}`;
  return index === undefined ? base : `${base}?m=${index}`;
}

/** The line a link is printed as: what it is, and where to see it (or that there is no chat to link to). */
export function linkLine(item: LinkItem, url: string | null): string {
  const what = `${item.kind}${item.label ? `: ${item.label}` : ""}`;
  return url ? `[${what} · open in Rye: ${url}]` : `[${what} · not drawn in the terminal]`;
}

const LINKED_FENCE = /^\s{0,3}(`{3,}|~{3,})\s*(chart|mermaid|ui)\s*$/i;
const ANY_FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const ROW = /^\s{0,3}\|/;
const IMAGE = /!\[([^\]\n]*)\]\(([^)\s]+)[^)]*\)/g;
/** A held line that may still become a fence opener ("`", "``", "```", "```py…"). */
const MAY_BE_FENCE = /^\s{0,3}(`{1,2}|~{1,2}|`{3,}[^`]*|~{3,}.*)$/;

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function closes(line: string, marker: string): boolean {
  return new RegExp(`^\\s{0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`).test(line);
}

/** What a linked block holds, in a few words. */
function blockItem(lang: string, body: string): LinkItem {
  const kind = lang.toLowerCase();
  if (kind === "mermaid") {
    const first = body.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("%%")) ?? "";
    return { kind: "diagram", label: oneLine(first, 40) };
  }
  let spec: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) spec = parsed as Record<string, unknown>;
  } catch {
    // Unfinished or not JSON: the web app shows why.
  }
  if (kind === "chart") return { kind: "chart", label: typeof spec?.title === "string" ? oneLine(spec.title, 60) : "" };
  const tiles = Array.isArray(spec?.tiles) ? spec.tiles.length : 0;
  return { kind: "summary", label: tiles ? `${tiles} tile${tiles === 1 ? "" : "s"}` : "" };
}

/** A table row's cells (GFM: `|` separates them, `\|` is a pipe). */
function cells(row: string): string[] {
  const inner = row.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return inner.split(/(?<!\\)\|/).map((c) => c.trim());
}

const DELIMITER = /^:?-+:?$/;

/** A table's rows as printed: whole when they fit, else the first columns that fit and a link line. */
export function fitTable(rows: string[], columns: number): ReplyPiece[] {
  const widest = Math.max(...rows.map((r) => r.length));
  if (widest <= columns) return [{ text: rows.map((r) => `${r}\n`).join("") }];
  const split = rows.map(cells);
  const total = Math.max(...split.map((r) => r.length));
  // Each column as wide as its widest cell; columns are kept while "| a | b |" fits.
  const widths = Array.from({ length: total }, (_, i) => Math.max(3, ...split.map((r) => (DELIMITER.test(r[i] ?? "") ? 3 : (r[i] ?? "").length))));
  let shown = 0;
  let used = 1;
  while (shown < total && used + widths[shown] + 3 <= columns) used += widths[shown++] + 3;
  // At least one column, cut to the width.
  if (shown === 0) {
    shown = 1;
    widths[0] = Math.max(3, columns - 4);
  }
  const out = split.map((r) => {
    const parts = Array.from({ length: shown }, (_, i) => {
      const cell = r[i] ?? "";
      return DELIMITER.test(cell) ? "-".repeat(widths[i]) : cell.slice(0, widths[i]).padEnd(widths[i]);
    });
    return `| ${parts.join(" | ")} |`;
  });
  const more = total - shown;
  return [{ text: out.map((r) => `${r}\n`).join("") }, { link: { kind: "table", label: `${more} more column${more === 1 ? "" : "s"}` } }];
}

/**
 * The reply's text as the terminal shows it, fed as it streams (`push`) and ended once (`end`). Text that can't be
 * part of a linked block or a table goes out at once; only a line starting with "`", "~" or "|" waits, and only
 * until it is whole or can no longer be a fence or a row.
 */
export class ReplyFilter {
  private line = "";
  /** The current line: not decided yet (only spaces so far), going out as it comes, or held until its end. */
  private mode: "undecided" | "pass" | "hold" = "undecided";
  private linked: { marker: string; lang: string; body: string[] } | null = null;
  /** A code block that isn't linked: passed through, and its lines are never read as table rows. */
  private plain: string | null = null;
  private table: string[] = [];
  private out: ReplyPiece[] = [];
  private passed = "";

  constructor(private readonly columns: number) {}

  private text(s: string): void {
    this.passed += s;
  }

  private piece(pieces: ReplyPiece[]): void {
    this.flush();
    this.out.push(...pieces);
  }

  private flush(): void {
    if (this.passed) this.out.push({ text: this.passed });
    this.passed = "";
  }

  private take(): ReplyPiece[] {
    this.flush();
    const out = this.out;
    this.out = [];
    return out;
  }

  private endTable(): void {
    if (!this.table.length) return;
    const rows = this.table;
    this.table = [];
    this.piece(fitTable(rows, this.columns));
  }

  private images(line: string): void {
    for (const m of line.matchAll(IMAGE)) this.piece([{ link: { kind: "image", label: oneLine(m[1] || m[2].split("/").pop() || "", 40) } }]);
  }

  push(chunk: string): ReplyPiece[] {
    for (const c of chunk) {
      this.line += c;
      if (c === "\n") {
        this.endLine(this.line.slice(0, -1));
        this.line = "";
        this.mode = "undecided";
        continue;
      }
      if (this.mode === "pass") {
        this.text(c);
        continue;
      }
      if (this.mode === "hold") continue;
      // Undecided: leading spaces (up to three) wait for the first other character.
      if (c === " " && this.line.length <= 3) continue;
      const holds = this.linked ? true : this.plain ? c === this.plain[0] : c === "`" || c === "~" || c === "|";
      if (holds) {
        this.mode = "hold";
        continue;
      }
      this.mode = "pass";
      this.endTable();
      this.text(this.line);
    }
    // A held line that can no longer open a fence or be a row ("`code` at the start of a line") goes out now.
    if (this.mode === "hold" && !this.linked && !this.plain && !ROW.test(this.line) && !MAY_BE_FENCE.test(this.line)) {
      this.mode = "pass";
      this.endTable();
      this.text(this.line);
    }
    return this.take();
  }

  private endLine(line: string): void {
    if (this.linked) {
      if (closes(line, this.linked.marker)) {
        this.piece([{ link: blockItem(this.linked.lang, this.linked.body.join("\n")) }]);
        this.linked = null;
      } else this.linked.body.push(line);
      return;
    }
    if (this.mode === "pass") {
      this.text("\n");
      if (!this.plain) this.images(line);
      return;
    }
    if (this.plain) {
      this.text(`${line}\n`);
      if (closes(line, this.plain)) this.plain = null;
      return;
    }
    const opener = LINKED_FENCE.exec(line);
    if (opener) {
      this.endTable();
      this.linked = { marker: opener[1], lang: opener[2], body: [] };
      return;
    }
    if (ROW.test(line)) {
      this.flush();
      this.table.push(line);
      return;
    }
    this.endTable();
    const fence = ANY_FENCE.exec(line);
    if (fence) this.plain = fence[1];
    this.text(`${line}\n`);
    if (!fence) this.images(line);
  }

  /** The reply ended: whatever is held goes out (an unclosed linked block still becomes its link). */
  end(): ReplyPiece[] {
    const last = this.line;
    if (this.linked) {
      if (last) this.linked.body.push(last);
      this.piece([{ link: blockItem(this.linked.lang, this.linked.body.join("\n")) }]);
    } else if (this.mode === "hold" && !this.plain && ROW.test(last)) {
      this.table.push(last);
      this.endTable();
    } else {
      this.endTable();
      if (this.mode !== "pass" && last) this.text(last);
      if (!this.plain) this.images(last);
    }
    this.line = "";
    this.mode = "undecided";
    this.linked = null;
    this.plain = null;
    return this.take();
  }
}

/** Files and stored results a tool's output names (`[rye:artifact:…]`, `[rye:result:…]`). */
export function toolLinks(content: string | undefined): LinkItem[] {
  if (!content) return [];
  const items: LinkItem[] = [];
  if (/\[rye:artifact:[^\]]+\]/.test(content)) {
    const saved = /^Saved (\S+?),?\s/m.exec(content)?.[1];
    items.push({ kind: "file", label: saved ?? "a file" });
  }
  for (const m of content.matchAll(/\[rye:result:([^\]\s]+)\]/g)) items.push({ kind: "result", label: m[1] });
  return items;
}

/**
 * `/open`'s address: a message by its number (`/open 12`), else the last thing linked, else the chat. An error says
 * why there is none (no chat yet, the web app's address unknown).
 */
export function openAddress(
  state: { webUrl?: string; chatId?: string; lastLink?: string },
  arg: string,
): { url: string } | { error: string } {
  if (!state.webUrl) return { error: "The web app's address isn't known: set web_url in config.toml, or RYE_WEB_URL." };
  if (!state.chatId) return { error: "This chat isn't in the chat list yet: it is once you send a message." };
  const a = arg.trim().replace(/^#/, "");
  if (!a) return { url: state.lastLink ?? messageUrl(state.webUrl, state.chatId) };
  if (/^\d{1,6}$/.test(a)) return { url: messageUrl(state.webUrl, state.chatId, Number(a)) };
  return { error: "Say /open, or /open <message number>." };
}

/** Opens an address in the browser; injectable, so tests never start one. */
export type Opener = (url: string) => Promise<void>;

/** The command that opens an address: `$BROWSER` when set (as `gh` and xdg-open read it), else the system's. */
export function openerCommand(url: string, env: Record<string, string | undefined> = process.env, platform = process.platform): string[] {
  const browser = splitCommand(env.BROWSER?.trim() ?? "");
  if (browser.length) return [...browser, url];
  if (platform === "darwin") return ["open", url];
  if (platform === "win32") return ["cmd", "/c", "start", "", url];
  return ["xdg-open", url];
}

/** Starts the opener detached; rejects when it can't start. */
export const systemOpener: Opener = (url) =>
  new Promise((resolve, reject) => {
    const [cmd, ...args] = openerCommand(url);
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
