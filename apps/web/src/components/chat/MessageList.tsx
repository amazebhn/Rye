import { flushSync } from "react-dom";
import React, {
  useCallback,
  useEffect,
  useRef,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { effortLabel, mergePiiStats, piiMaskedLine, type PendingPrompt, type PiiTurnStats } from "@rye/shared";
import type { MessageMeta, RenderMessage } from "../../utils/types";
import { isDenial, permissionOutcome } from "../../utils/approval";
import { formatModelName } from "../../utils/modelNames";
import { useKeepInView } from "../../utils/keepInView";
import ActivityTimeline from "./ActivityTimeline";
import PromptWidget from "./PromptWidget";
import ChatLink from "./ChatLink";
import CodeBlock from "./CodeBlock";
import MarkdownTable from "./MarkdownTable";
import { ChartSessionContext } from "./ChartBlock";
import ArtifactCard, { artifactRefs } from "../artifacts/ArtifactCard";
import CodeSessionCard, { codeSessionRefs } from "../code/CodeSessionCard";
import TableFrame from "../shared/TableFrame";
import ResultDataGrid from "../results/ResultDataGrid";
import AgentAvatar from "../agents/AgentAvatar";
import AgentHoverCard, { AgentMentionPill, AgentMentionText } from "../agents/AgentHoverCard";
import { StepContext } from "./stepContext";
import { sentCommandSpan } from "../../utils/slashCommands";
import AttachmentChips from "./AttachmentChips";
import SelectionActions, { clipRangeTo, type SelectionAction } from "../shared/SelectionActions";
import { ListPlus, Pin } from "lucide-react";
import PinToBoardMenu, { pickBoardFor, selectionCard, useBoardPin, type PinWhat } from "../board/PinToBoard";
import { addAsTask, AddAsTaskButton, TaskSourceContext } from "../tasks/addAsTask";
import { remarkTaskRefs, TASK_REF_ATTR } from "../tasks/TaskRefPill";
import type { AttachmentRef, ContextRef, QuoteSource } from "../../utils/attachments";
import MessageEditor from "./MessageEditor";
import { LINK_KIND_ATTR, LINK_TARGET_ATTR, RefPill, RefText, remarkContextLinks, ReplyTaskRef } from "./RefPill";
import { BiteMark, useRemarkBites } from "./BiteMark";
import { ScanText } from "lucide-react";
import { looksLikeIdentifier } from "@rye/shared";
import { openBiteEditor } from "../../utils/bitesApi";
import { BITE_ATTR, BITE_VALUE_ATTR } from "../../utils/biteView";
import { addContextToChat, quoteRef } from "../../utils/contextRefs";
import { useAgents } from "../../contexts/AgentContext";
import {
  ArrowDown,
  MessageSquarePlus,
  Check,
  CircleAlert,
  Copy,
  CornerDownRight,
  Info,
  Pencil,
  RotateCcw,
  Pause,
  Play,
  X,
  Zap,
} from "lucide-react";
import { openAppPath, settingsPath } from "../../utils/routes";
import { openQuickChat } from "../../utils/quickChat";
import { clockOptions } from "../../utils/clock";
import { copyTableLabel, domTableCells, tableText, uniqueColumnNames } from "../../utils/tableCopy";
import { readTableCopyFormat, useTableCopyFormat } from "../../utils/tablePrefs";
import { clearFind, paintFind, type FindTarget } from "./findHighlight";

// Distance from the bottom that still counts as "at the latest message".
const NEAR_BOTTOM_PX = 80;
/** Messages drawn when a chat opens, and added each time the reader reaches the top. */
const WINDOW_MESSAGES = 60;
/** How close to the top (px) the reader gets before earlier messages are added. */
const NEAR_TOP_PX = 600;

/**
 * A sent message's text: a command it starts with ("/goal …") coloured as the composer coloured it, the rest with its
 * agent pills. Not in a code session (`StepContext`), whose engine reads "/goal" as plain text.
 */
function UserMessageText({ text }: { text: string }) {
  const inCode = React.useContext(StepContext) !== null;
  // A code session's engine reads the text as written, so its messages show it that way.
  if (inCode) return <AgentMentionText text={text} />;
  const span = sentCommandSpan(text);
  if (!span) return <RefText text={text} />;
  return (
    <>
      {text.slice(0, span.start)}
      <span className="user-command">{text.slice(span.start, span.end)}</span>
      <RefText text={text.slice(span.end)} />
    </>
  );
}

function TypingIndicator() {
  return (
    <div
      className="typing-indicator"
      role="status"
      aria-label="Assistant is responding"
    >
      <span />
      <span />
      <span />
    </div>
  );
}

const PROVIDER_NAMES: Record<string, string> = {
  "github-copilot": "GitHub Copilot",
  ollama: "Ollama",
  claude: "Claude",
};
const STATUS_LABELS: Record<NonNullable<MessageMeta["status"]>, string> = {
  done: "Completed",
  stopped: "Stopped",
  error: "Failed",
};

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

// Single replies usually cost fractions of a cent, so "<$0.01" would hide the useful part.
function formatReplyCost(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd < 0.0001) return "<$0.0001";
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

// A failed run's partial answer and error. Older chats stored the error inside the content.
function runFailure(msg: RenderMessage): { answer: string; error: string } | null {
  if (msg.meta?.status !== "error") return null;
  if (msg.meta.error) return { answer: msg.content, error: msg.meta.error };
  const marker = msg.content.lastIndexOf("**Error:** ");
  if (marker !== -1) {
    return { answer: msg.content.slice(0, marker).trim(), error: msg.content.slice(marker + 11).trim() };
  }
  if (msg.content.startsWith("Error: ")) return { answer: "", error: msg.content.slice(7) };
  return { answer: msg.content, error: "The response failed." };
}

interface ErrorInfo {
  title: string;
  description: string;
  // Raw error text, shown small when the description is a rewrite of it.
  technical?: string;
}

function errorInfo(error: string): ErrorInfo {
  // The backend already explains content-filter blocks in plain language.
  if (/content.?filter/i.test(error)) {
    return {
      title: "Blocked by content filter.",
      description: error.replace(/^Copilot's content filter blocked this response\.\s*/, "") || "Copilot didn't say why.",
    };
  }
  if (/\b(401|403)\b|auth|unauthori[sz]ed|forbidden/i.test(error)) {
    const service = /^Claude:|\/login/.test(error) ? "Claude Code" : "GitHub Copilot";
    return { title: "Couldn't authenticate.", description: `Check that ${service} is signed in.`, technical: error };
  }
  if (/\b429\b|rate.?limit/i.test(error)) {
    return { title: "Rate limited.", description: "Try again in a moment.", technical: error };
  }
  if (/network|fetch|ECONN|timed? ?out|connection/i.test(error)) {
    return { title: "Connection lost.", description: "The reply was cut off before it finished.", technical: error };
  }
  return { title: "Something went wrong.", description: error };
}

function ErrorCard({ error, onRetry }: { error: string; onRetry?: () => void }) {
  const { title, description, technical } = errorInfo(error);
  const [showDetails, setShowDetails] = useState(false);
  return (
    <div className="error-notice">
      <CircleAlert size={14} className="error-notice-icon" aria-hidden="true" />
      <div className="error-notice-text">
        <span className="error-notice-title">{title}</span> {description}
        {technical && (
          <>
            {" "}
            <button
              type="button"
              className="error-notice-details-toggle"
              aria-expanded={showDetails}
              onClick={() => setShowDetails((v) => !v)}
            >
              {showDetails ? "Hide details" : "Details"}
            </button>
            {showDetails && <code className="error-notice-technical">{technical}</code>}
          </>
        )}
      </div>
      {onRetry && (
        <button type="button" className="error-notice-retry" onClick={onRetry}>
          <RotateCcw size={13} aria-hidden="true" />
          Retry
        </button>
      )}
    </div>
  );
}

/**
 * The line above a reply from an agent the user didn't ask for by name: auto-routing, a hand-off, or an added
 * reply. A tag or the agent's own chat needs no explanation, so they have none.
 */
const ROUTED_NOTES: Partial<Record<NonNullable<MessageMeta["routed"]>, (name: string) => string>> = {
  auto: (name) => `Routed to ${name} automatically.`,
  handoff: (name) => `${name} was tagged in the reply above.`,
  "follow-up": (name) => `${name} added a reply.`,
};

/** Tools that end the turn on a question or proposal for the user: what the step wrote before one is its lead-in. */
const ASKING_TOOLS = new Set(["ask_user_tool", "add_mcp_server_tool", "start_code_session_tool"]);

/**
 * How much of a step's text is kept off screen while it streams, in case it is only the lead-in to a tool call
 * ("Let me check the orders table."). A call that opens inside this much text takes it straight under its step, so
 * the reply never shows a sentence and then swaps it for the step (the user asked for a short delay over that
 * shift). Longer text is an answer, or a long lead-in, and is shown from here on; a step that ends sooner (a short
 * answer, a question) shows at once when it does. About one or two sentences: under a second on a fast model.
 * Display only: voice mode and the stored message get every token as it arrives.
 */
const LEAD_IN_HOLD_CHARS = 160;

function isHeldLeadIn(msg: RenderMessage): boolean {
  return (msg.toolCalls ?? []).length === 0 && msg.content.length < LEAD_IN_HOLD_CHARS;
}

/** `MessageMeta.routed` in the reply's details. */

const ROUTED_LABELS: Record<NonNullable<MessageMeta["routed"]>, string> = {
  chat: "This is its chat",
  tag: "You tagged it",
  auto: "Auto-routed (Settings → Agents)",
  continue: "It answered last, so it kept the conversation",
  handoff: "Tagged by the previous reply",
  "follow-up": "Added a reply (Settings → Agents)",
};

/**
 * A reply's PII-mode rows for its details card: how many values were hidden from the model, by type; how many were
 * caught late (masked from then on, but the model had seen them); tokens the model wrote that Rye never issued; and
 * anything sent unchecked under "send and warn".
 */
function piiRows(pii: PiiTurnStats): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  rows.push(["PII mode", pii.local ? "Not masked: the model runs on this machine" : piiMaskedLine(pii) || "Nothing needed masking"]);
  if (!pii.local) {
    rows.push(["Late catches", pii.lateCatches === 0 ? "0" : `${pii.lateCatches} (masked now; the model saw ${pii.lateCatches === 1 ? "it" : "them"} once)`]);
    rows.push(["Invented tokens", pii.invented.length === 0 ? "0" : `${pii.invented.length}: ${pii.invented.slice(0, 3).join(", ")}${pii.invented.length > 3 ? "…" : ""}`]);
  }
  if (pii.warnings.length > 0) rows.push(["Warnings", pii.warnings.join(" ")]);
  return rows;
}

function MessageInfo({
  meta,
  toolCallCount,
  pauses,
}: {
  meta: MessageMeta;
  toolCallCount: number;
  pauses: number;
}) {
  const cardId = React.useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLSpanElement>(null);
  const [active, setActive] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; placement: "below" | "above" } | null>(null);

  // Fixed coordinates escape the scrolling list's clipping, so the card draws over the composer.
  const place = useCallback(() => {
    const button = buttonRef.current;
    const card = cardRef.current;
    if (!button || !card) return;
    const b = button.getBoundingClientRect();
    const gap = 8;
    const margin = 12;
    const below = window.innerHeight - b.bottom - gap - margin;
    const above = b.top - gap - margin;
    const placement = below >= card.offsetHeight || below >= above ? "below" : "above";
    setPos({
      placement,
      top: placement === "below" ? b.bottom + gap : Math.max(margin, b.top - gap - card.offsetHeight),
      left: Math.max(margin, Math.min(b.left, window.innerWidth - card.offsetWidth - margin)),
    });
  }, []);

  // When neither side has room for the whole card, the side picked still spills: keep it on screen.
  useKeepInView(cardRef, active && pos !== null, 12);

  useLayoutEffect(() => {
    if (!active) return;
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [active, place]);

  const rows: Array<[string, string]> = [];
  // Why an agent, not Rye, wrote this reply: so one turning up in a plain chat can be traced to its cause.
  if (meta.routed) rows.push(["Answered by agent", ROUTED_LABELS[meta.routed]]);
  if (meta.model) {
    const provider = meta.provider
      ? (PROVIDER_NAMES[meta.provider] ?? meta.provider)
      : undefined;
    rows.push([
      "Model",
      formatModelName(meta.model) + (provider ? ` · ${provider}` : ""),
    ]);
  }
  // A task run's reasoning effort, from the task's priority; absent everywhere else (the model's default).
  if (meta.effort) {
    const effort = effortLabel(meta.effort);
    rows.push(["Effort", effort.charAt(0).toUpperCase() + effort.slice(1)]);
  }
  if (meta.finishedAt)
    rows.push([
      "Response time",
      formatDuration(meta.finishedAt - meta.startedAt),
    ]);
  if (meta.firstTokenAt)
    rows.push([
      "First output",
      formatDuration(meta.firstTokenAt - meta.startedAt),
    ]);
  if (meta.inputTokens !== undefined || meta.outputTokens !== undefined) {
    rows.push([
      "Tokens",
      `${(meta.inputTokens ?? 0).toLocaleString()} in · ${(meta.outputTokens ?? 0).toLocaleString()} out`,
    ]);
  }
  if (meta.llmCalls) rows.push(["Model calls", String(meta.llmCalls)]);
  if (meta.costUsd !== undefined || meta.unpricedCalls) {
    const priced = meta.costUsd !== undefined;
    rows.push([
      "Est. cost",
      !priced
        ? "No pricing"
        : formatReplyCost(meta.costUsd!) + (meta.unpricedCalls ? " + unpriced" : ""),
    ]);
  }
  if (toolCallCount > 0) rows.push(["Tool calls", String(toolCallCount)]);
  if (pauses > 0)
    rows.push(["Paused for input", pauses === 1 ? "Once" : `${pauses} times`]);
  if (meta.env)
    rows.push(["Environment", meta.env === "default" ? "Default" : meta.env]);
  if (meta.status && meta.status !== "done")
    rows.push(["Status", STATUS_LABELS[meta.status]]);
  // The decision model couldn't pick this reply's tools, so keywords did (the agent may have loaded some itself).
  if (meta.toolPick) rows.push(["Tools", `Picked by keyword: ${meta.toolPick}`]);
  // PII mode: what was kept from the model for this reply (docs/design/pii-mode.md §10).
  if (meta.pii) rows.push(...piiRows(meta.pii));
  rows.push([
    "Sent",
    // Year only when it isn't this year, to keep the value short.
    new Date(meta.startedAt).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      ...(new Date(meta.startedAt).getFullYear() !== new Date().getFullYear() && { year: "numeric" }),
      hour: "numeric",
      minute: "2-digit",
      ...clockOptions(),
    }),
  ]);

  return (
    <span
      className="message-info"
      onPointerEnter={() => setActive(true)}
      onPointerLeave={() => setActive(false)}
      onFocus={() => setActive(true)}
      onBlur={() => setActive(false)}
    >
      <button
        ref={buttonRef}
        type="button"
        className="icon-btn copy message-action"
        aria-label="Message details"
        aria-describedby={cardId}
      >
        <Info size={14} />
      </button>
      <span
        ref={cardRef}
        id={cardId}
        role="tooltip"
        className="message-info-card"
        data-placement={pos?.placement ?? "below"}
        style={pos ? { top: pos.top, left: pos.left } : undefined}
      >
        <dl>
          {rows.map(([label, value]) => (
            <React.Fragment key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </React.Fragment>
          ))}
        </dl>
      </span>
    </span>
  );
}

