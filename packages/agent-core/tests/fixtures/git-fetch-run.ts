/**
 * The loop half of tests/git-branches.test.ts: git_branches_tool's fetch through the real agent loop against a
 * scripted model, in a process of its own (the loop writes the data dir, which is fixed when config.ts is first
 * imported). The repo it fetches in and its "remote" are temporary folders the test made; the remote is a path, so
 * nothing leaves the machine. No model is called.
 *
 * FETCH_OUT: where the result is written as JSON. FETCH_REPO: the repo (named "work" in config.toml).
 */

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const dataDir = process.env.RYE_DATA_DIR ?? "";
const configDir = process.env.RYE_CONFIG_DIR ?? "";
const out = process.env.FETCH_OUT ?? "";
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
const { runAgent } = await import("../../src/agent/loop.js");
const { MemoryStore } = await import("../../src/memory/store.js");
const { SOPStore } = await import("../../src/sop/store.js");
const { setModelTransportForTests } = await import("../../src/pii/guard.js");
const { lastUserText, scriptedReply } = await import("../../src/pii/fake-model.js");
type Context = import("@earendil-works/pi-ai").Context;

// The model asks for a fetch whenever the user's last message mentions one or answers the question about it,
// once per turn; then it answers.
// Whether git_branches_tool was among the tools offered, per model call of the fail-open turn.
const offeredWhenFresh: boolean[] = [];
setModelTransportForTests((model, context: Context) => {
  if ((context.tools?.length ?? 0) === 0) return scriptedReply(model, { text: "Looked it up" });
  const said = lastUserText(context);
  // Fail open: the model calls git_branches_tool though no word of the message loaded the git group.
  if (/how fresh/i.test(said)) {
    offeredWhenFresh.push((context.tools ?? []).some((t) => t.name === "git_branches_tool"));
    if (!context.messages.some((m) => m.role === "toolResult")) {
      return scriptedReply(model, { text: "", toolCalls: [{ name: "git_branches_tool", arguments: { repo: "work", limit: 1 } }] });
    }
    return scriptedReply(model, { text: "Done." });
  }
  const userText = (m: Context["messages"][number]) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content));
  let at = context.messages.length - 1;
  while (at >= 0 && !(context.messages[at].role === "user" && !userText(context.messages[at]).startsWith("[System]"))) at--;
  const answered = context.messages.slice(at + 1).some((m) => m.role === "toolResult");
  if (!answered && /fetch|allow once|deny/i.test(said)) {
    return scriptedReply(model, { text: "", toolCalls: [{ name: "git_branches_tool", arguments: { repo: "work", fetch: true, limit: 1 } }] });
  }
  return scriptedReply(model, { text: "Done." });
});

const memory = new MemoryStore();
const sops = new SOPStore();
type Ev = { type: string } & Record<string, unknown>;
async function turn(message: string, session = "git-fetch-session"): Promise<Ev[]> {
  const events: Ev[] = [];
  for await (const ev of runAgent(session, message, sops, memory)) {
    const e = ev as Ev;
    if (["prompt", "tool_result", "done", "error"].includes(e.type)) events.push(e);
  }
  return events;
}

const turns = [await turn("Please fetch the work repo."), await turn("Allow once"), await turn("Fetch it again."), await turn("Deny")];
const failOpen = await turn("How fresh is the work checkout?", "fail-open-session");
writeFileSync(out, JSON.stringify({ turns, failOpen, offeredWhenFresh }));
process.exit(0);
