/**
 * MCP approvals: only an Allow is remembered. A follow-up message sent instead of answering dismisses the question
 * (that call isn't run, the model is told why), and Deny declines that call only: the tool's next call asks again.
 * (Every non-Allow answer, a follow-up message included, used to deny the tool for the rest of the session.)
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import {
  applyApprovalAnswer,
  awaitingApprovalText,
  clearSessionApprovals,
  getPending,
  isApproved,
  notRunNotice,
  resolvePending,
  setPending,
  settleAwaitingApproval,
} from "../src/mcp/approval.js";

const TOOL = "mcp__crm__update_contact";
const SID = "chat-approval";

afterEach(() => clearSessionApprovals(SID));

describe("settling an MCP approval", () => {
  test("a follow-up message dismisses the question without remembering anything", () => {
    setPending(SID, TOOL);
    expect(resolvePending(SID, "actually, first show me last week's orders")).toEqual({ tool: TOOL, outcome: "dismissed" });
    expect(getPending(SID)).toBeUndefined();
    expect(isApproved(SID, TOOL)).toBe(false);
    // The next call asks again, and an Allow then works.
    setPending(SID, TOOL);
    expect(resolvePending(SID, "Allow once")).toEqual({ tool: TOOL, outcome: "approved" });
    expect(isApproved(SID, TOOL)).toBe(true);
  });

  test("Deny declines that call only", () => {
    setPending(SID, TOOL);
    expect(resolvePending(SID, "Deny")).toEqual({ tool: TOOL, outcome: "denied" });
    expect(isApproved(SID, TOOL)).toBe(false);
    setPending(SID, TOOL);
    expect(resolvePending(SID, "Allow this tool for this session")?.outcome).toBe("approved");
    expect(isApproved(SID, TOOL)).toBe(true);
  });

  test("a subagent's live answer: Deny refuses the call, and a later one may still be allowed", () => {
    expect(applyApprovalAnswer(SID, TOOL, "Deny")).toBe(false);
    expect(isApproved(SID, TOOL)).toBe(false);
    expect(applyApprovalAnswer(SID, TOOL, "Allow once")).toBe(true);
    expect(isApproved(SID, TOOL)).toBe(true);
  });

  test("the waiting result is replaced with what happened", () => {
    const history: Message[] = [
      { role: "user", content: "update Jane's contact", timestamp: 1 },
      { role: "toolResult", toolCallId: "c1", toolName: TOOL, content: [{ type: "text", text: awaitingApprovalText(TOOL) }], isError: false, timestamp: 2 },
    ];
    expect(settleAwaitingApproval(history, TOOL, notRunNotice(TOOL, "dismissed"))).toBe(true);
    const settled = history[1] as Extract<Message, { role: "toolResult" }>;
    expect(settled.isError).toBe(true);
    expect((settled.content[0] as { text: string }).text).toContain("didn't approve this call");
    expect((settled.content[0] as { text: string }).text).toContain("asks for approval again");
    // Already settled (or run): nothing more is changed.
    expect(settleAwaitingApproval(history, TOOL, "x")).toBe(false);
    expect(notRunNotice(TOOL, "denied")).toContain("denied this call");
  });
});
