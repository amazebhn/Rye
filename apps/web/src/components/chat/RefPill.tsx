import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Kanban, MessageSquare, NotebookPen, type LucideIcon } from "lucide-react";
import {
  findContextLinks,
  findTaskRefs,
  formatTaskRef,
  isClosed,
  plainNoteLine,
  TASK_STATUS_LABELS,
  type ContextLinkKind,
  type Task,
} from "@rye/shared";
import { AgentMentionText } from "../agents/AgentHoverCard";
import { useTasksWhen, openRunChat } from "../../utils/tasksApi";
import { notePagePath, openAppPath, taskPath } from "../../utils/routes";
import { fetchNote } from "../../utils/notesApi";
import { linkTargetOf } from "../../utils/contextLinks";
import { useKeepInView } from "../../utils/keepInView";

/*
 * Tasks, notes and other chats named inside a message, drawn as pills like an agent's @tag (the user asked for them
 * in the text, "Take another look at T-12", rather than as chips above it). The text keeps a form the model and the
 * server read: a task's number "T-12", and `[[note:path|label]]` / `[[chat:id|label]]` (`@rye/shared` links.ts).
 * The composer builds its pills as plain elements (MentionComposer, with `refIconSvg`); a sent message draws them
 * with `RefText`. Pointing at one (or focusing it) shows what it is in a card: a task's status, due day and notes, a
 * note's first lines, a chat's title. A click opens it.
 */

export type RefKind = "task" | ContextLinkKind;

/** Lucide's kanban, notebook-pen and message-square, for pills built as plain elements (the composer's). */
const ICON_PATHS: Record<RefKind, string[]> = {
  task: ["M5 3v14", "M12 3v8", "M19 3v18"],
  note: [
    "M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4",
    "M2 6h4", "M2 10h4", "M2 14h4", "M2 18h4",
    "M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z",
  ],
  chat: ["M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"],
};

export function refIconSvg(kind: RefKind): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ width: "12", height: "12", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) {
    svg.setAttribute(k, v);
  }
  for (const d of ICON_PATHS[kind]) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  return svg;
}

const ICONS: Record<RefKind, LucideIcon> = { task: Kanban, note: NotebookPen, chat: MessageSquare };

/** Opens what a pill names: the task's sheet, the note, the chat. */
export function openRef(kind: RefKind, target: string): void {
  if (kind === "task") openAppPath(taskPath(Number(target)));
  else if (kind === "note") openAppPath(notePagePath(target));
  else void openRunChat(target);
}

/** The note's first lines as they read, for its card: front matter and the title heading left out. */
function notePreview(content: string, title: string): string[] {
  const body = content.replace(/^---\n[\s\S]*?\n---\n?/, "");
  const lines = body
    .split("\n")
    .map((line) => plainNoteLine(line).trim())
    .filter(Boolean);
  // The card shows the title already; a first heading that is the title isn't said twice.
  if (lines[0] === title) lines.shift();
  return lines.slice(0, 5);
}

