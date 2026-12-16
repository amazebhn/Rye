import React, { useLayoutEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  BarChart3,
  CircleHelp,
  Check,
  ExternalLink,
  File,
  FileText,
  Image as ImageIcon,
  Link2,
  Maximize2,
  MessageSquare,
  NotebookPen,
  Kanban,
  StickyNote,
  Table2,
  Type,
  type LucideIcon,
} from "lucide-react";
import {
  BOARD_NOTE_COLORS,
  TASK_STATUS_LABELS,
  cardLabel,
  cardRef,
  formatTaskRef,
  type BoardAttachment,
  type BoardCard,
  type BoardCardKind,
  type BoardLinkPreview,
  type BoardLinkTarget,
  type BoardNoteColor,
  type BoardResultData,
} from "@rye/shared";
import { useTasksWhen } from "../../utils/tasksApi";
import { attachmentUrl, formatBytes } from "../../utils/attachments";
import ChartBlock from "../chat/ChartBlock";
import FullscreenFrame from "../shared/FullscreenFrame";
import ResultDataGrid from "../results/ResultDataGrid";
import { notePagePath, openAppPath, taskPath } from "../../utils/routes";
import { TEXT_FIT, fitText, noteIsBig, noteOverflows, textLabelBox } from "./boardPaper";
import { cardFace, fileType, hostLine, refType, resultType } from "./boardFaces";

export const KIND_ICONS: Record<BoardCardKind, LucideIcon> = {
  note: StickyNote,
  result: Table2,
  chart: BarChart3,
  link: Link2,
  text: Type,
  image: ImageIcon,
  file: File,
};

/** A question's icon (a note marked as one), wherever its mark is shown. */
export const QUESTION_ICON = CircleHelp;

export const KIND_NAMES: Record<BoardCardKind, string> = {
  note: "Note",
  result: "Result",
  chart: "Chart",
  link: "Link",
  text: "Text",
  image: "Image",
  file: "File",
};

/** What a file card's file is, in words: "PDF · 3 pages · 1.2 MB", "Text · 4 KB" (its TYPE line). */
export function fileDetail(a: BoardAttachment): string {
  return fileType(a, formatBytes(a.size));
}

/** Opens an image or file card's file: an image in the app's viewer (`onView`), any other file in a new tab. */
export function openAttachment(card: BoardCard, onView?: (card: BoardCard) => void): void {
  const a = card.data.attachment;
  if (!a) return;
  if (card.kind === "image" && onView) onView(card);
  else window.open(attachmentUrl(a.id), "_blank", "noopener,noreferrer");
}

/** An image card's picture at full size, in the app's full-screen viewer. */
export function ImageViewer({ card, onClose }: { card: BoardCard; onClose: () => void }) {
  const a = card.data.attachment;
  if (!a) return null;
  return (
    <FullscreenFrame
      title={card.title || a.name}
      subtitle={[a.width && a.height ? `${a.width} × ${a.height}` : "", formatBytes(a.size)].filter(Boolean).join(" · ")}
      label={`Image: ${a.name}`}
      actions={
        <a className="table-frame-action" href={attachmentUrl(a.id)} target="_blank" rel="noreferrer" aria-label="Open the image in a new tab" title="Open in a new tab">
          <ExternalLink size={14} aria-hidden="true" />
        </a>
      }
      onClose={onClose}
    >
      <div className="board-image-full">
        <img src={attachmentUrl(a.id)} alt={a.name} />
      </div>
    </FullscreenFrame>
  );
}

/** The text a note's or label's size is fitted to: its title (if any) and its text. */
const fitSource = (card: Pick<BoardCard, "title" | "body">) => [card.title.trim(), card.body.trim()].filter(Boolean).join("\n");

/** Room a note keeps at its foot for its marks row (board.css's `.bcard-note.has-marks`). */
export const NOTE_MARKS_H = 30;

/**
 * How a note's text is written on its card (Wren's): `big` for a short plain note, else the cards' text size; `clipped`
 * when it runs past the card (`size`: the card's frame on the board; none in the Read view, which has room), so its
 * foot fades and a double-click opens it larger.
 */
