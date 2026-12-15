/**
 * Setup as the server runs it: the real files, memory, Ollama and process runner behind `SetupService` and its
 * routes. Tests build `SetupService` and `setupRoutes` themselves with injected parts and never import this.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, platform, totalmem } from "node:os";
import { join } from "node:path";
import { CONFIG_FILE, DATA_DIR, getEffectiveSettings, readModelOverrides, writeModelOverrides } from "../config.js";
import { listConnections } from "../db/connections.js";
import { readUserProfile } from "../profile/store.js";
import { SetupService } from "./checks.js";
import { setupNote, skippedNames } from "./intro.js";
import type { KitDeps } from "./kits.js";
import { forgetOllamaModels, hasOllamaModel, probeOllama } from "./ollama.js";
import { copilotSignIn, detectClaudeSignIn } from "./providers.js";
import { PullManager } from "./pull.js";
import { setupRoutes } from "./routes.js";
import { inUseSignals, SETUP_STATE_FILE, SetupStateStore } from "./state.js";

/** Where the Ollama app is on this Mac, or null. */
function ollamaAppPath(): string | null {
  for (const p of ["/Applications/Ollama.app", join(homedir(), "Applications", "Ollama.app")]) if (existsSync(p)) return p;
  return null;
}

/** `open` and friends: fixed arguments, no shell, 10 s. */
function runFile(file: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 10_000 }, (err, stdout, stderr) => resolve({ ok: !err, output: `${stdout}${stderr}`.trim() || (err ? String(err.message) : "") }));
  });
}

/**
 * `RYE_SETUP_FAKE_START=1` (test-only, ignored unless exactly `1`, like `RYE_CODE_FAKE_ENGINE`): for a browser check
 * against a stub Ollama, Start Ollama asks the stub to start answering (`POST <base_url>/__fake_start`) instead of
 * opening an app, and the app is reported present. Nothing is ever run.
 */
const FAKE_START = process.env.RYE_SETUP_FAKE_START === "1";

export interface SetupServerParts {
  chatCount: () => number;
  databases: () => Promise<{ name: string; ok: boolean; error?: string }[]>;
  copilot: () => boolean;
  tasks: () => KitDeps["tasks"];
  agents: KitDeps["agents"];
  notes: () => KitDeps["notes"];
}

let service: SetupService | null = null;
let stateStore: SetupStateStore | null = null;
let parts: SetupServerParts | null = null;

export function createSetup(given: SetupServerParts) {
  parts = given;
  stateStore = new SetupStateStore(join(DATA_DIR, SETUP_STATE_FILE));
  const pulls = new PullManager({ baseUrl: () => getEffectiveSettings().ollama.base_url, fetch, onDone: () => forgetOllamaModels() });
  service = new SetupService({
    settings: getEffectiveSettings,
    fetch,
    configFile: CONFIG_FILE,
    configExists: () => existsSync(CONFIG_FILE),
    databases: given.databases,
    totalMemory: totalmem,
    platform: platform(),
    ollamaApp: FAKE_START ? () => "/Applications/Ollama.app" : ollamaAppPath,
    ollamaOnPath: () => !!Bun.which("ollama"),
    claude: () => detectClaudeSignIn(),
    copilot: given.copilot,
    copilotAccount: async () => (await copilotSignIn()).account,
    state: stateStore,
    chatCount: given.chatCount,
    signals: () => inUseSignals(DATA_DIR),
    pulls,
  });
  const routes = setupRoutes({
    service,
    pulls,
    execFile: FAKE_START
      ? async () => {
          const res = await fetch(`${getEffectiveSettings().ollama.base_url.replace(/\/+$/, "")}/__fake_start`, { method: "POST" }).catch(() => null);
          return { ok: !!res?.ok, output: "fake start (RYE_SETUP_FAKE_START=1)" };
        }
      : runFile,
    readOverrides: readModelOverrides,
    writeOverrides: writeModelOverrides,
    role: () => readUserProfile().role,
    kits: () => ({ tasks: given.tasks(), agents: given.agents, notes: given.notes() }),
  });
  return { service, routes, pulls };
}

/**
 * The first turn's note for a chat started from setup's "Start chatting" (`intro: true` on POST /chat/): what is set
 * up, read here on the server. "" when setup isn't set up in this process.
 */
export async function setupIntroNote(): Promise<string> {
  if (!service || !stateStore) return "";
  const s = getEffectiveSettings();
  const profile = readUserProfile();
  const state = stateStore.read();
  const claude = detectClaudeSignIn();
  const copilot = service.deps.copilot();
  const probe = await probeOllama(s.ollama.base_url, fetch, 1500);
  const answerer =
    s.harness === "claude" && claude ? "Claude" : s.llm_provider.includes("copilot") && copilot ? "GitHub Copilot" : `${s.ollama.model} on this computer`;
  const { connections } = listConnections(s);
  let starterTasks: string[] = [];
  try {
    if (parts && state.kits.some((k) => k.startsWith("tasks:"))) {
      starterTasks = parts
        .tasks()
        .list({ label: "starter", status: "all" })
        .tasks.slice(0, 3)
        .map((t) => (t.number ? `T-${t.number} ${t.title}` : t.title));
    }
  } catch {
    starterTasks = [];
  }
  return setupNote({
    name: profile.name,
    role: profile.role,
    background: profile.background,
    answerer,
    searchByMeaning: probe.reachable && hasOllamaModel(probe.models, s.ollama.embedding_model),
    fastRouting: s.decision.provider !== "off",
    databases: connections.filter((c) => c.name !== "mysql" || c.database).map((c) => ({ name: c.name, engine: c.type === "postgres" ? "Postgres" : "MySQL", description: c.description })),
    starters: {
      tasks: starterTasks,
      agents: state.kits.filter((k) => k.startsWith("agent:")).map((k) => `@${k.slice(6)}`),
      notes: state.kits.includes("notes"),
    },
    skipped: skippedNames(state.skipped),
  });
}
