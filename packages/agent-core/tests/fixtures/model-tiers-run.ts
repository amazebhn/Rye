/**
 * The settings half of tests/model-tiers.test.ts: reads config.toml and model-settings.json the way the server
 * does (`getSettings`) and prints what each tier resolves to, with Copilot's catalog replaced by fixed picks.
 *
 * Its own process because the data and config dirs are fixed when config.ts is first imported: the test starts
 * it with `RYE_DATA_DIR` and `RYE_CONFIG_DIR` in temporary folders, and it refuses to run otherwise. Nothing is
 * fetched (Ollama and Copilot are never asked) and nothing is written.
 *
 * TIERS_OUT: where the result is written as JSON.
 */

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const dataDir = process.env.RYE_DATA_DIR ?? "";
const configDir = process.env.RYE_CONFIG_DIR ?? "";
const out = process.env.TIERS_OUT ?? "";
const tmp = resolve(tmpdir());
for (const dir of [dataDir, configDir, out]) {
  if (!dir || !(resolve(dir).startsWith(tmp) || resolve(dir).startsWith("/private" + tmp) || resolve(dir).startsWith("/tmp/"))) {
    console.error(`refusing to run outside a temporary directory: "${dir}"`);
    process.exit(2);
  }
}
globalThis.fetch = (async () => {
  throw new Error("no network in this test");
}) as unknown as typeof fetch;

const { DATA_DIR, getSettings, MODEL_TIERS } = await import("../../src/config.js");
if (resolve(DATA_DIR) !== resolve(dataDir)) {
  console.error("the data dir is not the temporary one");
  process.exit(2);
}
const { autoTierModelId, resolveTierModelId } = await import("../../src/model-tiers.js");

const picks = {
  low: async () => "claude-haiku-4.5",
  medium: async () => "claude-sonnet-4.5",
  high: async () => "claude-opus-4.5",
};
const settings = getSettings();
const tiers: Record<string, { configured: string; effective: string; auto: string }> = {};
for (const tier of MODEL_TIERS) {
  tiers[tier] = {
    configured: settings.models[tier],
    effective: await resolveTierModelId(settings, tier, picks),
    auto: await autoTierModelId(settings, tier, picks),
  };
}
writeFileSync(out, JSON.stringify({ tiers }));
process.exit(0);
