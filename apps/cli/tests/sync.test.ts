import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import type { SSEEvent } from "@rye/shared";
import { streamChat, type ChatRequest } from "../src/agent";
import { runExchange, type ChatIO } from "../src/render";
import { fitTable, messageUrl, openAddress, openerCommand, ReplyFilter, toolLinks, type ReplyPiece } from "../src/links";

/*
 * Chat sync in the terminal (docs/design/cli.md §3.3–3.4): turns saved into the chat list (`save: true`, the chat's
 * id carried through an exchange), `--chat`, `--last` and `-s` against a stub server, and what the terminal can't
 * draw printed as a link to that message in the web app. No browser is ever started: `/open` runs `$BROWSER`, which
 * the process tests point at a script that writes the address to a file.
 */

chalk.level = 0;

function shown(pieces: ReplyPiece[]): string {
  return pieces.map((p) => ("text" in p ? p.text : `<${p.link.kind}: ${p.link.label}>\n`)).join("");
}

/** The filter's output for `text` fed `step` characters at a time. */
function filtered(text: string, step: number, columns = 40): string {
  const f = new ReplyFilter(columns);
  const out: ReplyPiece[] = [];
  for (let i = 0; i < text.length; i += step) out.push(...f.push(text.slice(i, i + step)));
  out.push(...f.end());
  return shown(out);
}

const REPLY = [
  "Revenue rose.",
  "```chart",
  '{"title": "Revenue by month", "type": "bar", "data": []}',
  "```",
  "`code` at the start of a line.",
  "| a | b |",
  "|---|---|",
  "| 1 | 2 |",
  "The logo: ![logo](assets/logo.png) here.",
  "```sql",
  "| not | a table |",
  "```",
  "~~~mermaid",
  "%% a comment",
  "flowchart TD",
  "  A --> B",
  "~~~",
  "```ui",
  '{"tiles": [{"type": "highlight"}, {"type": "finding"}]}',
  "```",
  "| region name here | revenue in dollars | orders |",
  "|---|---:|---|",
  "| North America | 1,200 | 3 |",
  "Done.",
].join("\n");

describe("what the terminal can't draw", () => {
  test("linked blocks become one line, plain code and narrow tables stay, wide tables are cut; however it streams", () => {
    const whole = filtered(REPLY, REPLY.length);
    expect(whole).toBe(
      [
        "Revenue rose.",
        "<chart: Revenue by month>",
        "`code` at the start of a line.",
        "| a | b |",
        "|---|---|",
        "| 1 | 2 |",
        "The logo: ![logo](assets/logo.png) here.",
        "<image: logo>",
        "```sql",
        "| not | a table |",
        "```",
        "<diagram: flowchart TD>",
        "<summary: 2 tiles>",
        "| region name here |",
        "| ---------------- |",
        "| North America    |",
        "<table: 2 more columns>",
        "Done.",
      ].join("\n"),
    );
    for (const step of [1, 2, 3, 5, 8, 13]) expect(filtered(REPLY, step)).toBe(whole);
  });

  test("text that can't start a block goes out at once; a block cut off by the reply's end still becomes its link", () => {
    const f = new ReplyFilter(80);
    expect(shown(f.push("Plain words"))).toBe("Plain words");
    expect(shown(f.push(" and more.\n``"))).toBe(" and more.\n");
    expect(shown(f.push("`chart\n{\"title\": \"Cut"))).toBe("");
    expect(shown(f.end())).toBe("<chart: >\n");
  });

  test("a table as wide as the terminal stays whole", () => {
    expect(fitTable(["| a | b |", "|---|---|"], 9)).toEqual([{ text: "| a | b |\n|---|---|\n" }]);
  });

  test("files and stored results in a tool's output", () => {
    expect(toolLinks("Saved report.html, 3 KB. The user has a card.\n[rye:artifact:a1:v2]")).toEqual([{ kind: "file", label: "report.html" }]);
    expect(toolLinks("First 20 of 500:\n…\n[rye:result:res_9]")).toEqual([{ kind: "result", label: "res_9" }]);
    expect(toolLinks("count\n42")).toEqual([]);
  });

  test("addresses, /open, and the opener", () => {
    expect(messageUrl("http://h:8080/", "c 1", 4)).toBe("http://h:8080/c/c%201?m=4");
    expect(messageUrl("http://h:8080", "c1")).toBe("http://h:8080/c/c1");
    const state = { webUrl: "http://h", chatId: "c1", lastLink: "http://h/c/c1?m=5" };
    expect(openAddress(state, "")).toEqual({ url: "http://h/c/c1?m=5" });
    expect(openAddress(state, "#12")).toEqual({ url: "http://h/c/c1?m=12" });
    expect(openAddress({ ...state, lastLink: undefined }, "")).toEqual({ url: "http://h/c/c1" });
    expect(openAddress(state, "chart")).toHaveProperty("error");
    expect(openAddress({ webUrl: "http://h" }, "")).toEqual({ error: expect.stringContaining("send a message") });
    expect(openAddress({ chatId: "c1" }, "")).toEqual({ error: expect.stringContaining("web_url") });
    expect(openerCommand("http://x", {}, "darwin")).toEqual(["open", "http://x"]);
    expect(openerCommand("http://x", {}, "linux")).toEqual(["xdg-open", "http://x"]);
    expect(openerCommand("http://x", { BROWSER: 'firefox --new-tab' }, "linux")).toEqual(["firefox", "--new-tab", "http://x"]);
  });
});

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
  return { write: (s) => void (out += s), answer: async () => null, continueAfterPause: async () => false, text: () => out, ...over };
}

