import React, { useEffect, useMemo, useState } from "react";
import { MessageSquare, MessagesSquare, NotebookPen, PenLine, TextQuote } from "lucide-react";
import { noteName, type NoteSearchHit } from "@rye/shared";
import type { AgentRecord, ChatRecord } from "../../utils/types";
import { searchNotes } from "../../utils/notesApi";
import { useAgents } from "../../contexts/AgentContext";
import AgentAvatar from "../agents/AgentAvatar";
import { kindClient, kindOf } from "../../chat/kinds";
import { ChatStatusMarks, useCodeActivityByChat } from "./ChatStatus";
import { clockOptions } from "../../utils/clock";
import { Circle, CircleCheck } from "lucide-react";
import { formatTaskRef, groupTasks, isClosed, parseTaskRef, taskIsLate, taskWhen } from "@rye/shared";
import { openAppPath, taskPath } from "../../utils/routes";
import { useTasks, whenLabelFull } from "../../utils/tasksApi";

/*
 * What the search dialog (ChatSearch.tsx) can find, one "section" per kind of thing.
 *
 * To make a new kind searchable (artifacts, SOPs, ...):
 *   1. Write a `useXxxSection(input)` hook here that returns a `SearchSection`: its rows as `options`
 *      (each knows how to open itself) and a `render` that draws them. Match in the browser like agents do,
 *      or fetch like chats do and report `pending` / `error`.
 *   2. Call it in ChatSearch.tsx and add the result to its `sections` array, at the position it should be drawn.
 * Arrow keys, Enter, hover, the empty state, the spinner and the footer count all follow from the section.
 */

/** One row Enter can open. */
export interface SearchOption {
  /** Unique across every section. */
  key: string;
  open: () => void;
}

/** Props that make an element a selectable row; spread them on the row for the option with this key. */
export type OptionProps = (key: string) => React.HTMLAttributes<HTMLElement> & { role: "option" };

export interface SearchSection {
  id: string;
  /** Heading drawn above the rows. */
  label: string;
  /** Rows in the order `render` draws them: this is the order the arrow keys follow. */
  options: SearchOption[];
  render: (optionProps: OptionProps) => React.ReactNode;
  /** A search for the current query is still running; any rows shown belong to an earlier query. */
  pending?: boolean;
  /** This kind could not be searched just now. */
  error?: string;
  /** For the footer, e.g. "3 chats". */
  summary?: string;
  /** Keep the heading for screen readers only (a section that is one self-explanatory row). */
  hideLabel?: boolean;
}

// ── Start a new chat ─────────────────────────────────────────────────────

/**
 * "New chat": first before anything is typed, last once there is a query (so Enter still opens the
 * best match), where it starts a new chat with the query already in the box.
 */
export function useNewChatSection({ query: q, onNewChat }: { query: string; onNewChat: (draft?: string) => void }): SearchSection {
  const label = q ? `New chat: “${q.length > 60 ? `${q.slice(0, 60)}…` : q}”` : "New chat";
  return {
    id: "new-chat",
    label: "Start",
    hideLabel: true,
    options: [{ key: "new-chat", open: () => onNewChat(q || undefined) }],
    render: (optionProps) => (
      <div {...optionProps("new-chat")} data-kind="action">
        <PenLine size={15} aria-hidden="true" />
        <span className="chat-search-title-text">{label}</span>
      </div>
    ),
  };
}

/** What every section is given. */
export interface SearchInput {
  /** The query, trimmed; empty before anything is typed. */
  query: string;
  /** The query's words and "quoted phrases", lower-cased. */
  terms: string[];
}

/** Words and "quoted phrases", the same way the server reads the query. */
export function queryTerms(query: string): string[] {
  const terms: string[] = [];
  for (const m of query.toLowerCase().matchAll(/"([^"]+)"|(\S+)/g)) {
    const term = (m[1] ?? m[2]).replace(/\s+/g, " ").trim();
    if (term && term !== '"' && !terms.includes(term)) terms.push(term);
  }
  return terms;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `text` with every matched term wrapped in <mark>. */
export function Highlighted({ text, terms }: { text: string; terms: string[] }) {
  const pattern = useMemo(
    // Longest first, so "replication lag" wins over "lag" where both could match.
    () => (terms.length ? new RegExp(`(${[...terms].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|")})`, "gi") : null),
    [terms],
  );
  if (!pattern) return <>{text}</>;
  return (
    <>
      {text.split(pattern).map((part, i) => (i % 2 === 1 ? <mark key={i}>{part}</mark> : <React.Fragment key={i}>{part}</React.Fragment>))}
    </>
  );
}