// One reply's runs read as one: first start to last finish, summed usage, latest model/env/status.
function mergeMeta(segments: RenderMessage[]): MessageMeta | undefined {
  const metas = segments.flatMap((m) => (m.meta ? [m.meta] : []));
  if (metas.length <= 1) return metas[0];
  const first = metas[0];
  const last = metas[metas.length - 1];
  const sum = (key: "inputTokens" | "outputTokens" | "llmCalls" | "costUsd" | "unpricedCalls") =>
    metas.some((m) => m[key] !== undefined)
      ? metas.reduce((n, m) => n + (m[key] ?? 0), 0)
      : undefined;
  return {
    startedAt: first.startedAt,
    routed: first.routed,
    firstTokenAt: first.firstTokenAt,
    finishedAt: last.finishedAt,
    model: last.model,
    provider: last.provider,
    env: last.env,
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    llmCalls: sum("llmCalls"),
    costUsd: sum("costUsd"),
    unpricedCalls: sum("unpricedCalls"),
    status: last.status,
    pii: metas.reduce<PiiTurnStats | undefined>((all, m) => (m.pii ? mergePiiStats(all, m.pii) : all), undefined),
  };
}

// Older chats stored a literal "continue" user turn and appended this notice to the reply text.
const LEGACY_PAUSE = /\s*Reached (?:(\d+) tool-call rounds|tool-call limit)\. Reply \*\*continue\*\* to keep investigating\.\s*$/;

