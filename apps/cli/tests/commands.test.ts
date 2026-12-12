import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import type { NoteSummary, SSEEvent, Task } from "@rye/shared";
import { editorArgv, editorCommand, findNote, splitCommand } from "../src/notes.js";
import { parseAssignee, parseLinkFlag, parsePriority, taskLine, taskNumberOf, whenText, listGroups } from "../src/tasks.js";
import { CLI_SLASH_COMMANDS, onOff, readSlash, slashHelp } from "../src/slash.js";
import { JsonEvents } from "../src/render.js";
import { isLoopbackUrl } from "../src/output.js";
import { chatLines, pickChat } from "../src/commands/chats.js";

chalk.level = 0;

const ZONE = "America/New_York";
// Thursday 2026-12-10, 12:00 in New York.
const NOW = Date.UTC(2026, 11, 10, 17, 0);
const ctx = { timeZone: ZONE, hour12: false, agents: new Map([["a1", "Marvin"]]), now: NOW };

function task(over: Partial<Task> = {}): Task {
  return {
    id: 1, number: 12, title: "Rotate the API key", notes: "", status: "open", priority: "none", assignee: null,
    dueAt: null, dueAllDay: false, remindAt: null, remindedAt: null, remindLate: false, labels: [], links: [],
    createdBy: "user", position: 1, createdAt: NOW, updatedAt: NOW, completedAt: null, run: null, comments: 0, commentsAt: 0,
    ...over,
  };
}

