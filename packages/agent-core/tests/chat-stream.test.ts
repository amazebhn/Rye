import { describe, expect, test } from "bun:test";
import type { AgentEvent } from "../src/agent/loop.js";
import { forwardAgentTurn, orchestrateChatStream } from "../src/chat/stream.js";

async function* yieldEvents(events: AgentEvent[]): AsyncGenerator<AgentEvent> {
  for (const ev of events) yield ev;
}

describe("orchestrateChatStream", () => {
  test("emits done when the primary turn pauses at the tool-call limit with follow-ups enabled", async () => {
    const sent: Record<string, unknown>[] = [];
    const send = async (ev: Record<string, unknown>) => { sent.push(ev); };
    let followUpsRan = false;

    await orchestrateChatStream({
      send,
      signal: new AbortController().signal,
      runFirst: () =>
        forwardAgentTurn(
          yieldEvents([
            { type: "session", session_id: "sess-1" },
            { type: "token", content: "Investigating..." },
            { type: "pause", message: "Paused after 10 tool-call rounds.", rounds: 10 },
            { type: "done", session_id: "sess-1" },
          ]),
          "sess-1",
          send,
        ),
      runFollowUps: async () => {
        followUpsRan = true;
        return null;
      },
    });

    expect(followUpsRan).toBe(false);
    expect(sent.map((e) => e.type)).toEqual(["session", "token", "pause", "done"]);
    expect(sent.at(-1)).toEqual({ type: "done", session_id: "sess-1" });
  });

  test("emits done when the primary turn prompts the user with follow-ups enabled", async () => {
    const sent: Record<string, unknown>[] = [];
    const send = async (ev: Record<string, unknown>) => { sent.push(ev); };
    let followUpsRan = false;

    await orchestrateChatStream({
      send,
      signal: new AbortController().signal,
      runFirst: () =>
        forwardAgentTurn(
          yieldEvents([
            { type: "session", session_id: "sess-2" },
            { type: "prompt", prompt_id: "p1", prompt_type: "yesno", question: "Continue?" },
            { type: "done", session_id: "sess-2" },
          ]),
          "sess-2",
          send,
        ),
      runFollowUps: async () => {
        followUpsRan = true;
        return null;
      },
    });

    expect(followUpsRan).toBe(false);
    expect(sent.map((e) => e.type)).toEqual(["session", "prompt", "done"]);
  });

  test("does not emit done after an error on the primary or follow-up turn", async () => {
    const firstSent: Record<string, unknown>[] = [];
    const sendFirst = async (ev: Record<string, unknown>) => { firstSent.push(ev); };

    await orchestrateChatStream({
      send: sendFirst,
      signal: new AbortController().signal,
      runFirst: () =>
        forwardAgentTurn(
          yieldEvents([
            { type: "session", session_id: "sess-3" },
            { type: "error", message: "boom" },
          ]),
          "sess-3",
          sendFirst,
        ),
      runFollowUps: async () => {
        throw new Error("should not run follow-ups after error");
      },
    });

    expect(firstSent.map((e) => e.type)).toEqual(["session", "error"]);

    const followSent: Record<string, unknown>[] = [];
    const sendFollow = async (ev: Record<string, unknown>) => { followSent.push(ev); };

    await orchestrateChatStream({
      send: sendFollow,
      signal: new AbortController().signal,
      runFirst: () =>
        forwardAgentTurn(
          yieldEvents([
            { type: "session", session_id: "sess-4" },
            { type: "token", content: "First answer" },
            { type: "done", session_id: "sess-4" },
          ]),
          "sess-4",
          sendFollow,
        ),
      runFollowUps: () =>
        forwardAgentTurn(
          yieldEvents([
            { type: "error", message: "follow-up failed" },
          ]),
          "sess-4",
          sendFollow,
        ),
    });

    expect(followSent.map((e) => e.type)).toEqual(["session", "token", "error"]);
  });

  test("emits a single done after a follow-up turn pauses or completes, and skips done when aborted", async () => {
    const sent: Record<string, unknown>[] = [];
    const send = async (ev: Record<string, unknown>) => { sent.push(ev); };

    await orchestrateChatStream({
      send,
      signal: new AbortController().signal,
      runFirst: () =>
        forwardAgentTurn(
          yieldEvents([
            { type: "session", session_id: "sess-5" },
            { type: "token", content: "First" },
            { type: "done", session_id: "sess-5" },
          ]),
          "sess-5",
          send,
        ),
      runFollowUps: () =>
        forwardAgentTurn(
          yieldEvents([
            { type: "token", content: "Second" },
            { type: "pause", message: "Paused after 10 tool-call rounds.", rounds: 10 },
            { type: "done", session_id: "sess-5" },
          ]),
          "sess-5",
          send,
        ),
    });

    expect(sent.map((e) => e.type)).toEqual(["session", "token", "token", "pause", "done"]);

    const abort = new AbortController();
    const abortedSent: Record<string, unknown>[] = [];
    const sendAborted = async (ev: Record<string, unknown>) => { abortedSent.push(ev); };

    await orchestrateChatStream({
      send: sendAborted,
      signal: abort.signal,
      runFirst: async () => {
        const res = await forwardAgentTurn(
          yieldEvents([
            { type: "session", session_id: "sess-6" },
            { type: "done", session_id: "sess-6" },
          ]),
          "sess-6",
          sendAborted,
        );
        abort.abort();
        return res;
      },
    });

    expect(abortedSent.map((e) => e.type)).toEqual(["session"]);
  });
});
