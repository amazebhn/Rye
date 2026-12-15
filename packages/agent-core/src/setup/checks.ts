/**
 * Setup's checks (docs/design/onboarding.md §4.1): each thing Rye needs, whether it works, in one sentence, and the
 * fix. One `SetupService` builds them for the first-run page, Settings → Setup and `rye doctor` (GET /setup/), so
 * the three say the same thing. Every outside thing is injected: Ollama through `fetch`, the computer's memory,
 * whether the Ollama app is there, the sign-in files, the process runner. Nothing here starts Claude Code, opens
 * the Keychain or writes a file: the only writes are setup's own routes, on the user's clicks.
 */

import { signedInWords, type FirstRun, type ProviderAccount, type RecommendedModel, type SetupCheck, type SetupModels, type SetupOverview, type SetupState } from "@rye/shared";
import { autoTierProvider, type Settings } from "../config.js";
import { CHAT_BIG, CHAT_SMALL, DECISION_MODEL, EMBEDDING_MODEL, chatModelPick } from "./models.js";
import { OLLAMA_CHECKED, hasOllamaModel, isLocalOllama, probeOllama, sameOllamaModel, versionShortfall, type OllamaProbe } from "./ollama.js";
import type { ClaudeSignIn } from "./providers.js";
import type { PullManager } from "./pull.js";
import { firstRunState, type SetupStateStore } from "./state.js";

export interface DatabaseStatus {
  name: string;
  ok: boolean;
  error?: string;
}

export interface SetupDeps {
  settings: () => Settings;
  /** For Ollama only. */
  fetch: typeof fetch;
  configFile: string;
  configExists: () => boolean;
  /** The configured connections, each pinged (the status ring's own check); empty when none are configured. */
  databases: () => Promise<DatabaseStatus[]>;
  /** Bytes of memory on this computer. */
  totalMemory: () => number;
  platform: NodeJS.Platform;
  /** Where Ollama.app is on this Mac, or null. */
  ollamaApp: () => string | null;
  /** `ollama` is on PATH. */
  ollamaOnPath: () => boolean;
  claude: () => ClaudeSignIn | null;
  copilot: () => boolean;
  /** Whose the Copilot sign-in is (providers.ts `copilotSignIn`); absent or null: not known. */
  copilotAccount?: () => Promise<ProviderAccount | null>;
  state: SetupStateStore;
  chatCount: () => number;
  /** In-use files of the data folder (state.ts `inUseSignals`). */
  signals: () => string[];
  pulls: PullManager;
}

export interface SetupFacts {
  settings: Settings;
  probe: OllamaProbe;
  state: SetupState;
  firstRun: FirstRun;
}

const DOWNLOAD_OLLAMA = "https://ollama.com/download";

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The recommendations, each marked installed or not (pulls in progress count as not yet). */
export function recommendedModels(s: Settings, probe: OllamaProbe, memory: number | null): SetupModels {
  const installed = probe.models;
  const embeddingName = s.ollama.embedding_model || EMBEDDING_MODEL.model;
  const embedding: RecommendedModel = {
    model: embeddingName,
    role: EMBEDDING_MODEL.role,
    size: sameOllamaModel(embeddingName, EMBEDDING_MODEL.model) ? EMBEDDING_MODEL.size : installed.find((m) => sameOllamaModel(m.name, embeddingName))?.size ?? null,
    installed: hasOllamaModel(installed, embeddingName),
  };
  const decisionName = s.decision.provider === "ollama" && s.decision.model ? s.decision.model : DECISION_MODEL.model;
  const decision: RecommendedModel = {
    model: decisionName,
    role: DECISION_MODEL.role,
    size: installed.find((m) => sameOllamaModel(m.name, decisionName))?.size ?? DECISION_MODEL.size,
    installed: hasOllamaModel(installed, decisionName) || (s.decision.provider === "ollama" && !s.decision.model && installed.some((m) => m.capabilities.includes("decision"))),
    note: s.decision.provider === "off" ? "Faster routing and tool choice" : undefined,
  };
  const pick = chatModelPick(memory, installed);
  return {
    embedding,
    decision,
    chat: {
      ...pick,
      configured: s.ollama.model,
      configuredInstalled: hasOllamaModel(installed, s.ollama.model),
    },
  };
}