/** What a pill names, in a few lines. */
export function RefCardBody({ kind, target, label, task }: { kind: RefKind; target: string; label: string; task?: Task }) {
  const [note, setNote] = useState<{ title: string; lines: string[] } | "missing" | null>(null);
  useEffect(() => {
    if (kind !== "note") return;
    const ctrl = new AbortController();
    fetchNote(target, ctrl.signal)
      .then((file) => setNote({ title: file.title, lines: notePreview(file.content, file.title) }))
      .catch(() => !ctrl.signal.aborted && setNote("missing"));
    return () => ctrl.abort();
  }, [kind, target]);

  if (kind === "task") {
    if (!task) return <span className="ref-card-muted">This task no longer exists.</span>;
    const steps = task.notes.split("\n").map((l) => plainNoteLine(l).trim()).filter(Boolean).slice(0, 4);
    return (
      <>
        <span className="ref-card-head">
          <span className="ref-card-kind">{formatTaskRef(task)}</span>
          <span className={`ref-card-status${isClosed(task) ? " is-done" : ""}`}>{TASK_STATUS_LABELS[task.status]}</span>
          {task.dueAt && <span className="ref-card-muted">due {new Date(task.dueAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span>}
        </span>
        <span className="ref-card-title">{task.title}</span>
        {task.labels.length > 0 && <span className="ref-card-muted">{task.labels.map((l) => `#${l}`).join(" ")}</span>}
        {steps.length > 0 && <span className="ref-card-text">{steps.join("\n")}</span>}
      </>
    );
  }
  if (kind === "note") {
    return (
      <>
        <span className="ref-card-head"><span className="ref-card-kind">Note</span><span className="ref-card-muted ref-card-path">{target}</span></span>
        <span className="ref-card-title">{note && note !== "missing" ? note.title : label}</span>
        {note === "missing" ? (
          <span className="ref-card-muted">This note can't be found (moved or deleted).</span>
        ) : note ? (
          note.lines.length > 0 && <span className="ref-card-text">{note.lines.join("\n")}</span>
        ) : (
          <span className="ref-card-muted">Loading…</span>
        )}
      </>
    );
  }
  const listed = linkTargetOf("chat", target);
  return (
    <>
      <span className="ref-card-head"><span className="ref-card-kind">{listed?.detail ?? "Chat"}</span>
        {listed?.at ? <span className="ref-card-muted">{new Date(listed.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span> : null}
      </span>
      <span className="ref-card-title">{listed?.label ?? label}</span>
      <span className="ref-card-muted">The agent reads its last question and answer, and can read the rest.</span>
    </>
  );
}

/**
 * The card for a pill, under it (above when there's no room), in the hover cards' layer, kept on screen. `anchor` is
 * the pill. Pointer over the card keeps it open (`onHold`).
 */
export function RefHoverCard({
  anchor,
  kind,
  target,
  label,
  task,
  onHold,
  id,
}: {
  anchor: HTMLElement;
  kind: RefKind;
  target: string;
  label: string;
  task?: Task;
  onHold?: (holding: boolean) => void;
  id?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const r = anchor.getBoundingClientRect();
    const height = ref.current?.offsetHeight ?? 140;
    const below = r.bottom + 6 + height <= window.innerHeight - 8;
    setPos({ left: r.left, top: below ? r.bottom + 6 : Math.max(8, r.top - 6 - height) });
  }, [anchor]);
  useKeepInView(ref, pos !== null);
  return createPortal(
    <div
      ref={ref}
      id={id}
      role="tooltip"
      className="ref-card"
      style={pos ? { left: pos.left, top: pos.top } : { visibility: "hidden", left: 0, top: 0 }}
      onPointerEnter={() => onHold?.(true)}
      onPointerLeave={() => onHold?.(false)}
    >
      <RefCardBody kind={kind} target={target} label={label} task={task} />
    </div>,
    document.body,
  );
}

/** Shows `RefHoverCard` for a pill while it is hovered (with a short delay) or focused, and while the card is. */
export function useRefCard() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const holding = useRef(false);
  const show = (el: HTMLElement, delay = 250) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setAnchor(el), delay);
  };
  const hide = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      if (!holding.current) setAnchor(null);
    }, 150);
  };
  const hold = (h: boolean) => {
    holding.current = h;
    if (!h) hide();
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return { anchor, show, hide, hold, close: () => setAnchor(null) };
}

/** A task, note or chat named in a sent message: its icon and name; pointing at it shows its card, a click opens it. */
export function RefPill({ kind, target, label, task }: { kind: RefKind; target: string; label: React.ReactNode; task?: Task }) {
  const card = useRefCard();
  const Icon = ICONS[kind];
  const name = typeof label === "string" ? label : kind === "task" && task ? `${formatTaskRef(task)} ${task.title}` : target;
  return (
    <>
      <button
        type="button"
        className={`ref-pill ref-pill--${kind}${kind === "task" && task && isClosed(task) ? " is-done" : ""}`}
        onClick={() => openRef(kind, target)}
        onPointerEnter={(e) => e.pointerType === "mouse" && card.show(e.currentTarget)}
        onPointerLeave={card.hide}
        onFocus={(e) => e.currentTarget.matches(":focus-visible") && card.show(e.currentTarget, 0)}
        onBlur={card.close}
        onKeyDown={(e) => e.key === "Escape" && card.close()}
        aria-label={`${kind === "task" ? "Task" : kind === "note" ? "Note" : "Chat"} ${name}. Open it.`}
      >
        <Icon size={12} />
        <span className="ref-pill-label">{label}</span>
      </button>
      {card.anchor && <RefHoverCard anchor={card.anchor} kind={kind} target={target} label={name} task={task} onHold={card.hold} />}
    </>
  );
}

/** A task's pill text: its number, muted, then its title. */
export function TaskPillLabel({ task }: { task: Task }) {
  return (
    <>
      <span className="ref-pill-number">{formatTaskRef(task)}</span> {task.title}
    </>
  );
}

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName?: string; hProperties?: Record<string, string>; hChildren?: MarkdownNode[] };
}

