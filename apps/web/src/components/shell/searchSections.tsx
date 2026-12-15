import React, { useEffect, useMemo, useState } from "react";
import { MessageSquare, MessagesSquare, NotebookPen, PenLine, TextQuote } from "lucide-react";
import { noteName, type NoteSearchHit } from "@rye/shared";
import type { AgentRecord, ChatRecord } from "../../utils/types";
import { useAgents } from "../../contexts/AgentContext";
import AgentAvatar from "../agents/AgentAvatar";
import { kindClient, kindOf } from "../../chat/kinds";
import { ChatStatusMarks, useCodeActivityByChat } from "./ChatStatus";
import { clockOptions } from "../../utils/clock";
import { Circle, CircleCheck } from "lucide-react";
import { formatTaskRef, groupTasks, isClosed, parseTaskRef, taskIsLate, taskWhen, type Task } from "@rye/shared";
import { boardPath, openAppPath, taskPath } from "../../utils/routes";
import { LayoutDashboard } from "lucide-react";
import { useBoards } from "../../utils/boardsApi";
import { searchTasksWithComments, useSearchTaskComments, useTasks, whenLabelFull, type TaskCommentMatch } from "../../utils/tasksApi";
import { findQuery, type SearchTabId } from "./searchTabs";

/*
 * What the search dialog (ChatSearch.tsx) can find, one "section" per kind of thing.
 *
 * To make a new kind searchable (artifacts, SOPs, ...):
 *   1. Write a `useXxxSection(input)` hook here that returns a `SearchSection`: its rows as `options`
 *      (each knows how to open itself) and a `render` that draws them. Match in the browser like agents do,
 *      or fetch like chats do and report `pending` / `error`. Give it its `tab`, and honour `full` (its own
 *      tab is chosen: more rows, and what to list before anything is typed).
 *   2. Call it in ChatSearch.tsx and add the result to its `sections` array, at the position it should be drawn,
 *      and its tab to `searchTabs` (searchTabs.ts).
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
  /** The type tab that shows this section on its own; without one it is shown under All only. */
  tab?: SearchTabId;
  /** A muted line under the rows when some were left out: with `tab`, it switches to that tab. */
  more?: { text: string; tab?: SearchTabId };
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
  /** The section's own tab is chosen: it lists more, and may list something before a query is typed. */
  full?: boolean;
}

