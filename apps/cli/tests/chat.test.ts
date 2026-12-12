import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import chalk from "chalk";
import type { SSEEvent } from "@rye/shared";
import { streamChat, type ChatRequest } from "../src/agent";
import { argsGist, fallbackTitle, isApproval, resultGist, runExchange, type ChatIO, type Prompt } from "../src/render";

// Plain text, so the assertions read the words.
chalk.level = 0;

/** A scripted server: each request gets the next list of events. Records the request bodies. */
function scripted(...turns: SSEEvent[][]) {
  const bodies: ChatRequest[] = [];
  let i = 0;
  const stream = async function* (body: ChatRequest): AsyncGenerator<SSEEvent> {
    bodies.push(body);
    for (const ev of turns[i++] ?? []) yield ev;
  } as typeof streamChat;
  return { stream, bodies };
}

function io(over: Partial<ChatIO> = {}): ChatIO & { text: () => string } {
  let out = "";
  return {
    write: (s) => void (out += s),
    answer: async () => null,
    continueAfterPause: async () => false,
    text: () => out,
    ...over,
  };
}

const titles = new Map([["sql_query_tool", "Run SQL query"]]);

describe("rendering a reply", () => {
  test("text, a tool step with its title and result, usage, in order", async () => {
    const { stream } = scripted([
      { type: "session", session_id: "s1" },
      { type: "iter_start" },
      { type: "tool_pending", name: "sql_query_tool", title: "Run SQL query" },
      { type: "tool_start", name: "sql_query_tool", args: { connection: "shop", sql: "SELECT count(*)\nFROM orders" } },
      { type: "tool_result", name: "sql_query_tool", content: "count\n42" },
      { type: "iter_start" },
      { type: "token", content: "There are " },
      { type: "token", content: "**42** orders." },
      { type: "usage", input_tokens: 1200, output_tokens: 80, model: "m1" },
      { type: "done", session_id: "s1" },
    ]);
    const t = io();
    const result = await runExchange({ message: "how many orders?" }, t, titles, stream);
    expect(result).toEqual({ sessionId: "s1", stopped: false });
    expect(t.text()).toBe(
      "Rye:\n  ● Run SQL query · SELECT count(*) FROM orders\n    ↳ count (+1 line)\nThere are **42** orders.\nm1 · 1.2k in, 80 out\n",
    );
  });

  test("a failed tool result is marked, and unknown tools get a title from their name", async () => {
    const { stream } = scripted([
      { type: "tool_start", name: "mcp__jira__search_issues", args: { jql: "project = X" } },
      { type: "tool_result", name: "mcp__jira__search_issues", content: "Error: 401 Unauthorized" },
      { type: "done", session_id: "s" },
    ]);
    const t = io();
    await runExchange({ message: "x" }, t, titles, stream);
    expect(t.text()).toContain("● Search issues · project = X");
    expect(t.text()).toContain("✗ Error: 401 Unauthorized");
  });

  test("agent hand-offs: each reply is labelled with who wrote it; reply_done changes nothing else", async () => {
    const { stream } = scripted([
      { type: "agent", agent_id: "a1", slug: "marvin", name: "Marvin", routed: "tag" },
      { type: "token", content: "Hello from Marvin." },
      { type: "reply_done", session_id: "s" },
      { type: "agent_turn_start", agent_id: "a2", slug: "jibbles", name: "Jibbles", routed: "handoff" },
      { type: "token", content: "Meow." },
      { type: "done", session_id: "s" },
    ]);
    const t = io();
    await runExchange({ message: "@marvin" }, t, titles, stream);
    expect(t.text()).toBe(
      "Marvin (@marvin): Hello from Marvin.\n↳ Jibbles (@jibbles) answers (handed over)\nJibbles (@jibbles): Meow.\n",
    );
  });

  test("an error event ends the exchange with the error", async () => {
    const { stream, bodies } = scripted([{ type: "error", error: "model unavailable" }]);
    const t = io();
    const result = await runExchange({ message: "x" }, t, titles, stream);
    expect(result.error).toBe("model unavailable");
    expect(t.text()).toContain("Error: model unavailable");
    expect(bodies).toHaveLength(1);
  });

  test("a stream that closes without done or error says so", async () => {
    const { stream } = scripted([{ type: "token", content: "half a rep" }]);
    const t = io();
    await runExchange({ message: "x" }, t, titles, stream);
    expect(t.text()).toContain("closed before it finished");
  });

  test("goal, PII mode and keyword-picked tools are one dim line each", async () => {
    const { stream } = scripted([
      { type: "goal", goal: { condition: "find the order", status: "active", rounds: 0, maxRounds: 8, setAt: 0 } },
      { type: "tool_pick", content: "the decision model (ollama) couldn't be reached" },
      { type: "token", content: "ok" },
      { type: "pii", pii: { masked: { EMAIL: 2 }, lateCatches: 0, invented: [], warnings: [] } },
      { type: "usage", input_tokens: 10, output_tokens: 2 },
      { type: "done", session_id: "s" },
    ]);
    const t = io();
    await runExchange({ message: "/goal find the order" }, t, titles, stream);
    expect(t.text()).toContain("◎ Goal: find the order\n");
    expect(t.text()).toContain("Tools picked by keyword: the decision model (ollama) couldn't be reached\n");
    expect(t.text()).toContain("PII mode: 2 values masked (2 email)");
  });
});