/** Whether a chat model answers: Claude on and signed in, Copilot listed and signed in, or Ollama's model installed. */
export function canChat(s: Settings, probe: OllamaProbe, claude: ClaudeSignIn | null, copilot: boolean): boolean {
  if (s.harness === "claude" && claude) return true;
  if (s.llm_provider.includes("copilot") && copilot) return true;
  return s.llm_provider.includes("ollama") && probe.reachable && hasOllamaModel(probe.models, s.ollama.model);
}

/** Every check, in the order the page lists them. Pure over its inputs (tests call it directly). */
export function buildChecks(input: {
  settings: Settings;
  probe: OllamaProbe;
  models: SetupModels;
  claude: ClaudeSignIn | null;
  copilot: boolean;
  /** Whose the Copilot sign-in is, when known. */
  copilotAccount?: ProviderAccount | null;
  configFile: string;
  configExists: boolean;
  databases: DatabaseStatus[];
  ollamaApp: string | null;
  ollamaOnPath: boolean;
  platform: NodeJS.Platform;
}): SetupCheck[] {
  const { settings: s, probe, models } = input;
  const checks: SetupCheck[] = [];
  const chatOk = canChat(s, probe, input.claude, input.copilot);
  const local = isLocalOllama(s.ollama.base_url);
  const hosted = (s.harness === "claude" && !!input.claude) || (s.llm_provider.includes("copilot") && input.copilot);
  const ollamaServesChat = !hosted && s.llm_provider.includes("ollama");
  const decisionOn = s.decision.provider === "ollama";
  const mac = input.platform === "darwin";

  checks.push(
    input.configExists
      ? { id: "config.file", group: "config", title: "Settings file", status: "ok", required: false, reason: `Rye reads its settings from ${input.configFile}.` }
      : {
          id: "config.file",
          group: "config",
          title: "Settings file",
          status: "off",
          required: false,
          reason: `There is no ${input.configFile} yet. Rye runs on its defaults, and what you choose here is saved without it.`,
          fix: { kind: "command", label: "Copy the example", command: `mkdir -p "${input.configFile.replace(/\/[^/]+$/, "")}" && cp config.example.toml "${input.configFile}"` },
        },
  );

  checks.push(
    chatOk
      ? { id: "provider.chosen", group: "providers", title: "Who answers your chats", status: "ok", required: true, reason: answererLine(s, input.claude, input.copilot) }
      : {
          id: "provider.chosen",
          group: "providers",
          title: "Who answers your chats",
          status: "fail",
          required: true,
          reason: "Nothing can answer yet. Sign in to Copilot or Claude, or download a chat model into Ollama.",
          impact: "Rye can't reply to anything until one works.",
          fix: { kind: "link", label: "Open setup", href: "/welcome?again=1" },
        },
  );

  const copilotListed = s.llm_provider.includes("copilot");
  const copilotWho = `${capital(signedInWords({ found: true, account: input.copilotAccount }))}, from VS Code`;
  checks.push(
    input.copilot
      ? copilotListed
        ? { id: "copilot.signed-in", group: "providers", title: "GitHub Copilot", status: "ok", required: false, reason: `${copilotWho}.` }
        : {
            id: "copilot.signed-in",
            group: "providers",
            title: "GitHub Copilot",
            status: "warn",
            required: false,
            reason: `${copilotWho}. Rye isn't using it yet.`,
            fix: { kind: "action", label: "Use it", action: "use-copilot" },
          }
      : {
          id: "copilot.signed-in",
          group: "providers",
          title: "GitHub Copilot",
          status: copilotListed ? "fail" : "off",
          required: copilotListed,
          reason: copilotListed
            ? "Copilot is chosen, but there is no Copilot sign-in on this computer."
            : "No Copilot sign-in on this computer. Sign in to GitHub Copilot in VS Code, then Check again.",
          fix: { kind: "link", label: "Set up Copilot in VS Code", href: "https://code.visualstudio.com/docs/copilot/setup", external: true },
        },
  );

  const claudeOn = s.harness === "claude";
  const claudeWho = input.claude ? `Claude Code is ${signedInWords({ found: true, account: input.claude.account })}` : "";
  checks.push(
    input.claude
      ? claudeOn
        ? { id: "claude.signed-in", group: "providers", title: "Claude", status: "ok", required: false, reason: `${claudeWho}.` }
        : {
            id: "claude.signed-in",
            group: "providers",
            title: "Claude",
            status: "warn",
            required: false,
            reason: `${claudeWho}. Rye isn't using Claude yet.`,
            fix: { kind: "action", label: "Use it", action: "use-claude" },
          }
      : {
          id: "claude.signed-in",
          group: "providers",
          title: "Claude",
          status: claudeOn ? "fail" : "off",
          required: claudeOn,
          reason: claudeOn ? "Claude is chosen, but Claude Code isn't signed in on this computer." : "Claude Code isn't signed in on this computer.",
          fix: { kind: "command", label: "Make a token in Terminal, then set it as CLAUDE_CODE_OAUTH_TOKEN", command: "claude setup-token" },
        },
  );

  // Ollama: required when it answers chat; otherwise it is for search by meaning and routing.
  const ollamaRequired = ollamaServesChat;
  const installed = !local || !!input.ollamaApp || input.ollamaOnPath || probe.reachable;
  if (!installed) {
    checks.push({
      id: "ollama.installed",
      group: "ollama",
      title: "Ollama",
      status: ollamaRequired ? "fail" : "warn",
      required: ollamaRequired,
      reason: "Ollama isn't on this computer. Rye runs its local models in it.",
      impact: "Search by meaning and fast routing are off until it is.",
      fix: { kind: "link", label: "Download Ollama", href: DOWNLOAD_OLLAMA, external: true },
      ...(mac ? { also: { kind: "command" as const, label: "Or with Homebrew", command: "brew install ollama" } } : {}),
    });
  } else {
    checks.push({ id: "ollama.installed", group: "ollama", title: "Ollama", status: "ok", required: false, reason: local ? "Ollama is installed on this computer." : `Ollama runs at ${s.ollama.base_url}.` });
  }

  if (!probe.reachable) {
    const canStart = local && mac && !!input.ollamaApp;
    checks.push({
      id: "ollama.running",
      group: "ollama",
      title: "Ollama is running",
      status: !installed ? "off" : ollamaRequired ? "fail" : "warn",
      required: ollamaRequired && installed,
      reason: !installed
        ? "Not checked: Ollama isn't installed."
        : local
          ? "Ollama isn't running. Rye uses it for search by meaning and fast routing. Starting it opens the Ollama app, which stays in your menu bar."
          : `Ollama at ${s.ollama.base_url} isn't answering. Rye can't start it from here.`,
      ...(installed && local
        ? canStart
          ? { fix: { kind: "action" as const, label: "Start Ollama", action: "start-ollama" as const }, also: { kind: "command" as const, label: "or run", command: "ollama serve" } }
          : { fix: { kind: "command" as const, label: "Start it in Terminal", command: "ollama serve" } }
        : {}),
      ...(probe.error ? { details: probe.error } : {}),
    });
  } else {
    checks.push({ id: "ollama.running", group: "ollama", title: "Ollama is running", status: "ok", required: false, reason: `Ollama ${probe.version ?? ""} answers at ${s.ollama.base_url}.`.replace("  ", " ") });
  }

  if (probe.reachable && probe.version) {
    const features = decisionOn ? ["decision"] : [];
    const short = versionShortfall(probe.version, features);
    checks.push(
      short
        ? {
            id: "ollama.version",
            group: "ollama",
            title: "Ollama version",
            status: "fail",
            required: false,
            reason: `Ollama ${probe.version} is older than ${short.needs}, which ${short.why} needs. Everything else works.`,
            fix: { kind: "link", label: "Update Ollama", href: DOWNLOAD_OLLAMA, external: true },
          }
        : {
            id: "ollama.version",
            group: "ollama",
            title: "Ollama version",
            status: probe.noCapabilities ? "warn" : "ok",
            required: false,
            reason: probe.noCapabilities
              ? `Ollama ${probe.version} doesn't say what its models can do, so Rye can't find embedding or decision models in it. Update Ollama.`
              : `Ollama ${probe.version}. Rye was last checked against ${OLLAMA_CHECKED}.`,
            ...(probe.noCapabilities ? { fix: { kind: "link" as const, label: "Update Ollama", href: DOWNLOAD_OLLAMA, external: true } } : {}),
          },
    );
  }

  const pullFix = (m: RecommendedModel) => ({ kind: "pull" as const, label: "Download", model: m.model, size: m.size });
  const notChecked = (id: string, title: string): SetupCheck => ({ id, group: "models", title, status: "off", required: false, reason: "Not checked: Ollama isn't answering." });

  if (!probe.reachable) {
    checks.push(notChecked("ollama.embedding-model", "Search by meaning"), notChecked("ollama.decision-model", "Fast routing"));
    if (ollamaServesChat) checks.push(notChecked("ollama.chat-model", "Chat model"));
  } else {
    const e = models.embedding;
    checks.push(
      e.installed
        ? { id: "ollama.embedding-model", group: "models", title: "Search by meaning", status: "ok", required: false, reason: `${e.model} is installed.` }
        : { id: "ollama.embedding-model", group: "models", title: "Search by meaning", status: "warn", required: false, reason: `${e.model} isn't downloaded. Notes and past chats are found by keywords until it is.`, fix: pullFix(e) },
    );
    const d = models.decision;
    checks.push(
      !decisionOn
        ? d.installed
          ? {
              id: "ollama.decision-model",
              group: "models",
              title: "Fast routing",
              status: "ok",
              required: false,
              reason: `${d.model} is installed but not used. It picks tools and agents faster than keywords do.`,
              fix: { kind: "link", label: "Turn it on in Settings → Models", href: "/settings/models" },
            }
          : { id: "ollama.decision-model", group: "models", title: "Fast routing", status: "ok", required: false, reason: `Off. ${d.model} picks tools and agents faster than keywords do.`, fix: pullFix(d) }
        : d.installed
          ? { id: "ollama.decision-model", group: "models", title: "Fast routing", status: "ok", required: false, reason: `${d.model} is installed.` }
          : { id: "ollama.decision-model", group: "models", title: "Fast routing", status: "warn", required: false, reason: `${d.model} isn't downloaded. Tools are picked by keyword until it is.`, fix: pullFix(d) },
    );
    if (ollamaServesChat) {
      const c = models.chat;
      checks.push(
        c.configuredInstalled
          ? { id: "ollama.chat-model", group: "models", title: "Chat model", status: "ok", required: true, reason: `${c.configured} answers your questions.` }
          : {
              id: "ollama.chat-model",
              group: "models",
              title: "Chat model",
              status: "fail",
              required: true,
              reason: c.tooSmall ? c.note : `${c.configured} isn't downloaded, so nothing on this computer can answer.`,
              ...(c.options[0] && !c.options.some((o) => sameOllamaModel(o.model, c.configured))
                ? { fix: { kind: "link" as const, label: `Download ${c.options[0].model} in setup`, href: "/welcome?again=1" } }
                : c.options.some((o) => sameOllamaModel(o.model, c.configured))
                  ? { fix: pullFix(c.options.find((o) => sameOllamaModel(o.model, c.configured))!) }
                  : {}),
            },
      );
    }
  }

  for (const db of input.databases) {
    checks.push({
      id: `databases.${db.name}`,
      group: "connections",
      title: db.name,
      status: db.ok ? "ok" : "warn",
      required: false,
      reason: db.ok ? "Answers." : "Doesn't answer. The agent can't query it until it does.",
      ...(db.error ? { details: db.error } : {}),
      fix: { kind: "link", label: "Tools and connections", href: "/settings/tools" },
    });
  }
  return checks;
}