describe("a saved exchange", () => {
  test("a new chat: its id comes with the session, the answer goes into it, and links point at each reply", async () => {
    const { stream, bodies } = scripted(
      [
        { type: "session", session_id: "s1", chat_id: "c-made", message_index: 1 },
        { type: "token", content: "Here:\n```chart\n{\"title\": \"Sales\"}\n```\n" },
        { type: "tool_start", name: "write_artifact_tool", args: { name: "report" } },
        { type: "tool_result", name: "write_artifact_tool", content: "Saved report.html, 2 KB.\n[rye:artifact:a1:v1]" },
        { type: "prompt", prompt_id: "p", prompt_type: "yesno", question: "Email it?" },
        { type: "done", session_id: "s1" },
      ],
      [
        { type: "session", session_id: "s1", chat_id: "c-made", message_index: 3 },
        { type: "token", content: "Sent." },
        { type: "reply_done" },
        { type: "agent_turn_start", agent_id: "a1", name: "Marvin", slug: "marvin", routed: "follow-up", message_index: 4 },
        { type: "token", content: "| wide column one | wide column two |\n|---|---|\n| 1 | 2 |\n" },
        { type: "done", session_id: "s1" },
      ],
    );
    const t = io({ answer: async () => "Yes", links: { webUrl: "http://web:8381", columns: 24 } });
    const result = await runExchange({ message: "report", save: true, model: "m" }, t, new Map(), stream);
    expect(bodies[0]).toEqual({ message: "report", save: true, model: "m" });
    expect(bodies[1]).toEqual({ message: "Yes", session_id: "s1", model: "m", save: true, chat_id: "c-made" });
    expect(result).toEqual({ sessionId: "s1", chatId: "c-made", lastLink: "http://web:8381/c/c-made?m=4", stopped: false });
    const text = t.text();
    expect(text).toContain("Here:\n[chart: Sales · open in Rye: http://web:8381/c/c-made?m=1]\n");
    expect(text).toContain("    [file: report.html · open in Rye: http://web:8381/c/c-made?m=1]\n");
    expect(text).toContain("| wide column one |\n");
    expect(text).toContain("[table: 1 more column · open in Rye: http://web:8381/c/c-made?m=4]\n");
  });

  test("without the web app's address, or outside the chat list, what can't be drawn is only named", async () => {
    const { stream } = scripted([
      { type: "session", session_id: "s2" },
      { type: "token", content: "```mermaid\ngraph LR\n```" },
      { type: "done", session_id: "s2" },
    ]);
    const t = io({ links: { webUrl: "http://web" } });
    const result = await runExchange({ message: "draw" }, t, new Map(), stream);
    expect(t.text()).toContain("[diagram: graph LR · not drawn in the terminal]");
    expect(result.chatId).toBeUndefined();
    expect(result.lastLink).toBeUndefined();
  });
});

