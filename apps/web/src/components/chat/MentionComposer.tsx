import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign, AudioLines, BookOpen, Kanban, MessageSquare, NotebookPen, Paperclip, Search, SquarePen, Target, Wrench, Zap, type LucideIcon,
} from "lucide-react";
import {
  findContextLinks, findTaskRefs, formatContextLink, formatTaskRef, isClosed, suggestTasks, TASK_STATUS_LABELS, typedTaskRef,
  type ContextLinkKind, type Task,
} from "@rye/shared";
import type { AgentRecord } from "../../utils/types";
import { refKey, type ContextRef, type TaskContextRef } from "../../utils/attachments";
import { useTasksWhen } from "../../utils/tasksApi";
import { suggestLinkTargets, suggestLinkTargetsOf, useLinkTargets, type LinkTarget } from "../../utils/contextLinks";
import { RefHoverCard, refIconSvg, useRefCard, type RefKind } from "./RefPill";
import { filterRefOptions, readRecentRefs, recordRecentRef, useRefOptions, type RefOption } from "../../utils/refOptions";
import { matchSlashCommands, typedSlash, type SlashAction, type SlashCommand, type TypedSlash } from "../../utils/slashCommands";
import { useAgents } from "../../contexts/AgentContext";
import AgentAvatar, { resolveGradientCss } from "../agents/AgentAvatar";

const MENTION_TOKEN_RE = /(^|[\s(])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,47})\b/g;
const ACTIVE_QUERY_RE = /(?:^|[\s(])@([a-zA-Z0-9_-]*)$/;
const COMPLETED_MENTION_RE = /(?:^|[\s(])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,47})([\s])$/;

function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "A";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

function createMentionPillNode(agent: AgentRecord): HTMLSpanElement {
  const pill = document.createElement("span");
  pill.className = "agent-mention-pill agent-mention-pill--inline";
  pill.contentEditable = "false";
  pill.dataset.mentionSlug = agent.slug;
  pill.title = `${agent.name} (@${agent.slug})`;

  const avatarWrap = document.createElement("span");
  avatarWrap.className = "agent-mention-pill-avatar";
  if (agent.avatar.kind === "image" && agent.avatar.value) {
    const img = document.createElement("img");
    img.src = agent.avatar.value;
    img.alt = "";
    avatarWrap.appendChild(img);
  } else {
    avatarWrap.style.background = resolveGradientCss(agent.avatar.value);
    avatarWrap.textContent = initialsFor(agent.name);
  }
  pill.appendChild(avatarWrap);

  const label = document.createElement("span");
  label.className = "agent-mention-pill-label";
  label.textContent = agent.name;
  pill.appendChild(label);

  return pill;
}

/**
 * A task, note or chat in the message (RefPill.tsx): a pill like an agent's, which writes itself back as `token`
 * ("T-12", "[[note:path|label]]", "[[chat:id|label]]"), the text the model and the server read.
 */
interface RefPillSpec {
  kind: RefKind;
  token: string;
  target: string;
  label: string;
  /** A task's number, shown muted before its title. */
  number?: string;
}

const taskPillSpec = (task: Task): RefPillSpec => ({ kind: "task", token: formatTaskRef(task), target: String(task.id), label: task.title, number: formatTaskRef(task) });

function linkPillSpec(link: { kind: ContextLinkKind; target: string; label: string }): RefPillSpec | null {
  const token = formatContextLink(link.kind, link.target, link.label);
  return token ? { kind: link.kind, token, target: link.target, label: link.label } : null;
}

function createRefPillNode(spec: RefPillSpec): HTMLSpanElement {
  const pill = document.createElement("span");
  pill.className = `ref-pill ref-pill--${spec.kind} ref-pill--inline`;
  pill.contentEditable = "false";
  pill.dataset.ref = spec.token;
  pill.dataset.refKind = spec.kind;
  pill.dataset.refTarget = spec.target;
  pill.dataset.refLabel = spec.label;
  pill.appendChild(refIconSvg(spec.kind));
  const label = document.createElement("span");
  label.className = "ref-pill-label";
  if (spec.number) {
    const number = document.createElement("span");
    number.className = "ref-pill-number";
    number.textContent = spec.number;
    label.append(number, ` ${spec.label}`);
  } else label.textContent = spec.label;
  pill.appendChild(label);
  return pill;
}

/**
 * The command at the start of the message ("/goal", "/sop") is coloured, so the field shows a command is on and what
 * follows is for it. Drawn with the CSS Custom Highlight API (`::highlight(rye-slash-command)` in chat.css), which
 * styles a range of the text without changing the field's DOM: the text stays plain text, so typing, the caret and
 * the "/" menu work exactly as before. One `Highlight` for the page; each composer adds and removes its own range.
 * Browsers without the API just don't colour it.
 */
const COMMAND_HIGHLIGHT = "rye-slash-command";
let commandHighlight: Highlight | null = null;
function commandRanges(): Highlight | null {
  if (typeof Highlight === "undefined" || typeof CSS === "undefined" || !("highlights" in CSS)) return null;
  if (!commandHighlight) {
    commandHighlight = new Highlight();
    CSS.highlights.set(COMMAND_HIGHLIGHT, commandHighlight);
  }
  return commandHighlight;
}

/** The range of "/name" at the very start of the field, when `name` is one of `names` and a space or nothing follows. */
function leadingCommandRange(root: HTMLElement, names: ReadonlySet<string>): Range | null {
  if (names.size === 0) return null;
  const first = document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode() as Text | null;
  if (!first) return null;
  // Only when that text is where the message starts (no pill or line before it).
  const lead = document.createRange();
  lead.setStart(root, 0);
  lead.setEnd(first, 0);
  if (lead.toString() !== "" || lead.cloneContents().querySelector("[data-mention-slug], [data-ref], br")) return null;
  const name = /^\/([a-z]+)(?=[\s ]|$)/.exec(first.textContent ?? "")?.[1];
  if (!name || !names.has(name)) return null;
  const range = document.createRange();
  range.setStart(first, 0);
  range.setEnd(first, name.length + 1);
  return range;
}

/** Serialize contentEditable DOM back to plain text with @slug tokens. */
function serializeEditor(root: HTMLElement): string {
  let out = "";
  const walk = (node: Node, isRootChild: boolean, isLastChild: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += (node.textContent ?? "").replace(/\u00A0/g, " ").replace(/\u200B/g, "");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const slug = el.dataset.mentionSlug;
    if (slug) {
      out += `@${slug}`;
      return;
    }
    if (el.dataset.ref) {
      out += el.dataset.ref;
      return;
    }
    if (el.tagName === "BR") {
      // Ignore a solitary trailing <br> browsers insert as a line-end sentinel.
      if (isRootChild && isLastChild && (out === "" || out.endsWith("\n"))) return;
      out += "\n";
      return;
    }
    const isBlock = el.tagName === "DIV" || el.tagName === "P";
    if (isBlock && out.length > 0 && !out.endsWith("\n")) out += "\n";
    const kids = Array.from(el.childNodes);
    kids.forEach((child, idx) => walk(child, false, idx === kids.length - 1));
  };

  const kids = Array.from(root.childNodes);
  kids.forEach((child, idx) => walk(child, true, idx === kids.length - 1));
  return out;
}