/** The attributes a note or chat link in a reply is marked with (`remarkContextLinks`). */
export const LINK_KIND_ATTR = "data-link-kind";
export const LINK_TARGET_ATTR = "data-link-target";

/**
 * Marks `[[note:…|…]]` and `[[chat:…|…]]` in a reply's text (a model often repeats the user's words) so they are
 * drawn as pills, showing their label. Text nodes only, so never inside code or a link.
 */
export function remarkContextLinks() {
  return (tree: MarkdownNode) => {
    const visit = (parent: MarkdownNode) => {
      if (parent.type === "link" || parent.type === "linkReference") return;
      const children = parent.children;
      if (!children) return;
      const next: MarkdownNode[] = [];
      for (const node of children) {
        if (node.type !== "text" || !node.value?.includes("[[")) {
          visit(node);
          next.push(node);
          continue;
        }
        const text = node.value;
        let last = 0;
        for (const link of findContextLinks(text)) {
          if (link.start > last) next.push({ type: "text", value: text.slice(last, link.start) });
          next.push({
            type: "contextLink",
            value: link.label,
            data: { hName: "span", hProperties: { [LINK_KIND_ATTR]: link.kind, [LINK_TARGET_ATTR]: link.target }, hChildren: [{ type: "text", value: link.label }] },
          });
          last = link.end;
        }
        if (last === 0) next.push(node);
        else if (last < text.length) next.push({ type: "text", value: text.slice(last) });
      }
      parent.children = next;
    };
    visit(tree);
  };
}

/**
 * "T-12" in a reply: the reply's small number pill (`.task-ref-pill`), opening the task, with the task's card on
 * hover or keyboard focus. Plain text when no task has that number.
 */
export function ReplyTaskRef({ number, children }: { number: number; children: React.ReactNode }) {
  const { tasks } = useTasksWhen(true);
  const card = useRefCard();
  const task = tasks.find((t) => t.number === number);
  if (!task) return <>{children}</>;
  const name = `${formatTaskRef(task)} ${task.title}`;
  return (
    <>
      <button
        type="button"
        className={`task-ref-pill${isClosed(task) ? " is-done" : ""}`}
        onClick={() => openRef("task", String(task.id))}
        onPointerEnter={(e) => e.pointerType === "mouse" && card.show(e.currentTarget)}
        onPointerLeave={card.hide}
        onFocus={(e) => e.currentTarget.matches(":focus-visible") && card.show(e.currentTarget, 0)}
        onBlur={card.close}
        onKeyDown={(e) => e.key === "Escape" && card.close()}
        aria-label={`Task ${name}, ${TASK_STATUS_LABELS[task.status]}. Open it.`}
      >
        {formatTaskRef(task)}
      </button>
      {card.anchor && <RefHoverCard anchor={card.anchor} kind="task" target={String(task.id)} label={name} task={task} onHold={card.hold} />}
    </>
  );
}

/**
 * A sent message's text with its tasks ("T-12", when a task has that number), notes and chats as pills, and agents'
 * @tags as theirs. The task list is asked for only when the text has a "T-" in it.
 */
export function RefText({ text }: { text: string }) {
  const wantsTasks = /\bT-\d/.test(text);
  const { tasks } = useTasksWhen(wantsTasks);
  type Hit = { start: number; end: number; node: React.ReactNode };
  const hits: Hit[] = [];
  if (wantsTasks) {
    for (const ref of findTaskRefs(text)) {
      const task = tasks.find((t) => t.number === ref.number);
      if (task) hits.push({ start: ref.start, end: ref.end, node: <RefPill kind="task" target={String(task.id)} label={<TaskPillLabel task={task} />} task={task} /> });
    }
  }
  for (const link of findContextLinks(text)) hits.push({ start: link.start, end: link.end, node: <RefPill kind={link.kind} target={link.target} label={link.label} /> });
  if (hits.length === 0) return <AgentMentionText text={text} />;
  hits.sort((a, b) => a.start - b.start);
  const out: React.ReactNode[] = [];
  let last = 0;
  hits.forEach((hit, i) => {
    if (hit.start < last) return;
    if (hit.start > last) out.push(<AgentMentionText key={`t${i}`} text={text.slice(last, hit.start)} />);
    out.push(<React.Fragment key={`r${i}`}>{hit.node}</React.Fragment>);
    last = hit.end;
  });
  if (last < text.length) out.push(<AgentMentionText key="end" text={text.slice(last)} />);
  return <>{out}</>;
}