function when(ms: number): string {
  const date = new Date(ms);
  const days = Math.floor((Date.now() - ms) / 86_400_000);
  if (days < 1) return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", ...clockOptions() });
  if (days < 7) return date.toLocaleDateString(undefined, { weekday: "long" });
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(days > 300 ? { year: "numeric" } : {}) });
}

// ── Chats and messages (GET /chat/search) ────────────────────────────────

interface MessageMatch {
  index: number;
  role: "user" | "assistant";
  snippet: string;
  /** Found by meaning, not by its words: the query may not appear in the excerpt. */
  related?: boolean;
  /** Text that matched a search term without being it (another word form, or a corrected typo). */
  matched?: string[];
}

interface Hit {
  chatId: string;
  title: string;
  updatedAt: number;
  agentId?: string;
  titleMatch: boolean;
  matches: MessageMatch[];
  matchCount: number;
  /** Search terms this chat doesn't contain: it matched most of the query, not all. */
  missing?: string[];
}

const RECENT_COUNT = 8;
/** How long typing has to pause before a search is sent. */
const SEARCH_DEBOUNCE_MS = 250;

interface ChatSectionInput extends SearchInput {
  /** All chats, newest first; shown as "Recent" before anything is typed. */
  chats: ChatRecord[];
  /** Display name for a chat that belongs to an agent (its title is the agent's name). */
  agentName: (agentId: string) => string | undefined;
  /** Open a chat, at a particular message when a message excerpt was chosen. */
  onOpen: (chatId: string, messageIndex?: number) => void;
  /** Chats being worked in (here, in another tab, on the server): their rows show the spinner, as in the sidebar. */
  runningChatIds?: ReadonlySet<string>;
}

const NONE: ReadonlySet<string> = new Set();