function pauseInfo(msg: RenderMessage): { content: string; paused: boolean; rounds?: number } {
  const legacy = msg.content.match(LEGACY_PAUSE);
  return {
    content: legacy ? msg.content.slice(0, legacy.index) : msg.content,
    paused: Boolean(msg.paused || msg.pause || legacy),
    rounds: msg.pause?.rounds ?? (legacy?.[1] ? Number(legacy[1]) : undefined),
  };
}

const isContinue = (m?: RenderMessage) =>
  m?.role === "user" && (m.kind === "continue" || (!m.kind && /^continue[.!]?$/i.test(m.content.trim())));

// Turns that render inside the reply they extend rather than as a user bubble.
const isInline = (m?: RenderMessage) => Boolean(m?.kind) || isContinue(m);

/**
 * The text "Find in chat" searches in a message, as Markdown (findableText makes it read as drawn): a user's message
 * as sent, a reply's answer (without a legacy pause notice or a stored error). Null for what isn't searched: answers
 * to a question, approvals and Continue, drawn inside the reply. Tool output isn't searched either.
 */
export function messageFindText(msg: RenderMessage): string | null {
  if (msg.role === "user") return isInline(msg) ? null : msg.content;
  return runFailure(msg)?.answer ?? pauseInfo(msg).content;
}

function replyMarkdown(msgs: RenderMessage[]): string {
  return msgs
    .map((m) => {
      if (m.role === "assistant") return (runFailure(m)?.answer ?? pauseInfo(m).content).trim();
      if (isContinue(m)) return "";
      if (m.kind === "approval") return `> ${permissionOutcome(m.content)}`;
      return `> Answered: ${m.content.trim().split("\n").join("\n> ")}`;
    })
    .filter(Boolean)
    .join("\n\n");
}

function PromptAnswer({
  msg,
  inline,
  rounds,
}: {
  msg: RenderMessage;
  inline?: boolean;
  rounds?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  if (isContinue(msg)) {
    return (
      <div className="continue-divider" role="separator" aria-label="Continued">
        <span>Continued{rounds ? ` after ${rounds} rounds` : ""}</span>
      </div>
    );
  }
  const className = `approval-outcome${inline ? " approval-outcome--inline" : ""}`;
  if (msg.kind === "answer") {
    return (
      <div className={`${className} answer-outcome`}>
        <CornerDownRight size={12} aria-hidden="true" />
        <span className="answer-outcome-label">Answered</span>
        <button
          type="button"
          className={`answer-outcome-text${expanded ? " expanded" : ""}`}
          aria-expanded={expanded}
          title={expanded ? undefined : msg.content}
          onClick={() => setExpanded((v) => !v)}
        >
          {msg.content}
        </button>
      </div>
    );
  }
  const denied = isDenial(msg.content);
  return (
    <div className={`${className}${denied ? " denied" : ""}`}>
      {denied ? (
        <X size={12} aria-hidden="true" />
      ) : (
        <Check size={12} aria-hidden="true" />
      )}
      {permissionOutcome(msg.content)}
    </div>
  );
}

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName?: string; hProperties?: Record<string, string>; hChildren?: MarkdownNode[] };
}

const REPLY_MENTION_RE = /(^|[\s(])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,47})\b/g;

/**
 * Mark "@slug" in reply text so it can be drawn as an agent pill (see ReplyMention). Text inside
 * links and code is left alone; whether the slug is a real agent is decided when drawing.
 */
function remarkAgentMentions() {
  return (tree: MarkdownNode) => {
    const visit = (parent: MarkdownNode) => {
      if (parent.type === "link" || parent.type === "linkReference") return;
      const children = parent.children;
      if (!children) return;
      const next: MarkdownNode[] = [];
      for (const node of children) {
        if (node.type !== "text" || !node.value?.includes("@")) {
          visit(node);
          next.push(node);
          continue;
        }
        const text = node.value;
        let last = 0;
        for (const m of text.matchAll(REPLY_MENTION_RE)) {
          const start = (m.index ?? 0) + m[1].length;
          if (start > last) next.push({ type: "text", value: text.slice(last, start) });
          const raw = `@${m[2]}`;
          next.push({
            type: "agentMention",
            value: raw,
            data: { hName: "span", hProperties: { "data-agent-mention": m[2].toLowerCase() }, hChildren: [{ type: "text", value: raw }] },
          });
          last = start + raw.length;
        }
        if (last === 0) next.push(node);
        else if (last < text.length) next.push({ type: "text", value: text.slice(last) });
      }
      parent.children = next;
    };
    visit(tree);
  };
}

/** An "@slug" in a reply: the agent's pill when one has that slug, the plain text otherwise. */
function ReplyMention({ slug, children }: { slug: string; children: React.ReactNode }) {
  const { agentBySlug } = useAgents();
  const agent = agentBySlug.get(slug);
  return agent ? <AgentMentionPill agent={agent} /> : <>{children}</>;
}

function markdownNodeText(node: MarkdownNode): string {
  if (typeof node.value === "string") return node.value;
  return node.children?.map(markdownNodeText).join("") ?? "";
}

/** Attach an immediately preceding Markdown heading to its table element. */
function remarkTableTitles() {
  return (tree: MarkdownNode) => {
    const visit = (parent: MarkdownNode) => {
      const children = parent.children ?? [];
      children.forEach((node, index) => {
        if (node.type === "table") {
          const preceding = children[index - 1];
          if (preceding?.type === "heading") {
            const title = markdownNodeText(preceding).trim();
            if (title) {
              node.data = {
                ...node.data,
                hProperties: {
                  ...node.data?.hProperties,
                  "data-table-title": title,
                },
              };
            }
          }
        }
        visit(node);
      });
    };
    visit(tree);
  };
}

/** A reply's table as text in the "Copy tables as" format (Settings → General), in the order it is sorted on screen. */
function copiedTable(table: HTMLTableElement | null): string {
  const cells = domTableCells(table);
  return cells ? tableText(readTableCopyFormat(), cells.columns, cells.rows) : "";
}

// A reply table opened full screen becomes the same grid stored results use: sortable, groupable, chartable.
function MarkdownTableGrid({ tableRef }: { tableRef: React.RefObject<HTMLTableElement> }) {
  const data = useMemo(() => {
    const cells = domTableCells(tableRef.current);
    if (!cells) return null;
    // Column names double as row keys, so repeats and blanks are made unique.
    const columns = uniqueColumnNames(cells.columns);
    const rows = cells.rows.map((row) => Object.fromEntries(columns.map((column, index) => [column, row[index] ?? ""])));
    return { columns, rows };
    // The table's DOM is complete by the time full screen can be opened.
  }, [tableRef]);
  if (!data) return null;
  return <ResultDataGrid columns={data.columns} rows={data.rows} />;
}

/** A reply's table as a result card for a board ("Pin to board"): its cells as they read, in the order shown. */
function tableAsCard(table: HTMLTableElement | null, title?: string): PinWhat | null {
  const cells = domTableCells(table);
  if (!cells) return null;
  const columns = uniqueColumnNames(cells.columns);
  const rows = cells.rows.map((row) => Object.fromEntries(columns.map((column, index) => [column, row[index] ?? ""])));
  const label = title ?? "Table";
  return { card: { kind: "result", title: label, data: { result: { label, columns, rows, totalRows: rows.length, takenAt: Date.now() } } } };
}