export function noteFit(card: Pick<BoardCard, "title" | "body">, size?: { w: number; h: number }, marked = false): { big: boolean; clipped: boolean } {
  const text = fitSource(card);
  return { big: noteIsBig(text), clipped: !!size && noteOverflows(text, size.w, size.h, marked ? NOTE_MARKS_H : 0) };
}

/** A text label's size for its frame. */
export function textFit(card: Pick<BoardCard, "title" | "body">, size?: { w: number; h: number }): { size: number; clipped: boolean } | null {
  if (!size) return null;
  const box = textLabelBox(size.w, size.h);
  return fitText(fitSource(card), box.w, box.h, TEXT_FIT);
}

/** A text label's words: its text as written, without Markdown's heading marks. */
export const labelText = (card: Pick<BoardCard, "title" | "body">): string =>
  fitSource(card)
    .split("\n")
    .map((l) => l.replace(/^\s*#{1,6}\s+/, "").replace(/(\*\*|__|==|`)/g, ""))
    .join("\n");

/**
 * The paper's text box: clipped with a fade at its foot when the text runs past it, which the fit's estimate says
 * and the box's own measure confirms (the estimate can be off by a line).
 */
function FitBox({ className, clipped, fontSize, children }: { className: string; clipped: boolean; fontSize?: number; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setOver(el.scrollHeight > el.clientHeight + 1);
  });
  return (
    <div ref={ref} className={`${className}${clipped || over ? " is-clipped" : ""}`} style={fontSize ? { fontSize } : undefined}>
      {children}
    </div>
  );
}

const TARGET_ICONS: Record<BoardLinkTarget["type"], LucideIcon> = {
  chat: MessageSquare,
  note: NotebookPen,
  task: Kanban,
  url: ExternalLink,
  artifact: FileText,
};

/** Opens what a link card points at: a chat, note or task in the app, an address in a new tab. */
export function openLinkTarget(target: BoardLinkTarget): void {
  if (target.type === "chat") openAppPath(`/c/${target.ref}`);
  else if (target.type === "note") openAppPath(notePagePath(target.ref.replace(/\.md$/i, "")));
  else if (target.type === "task" && /^\d+$/.test(target.ref)) openAppPath(taskPath(Number(target.ref)));
  else if (target.type === "url" && /^https?:\/\//i.test(target.ref)) window.open(target.ref, "_blank", "noopener,noreferrer");
  else if (target.type === "artifact" && target.sessionId) window.open(`/artifact/${encodeURIComponent(target.ref)}/view?session_id=${encodeURIComponent(target.sessionId)}`, "_blank", "noopener,noreferrer");
}

const cellText = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
const isNumber = (v: unknown) => typeof v === "number" || (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim()));

const resultShape = (result: BoardResultData) =>
  `${result.totalRows.toLocaleString()} row${result.totalRows === 1 ? "" : "s"} · ${result.columns.length} column${result.columns.length === 1 ? "" : "s"}`;

/** A result card's whole table in the app's viewer: the card's Maximize, and "Open in viewer" in its context menu. */
export function ResultViewer({ result, title, onClose }: { result: BoardResultData; title: string; onClose: () => void }) {
  const shape = resultShape(result);
  return (
    <FullscreenFrame
      title={title}
      subtitle={`${shape}${result.rows.length < result.totalRows ? ` (first ${result.rows.length} kept)` : ""}`}
      label={`Result: ${title}`}
      onClose={onClose}
    >
      <ResultDataGrid columns={result.columns} rows={result.rows} />
    </FullscreenFrame>
  );
}

/** A result card's copy: its first rows and columns, ruled, inset in the card (the whole table is in the viewer). */
function ResultTable({ result }: { result: BoardResultData }) {
  const cols = result.columns.slice(0, 6);
  const rows = result.rows.slice(0, 8);
  return (
    // board-scrolls: the wheel scrolls this table, not the board (BoardCanvas).
    <div className="bcard-preview bcard-table board-scrolls">
      <table>
        <thead>
          <tr>{cols.map((c) => <th key={c}>{c}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {cols.map((c) => <td key={c} className={isNumber(row[c]) ? "is-num" : undefined}>{cellText(row[c])}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A card's title block (Wren's `.head`): its title, then one quiet line under it (a TYPE line, a link's host), and an
 * action at its right when the card has one (Open, Maximize). `sub` may be a button (it opens what the card points at).
 */
function Head({ title, sub, action, big = false }: { title: React.ReactNode; sub?: React.ReactNode; action?: React.ReactNode; big?: boolean }) {
  return (
    <header className={`bcard-head${big ? " is-big" : ""}`}>
      <div className="bcard-head-text">
        <h3 className="bcard-title">{title}</h3>
        {sub}
      </div>
      {action}
    </header>
  );
}

/**
 * What a note says about itself beside its text (notes with sources): its sources (the cards it cites), whether it
 * still needs one ("No source yet": a claim citing nothing, `needsSource`), and for a chart the result it is drawn
 * from. Worked out by the caller from the board's links.
 */
export interface CardFacts {
  sources: readonly BoardCard[];
  noSource: boolean;
  /** A chart's result ("from c4"). */
  chartFrom?: number;
  /** A question's answers (notes pointing into it). */
  answers?: number;
}

/**
 * A note's marks and sources as one quiet row at its foot: a Question or Answered tag, "2 sources" (a button that
 * lights them up on the board, `onSources`), "No source yet". Nothing for a plain note.
 */
export function NoteMarks({ card, facts, onSources }: { card: BoardCard; facts?: CardFacts; onSources?: (card: BoardCard) => void }) {
  const q = card.mark === "question" || card.mark === "answered";
  const n = facts?.sources.length ?? 0;
  if (!q && card.mark !== "ruled-out" && !n && !facts?.noSource) return null;
  const sourceText = `${n} source${n === 1 ? "" : "s"}`;
  return (
    <div className="bcard-marks">
      {q && (
        <span className={`bcard-mark-tag${card.mark === "answered" ? " is-answered" : ""}`}>
          {card.mark === "answered" ? <Check size={11} aria-hidden="true" /> : <CircleHelp size={11} aria-hidden="true" />}
          {card.mark === "answered" ? "Answered" : "Question"}
          {facts?.answers ? <span className="bcard-mark-count"> · {facts.answers} answer{facts.answers === 1 ? "" : "s"}</span> : null}
        </span>
      )}
      {card.mark === "ruled-out" && <span className="bcard-mark-tag is-ruled-out">Ruled out</span>}
      {n > 0 &&
        (onSources ? (
          <button
            type="button"
            className="bcard-mark-tag bcard-sources"
            onClick={(e) => {
              e.stopPropagation();
              onSources(card);
            }}
            title={`Show its sources: ${facts!.sources.map((s) => cardRef(s.number)).join(", ")}`}
          >
            {sourceText}
          </button>
        ) : (
          <span className="bcard-mark-tag bcard-sources" title={facts!.sources.map((s) => cardRef(s.number)).join(", ")}>{sourceText}</span>
        ))}
      {facts?.noSource && <span className="bcard-mark-tag is-no-source" title="A claim that cites no result, file or link yet">No source yet</span>}
    </div>
  );
}

/** Who made a card, for its foot: "Pinned from Revenue by month", "Rye", "You". */
export function cardOrigin(card: BoardCard, agentName: (id: string) => string | undefined): string {
  if (card.source.via === "pin") return card.source.chatTitle ? `Pinned from ${card.source.chatTitle}` : "Pinned";
  if (card.createdBy === "user") return "You";
  if (card.createdBy === "rye") return "Rye";
  return agentName(card.createdBy) ?? "An agent";
}

/** A note's colour class: "" (and anything unknown) is yellow. */
export const noteColor = (card: Pick<BoardCard, "color">): BoardNoteColor =>
  (BOARD_NOTE_COLORS as readonly string[]).includes(card.color) ? (card.color as BoardNoteColor) : "yellow";

/** The tones' names (Wren's: the stored values pink and blue are drawn as rose and teal). */
export const NOTE_COLOR_NAMES: Record<BoardNoteColor, string> = { yellow: "Yellow", pink: "Rose", blue: "Teal", green: "Green", plain: "Plain" };

/**
 * A note's text, drawn as Markdown (paragraphs, lists, bold, links, code). A task's box is Wren's round one; given
 * `onToggleTask`, a click ticks it (by its place among the note's tasks) without opening the note.
 */
export function NoteText({ text, onToggleTask, className = "" }: { text: string; onToggleTask?: (index: number) => void; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref} className={`bcard-note-text md-body${className ? ` ${className}` : ""}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        disallowedElements={["img"]}
        components={{
          a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
          input: ({ type, checked }) =>
            type === "checkbox" ? (
              <input
                type="checkbox"
                className="bcard-task-box"
                checked={!!checked}
                disabled={!onToggleTask}
                aria-label={checked ? "Done" : "To do"}
                onChange={(e) => {
                  const boxes = [...(ref.current?.querySelectorAll("input.bcard-task-box") ?? [])];
                  const i = boxes.indexOf(e.currentTarget);
                  if (i >= 0) onToggleTask?.(i);
                }}
              />
            ) : null,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

/** A favicon (stored on this machine), or a plain link mark when the page has none. */
function SiteIcon({ preview, size = 14 }: { preview?: BoardLinkPreview; size?: number }) {
  const icon = preview?.image && preview.imageKind === "icon" ? preview.image : null;
  return icon ? <img src={attachmentUrl(icon)} alt="" className="bcard-favicon" draggable={false} /> : <ExternalLink size={size - 2} aria-hidden="true" className="bcard-favicon is-mark" />;
}

/**
 * A web address (Wren's link card): its title and host (with the site's icon), over the page's picture inset in the
 * card, or a plate with the icon when the page has no picture. A short card (`compact`) is its title block alone,
 * with the page's description under it when there is room. Nothing is ever loaded from the site.
 */
function LinkFace({ card, target, compact, number }: { card: BoardCard; target: BoardLinkTarget; compact: boolean; number: string }) {
  const preview = target.preview;
  const picture = preview?.image && preview.imageKind === "image" ? preview.image : null;
  const title = preview?.title ?? target.label ?? card.title;
  const host = preview ? (preview.site && preview.site.toLowerCase() !== preview.host.toLowerCase() ? `${preview.site} · ${preview.host}` : preview.host) : hostLine(target.ref);
  return (
    <article className={`bcard-face bcard-link${compact ? " is-compact" : ""}`} aria-label={`Link ${number}: ${title}, ${host}`}>
      <Head
        title={title}
        sub={
          <button type="button" className="bcard-host" onClick={() => openLinkTarget(target)} title={target.ref}>
            <SiteIcon preview={preview} />
            <span>{host}</span>
          </button>
        }
      />
      {compact ? (
        preview?.description ? <p className="bcard-desc">{preview.description}</p> : null
      ) : (
        <div className="bcard-preview">
          {picture ? (
            <img src={attachmentUrl(picture)} alt="" loading="lazy" draggable={false} />
          ) : (
            <div className="bcard-plate"><SiteIcon preview={preview} size={28} /></div>
          )}
        </div>
      )}
    </article>
  );
}

/**
 * A task link's title block: the task's title over "Task · T-12 · Doing", from the tab's task list (the card's own
 * title until that arrives). The TYPE line opens the task.
 */
function TaskHead({ target, fallback }: { target: BoardLinkTarget; fallback: string }) {
  const tasks = useTasksWhen(true);
  const task = tasks.tasks.find((t) => String(t.id) === target.ref);
  return (
    <Head
      title={task?.title ?? fallback}
      sub={
        <button type="button" className="bcard-type bcard-type-link" onClick={() => openLinkTarget(target)} title={task ? `Open ${formatTaskRef(task)} ${task.title}` : `Open ${fallback}`}>
          <Kanban size={12} aria-hidden="true" />
          <span>Task{task ? ` · ${formatTaskRef(task)}` : ""}</span>
          {task && <span className={`bcard-task-status is-${task.status}`}>{TASK_STATUS_LABELS[task.status]}</span>}
        </button>
      }
    />
  );
}

/**
 * A card's face, the same on the canvas, in an opened stack and in the Read view: Wren's Explore cards (2026-12-14;
 * the user: "I like the whole card impl we have there"), the face chosen by `cardFace` (boardFaces.ts). A note is its
 * Markdown on a white or toned card, written large when short and plain, its marks and sources as small tags at its
 * foot (`NoteMarks`); a picture is the picture; a text label is bold words. Every other card is a title block (its
 * title, then a TYPE or host line ending in its number) over what it holds, inset in the card: a page's picture, a
 * result's rows, a chart, a file's first lines. Who made a card is its tooltip (`origin`).
 */
export default function BoardCardView({ card, origin, links, chart, size, compact = false, reading = false, onOpenFile, facts, onSources, onToggleTask }: {
  card: BoardCard;
  /** A task's box on a note clicked: tick it (by its place among the note's tasks). Without it the boxes are drawn only. */
  onToggleTask?: (card: BoardCard, index: number) => void;
  /** An image or file card's open button: an image full size, a file in a new tab (`openAttachment`). */
  onOpenFile?: (card: BoardCard) => void;
  /** Its sources, "No source yet", a chart's result (`CardFacts`). */
  facts?: CardFacts;
  /** "2 sources" clicked: light them up. */
  onSources?: (card: BoardCard) => void;
  origin: string;
  links?: string;
  /** The spec to draw (chartSpecFor: with the drawn result's rows); the card's own when not given. */
  chart?: string;
  /** The card's frame on the board (a note's and a label's text is fitted to it); none in the Read view. */
  size?: { w: number; h: number };
  compact?: boolean;
  /** In the Read view, which writes who made it and its links itself: no tooltip, no page preview. */
  reading?: boolean;
}) {
  // A result's whole table, in the app's viewer (its head's Maximize).
  const [viewing, setViewing] = useState(false);
  const label = cardLabel(card, 120);
  const byAgent = card.createdBy !== "user" && card.source.via !== "pin";
  const number = cardRef(card.number);
  if (card.kind === "note") {
    // A note with marks or sources keeps a row at its foot for them.
    const marked = !!(card.mark || facts?.sources.length || facts?.noSource);
    const fit = noteFit(card, size, marked);
    const what = card.mark === "question" || card.mark === "answered" ? "Question" : "Note";
    return (
      <article
        className={`bcard-face bcard-note tone-${noteColor(card)}${card.mark ? ` is-mark-${card.mark}` : ""}${marked ? " has-marks" : ""}`}
        aria-label={`${what} ${number}: ${label}${card.mark === "answered" ? ", answered" : card.mark === "ruled-out" ? ", ruled out" : ""}`}
        title={`${number} · ${origin}`}
      >
        {byAgent && <span className="bcard-note-agent" aria-hidden="true" />}
        <FitBox className={`bcard-note-body${fit.big ? " is-big" : ""}`} clipped={fit.clipped}>
          {card.title && <h3 className="bcard-note-title">{card.title}</h3>}
          {card.body.trim() ? (
            <NoteText text={card.body} onToggleTask={onToggleTask ? (i) => onToggleTask(card, i) : undefined} />
          ) : (
            !card.title && <p className="bcard-note-empty">Write something…</p>
          )}
        </FitBox>
        <NoteMarks card={card} facts={facts} onSources={onSources} />
      </article>
    );
  }
  if (card.kind === "text") {
    const fit = textFit(card, size);
    return (
      <article className={`bcard-face bcard--text${byAgent ? " is-by-agent" : ""}`} aria-label={`Text ${number}: ${label}`} title={`${number} · ${origin}`}>
        <FitBox className="bcard-text-label" clipped={!!fit?.clipped} fontSize={fit?.size}>
          {labelText(card)}
        </FitBox>
      </article>
    );
  }
  const chartSource = chart ?? card.data.chart;
  const target = card.data.link;
  const face = cardFace(size ? { ...card, h: size.h } : card, { compact: compact || (reading && target?.type === "url"), chart: !!chartSource });
  const tip = reading ? undefined : `${KIND_NAMES[card.kind]} ${number} · ${origin}${links ? ` · ${links}` : ""}`;
  const file = card.data.attachment;
  if (face === "photo" && file) {
    // The picture is the card (its shape was taken from the picture's); its name shows over its foot on hover.
    return (
      <article className="bcard-face bcard-photo" aria-label={`Image ${number}: ${label}`} title={reading ? undefined : `${number} · ${file.name} · ${origin}`}>
        <img src={attachmentUrl(file.id)} alt={file.name} loading="lazy" draggable={false} />
        <p className="bcard-photo-cap">{card.title || file.name}</p>
        {onOpenFile && (
          <button type="button" className="bcard-corner-btn" onClick={() => onOpenFile(card)} aria-label={`View ${file.name} full size`} title="View full size">
            <Maximize2 size={13} aria-hidden="true" />
          </button>
        )}
      </article>
    );
  }
  if ((face === "file-row" || face === "file-doc") && file) {
    // Wren's file card: a small page beside its name and TYPE; taller, its first lines inset under them.
    const FileIcon = file.kind === "pdf" || file.kind === "text" ? FileText : File;
    const open = onOpenFile && (
      <button type="button" className="bcard-head-btn" onClick={() => onOpenFile(card)} aria-label={`Open ${file.name}`} title="Open">
        <ExternalLink size={13} aria-hidden="true" />
      </button>
    );
    const head = <Head title={card.title || file.name} sub={<p className="bcard-type"><span>{fileDetail(file)}</span><span className="bcard-number">{number}</span></p>} action={open} big={face === "file-row"} />;
    return (
      <article className={`bcard-face bcard-file is-${face}`} aria-label={`File ${number}: ${label}`} title={reading ? undefined : `${number} · ${file.name} · ${origin}`}>
        {face === "file-row" ? (
          <>
            <div className={`bcard-thumb${file.preview ? " is-page" : ""}`} aria-hidden="true">
              {file.preview ? <span className="bcard-thumb-text">{file.preview}</span> : <FileIcon size={22} />}
            </div>
            {head}
          </>
        ) : (
          <>
            {head}
            <div className="bcard-preview is-doc"><pre>{file.preview}</pre></div>
          </>
        )}
      </article>
    );
  }
  if ((face === "link" || face === "link-compact") && target) {
    return <LinkFace card={card} target={target} compact={face === "link-compact"} number={number} />;
  }
  const result = card.data.result;
  const TargetIcon = target ? TARGET_ICONS[target.type] : KIND_ICONS[card.kind];
  // The TYPE line: what it is (and a result's shape, a chart's result), then its number.
  const typeLine = (what: string, extra?: React.ReactNode) => (
    <p className="bcard-type">
      <span>{what}</span>
      {extra}
      <span className="bcard-number">{number}</span>
    </p>
  );
  let head: React.ReactNode;
  if (target?.type === "task") head = <TaskHead target={target} fallback={target.label ?? card.title} />;
  else if (target)
    head = (
      <Head
        title={card.title || target.label || target.ref}
        sub={
          <button type="button" className="bcard-type bcard-type-link" onClick={() => openLinkTarget(target)} title={`Open ${target.label ?? target.ref}`}>
            <TargetIcon size={12} aria-hidden="true" />
            <span>{refType(target)}</span>
            <span className="bcard-number">{number}</span>
          </button>
        }
      />
    );
  else if (result)
    head = (
      <Head
        title={card.title || result.label}
        sub={<span title={result.origin?.sql ?? undefined}>{typeLine(resultType(result), result.origin?.sql ? <span>SQL</span> : null)}</span>}
        action={
          !compact && (
            <button type="button" className="bcard-head-btn" onClick={() => setViewing(true)} title="Open the whole table" aria-label={`Open ${card.title || result.label} in the table viewer`}>
              <Maximize2 size={13} aria-hidden="true" />
            </button>
          )
        }
      />
    );
  else if (chartSource)
    head = (
      <Head
        title={card.title}
        sub={typeLine("Chart", facts?.chartFrom ? <span title={`Drawn from the result ${cardRef(facts.chartFrom)}`}>from {cardRef(facts.chartFrom)}</span> : null)}
      />
    );
  else head = <Head title={card.title} sub={typeLine(KIND_NAMES[card.kind])} />;
  return (
    <article className={`bcard-face bcard-${face}`} aria-label={`${KIND_NAMES[card.kind]} ${number}: ${label}`} title={tip}>
      {head}
      {!compact && card.body.trim() && card.kind !== "link" && (
        <div className={`bcard-body md-body${result || chartSource ? " is-short" : ""}`}>
          <ReactMarkdown remarkPlugins={[remarkGfm]} disallowedElements={["img"]}>{card.body}</ReactMarkdown>
        </div>
      )}
      {!compact && result && <ResultTable result={result} />}
      {!compact && chartSource && (
        <div className="bcard-preview bcard-chart">
          <ChartBlock source={chartSource} />
        </div>
      )}
      {viewing && result && <ResultViewer result={result} title={card.title || result.label} onClose={() => setViewing(false)} />}
    </article>
  );
}
