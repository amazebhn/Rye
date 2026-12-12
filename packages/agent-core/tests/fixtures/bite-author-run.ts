/**
 * The loop half of tests/bites-authoring.test.ts: one bite authoring turn and one ordinary turn through the real
 * agent loop against a scripted model, in a process of its own (the loop writes the data dir, which is fixed when
 * config.ts is first imported). It records what each model call was sent: the system prompt and the tools offered.
 * No model is called and no database is reached.
 *
 * BITE_AUTHOR_OUT: where the result is written as JSON.
 */

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dataDir = process.env.RYE_DATA_DIR ?? "";
const configDir = process.env.RYE_CONFIG_DIR ?? "";
const out = process.env.BITE_AUTHOR_OUT ?? "";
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
const { scriptedReply } = await import("../../src/pii/fake-model.js");
const { authoringAgentFor } = await import("../../src/bites/authoring.js");
const { BitesService } = await import("../../src/bites/service.js");
const { setBiteToolService } = await import("../../src/tools/bites.js");

const calls: Array<{ system: string; tools: string[] }> = [];
setModelTransportForTests((model, context) => {
  const tools = (context.tools ?? []).map((t) => t.name);
  if (tools.length > 0) calls.push({ system: context.systemPrompt ?? "", tools });
  return scriptedReply(model, { text: "Done." });
});
let queries = 0;
setBiteToolService(
  new BitesService({
    dbPath: join(DATA_DIR, "bites.db"),
    driver: () => ({
      query: async () => (queries++, []),
      tables: async () => (queries++, []),
      describe: async () => (queries++, null),
      databases: async () => (queries++, []),
      ping: async () => {},
    }),
  }),
);

const drain = async (it: AsyncGenerator<unknown>) => {
  for await (const _ of it) void _;
};
const memory = new MemoryStore();
const sops = new SOPStore();
const suffix = "You are in BITE CREATION MODE.\nCreate one new bite with save_bite_tool (without an id).";
await drain(runAgent("bite-author-session", "Order numbers like ORD-AB123456", sops, memory, suffix, undefined, undefined, undefined, undefined, authoringAgentFor(suffix)));
const author = calls.splice(0);
await drain(runAgent("ordinary-session", "hello there", sops, memory));
const ordinary = calls.splice(0);

writeFileSync(out, JSON.stringify({ author, ordinary, queries }));
process.exit(0);