/**
 * Append plain text to a fragment, upgrading into inline pills: valid @slug mentions, a known task's number ("T-12",
 * when `taskByNumber` has it) and note and chat links.
 */
function buildNodesFromText(
  text: string,
  agentBySlug: ReadonlyMap<string, AgentRecord>,
  taskByNumber?: ReadonlyMap<number, Task>,
): DocumentFragment {
  const frag = document.createDocumentFragment();
  const lines = text.split("\n");
  lines.forEach((line, lineIdx) => {
    if (lineIdx > 0) frag.appendChild(document.createElement("br"));
    if (!line) return;

    const hits: Array<{ start: number; end: number; node: () => HTMLElement }> = [];
    for (const m of line.matchAll(MENTION_TOKEN_RE)) {
      const agent = agentBySlug.get(m[2].toLowerCase());
      if (!agent) continue;
      const start = (m.index ?? 0) + m[1].length;
      hits.push({ start, end: (m.index ?? 0) + m[0].length, node: () => createMentionPillNode(agent) });
    }
    if (taskByNumber && taskByNumber.size > 0) {
      for (const ref of findTaskRefs(line)) {
        const task = taskByNumber.get(ref.number);
        if (task) hits.push({ start: ref.start, end: ref.end, node: () => createRefPillNode(taskPillSpec(task)) });
      }
    }
    for (const link of findContextLinks(line)) {
      const spec = linkPillSpec(link);
      if (spec) hits.push({ start: link.start, end: link.end, node: () => createRefPillNode(spec) });
    }
    hits.sort((a, b) => a.start - b.start);
    let last = 0;
    for (const hit of hits) {
      if (hit.start < last) continue;
      if (hit.start > last) frag.appendChild(document.createTextNode(line.slice(last, hit.start)));
      frag.appendChild(hit.node());
      last = hit.end;
    }
    if (last < line.length) {
      frag.appendChild(document.createTextNode(line.slice(last)));
    }
  });
  return frag;
}

/** An inline pill: an agent's tag, or a task, note or chat. */
function isMentionPill(node: Node | null): node is HTMLElement {
  return Boolean(
    node &&
      node.nodeType === Node.ELEMENT_NODE &&
      ((node as HTMLElement).dataset.mentionSlug || (node as HTMLElement).dataset.ref),
  );
}

interface ActiveQuery {
  /** What is being typed at the caret: an agent's tag ("@mar"), a task ("#", "#invoice", "T-1") or a command ("/go"). */
  kind: "agent" | "task" | "slash" | "link";
  textNode: Text;
  atOffset: number;
  endOffset: number;
  /** The tag's letters so far, or what narrows the tasks so far (a number, or words of a title), or after "/". */
  query: string;
  /** For a command: which stage of it (choosing one, choosing from its list, typing what goes after it). */
  slash?: TypedSlash;
}

/** Each command's icon in the "/" menu (the + menu's, the sidebar's and Quick chat's, where they have one). */
const SLASH_ICONS: Record<string, LucideIcon> = {
  goal: Target, sop: BookOpen, task: Kanban, chat: MessageSquare, note: NotebookPen, tool: Wrench, agent: AtSign, file: Paperclip,
  voice: AudioLines, quick: Zap, new: SquarePen,
};

/** A list command's words. */
const LIST_WORDS = {
  sop: { loading: "Loading SOPs…", none: "No SOPs yet. Create one from the SOPs page.", noMatch: "No SOP matches" },
  tool: { loading: "Loading tools…", none: "No tools available.", noMatch: "No tool matches" },
  task: { loading: "Loading tasks…", none: "No open tasks. Add one on the Tasks page.", noMatch: "No task matches" },
  chat: { loading: "Loading chats…", none: "No other chats yet.", noMatch: "No chat matches" },
  note: { loading: "Loading notes…", none: "No notes yet. Write one on the Notes page.", noMatch: "No note matches" },
  agent: { loading: "Loading agents…", none: "No agents yet. Create one from the Agents page.", noMatch: "No agent matches" },
};

/** The message's text from its start to the caret, as it will be sent (line breaks included). */
function textBeforeCaret(root: HTMLElement, range: Range): string {
  const upTo = document.createRange();
  upTo.selectNodeContents(root);
  upTo.setEnd(range.startContainer, range.startOffset);
  const box = document.createElement("div");
  box.appendChild(upTo.cloneContents());
  return serializeEditor(box);
}