/** Recent chats before anything is typed, then chats and messages matching the query, ranked by the server. */
export function useChatSection({ query: q, terms, chats, agentName, onOpen, runningChatIds = NONE }: ChatSectionInput): SearchSection {
  // A chat with a custom agent shows that agent's avatar, not the generic chat icon, and its replies are labelled with the agent's name.
  const { agentById } = useAgents();
  // Another kind of chat (a code session) shows its kind's search icon; search hits don't carry the kind, so it is
  // read from the chat list.
  const kindById = useMemo(() => new Map(chats.map((c) => [c.id, kindOf(c)])), [chats]);
  // Each row ends with the chat's state, as its sidebar row does (ChatStatusMarks): working, waiting for you, unread…
  // Hits carry only the id, so the state is read from the chat list.
  const chatById = useMemo(() => new Map(chats.map((c) => [c.id, c])), [chats]);
  const codeActivity = useCodeActivityByChat();
  const marks = (chatId: string) => {
    const chat = chatById.get(chatId);
    return chat ? <ChatStatusMarks chat={chat} running={runningChatIds} codeActivity={codeActivity} className="sidebar-item-indicators chat-search-marks" /> : null;
  };
  const chatIcon = (agentId: string | undefined, chatId: string) => {
    const kind = kindById.get(chatId) ?? "chat";
    const client = kind !== "chat" ? kindClient(kind) : undefined;
    const KindIcon = client ? client.searchIcon ?? client.icon : undefined;
    if (KindIcon) return <KindIcon size={15} aria-label={client!.label} />;
    const agent = agentId ? agentById.get(agentId) : undefined;
    return agent ? <AgentAvatar agent={agent} size="xs" hideTooltip /> : <MessagesSquare size={15} aria-hidden="true" />;
  };
  const replier = (agentId?: string) => (agentId ? agentById.get(agentId)?.name : undefined) ?? "Rye";
  const [result, setResult] = useState<{ query: string; hits: Hit[] } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!q) return;
    let cancelled = false;
    // Typing fires a request per pause, not per key, and a search still running for an earlier query is dropped.
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      fetch(`/chat/search?q=${encodeURIComponent(q)}&limit=30`, { signal: controller.signal })
        .then((r) => (r.ok ? (r.json() as Promise<{ hits: Hit[] }>) : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((data) => {
          if (cancelled) return;
          setFailed(false);
          setResult({ query: q, hits: data.hits });
        })
        .catch(() => { if (!cancelled) setFailed(true); });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [q]);

  const recent = useMemo(() => [...chats].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT_COUNT), [chats]);

  if (!q) {
    return {
      id: "chats",
      label: "Recent",
      options: recent.map((chat) => ({ key: `chat:${chat.id}`, open: () => onOpen(chat.id) })),
      render: (optionProps) =>
        recent.map((chat) => (
          <div key={chat.id} {...optionProps(`chat:${chat.id}`)} data-kind="chat">
            {chatIcon(chat.agentId, chat.id)}
            <span className="chat-search-title-text">{(chat.agentId && agentName(chat.agentId)) || chat.title}</span>
            {marks(chat.id)}
            <span className="chat-search-when">{when(chat.updatedAt)}</span>
          </div>
        )),
    };
  }

  const hits = failed || !result ? [] : result.hits;
  const pending = !failed && (!result || result.query !== q);
  return {
    id: "chats",
    label: "Chats",
    pending,
    error: failed ? "Chat search isn't available right now." : undefined,
    summary: hits.length > 0 ?`${hits.length} ${hits.length === 1 ? "chat" : "chats"}` : undefined,
    // A chat that matched on its title alone is one row; otherwise each matching message is a row.
    options: hits.flatMap((hit) =>
      hit.matches.length > 0
        ? hit.matches.map((match) => ({ key: `chat:${hit.chatId}:${match.index}`, open: () => onOpen(hit.chatId, match.index) }))
        : [{ key: `chat:${hit.chatId}`, open: () => onOpen(hit.chatId) }],
    ),
    render: (optionProps) =>
      hits.map((hit) => {
        const title = (hit.agentId && agentName(hit.agentId)) || hit.title;
        const extra = hit.matchCount - hit.matches.length;
        const heading = (
          <>
            {chatIcon(hit.agentId, hit.chatId)}
            <span className="chat-search-title-text"><Highlighted text={title} terms={terms} /></span>
            {marks(hit.chatId)}
            <span className="chat-search-when">{when(hit.updatedAt)}</span>
          </>
        );
        return (
          <section key={hit.chatId} className="chat-search-hit">
            {hit.matches.length === 0 ? (
              // Matched on its title alone: the heading is the thing to open.
              <div {...optionProps(`chat:${hit.chatId}`)} data-kind="chat">{heading}</div>
            ) : (
              <div className="chat-search-heading">{heading}</div>
            )}
            {hit.matches.map((match) => (
              <div key={match.index} {...optionProps(`chat:${hit.chatId}:${match.index}`)} data-kind="message">
                <MessageSquare size={13} aria-hidden="true" />
                <span className="chat-search-snippet-text">
                  <span className="chat-search-role">{match.role === "user" ? "You" : replier(hit.agentId)}</span>
                  {match.related && <span className="chat-search-related" title="Says something similar, in other words">Related</span>}
                  {/* Also what stood in for a term: another form of the word, or the right spelling of a typo. */}
                  <Highlighted text={match.snippet} terms={match.matched ? [...terms, ...match.matched] : terms} />
                </span>
              </div>
            ))}
            {extra > 0 && <div className="chat-search-more">+{extra} more matching {extra === 1 ? "message" : "messages"}</div>}
            {hit.missing && hit.missing.length > 0 && (
              <div className="chat-search-more">
                Missing: {hit.missing.map((term, i) => <React.Fragment key={term}>{i > 0 && ", "}<s>{term}</s></React.Fragment>)}
              </div>
            )}
          </section>
        );
      }),
  };
}

// ── Custom agents (matched in the browser) ───────────────────────────────

const AGENT_LIMIT = 8;
const EXCERPT_BEFORE = 40;
const EXCERPT_LENGTH = 160;

interface AgentMatch {
  agent: AgentRecord;
  score: number;
  /** The line under the name: the description, or the part of the instructions that matched. */
  detail: string;
}

