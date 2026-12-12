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
import { grantRealValuesFor, piiOutboundTokens, piiShown, promptPiiMark } from "../pii/service.js";

interface SessionApprovals {
  /** Approved for a single call, consumed on use. */
  oneShot: Set<string>;
  /** Approved for the rest of the session. */
  tools: Set<string>;
  /** Servers whose read-only tools are auto-approved this session. */
  readOnlyServers: Set<string>;
  denied: Set<string>;
  /** PII mode: servers the user chose to give tokens rather than real values in this chat ("Allow with tokens"). */
  tokenServers: Set<string>;
}

const sessions = new Map<string, SessionApprovals>();
const pending = new Map<string, string>();

export const APPROVE_ONCE = "Allow once";
export const APPROVE_ALWAYS = "Allow this tool for this session";
export const APPROVE_READONLY = "Allow read-only tools from this server for this session";
export const DENY = "Deny";
/**
 * PII mode, when the call's arguments hold masked values and the server would be sent tokens: the approval asks
 * which it gets. Real values: the tool is allowed for this session and its server gets real values in this chat
 * only (kept in the vault, `pii_grants`). Tokens: the tool is allowed for this session and keeps getting tokens.
 */
export const APPROVE_REAL_VALUES = "Allow with real values (this chat)";
export const APPROVE_WITH_TOKENS = "Allow with tokens";

/** The approval's options for one call: the PII choice when the server would be sent tokens, else the usual ones. */
export function approvalOptions(sessionId: string, tool: string, sendsTokens: boolean): string[] {
  const parsed = parseToolName(tool);
  if (sendsTokens && !(parsed && get(sessionId).tokenServers.has(parsed.server))) return [APPROVE_REAL_VALUES, APPROVE_WITH_TOKENS, DENY];
  return isReadOnlyTool(tool) ? [APPROVE_ONCE, APPROVE_ALWAYS, APPROVE_READONLY, DENY] : [APPROVE_ONCE, APPROVE_ALWAYS, DENY];
}

/**
 * The approval question for one MCP call, the same for the main agent and a subagent: the question (the arguments
 * last, which the card reads as JSON after "Arguments:"), the options, the tool, and PII mode's mark, which the
 * card shows as its shield (what the server is sent is said there and in the choices, not in the question). The
 * arguments are shown as the user reads them (real values).
 */
export function mcpApprovalPrompt(
  sessionId: string,
  tool: string,
  args: unknown,
  intro?: string,
): { question: string; options: string[]; tool: string; pii?: PromptPiiMark } {
  const parsed = parseToolName(tool);
  const sendsTokens = piiOutboundTokens(tool, args);
  const options = approvalOptions(sessionId, tool, sendsTokens);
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
    entry = { oneShot: new Set(), tools: new Set(), readOnlyServers: new Set(), denied: new Set(), tokenServers: new Set() };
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

export function isDenied(sessionId: string, tool: string): boolean {
  return get(sessionId).denied.has(tool);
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
 * Apply the user's answer to the outstanding prompt. Returns the tool the
 * decision applied to, or null when nothing was pending.
 */
export function resolvePending(sessionId: string, answer: string): string | null {
  const tool = pending.get(sessionId);
  if (!tool) return null;
  pending.delete(sessionId);
  applyApprovalAnswer(sessionId, tool, answer);
  return tool;
}

/**
 * Records the user's answer to an approval of `tool` (the main agent's, through the next message, or a
 * subagent's live one). Returns whether the call may run.
 */
export function applyApprovalAnswer(sessionId: string, tool: string, answer: string): boolean {
  const approvals = get(sessionId);
  const normalized = answer.trim().toLowerCase();
  const parsed = parseToolName(tool);

  if (normalized === APPROVE_REAL_VALUES.toLowerCase()) {
    approvals.tools.add(tool);
    if (parsed) approvals.tokenServers.delete(parsed.server);
    try {
      grantRealValuesFor(sessionId, tool);
    } catch (err) {
      // No vault to keep it in: the call still runs, with tokens.
      console.warn(`[pii] ${err instanceof Error ? err.message : String(err)}`);
    }
    return true;
  }
  if (normalized === APPROVE_WITH_TOKENS.toLowerCase()) {
    approvals.tools.add(tool);
    if (parsed) approvals.tokenServers.add(parsed.server);
    return true;
  }
  if (normalized.startsWith("allow read-only") && parsed) {
    approvals.readOnlyServers.add(parsed.server);
    approvals.oneShot.add(tool);
  } else if (normalized.startsWith("allow this tool")) {
    approvals.tools.add(tool);
  } else if (normalized.startsWith("allow") || normalized === "yes" || normalized === "y") {
    approvals.oneShot.add(tool);
  } else {
    approvals.denied.add(tool);
    return false;
  }
  return true;
}

export function clearPendingApproval(sessionId: string): void {
  pending.delete(sessionId);
}

export function clearSessionApprovals(sessionId: string): void {
  sessions.delete(sessionId);
  pending.delete(sessionId);
}