describe("questions, approvals and the pause", () => {
  const question: SSEEvent[] = [
    { type: "session", session_id: "s9" },
    { type: "tool_start", name: "ask_user_tool", args: { question: "Which env?" } },
    { type: "tool_result", name: "ask_user_tool", content: "[User was asked]" },
    { type: "prompt", prompt_id: "p", prompt_type: "choice", question: "Which env?", options: ["staging", "prod"] },
    { type: "done", session_id: "s9" },
  ];

  test("an answered question is the next message in the same session, with the same model and env", async () => {
    const { stream, bodies } = scripted(question, [{ type: "token", content: "Checking prod." }, { type: "done", session_id: "s9" }]);
    const asked: Prompt[] = [];
    const t = io({ answer: async (p) => (asked.push(p), "prod") });
    const result = await runExchange({ message: "check it", model: "m", env: "work" }, t, titles, stream);
    expect(asked).toEqual([{ type: "choice", question: "Which env?", options: ["staging", "prod"], multiSelect: false }]);
    expect(bodies[1]).toEqual({ message: "prod", session_id: "s9", model: "m", env: "work" });
    expect(result.waiting).toBeUndefined();
    // ask_user_tool's own step isn't drawn: the question is.
    expect(t.text()).not.toContain("Ask");
  });

  test("a question left unanswered stays open", async () => {
    const { stream, bodies } = scripted(question);
    const t = io();
    const result = await runExchange({ message: "check it" }, t, titles, stream);
    expect(result.waiting).toBe("question");
    expect(bodies).toHaveLength(1);
    expect(t.text()).toContain("still open");
  });

  test("the tool-round pause continues with continue: true, or stays paused", async () => {
    const pause: SSEEvent[] = [
      { type: "session", session_id: "s2" },
      { type: "pause", content: "Paused after 10 tool-call rounds.", rounds: 10 },
      { type: "done", session_id: "s2" },
    ];
    const yes = scripted(pause, [{ type: "token", content: "Found it." }, { type: "done", session_id: "s2" }]);
    await runExchange({ message: "x" }, io({ continueAfterPause: async () => true }), titles, yes.stream);
    expect(yes.bodies[1]).toEqual({ continue: true, session_id: "s2" });

    const no = scripted(pause);
    const result = await runExchange({ message: "x" }, io(), titles, no.stream);
    expect(result.waiting).toBe("pause");
    expect(no.bodies).toHaveLength(1);
  });

  test("approvals are told apart from questions", () => {
    const p = (options: string[]): Prompt => ({ type: "choice", question: "q", options, multiSelect: false });
    expect(isApproval(p(["Allow once", "Allow this tool for this session", "Deny"]))).toBe(true);
    expect(isApproval(p(["Add MCP server", "Cancel"]))).toBe(true);
    expect(isApproval(p(["staging", "prod"]))).toBe(false);
    expect(isApproval(p(["Allow once", "prod"]))).toBe(false);
  });

  test("Ctrl+C stops the running request", async () => {
    let stop = () => {};
    const stream = async function* (_body: ChatRequest, signal?: AbortSignal): AsyncGenerator<SSEEvent> {
      yield { type: "token", content: "working" };
      await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    } as typeof streamChat;
    const t = io({ onInterrupt: (s) => ((stop = s), () => {}) });
    const running = runExchange({ message: "x" }, t, titles, stream);
    await Bun.sleep(10);
    stop();
    expect((await running).stopped).toBe(true);
    expect(t.text()).toContain("Stopped.");
  });
});

