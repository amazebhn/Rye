import { describe, expect, test } from "bun:test";
import { EMPTY_SETUP_STATE, finishBlockedReason, firstOpenStep, formatBytes, isOllamaModelName, isPullActive, pullPercent, setupSteps, type SetupOverview } from "@rye/shared";
import { isWelcomePath, parseAppPath, settingsPath, SETTINGS_PAGES, WELCOME_PATH } from "../../../apps/web/src/utils/routes";

// The first-run page's pure parts (onboarding.md §5.11): step order and states, which step opens, the foot's reason,
// the welcome's address, and what the Vite proxy's /setup key must and mustn't match.

function overview(over: Partial<SetupOverview> = {}): SetupOverview {
  const model = (m: string) => ({ model: m, role: m, size: 1, installed: false });
  return {
    first_run: "new",
    state: { ...EMPTY_SETUP_STATE },
    checks: [],
    providers: { copilot: { found: false, listed: false }, claude: { found: false, via: null, on: false }, ollama: { listed: true }, auto: "ollama" },
    ollama: { url: "http://localhost:11434", local: true, installed: true, reachable: false, version: null, canStart: true },
    models: {
      embedding: model("nomic-embed-text"),
      decision: model("clef-flash"),
      chat: { options: [{ ...model("ornith-1.5:9b"), preselected: true }], note: "", tooSmall: false, configured: "llama3.1", configuredInstalled: false },
    },
    pulls: [],
    memory_gb: 32,
    can_chat: false,
    databases: [],
    config_file: "/x/config.toml",
    ...over,
  };
}

describe("the checklist's steps", () => {
  test("provider first, then Ollama, models, a database, about you, add-ons", () => {
    expect(setupSteps(overview()).map((s) => s.title)).toEqual(["Copilot or Claude", "Ollama", "Models on this computer", "A database", "About you", "Add-ons"]);
  });
  test("the first step not done opens; required before optional", () => {
    const o = overview({ providers: { ...overview().providers, copilot: { found: true, listed: true } } });
    expect(firstOpenStep(setupSteps(o))).toBe("ollama");
    const skipped = overview({ state: { ...EMPTY_SETUP_STATE, skipped: ["provider", "ollama", "models"] } });
    expect(firstOpenStep(setupSteps(skipped))).toBe("database");
  });
  test("with a hosted provider the chat model is optional", () => {
    const base = overview({
      ollama: { ...overview().ollama, reachable: true, version: "0.40.4" },
      providers: { ...overview().providers, claude: { found: true, via: "claude-code", on: true } },
    });
    const done = { ...base, models: { ...base.models, embedding: { ...base.models.embedding, installed: true }, decision: { ...base.models.decision, installed: true } } };
    expect(setupSteps(done)[2].state).toBe("done");
    const noProvider = { ...done, providers: overview().providers };
    expect(setupSteps(noProvider)[2].state).toBe("open");
  });
  test("Finish setup says why it waits, and under 16 GB names the sign-in", () => {
    expect(finishBlockedReason(overview())).toContain("Ready to chat once");
    expect(finishBlockedReason(overview({ models: { ...overview().models, chat: { ...overview().models.chat, tooSmall: true, options: [] } } }))).toContain("Sign in to Copilot or Claude");
    expect(finishBlockedReason(overview({ can_chat: true }))).toBeNull();
  });
});

describe("downloads on the page", () => {
  test("sizes and percentages", () => {
    expect(formatBytes(274e6)).toBe("274 MB");
    expect(formatBytes(6.6e9)).toBe("6.6 GB");
    expect(pullPercent({ total: null, completed: 0 })).toBeNull();
    expect(pullPercent({ total: 200, completed: 50 })).toBe(25);
    expect(isPullActive({ phase: "downloading" })).toBe(true);
    expect(isPullActive({ phase: "done" })).toBe(false);
  });
  test("model names: what Ollama takes, nothing that reads as an option or a path out", () => {
    for (const ok of ["nomic-embed-text", "ornith-1.5:9b", "hf.co/org/model:q4"]) expect(isOllamaModelName(ok)).toBe(true);
    for (const bad of ["--insecure", "../x", "a b", "", "a;b", 5]) expect(isOllamaModelName(bad)).toBe(false);
  });
});

describe("addresses", () => {
  test("/welcome is a page; Settings → Setup is first", () => {
    expect(WELCOME_PATH).toBe("/welcome");
    expect(isWelcomePath("/welcome")).toBe(true);
    expect(isWelcomePath("/welcomes")).toBe(false);
    expect(parseAppPath("/welcome")).toEqual({ kind: "other" });
    // Setup is opened from the Settings top bar, not the page list; it is still a page with its own address.
    expect(SETTINGS_PAGES).toContain("setup");
    expect(settingsPath("setup")).toBe("/settings/setup");
    expect(parseAppPath("/settings/setup")).toEqual({ kind: "settings", page: "setup" });
  });
  test("the Vite proxy's /setup key takes the API and no page address", () => {
    const key = new RegExp("^/setup(?:/|\\?|$)");
    for (const api of ["/setup/", "/setup/state", "/setup/pull/ornith-1.5%3A9b/events", "/setup"]) expect(key.test(api)).toBe(true);
    for (const page of ["/settings/setup", "/welcome", "/setups", "/c/setup"]) expect(key.test(page)).toBe(false);
  });
});