/** An agent matches when every term is somewhere in its name, handle, description or instructions. */
function matchAgent(agent: AgentRecord, terms: string[]): AgentMatch | null {
  const name = agent.name.toLowerCase();
  const slug = agent.slug.toLowerCase();
  const description = agent.description.toLowerCase();
  const instructions = agent.instructions.replace(/\s+/g, " ");
  const instructionsLower = instructions.toLowerCase();
  let score = 0;
  let excerptAt = -1;
  for (const term of terms) {
    // "@handle" is how agents are written in a chat.
    const handle = term.replace(/^@/, "");
    if (name.startsWith(term)) score += 5;
    else if (name.includes(term)) score += 4;
    else if (handle && slug.includes(handle)) score += 3;
    else if (description.includes(term)) score += 2;
    else {
      const at = instructionsLower.indexOf(term);
      if (at < 0) return null;
      score += 1;
      if (excerptAt < 0) excerptAt = at;
    }
  }
  let detail = agent.description;
  if (excerptAt >= 0) {
    let start = Math.max(0, excerptAt - EXCERPT_BEFORE);
    // Begin at a word, not part-way through one.
    if (start > 0) start = instructions.lastIndexOf(" ", excerptAt - 1) < start ? excerptAt : instructions.indexOf(" ", start) + 1;
    const end = Math.min(instructions.length, start + EXCERPT_LENGTH);
    detail = `${start > 0 ? "…" : ""}${instructions.slice(start, end).trim()}${end < instructions.length ? "…" : ""}`;
  }
  return { agent, score, detail };
}

interface AgentSectionInput extends SearchInput {
  /** Open the agent's dedicated chat. */
  onOpenAgent: (agent: AgentRecord) => void;
}

/** Custom agents whose name, handle, description or instructions contain the query. Nothing before a query is typed. */
export function useAgentSection({ query: q, terms, onOpenAgent }: AgentSectionInput): SearchSection {
  const { agents } = useAgents();
  const matches = useMemo(() => {
    if (!q || !agents) return [];
    return agents
      .map((agent) => matchAgent(agent, terms))
      .filter((m): m is AgentMatch => m !== null)
      .sort((a, b) => b.score - a.score || a.agent.name.localeCompare(b.agent.name))
      .slice(0, AGENT_LIMIT);
  }, [q, terms, agents]);

  return {
    id: "agents",
    label: "Agents",
    summary: matches.length > 0 ? `${matches.length} ${matches.length === 1 ? "agent" : "agents"}` : undefined,
    options: matches.map(({ agent }) => ({ key: `agent:${agent.id}`, open: () => onOpenAgent(agent) })),
    render: (optionProps) =>
      matches.map(({ agent, detail }) => (
        <div key={agent.id} {...optionProps(`agent:${agent.id}`)} data-kind="agent">
          <AgentAvatar agent={agent} size="md" hideTooltip />
          <span className="chat-search-agent-text">
            <span className="chat-search-agent-name">
              <span className="chat-search-title-text"><Highlighted text={agent.name} terms={terms} /></span>
              <span className="chat-search-agent-handle">@<Highlighted text={agent.slug} terms={terms.map((t) => t.replace(/^@/, "")).filter(Boolean)} /></span>
            </span>
            {detail && <span className="chat-search-agent-detail"><Highlighted text={detail} terms={terms} /></span>}
          </span>
        </div>
      )),
  };
}

// ── Tasks (matched in the browser) ───────────────────────────────────────

const TASK_LIMIT = 8;

/**
 * Tasks whose title, labels (`#work`) or notes contain every term: open ones first, soonest first.
 * **A task's number finds it first**: "T-12" (or "t12", "#T-12", or just "12") puts that task at the
 * top, ahead of tasks that only mention the number. Nothing before a query is typed, and nothing for
 * someone with no tasks. Opening one shows it in its sheet on the Tasks page.
 */
export function useTasksSection({ query: q, terms }: SearchInput): SearchSection {
  const { tasks, timeZone } = useTasks();
  const matches = useMemo(() => {
    if (!q) return [];
    const now = Date.now();
    // The whole query as a number: "T-12", or the digits alone.
    const named = parseTaskRef(q) ?? (/^\d{1,7}$/.test(q.trim()) ? Number(q.trim()) : null);
    const found = tasks.filter((task) => {
      if (task.number === named) return false;
      const text = `${task.title}\n${task.labels.map((l) => `#${l}`).join(" ")}\n${task.notes}`.toLowerCase();
      // A term that is a reference ("t-12" among other words) names its task, and not T-120.
      return terms.every((term) => parseTaskRef(term) === task.number || text.includes(term));
    });
    const first = named === null ? [] : tasks.filter((task) => task.number === named);
    // Then the List's own order: overdue, today, …, no date, then done.
    return [...first, ...groupTasks(found, now, timeZone).flatMap((g) => g.tasks)].slice(0, TASK_LIMIT).map((task) => {
      const when = taskWhen(task);
      return { task, when: when ? whenLabelFull(when.at, when.allDay, now, timeZone) : "", late: taskIsLate(task, now, timeZone) };
    });
  }, [q, terms, tasks, timeZone]);

  return {
    id: "tasks",
    label: "Tasks",
    summary: matches.length > 0 ? `${matches.length} ${matches.length === 1 ? "task" : "tasks"}` : undefined,
    options: matches.map(({ task }) => ({ key: `task:${task.id}`, open: () => openAppPath(taskPath(task.id)) })),
    render: (optionProps) =>
      matches.map(({ task, when, late }) => {
        const props = optionProps(`task:${task.id}`);
        const done = isClosed(task);
        return (
          <div key={task.id} {...props} className={`chat-search-task${done ? " is-done" : ""}${props.className ? ` ${props.className}` : ""}`} data-kind="chat">
            {done ? <CircleCheck size={15} aria-label="Done" /> : <Circle size={15} aria-label="Open" />}
            <span className="chat-search-title-text"><span className="task-number">{formatTaskRef(task)}</span><Highlighted text={task.title} terms={terms} /></span>
            {task.labels.slice(0, 2).map((label) => (
              <span key={label} className="skill-badge skill-badge--muted">#<Highlighted text={label} terms={terms.map((t) => t.replace(/^#/, "")).filter(Boolean)} /></span>
            ))}
            {when && <span className={`chat-search-when${late ? " is-late" : ""}`}>{when}</span>}
          </div>
        );
      }),
  };
}