// The table as CSV, in the order it is currently sorted. Values a spreadsheet would run as a formula are quoted off.
function csvTable(table: HTMLTableElement | null): string {
  if (!table) return "";
  const escape = (value: string) => {
    const safe = /^[=+\-@\t\r]/.test(value) && Number.isNaN(Number(value)) ? `'${value}` : value;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  return Array.from(table.rows)
    .map((row) => Array.from(row.cells).map((entry) => escape(entry.textContent?.trim() ?? "")).join(","))
    .join("\n");
}

function downloadCsv(contents: string, title?: string) {
  const blob = new Blob([contents], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  const filename =
    title
      ?.toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "table";
  anchor.download = `${filename}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
}

// Renders a table centred in the .main container regardless of where the
// prose body happens to be positioned inside it.
function WideTable({
  children,
  title,
}: {
  children: React.ReactNode;
  title?: string;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const copyFormat = useTableCopyFormat();

  useLayoutEffect(() => {
    // The table is centred in the message list's visible width (its client box: inside any scrollbar, left of a
    // docked Artifacts panel), with the messages' 16px gutter on both sides. Measuring .main instead put it
    // flush against the panel when an overlay scrollbar took no room, and an extra margin shifted it right.
    const list = wrapRef.current?.closest(".message-list") ?? null;
    function recalc() {
      const el = wrapRef.current;
      if (!el || !list) return;
      const listRect = list.getBoundingClientRect();
      const visible = list.clientWidth;
      const gutter = 16;
      const width = Math.max(0, Math.min(visible, 1140) - gutter * 2);
      const messageX = el.parentElement?.getBoundingClientRect().x ?? listRect.x;
      el.style.width = width + "px";
      // Written straight to the element, not through React state: a state update lands a frame later, so while the
      // sidebar or the docked Artifacts panel slid (a new width every frame) the table trailed the column it is
      // centred in and jumped about. A ResizeObserver callback runs before paint, so this frame shows it in place.
      el.style.transform = `translateX(${listRect.x + list.clientLeft + (visible - width) / 2 - messageX}px)`;
    }
    recalc();
    // Follow the list itself, not the window: pinning the Artifacts panel, collapsing the sidebar or a scrollbar
    // appearing all change its width without a window resize.
    const observer = typeof ResizeObserver !== "undefined" && list ? new ResizeObserver(() => recalc()) : null;
    if (observer && list) observer.observe(list);
    // And the reply's column: when the list crosses the width where names hang in the margin, the column moves while
    // the list just keeps resizing, and the table sat a frame off-centre (52px) mid-slide.
    const column = wrapRef.current?.parentElement;
    if (observer && column) observer.observe(column);
    window.addEventListener("resize", recalc);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", recalc);
    };
  }, []);

  return (
    <div
      ref={wrapRef}
      className="md-table-wrap"
    >
      <TableFrame
        title={title}
        onCopy={() => navigator.clipboard.writeText(copiedTable(tableRef.current))}
        onDownload={() => downloadCsv(csvTable(tableRef.current), title)}
        copyLabel={copyTableLabel(copyFormat)}
        downloadLabel="Download CSV"
        fullscreenContent={<MarkdownTableGrid tableRef={tableRef} />}
        extraAction={<PinToBoardMenu name={title ?? "Table"} build={() => tableAsCard(tableRef.current, title)} />}
      >
        <div className="md-table-scroll">
          <MarkdownTable tableRef={tableRef}>{children}</MarkdownTable>
        </div>
      </TableFrame>
    </div>
  );
}

/**
 * Narrows a selection to one reply's text, so a drag begun in the margin, on the name or in the message
 * above still quotes the reply it ends in (or, failing that, the one it starts in, or the last one it
 * covers). A selection already inside one reply's text is kept as it is.
 */
function clipToReply(range: Range): Range | null {
  const at = (node: Node) => (node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement);
  const replyText = (node: Node) => {
    const body = at(node)?.closest(".md-body");
    return body && !body.closest(".message-row.user") ? body : null;
  };
  const startBody = replyText(range.startContainer);
  const endBody = replyText(range.endContainer);
  if (startBody && endBody && startBody.closest(".message-row") === endBody.closest(".message-row")) return range;
  let body = endBody ?? startBody;
  if (!body) {
    const scope = at(range.commonAncestorContainer);
    const covered = [...(scope?.querySelectorAll(".message-row:not(.user) .md-body") ?? [])].filter((b) => range.intersectsNode(b));
    body = covered[covered.length - 1] ?? null;
  }
  return body ? clipRangeTo(range, body) : null;
}

/** A selection wholly inside one reply's text (not a tool step, not a user message): quoted as "Rye's reply". */
function describeReplySelection(range: Range): QuoteSource | null {
  const at = (node: Node) => (node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement);
  const start = at(range.startContainer);
  const end = at(range.endContainer);
  const row = start?.closest(".message-row");
  if (!row || row.classList.contains("user") || end?.closest(".message-row") !== row) return null;
  if (!start?.closest(".md-body") || !end?.closest(".md-body")) return null;
  return { kind: "message", label: "Rye's reply" };
}

const QUOTE_ACTIONS: SelectionAction<QuoteSource>[] = [
  {
    id: "add-to-chat",
    label: "Add to chat",
    icon: MessageSquarePlus,
    onSelect: (sel) => addContextToChat(quoteRef(sel.text, sel.meta)),
  },
  {
    id: "ask-quick-chat",
    label: "Ask in quick chat",
    icon: Zap,
    onSelect: (sel) => openQuickChat({ quote: quoteRef(sel.text, sel.meta) }),
  },
  // Only for one identifier-like value ("ORD-AB123456"): Settings → Bites, its shape filled in from it.
  { id: "make-bite", label: "Make this a bite", icon: ScanText, when: looksLikeIdentifier, onSelect: (sel) => openBiteEditor({ kind: "new", value: sel.text.trim() }) },
];

interface Props {
  messages: RenderMessage[];
  chatId?: string;
  /** Offer "Add to chat" on text selected in a reply (SelectionActions), quoting it into the composer. */
  enableQuoteActions?: boolean;
  /** Whose reply a quote is, as its chip and the model see it ("Rye's reply"; a code session's agent's in a code chat). */
  quoteLabel?: string;
  /** A message to scroll to and briefly highlight (a search result); `token` changes on every request. */
  focusMessage?: { index: number; token: number };
  /**
   * Find in chat (components/chat/ChatFind.tsx): every occurrence of `query` in what is drawn is painted, the current
   * one stronger; a new `token` brings the current one into view, drawing the messages round it first when it is
   * outside the window.
   */
  find?: ChatFindView;
  sessionId: string;
  loading: boolean;
  isViewingInflight: boolean;
  onNewChat: (opts: { display: string; context: string }) => void;
  onOpenArtifact: (id: string, version: number) => void;
  onContinue: () => void;
  canResubmit: boolean;
  /** Retry (`edited` left out: the message's own files and references) or edit (what the edit box holds). */
  onResubmit: (userIndex: number, text: string, edited?: { files: AttachmentRef[]; refs: ContextRef[] }) => void;
  pendingPrompt?: PendingPrompt;
  onPromptAnswer: (answer: string) => void;
  /** Drawn under a reply (after its cards), given the index of the reply's last message: a code chat's changes summary. */
  afterReply?: (lastIndex: number) => React.ReactNode;
  /** Who signs the replies when it isn't Rye or an agent: a code chat's engine ("Claude", "Copilot"). */
  assistantName?: string;
}

export interface ChatFindView {
  query: string;
  current: FindTarget | null;
  token: number;
}

interface MessageProps {
  assistantName?: string;
  /** The number of user messages in the chat; when it grows, an edit box left open closes. */
  sentCount: number;
  /** The chat shown, left out of "/chat" and "[[" in an edit box. */
  chatId?: string;
  // A user message, or an assistant reply: segments alternating with the prompt answers between them.
  msgs: RenderMessage[];
  sessionId: string;
  index: number;
  isLast: boolean;
  promptMessageIndex: number;
  loading: boolean;
  isViewingInflight: boolean;
  onNewChat: (opts: { display: string; context: string }) => void;
  onOpenArtifact: (id: string, version: number) => void;
  onContinue: () => void;
  canResubmit: boolean;
  onRetry?: () => void;
  onEdit?: (text: string, edited: { files: AttachmentRef[]; refs: ContextRef[] }) => void;
  pendingPrompt?: PendingPrompt;
  onPromptAnswer: (answer: string) => void;
  continuing: boolean;
  setContinuing: React.Dispatch<React.SetStateAction<boolean>>;
  afterReply?: (lastIndex: number) => React.ReactNode;
}

export default function MessageList({
  messages,
  chatId,
  enableQuoteActions = false,
  quoteLabel,
  focusMessage,
  find,
  sessionId,
  loading,
  isViewingInflight,
  onNewChat,
  onOpenArtifact,
  onContinue,
  canResubmit,
  onResubmit,
  pendingPrompt,
  onPromptAnswer,
  afterReply,
  assistantName,
}: Props) {
  // In a chat that offers it (TaskSourceContext, set by App), a selection can also become a task linked to the chat.
  const taskSource = React.useContext(TaskSourceContext);
  // And, outside a board's own chat (BoardPinContext), go on a board as a note card.
  const pinSource = useBoardPin();
  const quoteActions = useMemo<SelectionAction<QuoteSource>[]>(() => {
    const actions: SelectionAction<QuoteSource>[] = taskSource ? [...QUOTE_ACTIONS, { id: "add-as-task", label: "Add as task", icon: ListPlus, onSelect: (sel) => void addAsTask(sel.text, taskSource) }] : QUOTE_ACTIONS;
    if (!pinSource) return actions;
    return [...actions, { id: "add-to-board", label: "Add to board", icon: Pin, onSelect: (sel) => pickBoardFor(selectionCard(sel.text), pinSource, pinSource.chatTitle ?? "Untitled board") }];
  }, [taskSource, pinSource]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // Whether growing content should keep the view pinned to the bottom.
  const followRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const jumpVisibleRef = useRef(false);
  const hasNewRef = useRef(false);
  const [jumpVisible, setJumpVisible] = useState(false);
  const [hasNew, setHasNew] = useState(false);
  // Guards the gap between click and `loading` turning true.
  const [continuing, setContinuing] = useState(false);

  // A long chat draws only its latest messages; earlier ones are added as the reader scrolls up.
  // The window is anchored at its first message, so messages arriving at the end never push the top out.
  // `to` is null while the window runs to the end of the chat (the usual case); it is a message index only
  // after a jump to an old message (from search), when the messages after the window aren't drawn either.
  const [shownFrom, setShownFrom] = useState<{ chatId?: string; from: number; to: number | null; sized: boolean }>({ chatId, from: 0, to: null, sized: false });
  // Re-anchor for another chat, once an opened chat's messages arrive, or after a rewind past the anchor.
  const reanchor = shownFrom.chatId !== chatId || (!shownFrom.sized && messages.length > 0) || shownFrom.from > messages.length;
  const from = reanchor ? Math.max(0, messages.length - WINDOW_MESSAGES) : shownFrom.from;
  const to = reanchor || shownFrom.to === null || shownFrom.to >= messages.length ? null : shownFrom.to;
  useLayoutEffect(() => {
    if (reanchor) setShownFrom({ chatId, from, to: null, sized: messages.length > 0 });
  }, [reanchor, chatId, from, messages.length]);
  const fromRef = useRef(from);
  fromRef.current = from;
  const toRef = useRef(to);
  toRef.current = to;
  const messageCountRef = useRef(messages.length);
  messageCountRef.current = messages.length;
  // Distance from the bottom when earlier messages were asked for, so the view can be put back exactly.
  const earlierAnchorRef = useRef<number | null>(null);
  const showEarlier = useCallback(() => {
    const el = scrollRef.current;
    if (!el || fromRef.current === 0 || earlierAnchorRef.current !== null) return;
    earlierAnchorRef.current = el.scrollHeight - el.scrollTop;
    setShownFrom({ chatId, from: Math.max(0, fromRef.current - WINDOW_MESSAGES), to: toRef.current, sized: true });
  }, [chatId]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || earlierAnchorRef.current === null) return;
    // Messages were added above: keep what the reader was looking at where it was.
    el.scrollTop = el.scrollHeight - earlierAnchorRef.current;
    lastScrollTopRef.current = el.scrollTop;
    earlierAnchorRef.current = null;
  }, [from]);
  // Messages added below need no correction: what is on screen doesn't move.
  const showLater = useCallback(() => {
    if (toRef.current === null) return;
    const next = toRef.current + WINDOW_MESSAGES;
    setShownFrom({ chatId, from: fromRef.current, to: next >= messageCountRef.current ? null : next, sized: true });
  }, [chatId]);
  // Back to the end of the chat, drawn as it is when a chat opens.
  const pinAfterRenderRef = useRef(false);
  const showLatest = useCallback(() => {
    if (toRef.current === null) return false;
    pinAfterRenderRef.current = true;
    setShownFrom({ chatId, from: Math.max(0, messageCountRef.current - WINDOW_MESSAGES), to: null, sized: true });
    return true;
  }, [chatId]);

  // Printing gets the whole chat, not the window on screen: every message is drawn before the browser lays the page
  // out for paper (flushSync: the browser doesn't wait for React), and the window and the reader's place come back after.
  useEffect(() => {
    let saved: { from: number; to: number | null; fromBottom: number } | null = null;
    const before = () => {
      const el = scrollRef.current;
      if (!el || (fromRef.current === 0 && toRef.current === null)) return;
      saved = { from: fromRef.current, to: toRef.current, fromBottom: el.scrollHeight - el.scrollTop };
      flushSync(() => setShownFrom({ chatId, from: 0, to: null, sized: true }));
    };
    const after = () => {
      if (!saved) return;
      const { from, to, fromBottom } = saved;
      saved = null;
      flushSync(() => setShownFrom({ chatId, from, to, sized: true }));
      const el = scrollRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight - fromBottom;
        lastScrollTopRef.current = el.scrollTop;
      }
    };
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
    };
  }, [chatId]);

  const showJump = useCallback((visible: boolean) => {
    if (jumpVisibleRef.current === visible) return;
    jumpVisibleRef.current = visible;
    setJumpVisible(visible);
  }, []);

  const markNew = useCallback((value: boolean) => {
    if (hasNewRef.current === value) return;
    hasNewRef.current = value;
    setHasNew(value);
  }, []);

  const pinToBottom = useCallback(() => {
    const el = scrollRef.current;
    followRef.current = true;
    markNew(false);
    showJump(false);
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
  }, [markNew, showJump]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const top = el.scrollTop;
      const distance = el.scrollHeight - top - el.clientHeight;
      // Clamping after content shrinks lands exactly at the bottom, so only a real upward scroll detaches.
      if (distance <= 2) followRef.current = true;
      else if (top < lastScrollTopRef.current) followRef.current = false;
      else if (distance <= NEAR_BOTTOM_PX) followRef.current = true;
      lastScrollTopRef.current = top;
      // Mid-chat after a jump: the bottom of what is drawn is not the end of the chat, so never pin to it.
      const midChat = toRef.current !== null;
      if (midChat) followRef.current = false;
      if (followRef.current) markNew(false);
      showJump(midChat || distance > NEAR_BOTTOM_PX);
      if (top < NEAR_TOP_PX) showEarlier();
      if (midChat && distance < NEAR_TOP_PX) showLater();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    // Expanding a trace or tool call is reading in place: stop following so it grows downward instead of pinning to the bottom.
    const onToggle = (e: MouseEvent) => {
      if ((e.target as Element | null)?.closest?.("[aria-expanded]"))
        followRef.current = false;
    };
    el.addEventListener("click", onToggle, true);
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("click", onToggle, true);
    };
  }, [markNew, showJump, showEarlier, showLater]);

  // Content (late markdown, tables, fetched results) and viewport (composer growth) resizes.
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const observer = new ResizeObserver(() => {
      if (followRef.current) {
        el.scrollTop = el.scrollHeight;
        lastScrollTopRef.current = el.scrollTop;
      } else {
        showJump(
          el.scrollHeight - el.scrollTop - el.clientHeight > NEAR_BOTTOM_PX,
        );
      }
    });
    observer.observe(content);
    observer.observe(el);
    return () => observer.disconnect();
  }, [showJump]);

  // Opening or switching chats lands on the latest message without animating.
  useLayoutEffect(() => {
    pinToBottom();
  }, [chatId, pinToBottom]);

  // Arriving from search: show the matching message instead of the end of the chat, and flash it.
  const focusIndex = focusMessage?.index;
  const focusToken = focusMessage?.token;
  const hasMessages = messages.length > 0;
  const handledFocusRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || focusIndex === undefined) return;
    // One jump per request: once the message has been shown, later changes to what is drawn
    // (the reader scrolling on, or going back to the latest) must not pull the view back to it.
    if (handledFocusRef.current === focusToken) return;
    // The message may be outside what a long chat has drawn: draw the messages around it, then come back here.
    if (focusIndex < from || (to !== null && focusIndex >= to)) {
      const end = focusIndex + WINDOW_MESSAGES;
      setShownFrom({ chatId, from: Math.max(0, focusIndex - 6), to: end >= messages.length ? null : end, sized: true });
      return;
    }
    const find = () =>
      Array.from(el.querySelectorAll<HTMLElement>("[data-message-start]")).find(
        (row) => Number(row.dataset.messageStart) <= focusIndex && focusIndex <= Number(row.dataset.messageEnd),
      );
    const show = () => {
      const row = find();
      if (!row) return undefined;
      // Stop following the bottom, or the next layout change would pull the view back down.
      followRef.current = false;
      row.scrollIntoView({ block: "center" });
      lastScrollTopRef.current = el.scrollTop;
      return row;
    };
    // Only what was said is highlighted: the bubble for a user message, the reply body otherwise, not the name beside it.
    const row = show();
    if (row) handledFocusRef.current = focusToken;
    // A reply can hold several segments (reply, answer to a prompt, reply…); assistant text is every other one.
    const segment = row ? Math.floor((focusIndex - Number(row.dataset.messageStart)) / 2) : 0;
    const body =
      row?.querySelector<HTMLElement>(".user-bubble") ??
      row?.querySelectorAll<HTMLElement>(".message-body > .md-body")[segment] ??
      row?.querySelector<HTMLElement>(".message-body") ??
      null;
    body?.classList.add("message-found");
    // Tables and charts above it finish laying out a moment later and would push it off centre.
    const settle = window.setTimeout(show, 300);
    const fade = window.setTimeout(() => body?.classList.remove("message-found"), 2600);
    return () => {
      window.clearTimeout(settle);
      window.clearTimeout(fade);
      body?.classList.remove("message-found");
    };
    // `hasMessages`: an opened chat's messages arrive a moment after it is shown, so look again then.
    // `from`/`to`: and once more after the messages around it were drawn. `messages.length` is read only then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, focusIndex, focusToken, hasMessages, from, to]);

  // Find in chat: paint every match in what is drawn, again whenever what is drawn changes (a reply streaming, the
  // window growing, late Markdown), at most every 120ms. The DOM is only read, never changed.
  const findQuery = find?.query ?? "";
  const findCurrent = find?.current ?? null;
  const findCurrentRef = useRef(findCurrent);
  findCurrentRef.current = findCurrent;
  const paintRef = useRef<() => Range | null>(() => null);
  paintRef.current = () => {
    const content = contentRef.current;
    return content && findQuery ? paintFind(content, findQuery, findCurrentRef.current) : null;
  };
  useEffect(() => {
    const content = contentRef.current;
    if (!content || !findQuery) {
      clearFind();
      return;
    }
    paintRef.current();
    let timer: number | undefined;
    const observer = new MutationObserver(() => {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        paintRef.current();
      }, 120);
    });
    observer.observe(content, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
      clearFind();
    };
  }, [findQuery]);
  // A new current match (typing, next, previous): paint it stronger at once.
  useEffect(() => {
    if (findQuery) paintRef.current();
  }, [findQuery, findCurrent?.index, findCurrent?.occurrence]);

  // ...and bring it into view: drawing the messages round it first when it is outside the window (as a jump from
  // search does), then scrolling only when it isn't already in view, to the middle.
  const findToken = find?.token;
  const handledFindRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    const el = scrollRef.current;
    const target = findCurrentRef.current;
    if (!el || !target || findToken === undefined || handledFindRef.current === findToken) return;
    if (target.index >= messages.length) return;
    if (target.index < from || (to !== null && target.index >= to)) {
      const end = target.index + WINDOW_MESSAGES;
      setShownFrom({ chatId, from: Math.max(0, target.index - 6), to: end >= messages.length ? null : end, sized: true });
      return;
    }
    const reveal = () => {
      const range = paintRef.current();
      const row = range ? null : Array.from(el.querySelectorAll<HTMLElement>("[data-message-start]")).find(
        (r) => Number(r.dataset.messageStart) <= target.index && target.index <= Number(r.dataset.messageEnd),
      );
      const rect = range?.getBoundingClientRect() ?? row?.getBoundingClientRect();
      if (!rect) return false;
      const box = el.getBoundingClientRect();
      // Clear of the find bar at the top and the jump button at the foot.
      if (rect.top < box.top + 56 || rect.bottom > box.bottom - 48) {
        followRef.current = false;
        el.scrollTop += rect.top - box.top - el.clientHeight / 2 + rect.height / 2;
        lastScrollTopRef.current = el.scrollTop;
      }
      return true;
    };
    if (reveal()) handledFindRef.current = findToken;
    // Tables and charts above it finish laying out a moment later.
    const settle = window.setTimeout(reveal, 300);
    return () => window.clearTimeout(settle);
    // `hasMessages`: an opened chat's messages arrive a moment after it is shown. `from`/`to`: after a window move.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, findToken, hasMessages, from, to]);

  let lastUser: RenderMessage | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUser = messages[i];
      break;
    }
  }
  const lastUserKey: unknown = lastUser?.id ?? lastUser;
  const lastUserKeyRef = useRef(lastUserKey);
  // A new user turn on screen is the user's own send: always follow it.
  useLayoutEffect(() => {
    if (lastUserKeyRef.current === lastUserKey) return;
    lastUserKeyRef.current = lastUserKey;
    // From mid-chat, the end has to be drawn first; the pin follows that render.
    if (lastUserKey !== undefined && !showLatest()) pinToBottom();
  }, [lastUserKey, pinToBottom, showLatest]);
  useLayoutEffect(() => {
    if (!pinAfterRenderRef.current || to !== null) return;
    pinAfterRenderRef.current = false;
    pinToBottom();
  }, [from, to, pinToBottom]);

  useLayoutEffect(() => {
    if (!followRef.current) markNew(true);
  }, [messages, markNew]);

  function jumpToLatest(e: React.MouseEvent<HTMLButtonElement>) {
    const el = scrollRef.current;
    if (!el) return;
    // Mid-chat after a jump: the end isn't drawn, so draw it and land there (no smooth scroll across the gap).
    if (showLatest()) {
      if (e.detail === 0) document.querySelector<HTMLTextAreaElement>(".chat-input")?.focus({ preventScroll: true });
      return;
    }
    followRef.current = true;
    markNew(false);
    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: reduceMotion ? "auto" : "smooth",
    });
    // Keyboard activation (detail 0): the button disappears, so hand focus to the composer.
    if (e.detail === 0)
      document
        .querySelector<HTMLTextAreaElement>(".chat-input")
        ?.focus({ preventScroll: true });
  }

  React.useEffect(() => {
    if (loading) setContinuing(false);
  }, [loading]);

  let promptMessageIndex = -1;
  if (pendingPrompt) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (
        messages[i].role === "assistant" &&
        (messages[i].toolCalls?.length ?? 0) > 0
      ) {
        promptMessageIndex = i;
        break;
      }
    }
    // A code session's live approval can come before any tool call shows: it belongs to the running reply.
    if (promptMessageIndex === -1 && pendingPrompt.live && messages[messages.length - 1]?.role === "assistant") {
      promptMessageIndex = messages.length - 1;
    }
  }

  const lastIndex = messages.length - 1;
  // A reply is an assistant message plus any (prompt answer or continue, assistant) pairs that extend it.
  const items: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < messages.length; i++) {
    let end = i;
    if (messages[i].role === "assistant") {
      while (isInline(messages[end + 1]) && messages[end + 2]?.role === "assistant")
        end += 2;
    }
    items.push({ start: i, end });
    i = end;
  }

  // Retry re-runs the last real user turn; approval answers in between are part of that turn.
  let retryUserIndex = -1;
  if (messages[lastIndex]?.role === "assistant") {
    for (let i = lastIndex - 1; i >= 0; i--) {
      if (messages[i].role === "user" && !isInline(messages[i])) {
        retryUserIndex = i;
        break;
      }
    }
  }

  const msgProps = {
    // How many messages the user has sent: a new one (from the chat's own composer) closes an open edit box.
    sentCount: messages.reduce((n, m) => (m.role === "user" ? n + 1 : n), 0),
    promptMessageIndex,
    sessionId,
    onNewChat,
    onOpenArtifact,
    pendingPrompt,
    onPromptAnswer,
    isViewingInflight,
    loading,
    onContinue,
    canResubmit,
    continuing,
    setContinuing,
    afterReply,
    assistantName,
  };

  return (
    <div className="message-list-shell">
      <div ref={scrollRef} className="message-list">
        <div ref={contentRef} className="message-list-content">
          {from > 0 && (
            // Scrolling near the top does this by itself; the button is for keyboards and short windows.
            <button type="button" className="message-list-earlier" onClick={showEarlier}>
              Show earlier messages
            </button>
          )}
          {items.filter(({ start, end }) => end >= from && (to === null || start < to)).map(({ start, end }) =>
            isInline(messages[start]) ? (
              <PromptAnswer key={start} msg={messages[start]} rounds={start > 0 ? pauseInfo(messages[start - 1]).rounds : undefined} />
            ) : (
              <Message
                key={start}
                chatId={chatId}
                msgs={messages.slice(start, end + 1)}
                index={start}
                isLast={end === lastIndex}
                onRetry={
                  canResubmit && retryUserIndex !== -1 && end === lastIndex
                    ? () =>
                        onResubmit(
                          retryUserIndex,
                          messages[retryUserIndex].content,
                        )
                    : undefined
                }
                onEdit={
                  messages[start].role === "user"
                    ? (text, edited) => onResubmit(start, text, edited)
                    : undefined
                }
                {...msgProps}
              />
            ),
          )}
          {to !== null && (
            <button type="button" className="message-list-earlier" onClick={showLater}>
              Show later messages
            </button>
          )}
        </div>
      </div>
      {enableQuoteActions && (
        <SelectionActions
          containerRef={contentRef}
          actions={quoteActions}
          clip={clipToReply}
          describe={quoteLabel ? (range) => { const s = describeReplySelection(range); return s && { ...s, label: quoteLabel }; } : describeReplySelection}
          label="Reply selection"
        />
      )}
      {jumpVisible && (
        <button
          type="button"
          className="jump-to-latest"
          aria-label="Jump to latest"
          title="Jump to latest"
          onClick={jumpToLatest}
        >
          <ArrowDown size={16} aria-hidden="true" />
          {hasNew && <span className="jump-to-latest-dot" aria-hidden="true" />}
        </button>
      )}
    </div>
  );
}

// Module-level so renderers keep their identity (and link hover state) across streaming re-renders.
const ANSWER_COMPONENTS: Components = {
  table: ({ children, ...tableProps }) => {
    const title = (tableProps as Record<string, unknown>)["data-table-title"];
    return <WideTable title={typeof title === "string" ? title : undefined}>{children}</WideTable>;
  },
  a: ChatLink,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  span: ({ children, node: _node, ...props }) => {
    const slug = (props as Record<string, unknown>)["data-agent-mention"];
    if (typeof slug === "string") return <ReplyMention slug={slug}>{children}</ReplyMention>;
    // "T-12": a pill that opens the task, with its card on hover, when there is one with that number.
    const taskNumber = (props as Record<string, unknown>)[TASK_REF_ATTR];
    if (typeof taskNumber === "string") return <ReplyTaskRef number={Number(taskNumber)}>{children}</ReplyTaskRef>;
    // A note or chat link the reply wrote (or repeated): the same pill as in the user's message.
    const linkKind = (props as Record<string, unknown>)[LINK_KIND_ATTR];
    const linkTarget = (props as Record<string, unknown>)[LINK_TARGET_ATTR];
    if ((linkKind === "note" || linkKind === "chat") && typeof linkTarget === "string") {
      return <RefPill kind={linkKind} target={linkTarget} label={typeof children === "string" ? children : String(linkTarget)} />;
    }
    // A bite's value (remarkBites): underlined, with its card.
    const biteId = (props as Record<string, unknown>)[BITE_ATTR];
    const biteValue = (props as Record<string, unknown>)[BITE_VALUE_ATTR];
    if (typeof biteId === "string" && typeof biteValue === "string") return <BiteMark bite={Number(biteId)} value={biteValue}>{children}</BiteMark>;
    return <span {...props}>{children}</span>;
  },
};

interface AssistantSegmentProps {
  msg: RenderMessage;
  sessionId: string;
  onNewChat: (opts: { display: string; context: string }) => void;
  onOpenArtifact: (id: string, version: number) => void;
  pendingPrompt?: PendingPrompt;
  onPromptAnswer?: (answer: string) => void;
  streaming: boolean;
  showTyping: boolean;
  loading: boolean;
  continuing: boolean;
  resumed: boolean;
  onContinue: () => void;
  onRetry?: () => void;
  /** The message's index in the chat, for find in chat (`data-find-index`). */
  findIndex: number;
}

// One assistant run's activity timeline and markdown.
function AssistantSegment({
  findIndex,
  msg,
  sessionId,
  onNewChat,
  onOpenArtifact,
  pendingPrompt,
  onPromptAnswer,
  streaming,
  showTyping,
  loading,
  continuing,
  resumed,
  onContinue,
  onRetry,
}: AssistantSegmentProps) {
  const finishedAt = msg.meta?.finishedAt;
  const failure = runFailure(msg);
  const pause = pauseInfo(msg);
  const answer = failure ? failure.answer : pause.content;
  const allCalls = [...(msg.turns ?? []).flatMap((t) => t.toolCalls), ...(msg.toolCalls ?? [])];
  const artifacts = artifactRefs(allCalls);
  // Code sessions started from this reply (`[rye:code-session:<id>]`); the card hides itself until code sessions exist.
  const codeSessions = codeSessionRefs(allCalls);
  // Once a call has opened in the step being written, what the step said so far is narration: it shows under the
  // step from then on (where it ends up anyway when the step closes), not as the answer until the call is whole.
  // A step that only asks the user something keeps its words in view: they are the question's lead-in.
  const narrating = streaming && (msg.toolCalls ?? []).some((tc) => !ASKING_TOOLS.has(tc.name));
  // The step's first words wait off screen in case a call follows them (LEAD_IN_HOLD_CHARS); the typing dots show.
  const held = streaming && isHeldLeadIn(msg);
  const bitesPlugin = useRemarkBites("replies");
  return (
    <>
      <ActivityTimeline
        turns={msg.turns ?? []}
        toolCalls={msg.toolCalls ?? []}
        narration={narrating ? msg.content : ""}
        streaming={streaming}
        durationMs={
          finishedAt !== undefined && msg.meta
            ? finishedAt - msg.meta.startedAt
            : undefined
        }
        sessionId={sessionId}
        onNewChat={onNewChat}
        awaiting={Boolean(pendingPrompt && onPromptAnswer)}
      />
      <div className="md-body md-reply" data-find-index={findIndex}>
        {(!failure || answer) && (
          <ChartSessionContext.Provider value={sessionId}>
          <ReactMarkdown
            remarkPlugins={[remarkGfm, remarkTableTitles, remarkAgentMentions, remarkTaskRefs, remarkContextLinks, bitesPlugin]}
            components={ANSWER_COMPONENTS}
          >
            {narrating || held ? "" : answer + (streaming && !showTyping ? "▋" : "")}
          </ReactMarkdown>
          </ChartSessionContext.Provider>
        )}
        {failure && <ErrorCard error={failure.error} onRetry={onRetry} />}
        {artifacts.length > 0 && (
          <div className="artifact-cards">
            {artifacts.map((a) => (
              <ArtifactCard key={a.id} id={a.id} version={a.version} sessionId={sessionId} onOpen={onOpenArtifact} />
            ))}
          </div>
        )}
        {codeSessions.length > 0 && (
          <div className="artifact-cards">
            {codeSessions.map((id) => <CodeSessionCard key={id} id={id} />)}
          </div>
        )}
        {showTyping && <TypingIndicator />}
        {pause.paused && !resumed && !streaming && (
          <div className="limit-notice" role="status">
            <Pause size={13} aria-hidden="true" />
            <span className="limit-notice-text">
              Paused after {pause.rounds ? `${pause.rounds} tool-call rounds` : "the tool-call limit"}.
            </span>
            {msg.paused && !loading && (
              <button
                type="button"
                className="btn btn--sm btn--primary limit-notice-btn"
                onClick={onContinue}
                disabled={continuing}
                aria-label="Continue investigating"
              >
                <Play size={12} aria-hidden="true" />
                Continue
              </button>
            )}
          </div>
        )}
      </div>
      {pendingPrompt && onPromptAnswer && (
        <div className="message-prompt">
          <PromptWidget key={pendingPrompt.id} prompt={pendingPrompt} onAnswer={onPromptAnswer} />
        </div>
      )}
    </>
  );
}

export function Message({
  msgs,
  sessionId,
  index,
  isLast,
  promptMessageIndex,
  onNewChat,
  onOpenArtifact,
  pendingPrompt,
  onPromptAnswer,
  isViewingInflight,
  loading,
  onContinue,
  canResubmit,
  onRetry,
  onEdit,
  continuing,
  setContinuing,
  afterReply,
  assistantName,
  sentCount,
  chatId,
}: MessageProps) {
  const msg = msgs[0];
  const lastMsg = msgs[msgs.length - 1];
  const isUserMessage = msg.role === "user";
  const { agentById } = useAgents();
  const respondingAgent = !isUserMessage && msg.agentId ? agentById.get(msg.agentId) : undefined;
  // A reply finished while its run goes on (`reply_done`: the server is deciding whether another agent follows up)
  // is drawn as finished: no cursor or typing dots, and its actions show.
  const streaming = isViewingInflight && loading && isLast && !isUserMessage && !lastMsg.meta?.finishedAt;
  // Nothing visibly moving yet: no text (or only a step's first words, still held back), and no timeline step
  // still showing its spinner.
  const showTyping =
    streaming &&
    !pendingPrompt &&
    (isHeldLeadIn(lastMsg) || (!lastMsg.content.trim() && (lastMsg.toolCalls ?? []).every((tc) => tc.result !== undefined)));
  const [editing, setEditing] = useState(false);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  // Sending a new message from the chat's composer instead of the edit means the edit is dropped (the user asked:
  // the box doesn't need to stay open). Focus stays where it is, in the composer. A reply arriving doesn't count.
  const sentAtEdit = useRef(sentCount);
  useEffect(() => {
    if (editing && sentCount > sentAtEdit.current) setEditing(false);
    sentAtEdit.current = sentCount;
  }, [sentCount, editing]);

  function startEdit() {
    setEditing(true);
  }

  function cancelEdit() {
    setEditing(false);
    requestAnimationFrame(() => editButtonRef.current?.focus());
  }

  const hasFiles = (msg.attachments?.length ?? 0) > 0 || (msg.references?.length ?? 0) > 0;
  // The edit sends the files and references its box holds (MessageEditor), which may differ from the message's.
  function submitEdit(text: string, edited: { files: AttachmentRef[]; refs: ContextRef[] }) {
    if (!onEdit || !canResubmit) return;
    setEditing(false);
    onEdit(text, edited);
  }

  function continueRun() {
    setContinuing(true);
    onContinue();
  }

  const segments = isUserMessage
    ? []
    : msgs.filter((m) => m.role === "assistant");
  const meta = mergeMeta(segments);

  return (
    <div
      className={`message-row${isUserMessage ? " user" : ""}${isLast && !isUserMessage ? " is-latest-reply" : ""}`}
      data-message-start={index}
      data-message-end={index + msgs.length - 1}
    >
      <span
        className={`message-role${isUserMessage ? " user" : " assistant"}`}
        aria-label={respondingAgent ? respondingAgent.name : undefined}
      >
        {isUserMessage ? (
          "You"
        ) : respondingAgent ? (
          <AgentHoverCard agent={respondingAgent} placement="right">
            <AgentAvatar agent={respondingAgent} size="md" hideTooltip />
          </AgentHoverCard>
        ) : (
          assistantName ?? "Rye"
        )}
      </span>
      <div
        className={`message-body${isUserMessage ? " user" : ""}${editing ? " editing" : ""}`}
      >
        {/* An agent the user didn't ask for by name says why it is answering (ROUTED_NOTES). */}
        {respondingAgent && meta?.routed && ROUTED_NOTES[meta.routed] && (
          <div className="message-routed">
            <CornerDownRight size={12} aria-hidden="true" />
            <span>{ROUTED_NOTES[meta.routed]!(respondingAgent.name)}</span>
            <button type="button" className="message-routed-link" onClick={() => openAppPath(settingsPath("agents"))}>
              Routing settings
            </button>
          </div>
        )}
        {!isUserMessage &&
          msgs.map((m, k) => {
            if (m.role !== "assistant")
              return <PromptAnswer key={k} msg={m} inline rounds={pauseInfo(msgs[k - 1]).rounds} />;
            const isPromptTarget = index + k === promptMessageIndex;
            const isLastSegment = k === msgs.length - 1;
            return (
              <AssistantSegment
                key={k}
                msg={m}
                sessionId={sessionId}
                onNewChat={onNewChat}
                onOpenArtifact={onOpenArtifact}
                pendingPrompt={isPromptTarget ? pendingPrompt : undefined}
                onPromptAnswer={isPromptTarget ? onPromptAnswer : undefined}
                streaming={streaming && isLastSegment}
                showTyping={showTyping && isLastSegment}
                loading={loading}
                continuing={continuing}
                resumed={isContinue(msgs[k + 1])}
                onContinue={continueRun}
                onRetry={isLastSegment ? onRetry : undefined}
                findIndex={index + k}
              />
            );
          })}
        {!isUserMessage && afterReply?.(index + msgs.length - 1)}
        {isUserMessage &&
          (editing ? (
            <MessageEditor
              chatId={chatId}
              text={msg.content}
              files={msg.attachments ?? []}
              refs={msg.references ?? []}
              canSend={Boolean(onEdit && canResubmit)}
              onSend={submitEdit}
              onCancel={cancelEdit}
            />
          ) : (
            <>
              {hasFiles && <AttachmentChips sent={msg.attachments} refs={msg.references} className="attachment-chips--message" />}
              {msg.content.trim() && <div className="user-bubble" data-find-index={index}><UserMessageText text={msg.content} /></div>}
              {onEdit && canResubmit && (
                <div className="message-actions">
                  <button
                    ref={editButtonRef}
                    type="button"
                    className="icon-btn message-action"
                    aria-label="Edit message"
                    title="Edit"
                    onClick={startEdit}
                  >
                    <Pencil size={14} />
                  </button>
                </div>
              )}
            </>
          ))}
        {!isUserMessage && !streaming && replyMarkdown(msgs) && (
          <button
            type="button"
            className="icon-btn copy"
            aria-label="Copy reply"
            title="Copy"
            onClick={() => {
              navigator.clipboard.writeText(replyMarkdown(msgs));
            }}
          >
            <Copy size={14} />
          </button>
        )}
        {/* The whole reply as a task linked to this chat; draws nothing where the chat doesn't offer it (TaskSourceContext). */}
        {!isUserMessage && !streaming && replyMarkdown(msgs) && <AddAsTaskButton text={() => replyMarkdown(msgs)} />}
        {onRetry && lastMsg.meta?.status !== "error" && (
          <button
            type="button"
            className="icon-btn copy message-action"
            aria-label="Retry response"
            title="Retry"
            onClick={onRetry}
          >
            <RotateCcw size={14} />
          </button>
        )}
        {!isUserMessage && meta && !streaming && (
          <MessageInfo
            meta={meta}
            toolCallCount={segments.reduce(
              (sum, m) =>
                sum +
                (m.turns ?? []).reduce((n, t) => n + t.toolCalls.length, 0) +
                (m.toolCalls?.length ?? 0),
              0,
            )}
            pauses={msgs.filter((m) => m.kind === "answer" || m.kind === "approval").length}
          />
        )}
      </div>
    </div>
  );
}