/** "3 more agents", or with a tab "Showing the first 50…" when the section's own tab can't show the rest either. */
function moreLine(left: number, one: string, many: string, tab: SearchTabId, full: boolean | undefined, limit: number): SearchSection["more"] {
  if (left <= 0) return undefined;
  if (full) return { text: `Showing the first ${limit}. Add words to narrow it.` };
  return { text: `${left} more ${left === 1 ? one : many}`, tab };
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

/** Rows under All, and under the section's own tab (`full`). */
const RECENT_COUNT = { all: 8, full: 30 };
const ATTENTION_COUNT = { all: 5, full: 20 };
const CHAT_HITS = { all: 30, full: 50 };
/** How long typing has to pause before a search is sent. */
const SEARCH_DEBOUNCE_MS = 250;

interface ChatSectionInput extends SearchInput {
  /** All chats, newest first; shown as "Recent" before anything is typed. */
  chats: ChatRecord[];
  /** Display name for a chat that belongs to an agent (its title is the agent's name). */
  agentName: (agentId: string) => string | undefined;
  /**
   * Open a chat, at a particular message when a message excerpt was chosen, with `find` (the query as plain text) to
   * open the chat's find bar on it there.
   */
  onOpen: (chatId: string, messageIndex?: number, find?: string) => void;
  /** Chats being worked in (here, in another tab, on the server): their rows show the spinner, as in the sidebar. */
  runningChatIds?: ReadonlySet<string>;
}

const NONE: ReadonlySet<string> = new Set();

/**
 * Before anything is typed, chats waiting on the user ("Needs attention": a question or approval open, as the
 * sidebar's waiting ring shows) and then recent chats; once there is a query, chats and messages matching it,
 * ranked by the server.
 */
export function useChatSection({ query: q, terms, full, chats, agentName, onOpen, runningChatIds = NONE }: ChatSectionInput): SearchSection[] {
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
      // Always as many as the Chats tab shows, so switching to it doesn't search again.
      fetch(`/chat/search?q=${encodeURIComponent(q)}&limit=${CHAT_HITS.full}`, { signal: controller.signal })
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

  const byRecent = useMemo(() => [...chats].sort((a, b) => b.updatedAt - a.updatedAt), [chats]);
  // The same test as the sidebar's waiting ring (ChatStatusMarks): a question or approval open and nothing running,
  // or a code session waiting for an approval.
  const waitingIds = useMemo(
    () => new Set(byRecent.filter((c) => (Boolean(c.pendingPrompt) && !runningChatIds.has(c.id)) || (kindOf(c) === "code" && codeActivity.get(c.id) === "needs_approval")).map((c) => c.id)),
    [byRecent, runningChatIds, codeActivity],
  );

  if (!q) {
    const size = full ? "full" : "all";
    const waiting = byRecent.filter((c) => waitingIds.has(c.id));
    const attention = waiting.slice(0, ATTENTION_COUNT[size]);
    // A chat already under "Needs attention" isn't listed twice.
    const others = byRecent.filter((c) => !waitingIds.has(c.id));
    const recent = others.slice(0, RECENT_COUNT[size]);
    const row = (chat: ChatRecord, optionProps: OptionProps) => (
      <div key={chat.id} {...optionProps(`chat:${chat.id}`)} data-kind="chat">
        {chatIcon(chat.agentId, chat.id)}
        <span className="chat-search-title-text">{(chat.agentId && agentName(chat.agentId)) || chat.title}</span>
        {marks(chat.id)}
        <span className="chat-search-when">{when(chat.updatedAt)}</span>
      </div>
    );
    return [
      {
        id: "attention",
        label: "Needs attention",
        tab: "chats",
        options: attention.map((chat) => ({ key: `chat:${chat.id}`, open: () => onOpen(chat.id) })),
        render: (optionProps) => attention.map((chat) => row(chat, optionProps)),
        more: moreLine(waiting.length - attention.length, "chat waiting", "chats waiting", "chats", full, ATTENTION_COUNT.full),
      },
      {
        id: "chats",
        label: "Recent",
        tab: "chats",
        options: recent.map((chat) => ({ key: `chat:${chat.id}`, open: () => onOpen(chat.id) })),
        render: (optionProps) => recent.map((chat) => row(chat, optionProps)),
        // Before a query, "more" in the Chats tab means older chats: searching finds them.
        more: full && others.length > recent.length ? { text: `The ${recent.length} most recent. Type to search every chat.` } : undefined,
      },
    ];
  }

  const found = failed || !result ? [] : result.hits;
  const limit = full ? CHAT_HITS.full : CHAT_HITS.all;
  const hits = found.slice(0, limit);
  const pending = !failed && (!result || result.query !== q);
  return [{
    id: "chats",
    label: "Chats",
    tab: "chats",
    pending,
    error: failed ? "Chat search isn't available right now." : undefined,
    summary: hits.length > 0 ?`${hits.length} ${hits.length === 1 ? "chat" : "chats"}` : undefined,
    // The server answers at most CHAT_HITS.full: a full answer may have left some out.
    more: full ? (found.length >= CHAT_HITS.full ? { text: `Showing the first ${CHAT_HITS.full}. Add words to narrow it.` } : undefined) : moreLine(found.length - hits.length, "chat", "chats", "chats", false, limit),
    // A chat that matched on its title alone is one row; otherwise each matching message is a row.
    options: hits.flatMap((hit) =>
      hit.matches.length > 0
        ? hit.matches.map((match) => ({ key: `chat:${hit.chatId}:${match.index}`, open: () => onOpen(hit.chatId, match.index, findQuery(q)) }))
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
  }];
}

// ── Custom agents (matched in the browser) ───────────────────────────────

const AGENT_LIMIT = { all: 8, full: 50 };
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

/**
 * Custom agents whose name, handle, description or instructions contain the query. Before a query is typed, nothing
 * under All, and every agent by name under its own tab.
 */
export function useAgentSection({ query: q, terms, full, onOpenAgent }: AgentSectionInput): SearchSection {
  const { agents } = useAgents();
  const limit = full ? AGENT_LIMIT.full : AGENT_LIMIT.all;
  const found = useMemo(() => {
    if (!agents) return [];
    if (!q) return full ? [...agents].sort((a, b) => a.name.localeCompare(b.name)).map((agent) => ({ agent, score: 0, detail: agent.description })) : [];
    return agents
      .map((agent) => matchAgent(agent, terms))
      .filter((m): m is AgentMatch => m !== null)
      .sort((a, b) => b.score - a.score || a.agent.name.localeCompare(b.agent.name));
  }, [q, terms, agents, full]);
  const matches = found.slice(0, limit);

  return {
    id: "agents",
    label: "Agents",
    tab: "agents",
    more: moreLine(found.length - matches.length, "agent", "agents", "agents", full, limit),
    summary: q && matches.length > 0 ? `${matches.length} ${matches.length === 1 ? "agent" : "agents"}` : undefined,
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

const TASK_LIMIT = { all: 8, full: 50 };

/**
 * With "Search task comments" on (Settings → General → Search), the tasks the server finds through their comments
 * (`GET /tasks/?q=…&comments=1`), each with the comment that did it. Nothing while it is off.
 */
function useTaskCommentHits(q: string, on: boolean): { query: string; hits: Array<{ task: Task; match: TaskCommentMatch }> } | null {
  const [result, setResult] = useState<{ query: string; hits: Array<{ task: Task; match: TaskCommentMatch }> } | null>(null);
  useEffect(() => {
    if (!q || !on) return;
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      searchTasksWithComments(q, controller.signal)
        .then(({ tasks, commentMatches }) => {
          if (cancelled) return;
          const byId = new Map(tasks.map((t) => [t.id, t]));
          setResult({ query: q, hits: commentMatches.flatMap((match) => (byId.has(match.taskId) ? [{ task: byId.get(match.taskId)!, match }] : [])) });
        })
        // Comments that can't be searched just now are left out; titles and notes still match here.
        .catch(() => { if (!cancelled) setResult({ query: q, hits: [] }); });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [q, on]);
  return on ? result : null;
}

/**
 * Tasks whose title, labels (`#work`) or notes contain every term: open ones first, soonest first.
 * **A task's number finds it first**: "T-12" (or "t12", "#T-12", or just "12") puts that task at the
 * top, ahead of tasks that only mention the number. With "Search task comments" on, tasks found only through
 * their comments follow, each with the comment's line under its title. Before a query is typed, nothing under All,
 * and the open tasks in the List's order under its own tab; nothing at all for someone with no tasks. Opening one
 * shows it in its sheet on the Tasks page.
 */
export function useTasksSection({ query: q, terms, full }: SearchInput): SearchSection {
  const { tasks, timeZone } = useTasks();
  const { agentById } = useAgents();
  const searchComments = useSearchTaskComments();
  const commentHits = useTaskCommentHits(q, searchComments);
  const limit = full ? TASK_LIMIT.full : TASK_LIMIT.all;
  const found = useMemo(() => {
    const now = Date.now();
    const row = (task: Task, comment?: TaskCommentMatch) => {
      const when = taskWhen(task);
      return { task, comment, when: when ? whenLabelFull(when.at, when.allDay, now, timeZone) : "", late: taskIsLate(task, now, timeZone) };
    };
    if (!q) return full ? groupTasks(tasks.filter((task) => !isClosed(task)), now, timeZone).flatMap((g) => g.tasks).map((task) => row(task)) : [];
    // The whole query as a number: "T-12", or the digits alone.
    const named = parseTaskRef(q) ?? (/^\d{1,7}$/.test(q.trim()) ? Number(q.trim()) : null);
    const matched = tasks.filter((task) => {
      if (task.number === named) return false;
      const text = `${task.title}\n${task.labels.map((l) => `#${l}`).join(" ")}\n${task.notes}`.toLowerCase();
      // A term that is a reference ("t-12" among other words) names its task, and not T-120.
      return terms.every((term) => parseTaskRef(term) === task.number || text.includes(term));
    });
    const first = named === null ? [] : tasks.filter((task) => task.number === named);
    // Then the List's own order: overdue, today, …, no date, then done.
    const own = [...first, ...groupTasks(matched, now, timeZone).flatMap((g) => g.tasks)];
    // Found through a comment, after those (they arrive later, so they never push a row already shown).
    const ownIds = new Set(own.map((t) => t.id));
    const byComment = commentHits?.query === q ? commentHits.hits.filter((h) => !ownIds.has(h.task.id)) : [];
    const local = new Map(tasks.map((t) => [t.id, t]));
    const commentRows = groupTasks(byComment.map((h) => local.get(h.task.id) ?? h.task), now, timeZone)
      .flatMap((g) => g.tasks)
      .map((task) => row(task, byComment.find((h) => h.task.id === task.id)!.match));
    return [...own.map((task) => row(task)), ...commentRows];
  }, [q, terms, tasks, timeZone, full, commentHits]);
  const matches = found.slice(0, limit);
  const commentPending = Boolean(q) && searchComments && commentHits?.query !== q;
  const author = (id: string) => (id === "user" ? "You" : id === "rye" ? "Rye" : agentById.get(id)?.name ?? "An agent");

  return {
    id: "tasks",
    label: "Tasks",
    tab: "tasks",
    // Only while nothing is shown: the rows already matched stay as they are, and the empty state says "Searching…".
    pending: commentPending && matches.length === 0,
    more: moreLine(found.length - matches.length, "task", "tasks", "tasks", full, limit),
    summary: q && matches.length > 0 ? `${matches.length} ${matches.length === 1 ? "task" : "tasks"}` : undefined,
    options: matches.map(({ task }) => ({ key: `task:${task.id}`, open: () => openAppPath(taskPath(task.id)) })),
    render: (optionProps) =>
      matches.map(({ task, comment, when, late }) => {
        const props = optionProps(`task:${task.id}`);
        const done = isClosed(task);
        return (
          <div key={task.id} {...props} className={`chat-search-task${done ? " is-done" : ""}${comment ? " has-comment" : ""}${props.className ? ` ${props.className}` : ""}`} data-kind="chat">
            {done ? <CircleCheck size={15} aria-label="Done" /> : <Circle size={15} aria-label="Open" />}
            <span className="chat-search-title-text"><span className="task-number">{formatTaskRef(task)}</span><Highlighted text={task.title} terms={terms} /></span>
            {task.labels.slice(0, 2).map((label) => (
              <span key={label} className="skill-badge skill-badge--muted">#<Highlighted text={label} terms={terms.map((t) => t.replace(/^#/, "")).filter(Boolean)} /></span>
            ))}
            {when && <span className={`chat-search-when${late ? " is-late" : ""}`}>{when}</span>}
            {comment && (
              // Found by what someone wrote in its comments: who, and the line that matched.
              <span className="chat-search-task-comment">
                <span className="chat-search-role">{author(comment.author)}:</span>
                <Highlighted text={comment.line} terms={terms} />
              </span>
            )}
          </div>
        );
      }),
  };
}

// ── Boards (matched in the browser) ──────────────────────────────────────

const BOARD_LIMIT = { all: 6, full: 50 };

/** Boards whose title holds every word; under its own tab before a query, every board, newest first. */
export function useBoardsSection({ query: q, terms, full }: SearchInput): SearchSection {
  const { boards } = useBoards();
  const limit = full ? BOARD_LIMIT.full : BOARD_LIMIT.all;
  const found = useMemo(() => {
    if (!boards) return [];
    if (!q) return full ? boards : [];
    return boards.filter((b) => terms.every((t) => b.title.toLowerCase().includes(t)));
  }, [boards, q, terms, full]);
  const matches = found.slice(0, limit);
  return {
    id: "boards",
    label: "Boards",
    tab: "boards",
    more: moreLine(found.length - matches.length, "board", "boards", "boards", full, limit),
    summary: q && matches.length > 0 ? `${matches.length} ${matches.length === 1 ? "board" : "boards"}` : undefined,
    options: matches.map((b) => ({ key: `board:${b.id}`, open: () => openAppPath(boardPath(b.id)) })),
    render: (optionProps) =>
      matches.map((b) => (
        <div key={b.id} {...optionProps(`board:${b.id}`)} data-kind="chat">
          <LayoutDashboard size={15} aria-hidden="true" />
          <span className="chat-search-title-text"><Highlighted text={b.title} terms={terms} /></span>
          <span className="chat-search-when">{b.cardCount} card{b.cardCount === 1 ? "" : "s"}</span>
        </div>
      )),
  };
}

// ── Notes (GET /notes/search) ────────────────────────────────────────────

const NOTE_HITS = { all: 12, full: 50 };

interface NotesSectionInput extends SearchInput {
  /** Open a note on the Notes page, at a line when an excerpt was chosen, with its find bar open on `find` there. */
  onOpenNote: (path: string, line?: number, find?: string) => void;
}

/**
 * Notes in the vault whose title, name, aliases, headings, tags or text match, with the lines that
 * do. Nothing before a query is typed, and nothing at all for someone who keeps no notes: the
 * server answers an empty vault without creating one.
 */
export function useNotesSection({ query: q, terms, full, onOpenNote }: NotesSectionInput): SearchSection {
  const [result, setResult] = useState<{ query: string; hits: NoteSearchHit[] } | null>(null);

  useEffect(() => {
    if (!q) return;
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      // As many as the Notes tab shows, so switching to it doesn't search again; All shows the first few.
      fetch(`/notes/search?q=${encodeURIComponent(q)}&limit=${NOTE_HITS.full}`, { signal: controller.signal })
        .then((res) => (res.ok ? (res.json() as Promise<{ hits: NoteSearchHit[] }>) : Promise.reject(new Error(`HTTP ${res.status}`))))
        .then(({ hits }) => {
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

  const all = q && result ? result.hits : [];
  const hits = all.slice(0, full ? NOTE_HITS.full : NOTE_HITS.all);
  const folderOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
  return {
    id: "notes",
    label: "Notes",
    tab: "notes",
    // In its own tab the spinner and "Searching…" are the notes'; under All they arrive under the chats without holding it.
    pending: full && Boolean(q) && (!result || result.query !== q),
    more: full
      ? (all.length >= NOTE_HITS.full ? { text: `Showing the first ${NOTE_HITS.full}. Add words to narrow it.` } : undefined)
      : moreLine(all.length - hits.length, "note", "notes", "notes", false, NOTE_HITS.all),
    summary: hits.length > 0 ? `${hits.length} ${hits.length === 1 ? "note" : "notes"}` : undefined,
    options: hits.flatMap((hit) =>
      hit.excerpts.length > 0 && !hit.titleMatch
        ? hit.excerpts.map((excerpt) => ({ key: `note:${hit.path}:${excerpt.line}`, open: () => onOpenNote(hit.path, excerpt.line, findQuery(q)) }))
        : [{ key: `note:${hit.path}`, open: () => onOpenNote(hit.path) }, ...hit.excerpts.map((excerpt) => ({ key: `note:${hit.path}:${excerpt.line}`, open: () => onOpenNote(hit.path, excerpt.line, findQuery(q)) }))],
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