function answererLine(s: Settings, claude: ClaudeSignIn | null, copilot: boolean): string {
  const auto = autoTierProvider(s);
  if (auto === "claude" && claude) return "Claude, through Claude Code's sign-in.";
  if (auto === "copilot" && copilot) return "GitHub Copilot, through your VS Code sign-in.";
  return `${s.ollama.model}, running on this computer.`;
}

export class SetupService {
  constructor(readonly deps: SetupDeps) {}

  /** For the redirect: no Ollama, no database, just files. */
  firstRun(state = this.deps.state.read()): FirstRun {
    return firstRunState({ chatCount: this.deps.chatCount(), state, signals: this.deps.signals(), configFile: this.deps.configExists() });
  }

  async overview(): Promise<SetupOverview> {
    const d = this.deps;
    const s = d.settings();
    const state = d.state.read();
    const local = isLocalOllama(s.ollama.base_url);
    const [probe, databases] = await Promise.all([probeOllama(s.ollama.base_url, d.fetch), d.databases().catch(() => [] as DatabaseStatus[])]);
    const memory = local ? d.totalMemory() : null;
    const models = recommendedModels(s, probe, memory);
    const claude = d.claude();
    const copilot = d.copilot();
    const copilotAccount = copilot && d.copilotAccount ? await d.copilotAccount().catch(() => null) : null;
    const app = local ? d.ollamaApp() : null;
    const onPath = local ? d.ollamaOnPath() : false;
    const checks = buildChecks({
      settings: s,
      probe,
      models,
      claude,
      copilot,
      copilotAccount,
      configFile: d.configFile,
      configExists: d.configExists(),
      databases,
      ollamaApp: app,
      ollamaOnPath: onPath,
      platform: d.platform,
    });
    return {
      first_run: this.firstRun(state),
      state,
      checks,
      providers: {
        copilot: { found: copilot, listed: s.llm_provider.includes("copilot"), account: copilotAccount },
        claude: { found: !!claude, via: claude?.via ?? null, account: claude?.account ?? null, on: s.harness === "claude" },
        ollama: { listed: s.llm_provider.includes("ollama") },
        auto: autoTierProvider(s),
      },
      ollama: {
        url: s.ollama.base_url,
        local,
        installed: !local || !!app || onPath || probe.reachable,
        reachable: probe.reachable,
        version: probe.version,
        canStart: local && d.platform === "darwin" && !!app && !probe.reachable,
      },
      models,
      pulls: d.pulls.list(),
      memory_gb: memory === null ? null : Math.round(memory / 1024 ** 3),
      can_chat: canChat(s, probe, claude, copilot),
      databases,
      config_file: d.configFile,
    };
  }
}

/** Every model setup may download: the recommendations and the models already configured. Nothing else. */
export function pullableModels(s: Settings): string[] {
  const names = [EMBEDDING_MODEL.model, DECISION_MODEL.model, CHAT_SMALL.model, CHAT_BIG.model, s.ollama.embedding_model, s.ollama.model];
  if (s.decision.provider === "ollama" && s.decision.model) names.push(s.decision.model);
  return [...new Set(names.filter(Boolean))];
}