describe("tasks", () => {
  test("whenText says days the way the List does", () => {
    const tomorrow3pm = Date.UTC(2026, 11, 11, 20, 0);
    expect(whenText(tomorrow3pm, false, ctx)).toBe("tomorrow 15:00");
    expect(whenText(Date.UTC(2026, 11, 10, 5, 0), true, ctx)).toBe("today");
    expect(whenText(Date.UTC(2026, 11, 14, 5, 0), true, ctx)).toBe("Mon");
    expect(whenText(Date.UTC(2026, 11, 31, 5, 0), true, ctx)).toBe("Dec 31");
    expect(whenText(Date.UTC(2027, 0, 20, 5, 0), true, ctx)).toBe("Jan 20, 2027");
    expect(whenText(tomorrow3pm, false, { ...ctx, hour12: true })).toBe("tomorrow 3:00 PM");
  });

  test("taskLine: number, title, then what was read", () => {
    const t = task({ remindAt: Date.UTC(2026, 11, 11, 20, 0), labels: ["ops"], priority: "high", assignee: "rye" });
    expect(taskLine(t, ctx)).toBe("T-12 Rotate the API key · reminds tomorrow 15:00 · #ops · high · Rye");
    expect(taskLine(task({ status: "done", assignee: "a1" }), ctx)).toBe("T-12 Rotate the API key · done · Marvin");
    expect(taskLine(task({ dueAt: Date.UTC(2026, 11, 9, 5, 0), dueAllDay: true }), ctx)).toBe("T-12 Rotate the API key · overdue, due yesterday");
  });

  test("flags are read and refused with the reason", () => {
    expect(parseLinkFlag("https://wiki/x")).toEqual({ type: "url", ref: "https://wiki/x" });
    expect(parseLinkFlag("note:Runbooks/Access.md")).toEqual({ type: "note", ref: "Runbooks/Access.md" });
    expect(parseLinkFlag("JIRA:OPS-1")).toEqual({ type: "jira", ref: "OPS-1" });
    expect(() => parseLinkFlag("ftp://x")).toThrow(/Can't read the link/);
    expect(parsePriority("!High")).toBe("high");
    expect(parsePriority("med")).toBe("medium");
    expect(() => parsePriority("p1")).toThrow(/Priority is one of/);
    const agents = [{ id: "a1", slug: "marvin", name: "Marvin" }];
    expect(parseAssignee("@marvin", agents)).toBe("a1");
    expect(parseAssignee("Marvin", agents)).toBe("a1");
    expect(parseAssignee("me", agents)).toBe("me");
    expect(parseAssignee("none", agents)).toBeNull();
    expect(() => parseAssignee("@zaphod", agents)).toThrow(/@marvin/);
    expect(taskNumberOf("T-12")).toBe(12);
    expect(taskNumberOf("#t12")).toBe(12);
    expect(taskNumberOf("12")).toBe(12);
    expect(() => taskNumberOf("twelve")).toThrow(/isn't a task number/);
  });

  test("listGroups: open by default, today, all", () => {
    const groups = [
      { id: "overdue", tasks: [task()] },
      { id: "today", tasks: [] },
      { id: "later", tasks: [task()] },
      { id: "done", tasks: [task()] },
    ];
    expect(listGroups(groups, "open").map((g) => g.id)).toEqual(["overdue", "later"]);
    expect(listGroups(groups, "today").map((g) => g.id)).toEqual(["overdue"]);
    expect(listGroups(groups, "all").map((g) => g.id)).toEqual(["overdue", "later", "done"]);
  });
});

describe("notes", () => {
  const notes: NoteSummary[] = [
    { path: "Runbooks/Access.md", title: "Access review", mtime: 2, size: 1, tags: 0, aliases: ["Quarterly access"] },
    { path: "Inbox.md", title: "Inbox", mtime: 3, size: 1, tags: 0 },
    { path: "Runbooks/Deploy.md", title: "Deploy", mtime: 1, size: 1, tags: 0 },
  ];

  test("a name is found as a [[link]] finds it", () => {
    expect(findNote({ notes }, "access").found).toBe("Runbooks/Access.md");
    expect(findNote({ notes }, "Runbooks/Deploy").found).toBe("Runbooks/Deploy.md");
    expect(findNote({ notes }, "Quarterly access").found).toBe("Runbooks/Access.md");
    expect(findNote({ notes }, "[[Inbox]]").found).toBe("Inbox.md");
    const missing = findNote({ notes }, "runbooks dep");
    expect(missing).toEqual({ found: null, close: ["Runbooks/Deploy.md"], create: "runbooks dep.md" });
    expect(findNote({ notes }, "Ideas/New one").create).toBe("Ideas/New one.md");
  });

  test("the editor: $VISUAL, $EDITOR, then nvim, nano, vi", () => {
    const none = () => null;
    expect(editorCommand({ VISUAL: "code -w", EDITOR: "nano" }, none)).toEqual(["code", "-w"]);
    expect(editorCommand({ EDITOR: '"/Applications/My Editor" --wait' }, none)).toEqual(["/Applications/My Editor", "--wait"]);
    expect(editorCommand({}, (b) => (b === "nano" ? "/usr/bin/nano" : null))).toEqual(["/usr/bin/nano"]);
    expect(editorCommand({}, none)).toBeNull();
    expect(splitCommand("vim -u 'my rc'")).toEqual(["vim", "-u", "my rc"]);
  });

  test("a line goes to editors that take +N", () => {
    expect(editorArgv(["/usr/bin/nvim"], "/v/a.md", 12)).toEqual(["/usr/bin/nvim", "+12", "/v/a.md"]);
    expect(editorArgv(["nano"], "/v/a.md", 3)).toEqual(["nano", "+3", "/v/a.md"]);
    expect(editorArgv(["code", "-w"], "/v/a.md", 12)).toEqual(["code", "-w", "/v/a.md"]);
    expect(editorArgv(["vi"], "/v/a.md")).toEqual(["vi", "/v/a.md"]);
  });
});

describe("slash commands", () => {
  test("the shared table's commands a terminal can do, plus the CLI's own", () => {
    const names = CLI_SLASH_COMMANDS.map((c) => c.name);
    for (const n of ["goal", "sop", "task", "chat", "note", "new", "help", "continue", "session", "model", "env", "pii", "exit"]) expect(names).toContain(n);
    for (const n of ["voice", "quick", "file", "tool", "search"]) expect(names).not.toContain(n);
    expect(slashHelp().some((l) => l.startsWith("/goal <what done looks like>"))).toBe(true);
  });

  test("a line is read as a command only when it is one", () => {
    expect(readSlash("/goal all tests pass")).toMatchObject({ kind: "send" });
    expect(readSlash("/runbook deploy")).toMatchObject({ kind: "cli", does: "sop", arg: "deploy" });
    expect(readSlash("/pii off")).toMatchObject({ kind: "cli", does: "pii", arg: "off" });
    expect(readSlash("/clear")).toMatchObject({ kind: "cli", does: "new" });
    expect(readSlash("/he")).toMatchObject({ kind: "unknown", name: "he" });
    expect((readSlash("/he") as { suggestions: Array<{ name: string }> }).suggestions[0].name).toBe("help");
    expect(readSlash("/usr/bin is a folder")).toEqual({ kind: "text" });
    expect(readSlash("and/or")).toEqual({ kind: "text" });
    expect(readSlash("/ 2")).toEqual({ kind: "text" });
    expect(onOff("ON")).toBe(true);
    expect(onOff("off")).toBe(false);
    expect(onOff("maybe")).toBeNull();
  });
});

describe("rye chat --json", () => {
  test("the small event set, mapped from the server's", () => {
    const j = new JsonEvents(new Map([["sql_query_tool", "Run SQL query"]]));
    const evs: SSEEvent[] = [
      { type: "session", session_id: "s1" },
      { type: "iter_start" },
      { type: "token", content: "Let me look." },
      { type: "tool_pending", name: "sql_query_tool" },
      { type: "tool_start", name: "sql_query_tool", args: { sql: "SELECT 1" } },
      { type: "tool_result", name: "sql_query_tool", content: "1 row" },
      { type: "token", content: "There is " },
      { type: "token", content: "one." },
      { type: "usage", input_tokens: 10, output_tokens: 3, model: "m" },
      { type: "reply_done" },
      { type: "agent_turn_start", name: "Marvin", slug: "marvin" },
      { type: "token", content: "Agreed." },
      { type: "done", session_id: "s1" },
    ];
    const out = evs.flatMap((e) => j.map(e));
    expect(out).toEqual([
      { type: "session", session_id: "s1" },
      { type: "text", text: "Let me look." },
      { type: "step", tool: "sql_query_tool", title: "Run SQL query", args: { sql: "SELECT 1" } },
      { type: "step_result", tool: "sql_query_tool", title: "Run SQL query", ok: true, output: "1 row" },
      { type: "text", text: "There is " },
      { type: "text", text: "one." },
      { type: "usage", model: "m", input_tokens: 10, output_tokens: 3 },
      { type: "reply", speaker: "Rye", text: "There is one." },
      { type: "speaker", name: "Marvin", agent: "marvin" },
      { type: "text", text: "Agreed." },
      { type: "reply", speaker: "Marvin", agent: "marvin", text: "Agreed." },
      { type: "done", session_id: "s1" },
    ]);
    expect(j.ended).toBe("done");
  });

  test("a question ends it waiting; a closed stream is an error", () => {
    const j = new JsonEvents();
    const out = [
      ...j.map({ type: "prompt", prompt_type: "choice", question: "Run it?", options: ["Allow once", "Deny"] }),
      ...j.map({ type: "done", session_id: "s2" }),
    ];
    expect(out).toEqual([
      { type: "question", question: "Run it?", options: ["Allow once", "Deny"], approval: true, multi: false },
      { type: "done", session_id: "s2", waiting: "question" },
    ]);
    const k = new JsonEvents();
    k.map({ type: "token", content: "half" });
    expect(k.closed()).toEqual([
      { type: "reply", speaker: "Rye", text: "half" },
      { type: "error", message: "The reply stream closed before it finished." },
    ]);
  });
});

describe("chats", () => {
  const chats = [
    { id: "c-old", title: "Refund report", sessionId: "s-old", updatedAt: 1, messageCount: 2 },
    { id: "c-new", title: "Deploy failures", sessionId: "s-new", updatedAt: 2, messageCount: 4 },
    { id: "c-dup", title: "Refund questions", sessionId: "s-dup", updatedAt: 3, messageCount: 1 },
  ];

  test("a chat by id, address, session or title words; none is the latest", () => {
    expect(pickChat(chats, undefined).id).toBe("c-dup");
    expect(pickChat(chats, "c-old").id).toBe("c-old");
    expect(pickChat(chats, "http://127.0.0.1:8080/c/c-new?m=3").id).toBe("c-new");
    expect(pickChat(chats, "s-old").id).toBe("c-old");
    expect(pickChat(chats, "deploy").id).toBe("c-new");
    expect(() => pickChat(chats, "refund")).toThrow(/matches 2 chats/);
    expect(() => pickChat(chats, "nothing")).toThrow(/No chat/);
  });

  test("a stored chat reads like the live one", () => {
    const lines = chatLines(
      [
        { role: "user", content: "How many orders?" },
        {
          role: "assistant",
          content: "There are 3.",
          turns: [{ thinking: "", toolCalls: [{ name: "sql_query_tool", args: { sql: "SELECT count(*) FROM orders" }, result: "3\n" }] }],
          meta: { startedAt: 0 },
        },
        { role: "user", content: "Continue", kind: "continue" },
        { role: "assistant", content: "Done.", agentId: "a1" },
      ],
      new Map([["sql_query_tool", "Run SQL query"]]),
      new Map([["a1", "Marvin"]]),
    );
    expect(lines).toEqual([
      "You: How many orders?",
      "Rye:",
      "  ● Run SQL query · SELECT count(*) FROM orders",
      "    ↳ 3",
      "There are 3.",
      "  ↳ Continue",
      "Marvin:",
      "Done.",
    ]);
  });
});

test("only loopback addresses count as this machine", () => {
  expect(isLoopbackUrl("http://127.0.0.1:7337")).toBe(true);
  expect(isLoopbackUrl("http://localhost:7337")).toBe(true);
  expect(isLoopbackUrl("http://[::1]:7337")).toBe(true);
  expect(isLoopbackUrl("http://192.168.1.5:7337")).toBe(false);
  expect(isLoopbackUrl("http://rye.example.com")).toBe(false);
});

// The CLI as a process against a stub server: what it sends, prints and exits with.
describe("rye task against a stub server", () => {
  let server: ReturnType<typeof Bun.serve>;
  let dir: string;
  const seen: Array<{ method: string; path: string; body: unknown }> = [];
  const stored = task({ id: 7, number: 3, title: "Quarterly access review", labels: ["audit", "ops"] });

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "rye-cli-test-"));
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === "GET" ? null : await req.json().catch(() => null);
        seen.push({ method: req.method, path: url.pathname + url.search, body });
        const json = (v: unknown) => Response.json(v);
        if (url.pathname === "/profile/") return json({ timeZone: ZONE, timeFormat: "24h" });
        if (url.pathname === "/agents/") return json([{ id: "a1", slug: "marvin", name: "Marvin" }]);
        if (url.pathname === "/tasks/parse") {
          const b = body as { line: string; field?: string };
          if (b.field) return json({ when: b.line === "dec 31" ? { at: Date.UTC(2027, 0, 1, 5), allDay: true } : null });
        }
        if (url.pathname === "/tasks/" && req.method === "POST") return json({ task: { ...stored, ...(body as object), labels: stored.labels } });
        if (url.pathname === "/tasks/" && req.method === "GET") return json({ tasks: [stored], labels: [], timeZone: ZONE });
        if (url.pathname === "/tasks/number/3") return json({ task: stored });
        if (url.pathname.startsWith("/tasks/number/")) return Response.json({ error: "There is no such task.", code: "not_found" }, { status: 404 });
        if (url.pathname === "/tasks/7" && req.method === "PATCH") return json({ task: { ...stored, ...(body as object) } });
        return json({ error: "Not here" });
      },
    });
  });

  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  async function rye(...args: string[]): Promise<{ code: number; out: string; err: string }> {
    const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/index.ts"), ...args], {
      env: { ...process.env, RYE_AGENT_URL: `http://127.0.0.1:${server.port}`, RYE_CLI_CONFIG_DIR: dir, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out, err };
  }

  test("add sends the line and every flag, and prints the number", async () => {
    seen.length = 0;
    const r = await rye("task", "add", "Quarterly access review #ops", "--due", "dec 31", "--priority", "medium", "--label", "audit", "--assignee", "@marvin", "--link", "note:Runbooks/Access.md", "--quiet");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toBe("T-3\n");
    const post = seen.find((s) => s.path === "/tasks/" && s.method === "POST");
    expect(post?.body).toEqual({
      line: "Quarterly access review #ops",
      dueAt: Date.UTC(2027, 0, 1, 5),
      dueAllDay: true,
      priority: "medium",
      labels: ["audit"],
      assignee: "a1",
      links: [{ type: "note", ref: "Runbooks/Access.md" }],
    });
  });

  test("a date it can't read is refused before anything is sent", async () => {
    seen.length = 0;
    const r = await rye("task", "add", "x", "--due", "someday");
    expect(r.code).toBe(1);
    expect(r.err).toContain('Can\'t read "someday"');
    expect(seen.some((s) => s.path === "/tasks/" && s.method === "POST")).toBe(false);
  });

  test("done finds the task by its number", async () => {
    seen.length = 0;
    const r = await rye("task", "done", "T-3");
    expect(r.code).toBe(0);
    expect(r.out).toContain("✓ T-3 Quarterly access review · done");
    expect(seen.find((s) => s.method === "PATCH")).toEqual({ method: "PATCH", path: "/tasks/7", body: { status: "done" } });
    expect((await rye("task", "done", "T-99")).code).toBe(1);
  });

  test("no server: exit 3", async () => {
    const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/index.ts"), "task", "list"], {
      env: { ...process.env, RYE_AGENT_URL: "http://127.0.0.1:9", RYE_CLI_CONFIG_DIR: dir, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(3);
    expect(await new Response(proc.stderr).text()).toContain("No Rye server");
  });
});
