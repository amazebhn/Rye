/**
 * Model tiers: a tier left on Auto follows the best provider set up now, a tier with a model chosen stays on it.
 *
 * The user's report: Ollama was set up first, Copilot added later, and the Auto tiers stayed on llama3.1, because
 * Auto took the first provider in `llm_provider` (`["ollama", "copilot"]`). Now Auto prefers the Claude harness,
 * then Copilot wherever it is listed, then the first provider (`autoTierProvider`).
 *
 * Rye never wrote a resolved model into a tier (the Models page saves only what the user picks, and "" for Auto),
 * so there is nothing of Rye's to repair in model-settings.json: a model there was chosen by hand and stays.
 *
 * Copilot's catalog is replaced by fixed picks; no model, Ollama or Copilot is ever asked, and the settings files
 * are read in a process of their own on temporary folders.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoTierProvider, type Settings } from "../src/config.js";
import { autoTierModelId, resolveTierModelId, type CopilotTierPicks } from "../src/model-tiers.js";

const PICKS: CopilotTierPicks = {
  low: async () => "claude-haiku-4.5",
  medium: async () => "claude-sonnet-4.5",
  high: async () => "claude-opus-4.5",
};
/** Fails the test if Copilot's catalog is consulted when Copilot isn't set up. */
const NO_COPILOT: CopilotTierPicks = {
  low: async () => { throw new Error("Copilot asked"); },
  medium: async () => { throw new Error("Copilot asked"); },
  high: async () => { throw new Error("Copilot asked"); },
};

type TierSettings = Parameters<typeof resolveTierModelId>[0];
function settings(over: Partial<{ harness: Settings["harness"]; llm_provider: Settings["llm_provider"]; low: string; medium: string; high: string; copilotModel: string }> = {}): TierSettings {
  return {
    harness: over.harness ?? "pi",
    llm_provider: over.llm_provider ?? ["ollama"],
    models: { low: over.low ?? "", medium: over.medium ?? "", high: over.high ?? "", tasks: {} as Settings["models"]["tasks"] },
    ollama: { model: "llama3.1" } as Settings["ollama"],
    copilot: { model: over.copilotModel ?? "" } as Settings["copilot"],
    claude: { model: "sonnet" } as Settings["claude"],
  };
}

async function all(s: TierSettings, picks = PICKS): Promise<string[]> {
  return Promise.all((["low", "medium", "high"] as const).map((t) => resolveTierModelId(s, t, picks)));
}

describe("Auto tiers follow the best provider set up now", () => {
  test("only Ollama: every Auto tier is the Ollama model, and Copilot's catalog isn't asked", async () => {
    expect(autoTierProvider(settings())).toBe("ollama");
    expect(await all(settings(), NO_COPILOT)).toEqual(["llama3.1", "llama3.1", "llama3.1"]);
  });

  test("Copilot added after Ollama: Auto tiers move to Copilot's models, whatever the order", async () => {
    for (const llm_provider of [["ollama", "copilot"], ["copilot", "ollama"], ["copilot"]] as Settings["llm_provider"][]) {
      expect(autoTierProvider(settings({ llm_provider }))).toBe("copilot");
      expect(await all(settings({ llm_provider }))).toEqual(["claude-haiku-4.5", "claude-sonnet-4.5", "claude-opus-4.5"]);
    }
    // [copilot].model still pins the medium tier's Auto pick.
    expect(await resolveTierModelId(settings({ llm_provider: ["ollama", "copilot"], copilotModel: "gpt-4.1" }), "medium", PICKS)).toBe("gpt-4.1");
  });

  test("hand-picked tiers stay when Copilot is added", async () => {
    const before = settings({ high: "llama3.1:70b" });
    expect(await all(before, NO_COPILOT)).toEqual(["llama3.1", "llama3.1", "llama3.1:70b"]);
    const after = settings({ llm_provider: ["ollama", "copilot"], high: "llama3.1:70b" });
    expect(await all(after)).toEqual(["claude-haiku-4.5", "claude-sonnet-4.5", "llama3.1:70b"]);
    // What Auto would give is still known for the page, even for the tier that has a model chosen.
    expect(await autoTierModelId(after, "high", PICKS)).toBe("claude-opus-4.5");
  });

  test("the Claude harness comes ahead of every provider", async () => {
    const s = settings({ harness: "claude", llm_provider: ["ollama", "copilot"], low: "llama3.2" });
    expect(autoTierProvider(s)).toBe("claude");
    expect(await all(s, NO_COPILOT)).toEqual(["llama3.2", "sonnet", "opus"]);
  });
});