/** The tag, (with `tasks`) the task or (with `commands`) the "/" command being typed at the caret. */
function getActiveQueryAtCaret(root: HTMLElement, tasks: boolean, commands: SlashCommand[] | null): ActiveQuery | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer)) return null;
  if (range.startContainer.nodeType !== Node.TEXT_NODE) return null;

  const textNode = range.startContainer as Text;
  const before = (textNode.textContent ?? "").slice(0, range.startOffset).replace(/\u00A0/g, " ");
  // A command: only at the very start of the message (cheap to rule out: the field's text starts with "/").
  if (commands && (root.textContent ?? "").startsWith("/")) {
    const typed = typedSlash(textBeforeCaret(root, range).replace(/\u00A0/g, " "), commands);
    if (typed && typed.length <= before.length) {
      return { kind: "slash", textNode, atOffset: range.startOffset - typed.length, endOffset: range.startOffset, query: typed.query, slash: typed };
    }
  }
  const m = before.match(ACTIVE_QUERY_RE);
  if (m) {
    const atOffset = range.startOffset - m[1].length - 1;
    return { kind: "agent", textNode, atOffset, endOffset: range.startOffset, query: m[1] };
  }
  // A note or chat: "[[" and what narrows it (Obsidian's way of linking), not inside code.
  const link = tasks ? /\[\[([^\]|\n[]{0,60})$/.exec(before) : null;
  const inCode = link ? (textBeforeCaret(root, range).slice(0, -(link[0].length)).match(/`/g) ?? []).length % 2 === 1 : false;
  if (link && !inCode) {
    return { kind: "link", textNode, atOffset: range.startOffset - link[1].length - 2, endOffset: range.startOffset, query: link[1] };
  }
  // A task: "#…" or "T-…". Read from the whole message so far (what is code depends on earlier lines), and
  // only when this stretch of text could hold one; it must lie in this text node to be replaced.
  if (!tasks || !/#|[Tt]-\d*$/.test(before)) return null;
  const typed = typedTaskRef(textBeforeCaret(root, range));
  if (!typed || typed.length > before.length) return null;
  return { kind: "task", textNode, atOffset: range.startOffset - typed.length, endOffset: range.startOffset, query: typed.query };
}

/**
 * Put the caret `offset` characters into the field's text as it serializes, in a field just built by
 * `buildNodesFromText` (text, pills and line breaks side by side). An offset that falls inside a pill goes after it.
 */
function placeCaretAtTextOffset(root: HTMLElement, offset: number) {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  let left = offset;
  for (const node of Array.from(root.childNodes)) {
    const length =
      node.nodeType === Node.TEXT_NODE
        ? (node.textContent ?? "").length
        : isMentionPill(node)
          ? (node.dataset.mentionSlug ? node.dataset.mentionSlug.length + 1 : (node.dataset.ref ?? "").length)
          : 1;
    if (left <= length || node === root.lastChild) {
      if (node.nodeType === Node.TEXT_NODE) range.setStart(node, Math.min(left, length));
      else if (left === 0) range.setStartBefore(node);
      else range.setStartAfter(node);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
    left -= length;
  }
}

function placeCaretAfter(node: Node) {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  if (node.nodeType === Node.TEXT_NODE) {
    const len = (node.textContent ?? "").length;
    range.setStart(node, len);
    range.collapse(true);
  } else {
    range.setStartAfter(node);
    range.collapse(true);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

/** Put the caret after a pill and the character that follows it (adding that character if it's missing). */
function placeCaretAfterPill(pill: HTMLElement, trailingChar: string) {
  const sel = window.getSelection();
  if (!sel) return;
  let next = pill.nextSibling;
  const hasTrailing =
    !trailingChar ||
    (next?.nodeType === Node.TEXT_NODE && (next.textContent ?? "").replace(/[^\S\r\n]/g, " ").startsWith(trailingChar)); // any space, incl. no-break
  if (!hasTrailing) {
    next = document.createTextNode(trailingChar);
    pill.after(next);
  }
  const range = document.createRange();
  if (trailingChar && next) range.setStart(next, trailingChar.length);
  else range.setStartAfter(pill);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

/** The pills directly before and after a collapsed caret inside `root` (null when there's none). */
function pillsBesideCaret(root: HTMLElement): { before: HTMLElement | null; after: HTMLElement | null } {
  const none = { before: null, after: null };
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return none;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer)) return none;
  const { startContainer: node, startOffset: offset } = range;
  let before: Node | null = null;
  let after: Node | null = null;
  if (node.nodeType === Node.TEXT_NODE) {
    const length = (node.textContent ?? "").length;
    if (offset === 0 || (node.textContent ?? "").replace(/\p{Cf}/gu, "") === "") before = node.previousSibling;
    if (offset >= length) after = node.nextSibling;
  } else {
    before = node.childNodes[offset - 1] ?? null;
    after = node.childNodes[offset] ?? null;
  }
  return { before: isMentionPill(before) ? before : null, after: isMentionPill(after) ? after : null };
}

/** Collapse the caret just before or just after a node. */
function placeCaretBeside(node: Node, side: "before" | "after") {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  if (side === "before") range.setStartBefore(node);
  else range.setStartAfter(node);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

/*
 * Edits made by changing the DOM directly never reach the browser's undo history, so a later
 * Cmd/Ctrl+Z replays its own steps against text that has moved and scrambles the draft. Every edit
 * the composer makes itself (paste, Shift+Enter, turning @slug into a pill) goes through
 * execCommand instead, which records it as one undo step. execCommand is deprecated but is still
 * the only way to edit a contentEditable undoably; each caller keeps a direct-DOM fallback for a
 * browser that refuses it.
 */

/** Markup for a fragment, as insertHTML wants it. */
function fragmentHtml(frag: DocumentFragment): string {
  const box = document.createElement("div");
  box.appendChild(frag);
  return box.innerHTML;
}

/** Replace the selection with markup as one undoable edit; false if the browser refused. */
function insertHtmlUndoable(html: string): boolean {
  try {
    return document.execCommand("insertHTML", false, html);
  } catch {
    return false;
  }
}

/** Replace the selection with plain text as one undoable edit; false if the browser refused. */
function insertTextUndoable(text: string): boolean {
  try {
    return document.execCommand("insertText", false, text);
  } catch {
    return false;
  }
}

/** Insert a line break at the caret as one undoable edit; false if the browser refused. */
function insertLineBreakUndoable(): boolean {
  try {
    return document.execCommand("insertLineBreak");
  } catch {
    return false;
  }
}

interface Props {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  placeholder: string;
  ariaLabel: string;
  autoFocusTrigger?: unknown;
  /** Escape (with no tag suggestions open) calls this, e.g. to leave the inline message editor. */
  onCancel?: () => void;
  /** Classes for the editable field; the chat composer's by default. */
  className?: string;
  /** Files pasted into the field (a screenshot, files copied in Finder). Without it, pasting files does nothing. */
  onPasteFiles?: (files: File[]) => void;
  /**
   * Where the message can be pointed at a task: typing "#" at the start of a word lists the open tasks at once,
   * and what follows narrows them by number ("#12", "#T-12") or by words of a title ("#invoice"); typing "T-"
   * (or "T-1…") does the same by number. Choosing one writes its number ("T-12") in the text and hands the task
   * over, to be added to the message as a chip. Escape, or a space when nothing matches, leaves the "#" as the
   * text it is. A "#" followed by a space (a Markdown heading) or inside code never suggests anything. Without
   * this, "#" and "T-" are just text.
   */
  onTaskRef?: (ref: TaskContextRef) => void;
  /**
   * The "/" menu (`utils/slashCommands.ts`): "/" at the start of the message lists `commands`, narrowed as more is
   * typed. A list command ("/sop deploy") hands what is picked to `onRef`; an action command ("/file") calls
   * `onAction`; a sent command ("/goal") is written out for its arguments. Without it, "/" is just text.
   */
  slash?: {
    commands: SlashCommand[];
    onRef: (ref: ContextRef) => void;
    onAction: (action: SlashAction) => void;
  };
  /** The chat this composer writes into: left out of "[[" and "/chat", since its own history is already there. */
  currentChatId?: string | null;
}

/** One row of the "/" menu's list stage: something to pick after "/sop", "/tool", "/task", "/chat", "/note" or "/agent". */
type SlashPick =
  | { type: "ref"; option: RefOption }
  | { type: "task"; task: Task }
  | { type: "link"; target: LinkTarget }
  | { type: "agent"; agent: AgentRecord };

export default function MentionComposer({
  value,
  onChange,
  onSend,
  placeholder,
  ariaLabel,
  autoFocusTrigger,
  onCancel,
  className = "chat-input",
  onPasteFiles,
  onTaskRef,
  slash,
  currentChatId,
}: Props) {
  const { agents, agentBySlug } = useAgents();
  const editorRef = useRef<HTMLDivElement>(null);
  const lastEmittedRef = useRef<string>("");
  const lastHydratedAgentCountRef = useRef<number>(0);

  const [activeQuery, setActiveQuery] = useState<ActiveQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);

  const matches =
    !dismissed && activeQuery?.kind === "agent" && agents && agents.length > 0
      ? agents
          .filter((a) => {
            const q = activeQuery.query.toLowerCase();
            return a.slug.toLowerCase().includes(q) || a.name.toLowerCase().includes(q);
          })
          .slice(0, 6)
      : [];

  // The "/" menu: which stage, if any, is being typed.
  const typed = activeQuery?.kind === "slash" ? activeQuery.slash ?? null : null;
  const listing = typed?.stage === "list" ? typed.command.lists ?? null : null;

  // Tasks, from the tab's list: asked for the first time a "#", "T-" or "/task" is typed, never before.
  const typingTask = Boolean(onTaskRef) && activeQuery?.kind === "task";
  // Also when the text holds a task's number, so a draft or an edited message draws it as a pill.
  const hasTaskText = Boolean(onTaskRef) && /\bT-\d/.test(value);
  const taskList = useTasksWhen(typingTask || listing === "task" || hasTaskText);
  const taskByNumber = useMemo(() => new Map(taskList.tasks.map((t) => [t.number, t] as const)), [taskList.tasks]);
  // Notes and other chats, asked for the first time "[[", "/chat" or "/note" is typed.
  const typingLink = Boolean(onTaskRef) && activeQuery?.kind === "link";
  const linkTargets = useLinkTargets(typingLink || listing === "chat" || listing === "note");
  /**
   * The "#", "T-" or "/" the user turned down, by where it starts: Escape, or (a task) a space typed when nothing
   * matched. It stays plain text however the words after it go on, until the caret leaves it. (`dismissed` alone
   * would not do: it is forgotten at the next keystroke, which suits a tag but would make "#1 priority" pop up again.)
   */
  const declinedTask = useRef<{ node: Text; offset: number } | null>(null);
  const declined = Boolean(activeQuery && declinedTask.current?.node === activeQuery.textNode && declinedTask.current.offset === activeQuery.atOffset);
  const taskMatches: Task[] = typingTask && !dismissed && !declined && activeQuery
    ? suggestTasks(taskList.tasks, activeQuery.query, Date.now(), taskList.timeZone)
    : [];
  const linkMatches: LinkTarget[] = typingLink && !dismissed && !declined && activeQuery && linkTargets.loaded
    ? suggestLinkTargets(linkTargets, activeQuery.query, 8, currentChatId ?? undefined)
    : [];
  const nothingAfterSpace = typingTask && !declined && taskList.loaded && taskMatches.length === 0 && Boolean(activeQuery && /\s/.test(activeQuery.query));
  useEffect(() => {
    if (nothingAfterSpace && activeQuery) declinedTask.current = { node: activeQuery.textNode, offset: activeQuery.atOffset };
  }, [nothingAfterSpace, activeQuery]);

  const slashOpen = Boolean(slash && typed && !dismissed && !declined);
  /** Stage one: the commands matching what follows the "/". */
  const commandMatches = slashOpen && typed?.stage === "command" ? matchSlashCommands(slash!.commands, typed.query) : [];
  /** Stage two: what "/sop", "/tool", "/task" or "/agent" lists, narrowed by what follows it (at most 8). */
  const refList = useRefOptions(slashOpen && (listing === "sop" || listing === "tool") ? listing : null);
  const [recentRefs, setRecentRefs] = useState<string[]>([]);
  useEffect(() => {
    if (listing === "sop" || listing === "tool") setRecentRefs(readRecentRefs(listing));
  }, [listing]);
  const slashPicks = useMemo((): SlashPick[] | null => {
    if (!slashOpen || !typed || typed.stage !== "list") return null;
    const q = typed.query;
    if (listing === "task") return taskList.loaded ? suggestTasks(taskList.tasks, q, Date.now(), taskList.timeZone).map((task) => ({ type: "task", task })) : null;
    if (listing === "chat" || listing === "note") {
      return linkTargets.loaded ? suggestLinkTargetsOf(linkTargets, listing, q, 8, currentChatId ?? undefined).map((target) => ({ type: "link", target })) : null;
    }
    if (listing === "agent") {
      if (!agents) return null;
      const lq = q.trim().toLowerCase();
      return agents.filter((a) => a.slug.toLowerCase().includes(lq) || a.name.toLowerCase().includes(lq)).slice(0, 8).map((agent) => ({ type: "agent", agent }));
    }
    if (!refList.options) return null;
    return filterRefOptions(refList.options, q, recentRefs, refKey).slice(0, 8).map((option) => ({ type: "ref", option }));
  }, [slashOpen, typed, listing, taskList, linkTargets, agents, refList.options, recentRefs, currentChatId]);

  /** How many suggestions can be chosen right now (only one list shows at a time). */
  const suggested = matches.length || taskMatches.length || linkMatches.length || commandMatches.length || (slashPicks?.length ?? 0);

  // Focus when requested (e.g. after streaming completes), but never take it from somewhere else the user is:
  // Quick chat's composer, another field, a dialog. A reply finishing in the main chat used to pull the caret
  // out of Quick chat mid-sentence. Only when focus is nowhere (the page) or already in this composer's box.
  useEffect(() => {
    if (!autoFocusTrigger) return;
    const el = editorRef.current;
    if (!el) return;
    const active = document.activeElement;
    const box = el.closest(".input-box") ?? el;
    if (active && active !== document.body && !box.contains(active)) return;
    el.focus();
  }, [autoFocusTrigger]);

  /**
   * Commands this composer offers that stay in the text while they're finished ("/goal …", "/sop …"): coloured at the
   * start of the message (`leadingCommandRange`). Actions ("/new") run when chosen and leave no text, so never are.
   */
  const commandNames = useMemo(
    () => new Set((slash?.commands ?? []).filter((c) => c.args || c.lists).map((c) => c.name)),
    [slash?.commands],
  );
  const commandRangeRef = useRef<Range | null>(null);
  const paintCommand = useCallback(() => {
    const ranges = commandRanges();
    const el = editorRef.current;
    if (!ranges) return;
    if (commandRangeRef.current) ranges.delete(commandRangeRef.current);
    commandRangeRef.current = el ? leadingCommandRange(el, commandNames) : null;
    if (commandRangeRef.current) ranges.add(commandRangeRef.current);
  }, [commandNames]);
  // Painted after every render (the field's text may have changed: typing, a draft restored, a send clearing it),
  // and taken away when the composer goes.
  useEffect(() => paintCommand());
  useEffect(
    () => () => {
      if (commandRangeRef.current) commandRanges()?.delete(commandRangeRef.current);
    },
    [],
  );

  // Hydrate DOM only on external value changes (send clear, chat switch, starter pick, queued edit)
  // or when the agent list finishes loading while a draft already contains @mentions.
  const lastHydratedTaskCountRef = useRef(0);
  useEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    const agentsJustLoaded =
      lastHydratedAgentCountRef.current === 0 && agentBySlug.size > 0 && value.includes("@");
    // The same for a draft holding a task's number, once the task list arrives (only when one isn't a pill yet, and
    // never while the field is being typed in: "T-1" on its way to "T-12" must not turn into T-1's pill).
    const tasksJustLoaded =
      lastHydratedTaskCountRef.current === 0 && taskByNumber.size > 0 && hasTaskText &&
      document.activeElement !== el && !el.querySelector("[data-ref-kind='task']");
    // Note that the agents have loaded even when nothing is redrawn now. Otherwise the first "@" typed
    // or pasted later looks like "agents just loaded" and redraws the field, which moves the caret to
    // the end and leaves the browser's undo history pointing at nodes that are gone.
    lastHydratedAgentCountRef.current = agentBySlug.size;
    lastHydratedTaskCountRef.current = taskByNumber.size;
    if (value === lastEmittedRef.current && !agentsJustLoaded && !tasksJustLoaded) return;

    lastEmittedRef.current = value;
    lastHydratedAgentCountRef.current = agentBySlug.size;

    // Where the caret was, as text: dictation writes words after text the user may be editing (useDictation), and
    // the caret should stay where they are rather than jump to the end.
    const sel = window.getSelection();
    let caretBefore: string | null = null;
    if (document.activeElement === el && sel && sel.rangeCount > 0 && sel.isCollapsed && el.contains(sel.getRangeAt(0).startContainer)) {
      const before = textBeforeCaret(el, sel.getRangeAt(0));
      if (before.length < serializeEditor(el).length) caretBefore = before;
    }

    el.innerHTML = "";
    if (value) {
      el.appendChild(buildNodesFromText(value, agentBySlug, onTaskRef ? taskByNumber : undefined));
      // If focused, keep caret at the end after external insertion (e.g. clicking an example), or where it was
      // when it was inside the text and the text up to it is unchanged.
      if (document.activeElement === el && el.lastChild) {
        if (caretBefore !== null && value.startsWith(caretBefore)) placeCaretAtTextOffset(el, caretBefore.length);
        else placeCaretAfter(el.lastChild);
      }
    }
    setActiveQuery(null);
  }, [value, agentBySlug, taskByNumber, hasTaskText, onTaskRef]);

  /*
   * Arrowing through a tag takes three steps: the caret beside it, then "in" it (the tag ringed, the
   * caret hidden: the ring is the caret), then out the other side; the opposite arrow backs out the way
   * it came. In it, Backspace/Delete removes the tag. The caret itself stays beside the tag meanwhile;
   * the step is remembered here and dropped as soon as the caret moves anywhere else.
   */
  const focusedPillRef = useRef<HTMLElement | null>(null);
  // A task, note or chat pill's card: shown while it is hovered, clicked, or stepped into with the arrows.
  const card = useRefCard();
  const cardRef = useRef(card);
  cardRef.current = card;
  // A card opened by a click or tap closes on a press anywhere but its pill or itself (a phone has no hover to end).
  useEffect(() => {
    const anchor = card.anchor;
    if (!anchor) return;
    const away = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target || anchor.contains(target) || target.closest(".ref-card")) return;
      cardRef.current.close();
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [card.anchor]);
  const focusPill = useCallback((pill: HTMLElement | null) => {
    const el = editorRef.current;
    const previous = focusedPillRef.current;
    if (previous && previous !== pill) previous.classList.remove("is-caret");
    focusedPillRef.current = pill;
    pill?.classList.add("is-caret");
    el?.classList.toggle("has-caret-pill", Boolean(pill));
    if (pill?.dataset.ref) cardRef.current.show(pill, 0);
    else if (previous?.dataset.ref) cardRef.current.close();
  }, []);

  useEffect(() => {
    const update = () => {
      const el = editorRef.current;
      const pill = focusedPillRef.current;
      if (!el || !pill) return;
      const beside = pillsBesideCaret(el);
      const stillThere =
        document.activeElement === el && el.contains(pill) && (beside.before === pill || beside.after === pill);
      if (!stillThere) focusPill(null);
    };
    document.addEventListener("selectionchange", update);
    const el = editorRef.current;
    el?.addEventListener("blur", update);
    return () => {
      document.removeEventListener("selectionchange", update);
      el?.removeEventListener("blur", update);
    };
  }, [focusPill]);

  const emitChange = useCallback(() => {
    const el = editorRef.current;
    if (!el) return;
    const next = serializeEditor(el);
    // Keep empty editor truly :empty so CSS placeholder renders reliably.
    if (next === "" && el.innerHTML !== "") el.innerHTML = "";
    lastEmittedRef.current = next;
    onChange(next);
  }, [onChange]);

  const withTasks = Boolean(onTaskRef);
  const slashCommands = slash?.commands ?? null;
  const refreshQuery = useCallback(() => {
    const el = editorRef.current;
    if (!el) return;
    const q = getActiveQueryAtCaret(el, withTasks, slashCommands);
    setActiveQuery(q);
    if (!q) {
      setDismissed(false);
      declinedTask.current = null;
    }
  }, [withTasks, slashCommands]);

  /**
   * Replace what was typed for a command ("/go", "/sop dep") with `text` ("/goal ", or nothing), as one undoable
   * edit, and put the caret after it.
   */
  const replaceTyped = useCallback(
    (query: ActiveQuery, text: string) => {
      const { textNode, atOffset, endOffset } = query;
      const full = textNode.textContent ?? "";
      const sel = window.getSelection();
      if (!sel || !textNode.parentNode || endOffset > full.length) return;
      const typed = document.createRange();
      typed.setStart(textNode, atOffset);
      typed.setEnd(textNode, endOffset);
      sel.removeAllRanges();
      sel.addRange(typed);
      let done = false;
      try {
        done = text ? document.execCommand("insertText", false, text) : document.execCommand("delete");
      } catch {
        done = false;
      }
      if (!done) {
        textNode.textContent = `${full.slice(0, atOffset)}${text}${full.slice(endOffset)}`;
        const caret = document.createRange();
        caret.setStart(textNode, atOffset + text.length);
        caret.collapse(true);
        sel.removeAllRanges();
        sel.addRange(caret);
      }
      setMentionIndex(0);
      setDismissed(false);
      emitChange();
      refreshQuery();
    },
    [emitChange, refreshQuery],
  );

  /** A command chosen from the "/" menu. */
  const chooseCommand = useCallback(
    (query: ActiveQuery, command: SlashCommand) => {
      // A list or a sent command is written out (and coloured, `paintCommand`), ready for what follows it; an action
      // is done, and leaves nothing.
      if (command.lists || command.args) return replaceTyped(query, `/${command.name} `);
      replaceTyped(query, "");
      if (command.action) slash?.onAction(command.action);
    },
    [replaceTyped, slash],
  );

  /** Something picked from "/sop", "/tool", "/task" or "/agent": the typed command goes, the pick joins the message. */
  const chooseSlashPick = useCallback(
    (query: ActiveQuery, pick: SlashPick) => {
      if (pick.type === "agent") return replaceWithPillRef.current(query.textNode, query.atOffset, query.endOffset, pick.agent);
      if (pick.type === "task") return replaceWithPillRef.current(query.textNode, query.atOffset, query.endOffset, taskPillSpec(pick.task));
      if (pick.type === "link") {
        // The same pill "[[" makes, written back as `[[chat:…|…]]` / `[[note:…|…]]`.
        const spec = linkPillSpec(pick.target);
        if (spec) replaceWithPillRef.current(query.textNode, query.atOffset, query.endOffset, spec);
        return;
      }
      replaceTyped(query, "");
      if (pick.option.ref.type === "sop" || pick.option.ref.type === "tool") recordRecentRef(pick.option.ref.type, refKey(pick.option.ref));
      slash?.onRef(pick.option.ref);
    },
    [replaceTyped, slash],
  );

  /** Replace an @query range inside a text node with an atomic pill + trailing space. */
  const replaceWithPill = useCallback(
    (textNode: Text, atOffset: number, endOffset: number, agent: AgentRecord | RefPillSpec, trailingChar = " ") => {
      const makePill = () => ("slug" in agent ? createMentionPillNode(agent) : createRefPillNode(agent));
      const full = textNode.textContent ?? "";
      const before = full.slice(0, atOffset);
      const after = full.slice(endOffset);

      const parent = textNode.parentNode;
      if (!parent) return;

      // Undoably: select the typed "@query" and replace it with the pill (see insertHtmlUndoable).
      const current = window.getSelection();
      if (current) {
        const typed = document.createRange();
        typed.setStart(textNode, atOffset);
        typed.setEnd(textNode, endOffset);
        current.removeAllRanges();
        current.addRange(typed);
        const replacement = document.createDocumentFragment();
        const marked = makePill();
        marked.dataset.mentionNew = "1";
        replacement.appendChild(marked);
        replacement.appendChild(document.createTextNode(trailingChar));
        if (insertHtmlUndoable(fragmentHtml(replacement))) {
          // insertHTML may drop the trailing space and can leave the caret before the uneditable pill,
          // so put the caret after the pill and its space ourselves.
          const inserted = editorRef.current?.querySelector<HTMLElement>("[data-mention-new]");
          if (inserted) {
            delete inserted.dataset.mentionNew;
            placeCaretAfterPill(inserted, trailingChar);
          }
          setActiveQuery(null);
          setMentionIndex(0);
          setDismissed(false);
          emitChange();
          return;
        }
      }

      const frag = document.createDocumentFragment();
      if (before) frag.appendChild(document.createTextNode(before));
      const pill = makePill();
      frag.appendChild(pill);
      const afterText = document.createTextNode(`${trailingChar}${after}`);
      frag.appendChild(afterText);

      parent.replaceChild(frag, textNode);

      // Put caret right after the trailing space
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.setStart(afterText, trailingChar.length);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }

      setActiveQuery(null);
      setMentionIndex(0);
      setDismissed(false);
      emitChange();
    },
    [emitChange],
  );
  /** For "/agent" and "/task", chosen above (`chooseSlashPick`). */
  const replaceWithPillRef = useRef(replaceWithPill);
  replaceWithPillRef.current = replaceWithPill;

  /**
   * A task chosen from the suggestions: what was typed ("#", "#invoice", "t-1") becomes the task's pill in the text
   * (written back as its number, "T-12"), so the sentence reads as written: "take another look at T-12".
   */
  const chooseTask = useCallback(
    (query: ActiveQuery, task: Task) => replaceWithPill(query.textNode, query.atOffset, query.endOffset, taskPillSpec(task)),
    [replaceWithPill],
  );

  /** A note or chat chosen after "[[": what was typed becomes its pill (written back as `[[note:…|…]]`). */
  const chooseLink = useCallback(
    (query: ActiveQuery, target: LinkTarget) => {
      const spec = linkPillSpec(target);
      if (spec) replaceWithPill(query.textNode, query.atOffset, query.endOffset, spec);
    },
    [replaceWithPill],
  );

  /** Auto-upgrade a manually typed `@slug ` into an inline pill on space. */
  const tryAutoUpgradeTypedMention = useCallback(() => {
    const el = editorRef.current;
    if (!el || (agentBySlug.size === 0 && taskByNumber.size === 0)) return false;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return false;
    const range = sel.getRangeAt(0);
    if (!el.contains(range.startContainer) || range.startContainer.nodeType !== Node.TEXT_NODE) return false;

    const textNode = range.startContainer as Text;
    const before = (textNode.textContent ?? "").slice(0, range.startOffset).replace(/\u00A0/g, " ");
    // A task's number typed out ("T-12 ") becomes its pill, when there is such a task.
    const typedTask = onTaskRef ? /(?:^|[\s(])T-(\d{1,6})([\s])$/.exec(before) : null;
    const task = typedTask ? taskByNumber.get(Number(typedTask[1])) : undefined;
    if (typedTask && task) {
      const end = range.startOffset;
      replaceWithPill(textNode, end - typedTask[1].length - 2 - typedTask[2].length, end, taskPillSpec(task), typedTask[2]);
      return true;
    }
    const m = before.match(COMPLETED_MENTION_RE);
    if (!m) return false;
    const agent = agentBySlug.get(m[1].toLowerCase());
    if (!agent) return false;

    const atOffset = range.startOffset - m[1].length - m[2].length - 1;
    replaceWithPill(textNode, atOffset, range.startOffset, agent, m[2]);
    return true;
  }, [agentBySlug, taskByNumber, onTaskRef, replaceWithPill]);

  function handleInput() {
    paintCommand();
    if (tryAutoUpgradeTypedMention()) return;
    emitChange();
    setDismissed(false);
    setMentionIndex(0);
    refreshQuery();
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    // Autocomplete navigation
    if (suggested > 0 && activeQuery) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % suggested);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + suggested) % suggested);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        if (commandMatches.length > 0) chooseCommand(activeQuery, commandMatches[mentionIndex % commandMatches.length]);
        else if (slashPicks && slashPicks.length > 0) chooseSlashPick(activeQuery, slashPicks[mentionIndex % slashPicks.length]);
        else if (taskMatches.length > 0) chooseTask(activeQuery, taskMatches[mentionIndex % taskMatches.length]);
        else if (linkMatches.length > 0) chooseLink(activeQuery, linkMatches[mentionIndex % linkMatches.length]);
        else replaceWithPill(activeQuery.textNode, activeQuery.atOffset, activeQuery.endOffset, matches[mentionIndex % matches.length]);
        return;
      }
    }
    if (activeQuery && (suggested > 0 || (slashOpen && typed?.stage === "list")) && e.key === "Escape") {
      e.preventDefault();
      // A task's "#" or a command's "/" stays turned down while more is typed after it; a tag's suggestions come back.
      if (activeQuery.kind !== "agent") declinedTask.current = { node: activeQuery.textNode, offset: activeQuery.atOffset };
      setDismissed(true);
      return;
    }
    // "/sop xyz" with nothing to pick (still loading, or nothing matches) isn't a message: Enter waits. Escape
    // closes the list, after which Enter sends the text as it is.
    if (slashOpen && typed?.stage === "list" && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      return;
    }

    // Stepping into and out of a tag with the arrows (see focusPill).
    const plainKey = !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey;
    const focused = focusedPillRef.current;
    if (focused && plainKey) {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        focusPill(null);
        placeCaretBeside(focused, e.key === "ArrowLeft" ? "before" : "after");
        return;
      }
      if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        const after = focused.nextSibling;
        focusPill(null);
        focused.remove();
        if (after) placeCaretBeside(after, "before");
        emitChange();
        refreshQuery();
        return;
      }
    }
    if (focused && e.key !== "Shift") focusPill(null);
    if (!focused && plainKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      const el = editorRef.current;
      const beside = el ? pillsBesideCaret(el) : { before: null, after: null };
      const next = e.key === "ArrowRight" ? beside.after : beside.before;
      if (next) {
        e.preventDefault();
        focusPill(next);
        return;
      }
    }

    // Atomic backspace on inline mention pill
    if (e.key === "Backspace") {
      const el = editorRef.current;
      const sel = window.getSelection();
      if (el && sel && sel.rangeCount > 0 && sel.isCollapsed) {
        const range = sel.getRangeAt(0);
        let pillToRemove: HTMLElement | null = null;
        if (range.startContainer.nodeType === Node.TEXT_NODE && range.startOffset === 0) {
          if (isMentionPill(range.startContainer.previousSibling)) {
            pillToRemove = range.startContainer.previousSibling;
          }
        } else if (range.startContainer === el && range.startOffset > 0) {
          const prev = el.childNodes[range.startOffset - 1] ?? null;
          if (isMentionPill(prev)) pillToRemove = prev;
        }
        if (pillToRemove) {
          e.preventDefault();
          pillToRemove.remove();
          emitChange();
          refreshQuery();
          return;
        }
      }
    }

    // Escape closes a pill's card before anything else it would do.
    if (e.key === "Escape" && card.anchor) {
      e.preventDefault();
      card.close();
      return;
    }
    if (card.anchor && e.key !== "Shift") card.close();

    if (e.key === "Escape" && onCancel) {
      e.preventDefault();
      onCancel();
      return;
    }

    // Enter sends; Shift+Enter inserts newline
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      onSend();
      return;
    }

    if (e.key === "Enter" && e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const sel = window.getSelection();
      const el = editorRef.current;
      if (!sel || sel.rangeCount === 0 || !el) return;
      if (insertLineBreakUndoable()) {
        emitChange();
        return;
      }
      const range = sel.getRangeAt(0);
      range.deleteContents();
      const br = document.createElement("br");
      range.insertNode(br);
      // If inserting at the very end, add a trailing <br> sentinel so caret moves onto the new blank line.
      const needsSentinel = !br.nextSibling;
      if (needsSentinel) {
        const sentinel = document.createElement("br");
        br.after(sentinel);
      }
      const nextRange = document.createRange();
      nextRange.setStartAfter(br);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
      emitChange();
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLDivElement>) {
    e.preventDefault();
    const files = Array.from(e.clipboardData.files);
    if (files.length > 0 && onPasteFiles) {
      onPasteFiles(files);
      return;
    }
    const text = e.clipboardData.getData("text/plain");
    if (!text) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    // One undo step for the whole paste (see insertHtmlUndoable); the editor is pre-wrap, so spacing survives.
    const tasksForPaste = onTaskRef ? taskByNumber : undefined;
    if (!insertHtmlUndoable(fragmentHtml(buildNodesFromText(text, agentBySlug, tasksForPaste)))) {
      const range = sel.getRangeAt(0);
      range.deleteContents();
      const frag = buildNodesFromText(text, agentBySlug, tasksForPaste);
      const lastInserted = frag.lastChild;
      range.insertNode(frag);
      if (lastInserted) placeCaretAfter(lastInserted);
    }
    emitChange();
    refreshQuery();
  }

  // The highlighted row of a long list stays in view as the arrows move it.
  const slashListRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    slashListRef.current?.querySelector<HTMLElement>(".is-active")?.scrollIntoView({ block: "nearest" });
  }, [mentionIndex]);

  const listWords = listing ? LIST_WORDS[listing] : null;
  /** The list stage's one line when there is nothing to pick: loading, failed, none at all or none matching. */
  const listNote = !slashOpen || !typed || typed.stage !== "list" || !listWords
    ? null
    : slashPicks === null
      ? (refList.error ?? (listing === "task" && taskList.failed ? "Couldn't load tasks." : listWords.loading))
      : slashPicks.length === 0
        ? (typed.query.trim() ? `${listWords.noMatch} “${typed.query.trim()}”` : listWords.none)
        : null;

  return (
    <>
      {/* A command chosen and being finished ("/goal …") shows nothing: the menu is only for choosing. */}
      {slashOpen && activeQuery && typed && (typed.stage === "command" ? commandMatches.length > 0 : typed.stage === "list") && (
        <div
          ref={slashListRef}
          className="mention-popover slash-menu"
          role="listbox"
          aria-label={typed.stage === "list" ? typed.command.title : "Commands"}
        >
          {typed.stage === "command" &&
            commandMatches.map((command, i) => {
              const Icon = SLASH_ICONS[command.name] ?? Search;
              const active = i === mentionIndex % commandMatches.length;
              return (
                <button
                  key={command.name}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`mention-popover-item slash-item${active ? " is-active" : ""}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    chooseCommand(activeQuery, command);
                  }}
                >
                  <Icon size={15} className="slash-item-icon" aria-hidden="true" />
                  <span className="mention-popover-text">
                    <span className="mention-popover-head">
                      <span className="slash-item-name">/{command.name}</span>
                      {command.args && <span className="slash-item-args">{command.args}</span>}
                    </span>
                    <span className="mention-popover-desc">{command.description}</span>
                  </span>
                  {command.key && <kbd className="slash-item-key" title={`Or type ${command.key}`}>{command.key}</kbd>}
                </button>
              );
            })}

          {typed.stage === "list" && (
            <>
              <div className="slash-menu-head" aria-hidden="true">
                {(() => {
                  const Icon = SLASH_ICONS[typed.command.name] ?? Search;
                  return <Icon size={13} />;
                })()}
                <span>{typed.command.title}</span>
              </div>
              {listNote && <div className="slash-menu-note">{listNote}</div>}
              {slashPicks?.map((pick, i) => {
                const active = i === mentionIndex % slashPicks.length;
                const select = (e: React.MouseEvent) => {
                  e.preventDefault();
                  chooseSlashPick(activeQuery, pick);
                };
                const common = {
                  type: "button" as const,
                  role: "option",
                  "aria-selected": active,
                  onMouseDown: select,
                };
                if (pick.type === "task") {
                  const task = pick.task;
                  return (
                    <button key={task.id} {...common} className={`mention-popover-item mention-task${active ? " is-active" : ""}${isClosed(task) ? " is-done" : ""}`}>
                      <span className="task-number">{formatTaskRef(task)}</span>
                      <span className="mention-task-title">{task.title}</span>
                      <span className="mention-task-status">{TASK_STATUS_LABELS[task.status]}</span>
                    </button>
                  );
                }
                if (pick.type === "link") {
                  const t = pick.target;
                  const Icon = t.kind === "note" ? NotebookPen : MessageSquare;
                  return (
                    <button key={`${t.kind}:${t.target}`} {...common} className={`mention-popover-item mention-link${active ? " is-active" : ""}`}>
                      <Icon size={14} className="mention-link-icon" aria-hidden="true" />
                      <span className="mention-link-label">{t.label}</span>
                      <span className="mention-link-detail">{t.detail}</span>
                    </button>
                  );
                }
                if (pick.type === "agent") {
                  const agent = pick.agent;
                  return (
                    <button key={agent.id} {...common} className={`mention-popover-item${active ? " is-active" : ""}`}>
                      <AgentAvatar agent={agent} size="sm" hideTooltip />
                      <span className="mention-popover-text">
                        <span className="mention-popover-head">
                          <span className="mention-popover-name">{agent.name}</span>
                          <span className="mention-popover-slug">@{agent.slug}</span>
                        </span>
                        {agent.description && <span className="mention-popover-desc">{agent.description}</span>}
                      </span>
                    </button>
                  );
                }
                const o = pick.option;
                return (
                  <button key={refKey(o.ref)} {...common} className={`mention-popover-item slash-item${active ? " is-active" : ""}`}>
                    <span className="mention-popover-text">
                      <span className="mention-popover-head">
                        <span className="mention-popover-name slash-pick-label">{o.label}</span>
                        {o.section && <span className="mention-popover-slug">{o.section}</span>}
                      </span>
                      {o.detail && <span className="mention-popover-desc">{o.detail}</span>}
                    </span>
                  </button>
                );
              })}
            </>
          )}

        </div>
      )}

      {matches.length > 0 && activeQuery && (
        <div
          role="listbox"
          aria-label="Tag an agent"
          className="mention-popover"
        >
          {matches.map((agent, i) => {
            const active = i === mentionIndex % matches.length;
            return (
              <button
                key={agent.id}
                type="button"
                role="option"
                aria-selected={active}
                className={`mention-popover-item${active ? " is-active" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  replaceWithPill(activeQuery.textNode, activeQuery.atOffset, activeQuery.endOffset, agent);
                }}
              >
                <AgentAvatar agent={agent} size="sm" hideTooltip />
                <div className="mention-popover-text">
                  <div className="mention-popover-head">
                    <span className="mention-popover-name">{agent.name}</span>
                    <span className="mention-popover-slug">@{agent.slug}</span>
                  </div>
                  {agent.description && (
                    <div className="mention-popover-desc">{agent.description}</div>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {taskMatches.length > 0 && activeQuery && (
        <div role="listbox" aria-label="Point at a task" className="mention-popover mention-popover--tasks">
          {taskMatches.map((task, i) => {
            const active = i === mentionIndex % taskMatches.length;
            return (
              <button
                key={task.id}
                type="button"
                role="option"
                aria-selected={active}
                className={`mention-popover-item mention-task${active ? " is-active" : ""}${isClosed(task) ? " is-done" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  chooseTask(activeQuery, task);
                }}
              >
                <span className="task-number">{formatTaskRef(task)}</span>
                <span className="mention-task-title">{task.title}</span>
                <span className="mention-task-status">{TASK_STATUS_LABELS[task.status]}</span>
              </button>
            );
          })}
        </div>
      )}

      {linkMatches.length > 0 && activeQuery && (
        <div role="listbox" aria-label="Link a note or chat" className="mention-popover mention-popover--links">
          {linkMatches.map((t, i) => {
            const active = i === mentionIndex % linkMatches.length;
            const Icon = t.kind === "note" ? NotebookPen : MessageSquare;
            return (
              <button
                key={`${t.kind}:${t.target}`}
                type="button"
                role="option"
                aria-selected={active}
                className={`mention-popover-item mention-link${active ? " is-active" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  chooseLink(activeQuery, t);
                }}
              >
                <Icon size={14} className="mention-link-icon" aria-hidden="true" />
                <span className="mention-link-label">{t.label}</span>
                <span className="mention-link-detail">{t.detail}</span>
              </button>
            );
          })}
        </div>
      )}

      <div
        ref={editorRef}
        className={`${className} chat-input--rich`}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label={ariaLabel}
        data-placeholder={placeholder}
        onInput={handleInput}
        onKeyDown={handleKeyDown}
        onKeyUp={refreshQuery}
        onClick={(e) => {
          refreshQuery();
          // A click on a task, note or chat pill shows its card at once (a touch screen has no hover).
          const pill = (e.target as HTMLElement).closest<HTMLElement>("[data-ref]");
          if (pill) card.show(pill, 0);
        }}
        onPaste={handlePaste}
        onPointerOver={(e) => {
          const pill = (e.target as HTMLElement).closest<HTMLElement>("[data-ref]");
          if (pill && e.pointerType === "mouse") card.show(pill);
        }}
        onPointerOut={(e) => {
          if ((e.target as HTMLElement).closest("[data-ref]")) card.hide();
        }}
      />
      {card.anchor?.isConnected && card.anchor.dataset.refKind && (
        <RefHoverCard
          anchor={card.anchor}
          kind={card.anchor.dataset.refKind as RefKind}
          target={card.anchor.dataset.refTarget ?? ""}
          label={card.anchor.dataset.refLabel ?? ""}
          task={card.anchor.dataset.refKind === "task" ? taskList.tasks.find((t) => String(t.id) === card.anchor?.dataset.refTarget) : undefined}
          onHold={card.hold}
        />
      )}
    </>
  );
}
