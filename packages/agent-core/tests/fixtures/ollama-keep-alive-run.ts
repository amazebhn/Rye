/**
 * The settings half of tests/ollama-residency.test.ts: the keep_alive each helper call sends to Ollama, with the
 * settings read from config.toml the way the server reads them (`getSettings`).
 *
 * Its own process because the config dir is fixed when config.ts is first imported: the test starts it with
 * `RYE_DATA_DIR` and `RYE_CONFIG_DIR` in temporary folders, and it refuses to run otherwise. Every request goes to a
 * recording stand-in for `fetch` (never a real Ollama), and the residency manager is never turned on, so no memory
 * is read and nothing is unloaded.
 *
 * KEEP_ALIVE_OUT: where the result is written as JSON: for each helper call, the keep_alive in its body (or null).
 */

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const dataDir = process.env.RYE_DATA_DIR ?? "";
const configDir = process.env.RYE_CONFIG_DIR ?? "";
const out = process.env.KEEP_ALIVE_OUT ?? "";
const tmp = resolve(tmpdir());
for (const dir of [dataDir, configDir, out]) {
  if (!dir || !(resolve(dir).startsWith(tmp) || resolve(dir).startsWith("/private" + tmp) || resolve(dir).startsWith("/tmp/"))) {
    console.error(`refusing to run outside a temporary directory: "${dir}"`);
    process.exit(2);
  }
}

const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
const recording = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  bodies.push({ url, body });
  if (!url.startsWith("http://ollama.test")) throw new Error(`unexpected request to ${url}`);
  if (url.endsWith("/v1/systemone")) {
    const answers = Object.fromEntries(Object.keys((body.questions as Record<string, unknown>) ?? {}).map((id) => [id, { type: "noul", noul: 0.9 }]));
    return Response.json({ answers });
  }
  if (url.endsWith("/api/generate")) return Response.json({ response: "yes", logprobs: [{ token: "yes", logprob: -0.1, top_logprobs: [{ token: "yes", logprob: -0.1 }] }] });
  if (url.endsWith("/api/embed")) return Response.json({ embeddings: ((body.input as string[]) ?? []).map(() => [0.1, 0.2, 0.3]) });
  if (url.endsWith("/api/chat")) return Response.json({ message: { content: '{"description": "A chart.", "tags": ["chart"]}' } });
  return new Response("not found", { status: 404 });
}) as unknown as typeof fetch;
globalThis.fetch = recording;

const { DATA_DIR, getSettings } = await import("../../src/config.js");
if (resolve(DATA_DIR) !== resolve(dataDir)) {
  console.error("the data dir is not the temporary one");
  process.exit(2);
}
const { ollamaDecide } = await import("../../src/decision/ollama.js");
const { rerankWithOllama } = await import("../../src/embeddings/rerank.js");
const { embedBatchLocal } = await import("../../src/embeddings/index.js");
const { probeEmbeddingModel } = await import("../../src/embeddings/models.js");
const { ollamaImageDescriber } = await import("../../src/chat/describe-image.js");
const { keepAliveFor } = await import("../../src/ollama/residency.js");

const keepAliveOf = (suffix: string) => {
  const hit = bodies.filter((b) => b.url.endsWith(suffix)).pop();
  return hit ? (hit.body.keep_alive ?? null) : "no request";
};

const settings = getSettings();
const result: Record<string, unknown> = { setting: settings.ollama.helper_keep_alive, manage_memory: settings.ollama.manage_memory };

// Only the request each sends is looked at: whatever is made of the stand-in's answer doesn't matter here.
const ignore = () => {};
await ollamaDecide(settings, "state", { q: { type: "noul", instructions: "Is it?" } }).catch(ignore);
result.decision = keepAliveOf("/v1/systemone");

await rerankWithOllama("why", ["a passage"]).catch(ignore);
result.rerank = keepAliveOf("/api/generate");

await embedBatchLocal(["some text"]).catch(ignore);
result.embedding = keepAliveOf("/api/embed");

await probeEmbeddingModel(settings, settings.ollama.embedding_model, recording).catch(ignore);
result.probe = keepAliveOf("/api/embed");

await ollamaImageDescriber(recording)({ data: "aGVsbG8=", mimeType: "image/png" }).catch(ignore);
result.vision = keepAliveOf("/api/chat");

// The chat model is never given one, whichever helper role asks.
result.chat_model = keepAliveFor(settings, settings.ollama.model).keep_alive ?? null;
// "qwen3" and "qwen3:latest" are the same model.
result.chat_model_latest = keepAliveFor(settings, `${settings.ollama.model}:latest`).keep_alive ?? null;

writeFileSync(out, JSON.stringify(result));
process.exit(0);