// ── Notes (GET /notes/search) ────────────────────────────────────────────

interface NotesSectionInput extends SearchInput {
  /** Open a note on the Notes page, at a line when an excerpt was chosen. */
  onOpenNote: (path: string, line?: number) => void;
}

/**
 * Notes in the vault whose title, name, aliases, headings, tags or text match, with the lines that
 * do. Nothing before a query is typed, and nothing at all for someone who keeps no notes: the
 * server answers an empty vault without creating one.
 */
export function useNotesSection({ query: q, terms, onOpenNote }: NotesSectionInput): SearchSection {
  const [result, setResult] = useState<{ query: string; hits: NoteSearchHit[] } | null>(null);

  useEffect(() => {
    if (!q) return;
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      searchNotes(q, controller.signal)
        .then((hits) => {
          if (!cancelled) setResult({ query: q, hits });
        })
        // Notes that can't be searched just now are left out; chats and agents still answer.
        .catch(() => {
          if (!cancelled) setResult({ query: q, hits: [] });
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [q]);

  const hits = q && result ? result.hits : [];
  const folderOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
  return {
    id: "notes",
    label: "Notes",
    // Not `pending`: the dialog's spinner is the chats'; notes arrive under them without holding it.
    summary: hits.length > 0 ? `${hits.length} ${hits.length === 1 ? "note" : "notes"}` : undefined,
    options: hits.flatMap((hit) =>
      hit.excerpts.length > 0 && !hit.titleMatch
        ? hit.excerpts.map((excerpt) => ({ key: `note:${hit.path}:${excerpt.line}`, open: () => onOpenNote(hit.path, excerpt.line) }))
        : [{ key: `note:${hit.path}`, open: () => onOpenNote(hit.path) }, ...hit.excerpts.map((excerpt) => ({ key: `note:${hit.path}:${excerpt.line}`, open: () => onOpenNote(hit.path, excerpt.line) }))],
    ),
    render: (optionProps) =>
      hits.map((hit) => {
        // Its file name, as the Notes tree shows it (the title, a heading or front matter `title`, can be anything).
        const name = noteName(hit.path);
        const heading = (
          <>
            <NotebookPen size={15} aria-hidden="true" />
            <span className="chat-search-title-text" title={hit.title !== name ? hit.title : undefined}>
              <Highlighted text={name} terms={terms} />
            </span>
            {folderOf(hit.path) && <span className="chat-search-when">{folderOf(hit.path)}</span>}
          </>
        );
        return (
          <section key={hit.path} className="chat-search-hit">
            {/* Found by its name: the note itself is the thing to open. Found by its text: the lines are. */}
            {hit.excerpts.length === 0 || hit.titleMatch ? (
              <div {...optionProps(`note:${hit.path}`)} data-kind="chat">{heading}</div>
            ) : (
              <div className="chat-search-heading">{heading}</div>
            )}
            {hit.excerpts.map((excerpt) => (
              <div key={excerpt.line} {...optionProps(`note:${hit.path}:${excerpt.line}`)} data-kind="message">
                <TextQuote size={13} aria-hidden="true" />
                <span className="chat-search-snippet-text">
                  <Highlighted text={excerpt.text} terms={terms} />
                </span>
              </div>
            ))}
          </section>
        );
      }),
  };
}
