/**
 * The route half of tests/chat-sync.test.ts: the server's own `app` (server.ts), in a process of its own because the
 * data dir is fixed when config.ts is first imported. `RYE_PII_FAKE_MODEL=1` stands in for every model (it echoes the
 * message, or calls a tool named on a line `call <tool> <JSON>`). No model, database or Keychain is reached.
 *
 * CHAT_SYNC_OUT: where the result is written as JSON.
 */

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const dataDir = process.env.RYE_DATA_DIR ?? "";
const configDir = process.env.RYE_CONFIG_DIR ?? "";
const out = process.env.CHAT_SYNC_OUT ?? "";
const tmp = resolve(tmpdir());
for (const dir of [dataDir, configDir, out]) {
  if (!dir || !(resolve(dir).startsWith(tmp) || resolve(dir).startsWith("/private" + tmp) || resolve(dir).startsWith("/tmp/"))) {
    console.error(`refusing to run outside a temporary directory: "${dir}"`);
    process.exit(2);
  }
}
const { DATA_DIR } = await import("../../src/config.js");
if (resolve(DATA_DIR) !== resolve(dataDir)) {
  console.error("the data dir is not the temporary one");
  process.exit(2);
}
const app = (await import("../../src/server.js")).default;

const JSON_HEADERS = { "Content-Type": "application/json", Origin: "http://localhost:8080" };
const call = (path: string, init: RequestInit = {}) => app.request(`http://127.0.0.1${path}`, init);
const json = async (path: string, method = "GET", body?: unknown) => {
  const res = await call(path, { method, headers: JSON_HEADERS, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};

/** One `POST /chat/`: its events in order. */
async function chat(body: Record<string, unknown>): Promise<{ status: number; events: any[] }> {
  const res = await call("/chat/", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
  if (!res.ok || !res.body) return { status: res.status, events: [(await res.json().catch(() => null)) as any] };
  const text = await res.text();
  const events = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
  return { status: res.status, events };
}

// The tabs' event stream (`chats` events), read in the background.
const events: any[] = [];
const stream = await call("/tasks/events");
void (async () => {
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const ev = JSON.parse(line.slice(6));
      if (ev.type === "chats") events.push(ev);
    }
  }
})();

const r: Record<string, unknown> = {};
r.webUrl = (await json("/health")).body.web_url;

// A new chat from the CLI.
const first = await chat({ message: "hello from the terminal", save: true });
const session = first.events.find((e) => e.type === "session");
r.first = { chatId: session?.chat_id, messageIndex: session?.message_index, ended: first.events.at(-1)?.type };
const chatId = session.chat_id as string;
const sessionId = session.session_id as string;
// Titles are asked for after the first reply; give it a moment.
await Bun.sleep(300);
r.afterFirst = (await json(`/chat/history/${chatId}`)).body;
r.listed = ((await json("/chat/history?summary=1")).body as any[]).some((c) => c.id === chatId);

// A question, answered from the terminal.
const before = (await json(`/chat/history/${chatId}`)).body;
await chat({ message: 'call ask_user_tool {"prompt_type":"text","question":"Which year?"}', save: true, chat_id: chatId, session_id: sessionId });
r.asked = (await json(`/chat/history/${chatId}`)).body;
const answer = await chat({ message: "2024", save: true, chat_id: chatId, session_id: sessionId });
r.answerIndex = answer.events.find((e) => e.type === "session")?.message_index;
r.answered = (await json(`/chat/history/${chatId}`)).body;

// A tab holding the copy from before those turns saves over it.
r.stalePut = await json(`/chat/history/${chatId}`, "PUT", { ...before, messages: [...before.messages, { role: "user", content: "from a stale tab" }], baseRevision: before.revision });
r.afterStale = (await json(`/chat/history/${chatId}`)).body;
const current = r.afterStale as any;
r.currentPut = await json(`/chat/history/${chatId}`, "PUT", { ...current, title: "Renamed in a tab", baseRevision: current.revision, messages: [...current.messages, { role: "user", content: "noted" }] });

// Busy: a second request while one runs in the session (a slow tool call keeps the first going).
const { markSessionRunning } = await import("../../src/session/lifecycle.js");
const release = markSessionRunning(sessionId);
const busyStarted = Date.now();
const busyRes = await chat({ message: "again", save: true, chat_id: chatId, session_id: sessionId });
release();
r.busy = { status: busyRes.status, body: busyRes.events[0], waited: Date.now() - busyStarted };

r.unknownChat = (await chat({ message: "x", save: true, chat_id: "no-such-chat" })).status;

// A web chat (the tab saves it), then an edit from an old copy and from the current one.
const webChatId = "web-chat-1";
const web = await chat({ message: "from the web" });
const webSession = web.events.find((e) => e.type === "session").session_id;
const saved = await json(`/chat/history/${webChatId}`, "PUT", { id: webChatId, title: "Web", sessionId: webSession, updatedAt: Date.now(), messages: [{ role: "user", content: "from the web" }, { role: "assistant", content: "echo" }], baseRevision: 0 });
r.webChatId = webChatId;
// The CLI continues it.
await chat({ message: "from the terminal", save: true, chat_id: webChatId, session_id: webSession });
// The tab sends from its copy, which hasn't seen that turn: refused, with the chat to reload.
const staleSend = await chat({ message: "next", session_id: webSession, base_revision: saved.body.revision });
r.staleSend = { status: staleSend.status, body: staleSend.events[0] };
// A tab's own save right before its send doesn't make the send stale (only the server's writes do).
const own = (await json(`/chat/history/${webChatId}`)).body;
await json(`/chat/history/${webChatId}`, "PUT", { ...own, baseRevision: own.revision, messages: [...own.messages, { role: "user", content: "x" }] });
const ownSend = await chat({ message: "next", session_id: webSession, base_revision: own.revision });
r.ownSend = ownSend.status;
const staleRewind = await chat({ message: "edited", session_id: webSession, rewind: { chat_id: webChatId, index: 0, base_revision: saved.body.revision } });
r.staleRewind = { status: staleRewind.status, body: staleRewind.events[0] };
const latest = (await json(`/chat/history/${webChatId}`)).body;
const rewind = await chat({ message: "edited", session_id: webSession, rewind: { chat_id: webChatId, index: 0, base_revision: latest.revision } });
r.rewind = { first: rewind.events[0] };

await Bun.sleep(100);
r.events = events;
writeFileSync(out, JSON.stringify(r, null, 2));
process.exit(0);