describe("a subagent's live approval", () => {
  const live: SSEEvent = {
    type: "prompt",
    prompt_id: "p1",
    prompt_type: "choice",
    question: "Allow lookup_customer?",
    options: ["Allow with real values (this chat)", "Allow with tokens", "Deny"],
    live: true,
    prompt_pii: "tokens",
    prompt_subagent: { id: "sa_k3f2", task: "Find the customer's last order" },
  };
  const tick = () => new Promise((r) => setTimeout(r, 5));

  /** A stream that yields `before`, then waits `gate` before the rest: the reply goes on while the question is up. */
  function streamWith(before: SSEEvent[], gate: Promise<unknown>, after: SSEEvent[]) {
    return async function* (): AsyncGenerator<SSEEvent> {
      for (const ev of before) yield ev;
      await gate;
      for (const ev of after) yield ev;
    } as unknown as typeof streamChat;
  }

  test("asked while the reply streams, answered at its route, the reply's text held until then", async () => {
    let answered!: (a: string) => void;
    let asked: Prompt | null = null;
    let streamed!: () => void;
    const midway = new Promise((r) => (streamed = () => r(null)));
    const posts: unknown[][] = [];
    const t = io({
      answer: async (p) => {
        asked = p;
        streamed();
        return new Promise<string>((r) => (answered = r));
      },
    });
    const stream = streamWith(
      [{ type: "session", session_id: "s1" }, { type: "token", content: "Checking the orders" }, live],
      midway,
      [{ type: "token", content: " while it waits." }, { type: "done", session_id: "s1" }],
    );
    const run = runExchange({ message: "go" }, t, titles, stream, async (...args) => (posts.push(args), true));
    await tick();
    // The rest of the reply arrived while the question was up: not written yet.
    expect(t.text()).not.toContain("while it waits");
    answered("Allow with tokens");
    expect(await run).toEqual({ sessionId: "s1", stopped: false });
    expect(asked).toMatchObject({ live: { id: "p1", subagent: { id: "sa_k3f2" } }, pii: "tokens" });
    expect(posts).toEqual([["p1", "s1", "Allow with tokens"]]);
    const text = t.text();
    expect(text.indexOf("↳ Allow with tokens")).toBeGreaterThan(text.indexOf("Checking the orders"));
    expect(text.indexOf(" while it waits.")).toBeGreaterThan(text.indexOf("↳ Allow with tokens"));
  });

  test("closed by the server (prompt_closed): the question goes away with a dim line, nothing is posted", async () => {
    let shown!: () => void;
    const up = new Promise((r) => (shown = () => r(null)));
    const posts: unknown[] = [];
    const t = io({
      answer: (_p, signal) =>
        new Promise((resolve) => {
          shown();
          signal?.addEventListener("abort", () => resolve(null));
        }),
    });
    const stream = streamWith(
      [{ type: "session", session_id: "s1" }, live],
      up,
      [{ type: "prompt_closed", prompt_id: "p1", content: "the subagent's time ran out" }, { type: "token", content: "Done." }, { type: "done" }],
    );
    await runExchange({ message: "go" }, t, titles, stream, async (...a) => (posts.push(a), true));
    expect(posts).toEqual([]);
    expect(t.text()).toContain("The question was closed: the subagent's time ran out.");
    expect(t.text()).toContain("Done.");
  });

  test("the run ends with the question still up: it is closed, and a 404 answer says it no longer waits", async () => {
    const t = io({ answer: (_p, signal) => new Promise((resolve) => signal?.addEventListener("abort", () => resolve(null))) });
    const stream = streamWith([{ type: "session", session_id: "s1" }, live], Promise.resolve(), [{ type: "done" }]);
    await runExchange({ message: "go" }, t, titles, stream, async () => true);
    expect(t.text()).toContain("The question was closed: the run ended.");

    const late = io({ answer: async () => "Deny" });
    await runExchange({ message: "go" }, late, titles, streamWith([live], Promise.resolve(), [{ type: "done" }]), async () => false);
    expect(late.text()).toContain("That question was no longer waiting.");
  });
});

describe("gists and titles", () => {
  test("fallback titles", () => {
    expect(fallbackTitle("read_code_tool")).toBe("Read code");
    expect(fallbackTitle("mcp__github__listPullRequests")).toBe("List pull requests");
  });
  test("argument and result gists", () => {
    expect(argsGist({ connection: "shop", sql: "SELECT 1" })).toBe("SELECT 1");
    expect(argsGist({ foo: 3 })).toBe("");
    expect(resultGist("[rye:result:res_1]\n12 rows\na\nb").text).toBe("12 rows (+2 lines)");
    expect(resultGist("").text).toBe("no output");
  });
});

describe("the event stream", () => {
  let server: ReturnType<typeof Bun.serve>;
  let lastBody: unknown;
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        lastBody = await req.json();
        const enc = new TextEncoder();
        // Frames cut mid-way, a comment (the server's heartbeat) and two events in one chunk.
        const chunks = ['data: {"type":"session","session_id":"x"}\n\nda', 'ta: {"type":"tok', 'en","content":"hi"}\n\n: ping\n\n', 'data: {"type":"done","session_id":"x"}\n\n'];
        return new Response(
          new ReadableStream({
            async start(c) {
              for (const chunk of chunks) {
                c.enqueue(enc.encode(chunk));
                await Bun.sleep(2);
              }
              c.close();
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });
    process.env.RYE_AGENT_URL = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => {
    server.stop(true);
    delete process.env.RYE_AGENT_URL;
  });

  test("parses frames however they are cut, and posts the body as JSON", async () => {
    const events: SSEEvent[] = [];
    for await (const ev of streamChat({ message: "hello", session_id: "x" })) events.push(ev);
    expect(events.map((e) => e.type)).toEqual(["session", "token", "done"]);
    expect(events[1].content).toBe("hi");
    expect(lastBody).toEqual({ message: "hello", session_id: "x" });
  });
});