// The CLI as a process against a stub server.
describe("rye chat --chat, --last and -s against a stub server", () => {
  let server: ReturnType<typeof Bun.serve>;
  let dir: string;
  const posts: ChatRequest[] = [];
  const summaries = [
    { id: "c-old", title: "Refund report", sessionId: "s-old", updatedAt: 1, messageCount: 2 },
    { id: "c-new", title: "Deploy failures", sessionId: "s-new", updatedAt: 3, messageCount: 8 },
    { id: "c-code", title: "Fix the build", sessionId: "s-code", updatedAt: 2, messageCount: 1, kind: "code" },
  ];
  const deployMessages = Array.from({ length: 8 }, (_, i) =>
    i % 2 === 0 ? { role: "user", content: `question ${i}` } : { role: "assistant", content: `answer ${i}` },
  );

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "rye-cli-sync-"));
    writeFileSync(join(dir, "browser.ts"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(join(dir, "opened.txt"))}, process.argv[2] + "\\n");\n`);
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const json = (v: unknown, status = 200) => Response.json(v, { status });
        if (url.pathname === "/health") return json({ status: "ok", model: "m1", web_url: "http://web:8381" });
        if (url.pathname === "/chat/tools") return json({ groups: [] });
        if (url.pathname === "/agents/") return json([]);
        if (url.pathname === "/env/active") return json({ key: "default" });
        if (url.pathname === "/pii/") return json({ settings: { defaults: {} } });
        if (url.pathname.startsWith("/pii/chat/")) return json({ enabled: false });
        if (url.pathname === "/chat/history" && url.searchParams.get("summary") === "1") return json(summaries);
        if (url.pathname === "/chat/history/c-new") return json({ ...summaries[1], messages: deployMessages });
        if (url.pathname === "/chat/history/c-old") {
          return json({
            ...summaries[0],
            messages: [{ role: "user", content: "refunds?" }, { role: "assistant", content: "Which month?" }],
            pendingPrompt: { id: "p1", type: "choice", question: "Which month?", options: ["May", "June"] },
          });
        }
        if (url.pathname === "/chat/" && req.method === "POST") {
          const body = (await req.json()) as ChatRequest;
          posts.push(body);
          const chatId = body.chat_id ?? (body.save ? "c-made" : undefined);
          const events: SSEEvent[] = [
            { type: "session", session_id: body.session_id ?? "s-made", ...(chatId ? { chat_id: chatId, message_index: 9 } : {}) },
            { type: "token", content: "Here is the chart:\n```chart\n{\"title\": \"Deploys\"}\n```\n" },
            { type: "done", session_id: body.session_id ?? "s-made" },
          ];
          return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
        }
        return json({ error: "Not here" }, 404);
      },
    });
  });

  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  async function rye(args: string[], stdin = ""): Promise<{ code: number; out: string; err: string }> {
    const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/index.ts"), ...args], {
      env: {
        ...process.env,
        RYE_AGENT_URL: `http://127.0.0.1:${server.port}`,
        RYE_CLI_CONFIG_DIR: dir,
        BROWSER: `bun ${join(dir, "browser.ts")}`,
        NO_COLOR: "1",
        FORCE_COLOR: "0",
      },
      stdout: "pipe",
      stderr: "pipe",
      stdin: new Blob([stdin]),
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out, err };
  }

  async function opened(count: number): Promise<string[]> {
    const file = join(dir, "opened.txt");
    const read = () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []);
    for (let i = 0; i < 80 && read().length < count; i++) await Bun.sleep(50);
    return read();
  }

  test("--chat continues a chat by title words: its last messages, then turns saved into it; /open opens the link", async () => {
    posts.length = 0;
    const r = await rye(["chat", "--chat", "deploy"], "next one\n/open\n/open 2\n/session\n");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Deploy failures · c-new · http://web:8381/c/c-new");
    expect(r.out).toContain("2 earlier messages");
    expect(r.out).not.toContain("question 0");
    expect(r.out).toContain("question 2");
    expect(r.out).toContain("answer 7");
    expect(posts).toEqual([{ message: "next one", session_id: "s-new", save: true, chat_id: "c-new" }]);
    expect(r.out).toContain("[chart: Deploys · open in Rye: http://web:8381/c/c-new?m=9]");
    expect(r.out).toContain("Chat c-new · session s-new · http://web:8381/c/c-new");
    expect(r.out).toContain("Continue it with: rye chat --chat c-new");
    // Each opener runs detached, so they may finish in either order.
    expect((await opened(2)).sort()).toEqual(["http://web:8381/c/c-new?m=2", "http://web:8381/c/c-new?m=9"]);
    expect(r.out).toContain("Opened http://web:8381/c/c-new?m=9");
  });

  test("--last is the latest chat; a waiting question is shown at once and the next message answers it", async () => {
    posts.length = 0;
    const last = await rye(["chat", "--last"], "");
    expect(last.out).toContain("Deploy failures · c-new");
    const waiting = await rye(["chat", "--chat", "c-old"], "June\n");
    expect(waiting.out).toContain("Which month? [May | June]");
    expect(posts).toEqual([{ message: "June", session_id: "s-old", save: true, chat_id: "c-old" }]);
  });

  test("a new chat is saved; -s finds a session's chat, and a session outside the list stays unsaved", async () => {
    posts.length = 0;
    const made = await rye(["chat", "--steps", "hello"]);
    expect(made.code).toBe(0);
    expect(posts[0]).toEqual({ message: "hello", save: true });
    expect(made.out).toContain("Chat c-made. Continue it with: rye chat --chat c-made · http://web:8381/c/c-made");
    await rye(["chat", "-s", "s-old", "--steps", "again"]);
    expect(posts[1]).toEqual({ message: "again", session_id: "s-old", save: true, chat_id: "c-old" });
    const loose = await rye(["chat", "-s", "s-cli-only", "--steps", "hi"]);
    expect(posts[2]).toEqual({ message: "hi", session_id: "s-cli-only" });
    expect(loose.out).toContain("[chart: Deploys · not drawn in the terminal]");
    expect(loose.out).toContain("Session s-cli-only.");
  });

  test("a code session or a background run is continued in the web app", async () => {
    const r = await rye(["chat", "--chat", "c-code", "hi"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("continue it in the web app");
  });
});
