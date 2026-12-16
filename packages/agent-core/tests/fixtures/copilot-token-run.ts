/**
 * The loop half of tests/copilot-token.test.ts: a Copilot chat turn through the real agent loop, with the token
 * exchange injected and a scripted model below the PII guard, in a process of its own.
 *
 * It runs in its own process because the loop reads and writes the data dir, which is fixed when config.ts is
 * first imported: the test starts this file with `RYE_DATA_DIR` and `RYE_CONFIG_DIR` pointing at temporary
 * folders, and it refuses to run otherwise. Nothing leaves the machine: the exchange is a function, the model a
 * script, and any fetch to another host throws.
 *
 * COPILOT_TOKEN_OUT: where the result is written as JSON.
 */

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const dataDir = process.env.RYE_DATA_DIR ?? "";
const configDir = process.env.RYE_CONFIG_DIR ?? "";
const out = process.env.COPILOT_TOKEN_OUT ?? "";
const tmp = resolve(tmpdir());
for (const dir of [dataDir, configDir, out]) {
  if (!dir || !(resolve(dir).startsWith(tmp) || resolve(dir).startsWith("/private" + tmp) || resolve(dir).startsWith("/tmp/"))) {
    console.error(`refusing to run outside a temporary directory: "${dir}"`);
    process.exit(2);
  }
}

// Only this machine's closed ports (Ollama and Copilot's base URL point at 127.0.0.1:9): GitHub is never asked.
const realFetch = globalThis.fetch;
const outside: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    outside.push(url.host);
    throw new Error(`blocked in the test: ${url.host}`);
  }
  return realFetch(input, init);
}) as typeof fetch;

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
const { setCopilotTokenExchangeForTests } = await import("../../src/copilot-auth.js");
const { copilotEnv } = await import("../../src/harness/env.js");

const EXCHANGED = "tid=exchanged-short-lived;exp=1";
let exchanges = 0;
setCopilotTokenExchangeForTests(async () => {
  exchanges++;
  return { bearer: EXCHANGED, expiresAt: Date.now() / 1000 + 1800 };
});

const keys: unknown[] = [];
const providers: string[] = [];
setModelTransportForTests((model, _context, options) => {
  providers.push(model.provider);
  keys.push((options as { apiKey?: unknown } | undefined)?.apiKey);
  return scriptedReply(model, { text: "All good." });
});

const before = process.env.COPILOT_GITHUB_TOKEN;
const events: string[] = [];
for await (const ev of runAgent("copilot-token-session", "Hello there", new SOPStore(), new MemoryStore(), undefined, undefined, "gpt-4.1")) {
  events.push((ev as { type: string }).type);
}

writeFileSync(
  out,
  JSON.stringify({
    before: before ?? null,
    after: process.env.COPILOT_GITHUB_TOKEN ?? null,
    copilotEnvToken: copilotEnv().COPILOT_GITHUB_TOKEN ?? null,
    exchanged: EXCHANGED,
    exchanges,
    keys,
    providers,
    events,
    outside,
  }),
);
process.exit(0);