describe("saved tiers (config.toml and model-settings.json)", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  /** What each tier resolves to through getSettings, as the server reads the files. */
  function resolveFrom(root: string, config: string): Record<string, { configured: string; effective: string; auto: string }> {
    const data = join(root, "data");
    const cfg = join(root, "config");
    const outFile = join(root, "tiers.json");
    writeFileSync(join(cfg, "config.toml"), config);
    const proc = Bun.spawnSync(["bun", join(import.meta.dir, "fixtures", "model-tiers-run.ts")], {
      cwd: join(import.meta.dir, ".."),
      env: {
        PATH: process.env.PATH ?? "",
        HOME: root,
        TMPDIR: process.env.TMPDIR ?? "",
        RYE_DATA_DIR: data,
        RYE_CONFIG_DIR: cfg,
        RYE_PII_KEYCHAIN: "0",
        RYE_TASKS_NATIVE_NOTIFICATIONS: "0",
        NODE_ENV: "test",
        TIERS_OUT: outFile,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) throw new Error(`the tiers run failed (exit ${proc.exitCode}):\n${`${proc.stdout.toString()}\n${proc.stderr.toString()}`.slice(-4000)}`);
    return (JSON.parse(readFileSync(outFile, "utf8")) as { tiers: Record<string, { configured: string; effective: string; auto: string }> }).tiers;
  }

  test("Auto saved from Settings moves with the providers, a chosen model stays, and nothing is rewritten", () => {
    const root = mkdtempSync(join(tmpdir(), "rye-tiers-"));
    dirs.push(root);
    Bun.spawnSync(["mkdir", "-p", join(root, "data"), join(root, "config")]);
    // As the Models page saves them: "" for a tier put back on Auto, a model id for one picked by hand.
    const saved = JSON.stringify({ low: "", high: "llama3.1:70b" }, null, 2);
    const file = join(root, "data", "model-settings.json");
    writeFileSync(file, saved);
    // medium is chosen in config.toml, which applies wherever Settings has nothing.
    const ollamaOnly = 'llm_provider = ["ollama"]\n\n[ollama]\nbase_url = "http://127.0.0.1:9"\nmodel = "llama3.1"\n\n[models]\nmedium = "qwen3:8b"\n';

    const before = resolveFrom(root, ollamaOnly);
    expect(before.low).toEqual({ configured: "", effective: "llama3.1", auto: "llama3.1" });
    expect(before.medium.effective).toBe("qwen3:8b");
    expect(before.high.effective).toBe("llama3.1:70b");

    // Copilot set up later, appended after Ollama.
    const after = resolveFrom(root, ollamaOnly.replace('["ollama"]', '["ollama", "copilot"]'));
    expect(after.low).toEqual({ configured: "", effective: "claude-haiku-4.5", auto: "claude-haiku-4.5" });
    expect(after.medium).toEqual({ configured: "qwen3:8b", effective: "qwen3:8b", auto: "claude-sonnet-4.5" });
    expect(after.high).toEqual({ configured: "llama3.1:70b", effective: "llama3.1:70b", auto: "claude-opus-4.5" });

    // No repair or write: the user's choices are exactly as saved.
    expect(readFileSync(file, "utf8")).toBe(saved);
  }, 30_000);
});
