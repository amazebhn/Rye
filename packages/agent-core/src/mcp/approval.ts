/**
 * Approval state for MCP tools.
 *
 * MCP servers are third-party code that can have side effects, while the rest
 * of Rye is read-only by design. First use of a tool in a session prompts the
 * user; they can approve that one call, or trust a server's read-only tools for
 * the remainder of the session.
 */

import { isReadOnlyTool, parseToolName } from "./client.js";
import type { PromptPiiMark } from "@rye/shared";
import type { Message } from "@earendil-works/pi-ai";
import { piiShown, promptPiiMark } from "../pii/service.js";

/**
 * Only approvals are remembered. "Deny" declines the one call it was asked about, and a new message sent instead of
 * an answer dismisses the question (that call isn't run): neither is remembered, so the tool's next call asks again.
 * (Every answer that wasn't an Allow used to deny the tool for the rest of the session, a follow-up message included.)
 */
interface SessionApprovals {
  /** Approved for a single call, consumed on use. */
  oneShot: Set<string>;
  /** Approved for the rest of the session. */
  tools: Set<string>;
  /** Servers whose read-only tools are auto-approved this session. */
  readOnlyServers: Set<string>;
}

/** How the user settled an approval: allowed it, chose Deny, or sent a new message instead of answering. */
export type ApprovalOutcome = "approved" | "denied" | "dismissed";

const sessions = new Map<string, SessionApprovals>();
const pending = new Map<string, string>();

export const APPROVE_ONCE = "Allow once";
export const APPROVE_ALWAYS = "Allow this tool for this session";
export const APPROVE_READONLY = "Allow read-only tools from this server for this session";
export const DENY = "Deny";

/**
 * The approval's options for one call. The same in PII mode: what the server is sent (tokens or real values) is
 * its policy in Settings → Tools alone, never asked here (the user: "just give me the normal confirmation").
 */
export function approvalOptions(tool: string): string[] {
  return isReadOnlyTool(tool) ? [APPROVE_ONCE, APPROVE_ALWAYS, APPROVE_READONLY, DENY] : [APPROVE_ONCE, APPROVE_ALWAYS, DENY];
}

/**
 * The approval question for one MCP call, the same for the main agent and a subagent: the question (the arguments
 * last, which the card reads as JSON after "Arguments:"), the options, the tool, and PII mode's mark (from the
 * server's policy), which the card shows as its shield. The arguments are shown as the user reads them (real values).
 */
export function mcpApprovalPrompt(
  sessionId: string,
  tool: string,
  args: unknown,
  intro?: string,
): { question: string; options: string[]; tool: string; pii?: PromptPiiMark } {
  const parsed = parseToolName(tool);
  const options = approvalOptions(tool);
  const mark = promptPiiMark(tool, args);
  return {
    question:
      `${intro ?? "Allow the agent to run"} \`${parsed?.tool ?? tool}\` from MCP server "${parsed?.server ?? "?"}"?` +
      `\n\nArguments: ${JSON.stringify(piiShown(args))}`,
    options,
    tool,
    ...(mark ? { pii: mark } : {}),
  };
}

function get(sessionId: string): SessionApprovals {
  let entry = sessions.get(sessionId);
  if (!entry) {
    entry = { oneShot: new Set(), tools: new Set(), readOnlyServers: new Set() };
    sessions.set(sessionId, entry);
  }
  return entry;
}

export function isApproved(sessionId: string, tool: string): boolean {
  const approvals = get(sessionId);
  if (approvals.tools.has(tool) || approvals.oneShot.has(tool)) return true;
  const parsed = parseToolName(tool);
  if (!parsed) return false;
  return approvals.readOnlyServers.has(parsed.server) && isReadOnlyTool(tool);
}

/** Spend a single-use approval, if that's what authorised the call. */
export function consumeApproval(sessionId: string, tool: string): void {
  get(sessionId).oneShot.delete(tool);
}

/** Record that the user is being asked about this tool, pending their reply. */
export function setPending(sessionId: string, tool: string): void {
  pending.set(sessionId, tool);
}

export function getPending(sessionId: string): string | undefined {
  return pending.get(sessionId);
}

/**
 * Apply the user's next message to the outstanding prompt: an answer, or a new message sent instead (dismissed).
 * Returns the tool and how it was settled, or null when nothing was pending.
 */
export function resolvePending(sessionId: string, answer: string): { tool: string; outcome: ApprovalOutcome } | null {
  const tool = pending.get(sessionId);
  if (!tool) return null;
  pending.delete(sessionId);
  return { tool, outcome: applyApprovalOutcome(sessionId, tool, answer) };
}

/** "Deny" (or a bare no): the one call asked about is declined. */
function isDenyAnswer(normalized: string): boolean {
  return normalized === "deny" || normalized === "denied" || normalized === "no" || normalized === "n";
}

function applyApprovalOutcome(sessionId: string, tool: string, answer: string): ApprovalOutcome {
  const approvals = get(sessionId);
  const normalized = answer.trim().toLowerCase();
  const parsed = parseToolName(tool);

  if (normalized.startsWith("allow read-only") && parsed) {
    approvals.readOnlyServers.add(parsed.server);
    approvals.oneShot.add(tool);
  } else if (normalized.startsWith("allow this tool")) {
    approvals.tools.add(tool);
  } else if (normalized.startsWith("allow") || normalized === "yes" || normalized === "y") {
    approvals.oneShot.add(tool);
  } else {
    // Nothing is remembered either way: the tool's next call asks again.
    return isDenyAnswer(normalized) ? "denied" : "dismissed";
  }
  return "approved";
}

/**
 * Records the user's answer to an approval of `tool` (the main agent's, through the next message, or a
 * subagent's live one). Returns whether the call may run.
 */
export function applyApprovalAnswer(sessionId: string, tool: string, answer: string): boolean {
  return applyApprovalOutcome(sessionId, tool, answer) === "approved";
}

/** What the model is told in place of a call's "[Awaiting user approval …]" result once the user settled it without allowing it. */
export function notRunNotice(tool: string, outcome: Exclude<ApprovalOutcome, "approved">): string {
  return outcome === "denied"
    ? `Not run: the user denied this call to ${tool}. Don't retry it unless the user asks; a later call will ask for approval again.`
    : `Not run: the user didn't approve this call to ${tool} and sent a new message instead. Answer that message; if you still need ${tool}, calling it again asks for approval again.`;
}

/** The result a call waiting for approval was given (loop.ts), which `notRunNotice` replaces. */
export function awaitingApprovalText(tool: string): string {
  return `[Awaiting user approval to run ${tool}]`;
}

/**
 * Replaces the latest result of `tool` in `history` (in place) with `text` when it is still the waiting placeholder:
 * the user settled that approval without allowing it, so the model reads that the call wasn't run, and why.
 */
export function settleAwaitingApproval(history: Message[], tool: string, text: string): boolean {
  const waiting = awaitingApprovalText(tool);
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== "toolResult" || m.toolName !== tool) continue;
    const first = m.content[0];
    if (!first || first.type !== "text" || first.text !== waiting) return false;
    history[i] = { ...m, content: [{ type: "text", text }], isError: true };
    return true;
  }
  return false;
}

export function clearPendingApproval(sessionId: string): void {
  pending.delete(sessionId);
}

export function clearSessionApprovals(sessionId: string): void {
  sessions.delete(sessionId);
  pending.delete(sessionId);
}
