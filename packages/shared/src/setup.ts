/**
 * Setup checks and the first run (docs/design/onboarding.md §4, §5): the shapes the server's `/setup/` routes
 * answer with, read by the web app (the first-run page, Settings → Setup) and the CLI (`rye doctor`), plus the pure
 * rules both sides share: which checklist step is done, which opens first, what the foot button says.
 */

/** ok: works. warn: works with something missing. fail: Rye can't do what this is for. off: doesn't apply. */
export type SetupStatus = "ok" | "warn" | "fail" | "off";

export type SetupGroup = "config" | "providers" | "ollama" | "models" | "connections";

/** Something Rye does itself from a button (POST /setup/actions/<action>). */
export type SetupAction = "start-ollama" | "use-copilot" | "use-claude";

export type SetupFix =
  | { kind: "action"; label: string; action: SetupAction }
  /** A command to copy and run, then Check again. */
  | { kind: "command"; label: string; command: string }
  /** A page of Rye (`/settings/…`) or a download page (`external`). */
  | { kind: "link"; label: string; href: string; external?: boolean }
  /** Download a model into Ollama (POST /setup/pull). `size` in bytes when known. */
  | { kind: "pull"; label: string; model: string; size: number | null };

export interface SetupCheck {
  /** "ollama.running", "databases.shop" */
  id: string;
  group: SetupGroup;
  title: string;
  status: SetupStatus;
  /** Rye can't answer without it, with the providers chosen now. */
  required: boolean;
  /** One plain sentence. */
  reason: string;
  /** What doesn't work meanwhile. */
  impact?: string;
  fix?: SetupFix;
  /** A second way, shown beside the fix (the `ollama serve` to copy beside Start Ollama). */
  also?: SetupFix;
  /** Raw error text, shown folded. */
  details?: string;
}

/**
 * Whether this install is new (docs/design/onboarding.md §5.1). "new": nothing here yet. "restored": no chats and no
 * app data, but a config.toml (a dotfiles restore, or one copied by hand). false: anything else, which is every install
 * that already works: it never sees the first run.
 */
export type FirstRun = "new" | "restored" | false;

export const SETUP_STEPS = ["provider", "ollama", "models", "database", "about", "addons"] as const;
export type SetupStepId = (typeof SETUP_STEPS)[number];

/** What the server remembers about setup (DATA_DIR/setup-state.json, written only on the user's own actions). */
export interface SetupState {
  /** Set up Rye was pressed on a first run: a reload carries on with the checklist. */
  startedAt: number | null;
  /** How that first run started, so a reload shows the same form. */
  startedAs: "new" | "restored" | null;
  /** The ready page was reached. */
  finishedAt: number | null;
  /** "Skip for now" / "Finish later". */
  dismissedAt: number | null;
  /** Optional steps passed over. */
  skipped: SetupStepId[];
  /** Optional steps the user went through (About you, Add-ons). */
  completed: SetupStepId[];
  /** Starter kits applied ("tasks:analyst", "agent:checker", "notes"); never applied twice. */
  kits: string[];
}

export const EMPTY_SETUP_STATE: SetupState = {
  startedAt: null,
  startedAs: null,
  finishedAt: null,
  dismissedAt: null,
  skipped: [],
  completed: [],
  kits: [],
};

/** A model Rye recommends for one role, and whether Ollama has it. */
export interface RecommendedModel {
  model: string;
  /** "Search by meaning" */
  role: string;
  /** Bytes, from the table in setup/models.ts until a download reports the real total; null when not known. */
  size: number | null;
  installed: boolean;
  /** "Faster, lighter", "Bigger and slower: better on hard questions" */
  note?: string;
  /** Picked for this computer's memory. */
  preselected?: boolean;
}

export interface SetupModels {
  embedding: RecommendedModel;
  decision: RecommendedModel;
  chat: {
    /** Nothing smaller than ornith-1.5:9b, ever. Empty under 16 GB (`tooSmall`). */
    options: RecommendedModel[];
    /** "Picked for this Mac's 32 GB of memory", or why nothing is offered. */
    note: string;
    /** Under 16 GB: no chat model is recommended; "anyway" offers the 9B once, quietly. */
    tooSmall: boolean;
    anyway?: RecommendedModel;
    /** The configured `ollama.model`, and whether it is installed. */
    configured: string;
    configuredInstalled: boolean;
  };
}

export type PullPhase = "queued" | "starting" | "downloading" | "verifying" | "done" | "failed" | "cancelled";

/** One model download (a server job: it goes on when the page is left). */
export interface PullJob {
  model: string;
  phase: PullPhase;
  /** Bytes over every layer seen so far; null until the first total arrives. */
  total: number | null;
  completed: number;
  /** In plain words (failed). */
  error?: string;
  /** Ollama's own text, for Details. */
  details?: string;
  startedAt: number;
  endedAt?: number;
}

/**
 * Who a hosted provider is signed in as, so people can tell they are on the right account. Read from local files
 * (Claude Code's `.claude.json`, Copilot's sign-in files), or for a bare GitHub token from GitHub's `/user`. Never a
 * key or token beyond an API key's last four characters.
 */
export interface ProviderAccount {
  /** "@octocat", "sam@acme.com", "API key …1234", "token from CLAUDE_CODE_OAUTH_TOKEN" */
  label: string;
  /** "Sam · Acme Inc", an Enterprise host. */
  detail?: string;
  /** Where it was read: "apps.json", "Claude Code", "ANTHROPIC_API_KEY", "GitHub". */
  source: string;
  /** "account" reads "signed in as …"; "key" and "token" read "using …". */
  kind: "account" | "key" | "token";
}

/** A provider's sign-in as the server sees it: found or not, and whose it is when that is known. */
export interface SignedIn {
  found: boolean;
  account: ProviderAccount | null;
}

/**
 * The words for a sign-in, lower case so they follow a provider's name: "signed in as @octocat",
 * "signed in as sam@acme.com (Sam · Acme Inc)", "using API key …1234", "signed in (account unknown)", "not signed in".
 */
export function signedInWords(s: { found: boolean; account?: ProviderAccount | null }, opts: { detail?: boolean } = {}): string {
  if (!s.found) return "not signed in";
  const a = s.account;
  if (!a) return "signed in (account unknown)";
  const detail = opts.detail !== false && a.detail ? ` (${a.detail})` : "";
  return a.kind === "account" ? `signed in as ${a.label}${detail}` : `using ${a.label}${detail}`;
}

export interface SetupProviders {
  copilot: { found: boolean; listed: boolean; account?: ProviderAccount | null };
  claude: {
    found: boolean;
    /** How Claude Code is signed in, when it is. */
    via: "claude-code" | "api-key" | "token" | null;
    account?: ProviderAccount | null;
    on: boolean;
  };
  ollama: { listed: boolean };
  /** Who answers when a tier is on Auto: "claude" | "copilot" | "ollama". */
  auto: string;
}

export interface SetupOllama {
  url: string;
  /** Ollama runs on this computer (so Rye may start it). */
  local: boolean;
  installed: boolean;
  reachable: boolean;
  version: string | null;
  /** A Start Ollama button can work here: a Mac with the app, Ollama on this computer, not answering. */
  canStart: boolean;
}

/** GET /setup/ */
export interface SetupOverview {
  first_run: FirstRun;
  state: SetupState;
  checks: SetupCheck[];
  providers: SetupProviders;
  ollama: SetupOllama;
  models: SetupModels;
  pulls: PullJob[];
  /** Memory of the computer Ollama runs on, in GB; null when Ollama is elsewhere. */
  memory_gb: number | null;
  /** Some chat model answers: Finish setup is enabled. */
  can_chat: boolean;
  databases: { name: string; ok: boolean; error?: string }[];
  config_file: string;
}

/** GET /setup/state: cheap, for the redirect on an empty address. */
export interface SetupStateResponse {
  first_run: FirstRun;
  state: SetupState;
}

// ---------------------------------------------------------------------------
// Pure helpers, shared by the page, Settings → Setup and `rye doctor`.
// ---------------------------------------------------------------------------

/** An Ollama model name Rye will ask to pull: letters, digits and `.:_/@+-`, no "..", no leading punctuation. */
export function isOllamaModelName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 && /^[A-Za-z0-9][\w.:/@+-]*$/.test(value) && !value.includes("..");
}

/** "274 MB", "6.6 GB" (decimal, as Ollama's library writes sizes). */
export function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/** The percentage of a download, or null before its size is known. */
export function pullPercent(job: Pick<PullJob, "total" | "completed">): number | null {
  if (!job.total) return null;
  return Math.min(100, Math.floor((job.completed / job.total) * 100));
}

/** One line for a download's row: "2.7 GB of 6.6 GB · 41%", "Verifying…", "Downloaded". */
export function pullLine(job: PullJob): string {
  switch (job.phase) {
    case "queued":
      return "Waiting for the download before it";
    case "starting":
      return "Starting…";
    case "downloading": {
      const percent = pullPercent(job);
      return job.total && percent !== null ? `${formatBytes(job.completed)} of ${formatBytes(job.total)} · ${percent}%` : "Starting…";
    }
    case "verifying":
      return "Verifying…";
    case "done":
      return "Downloaded";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return job.error ?? "The download stopped.";
  }
}

export const isPullActive = (job: Pick<PullJob, "phase"> | undefined | null): boolean =>
  !!job && (job.phase === "queued" || job.phase === "starting" || job.phase === "downloading" || job.phase === "verifying");

export type SetupStepState = "done" | "open" | "skipped" | "optional";

export interface SetupStepView {
  id: SetupStepId;
  title: string;
  state: SetupStepState;
  /** One line under the step's title: what was found, or what is missing. */
  summary: string;
  /** Can be passed over. */
  optional: boolean;
}

const STEP_TITLES: Record<SetupStepId, string> = {
  provider: "Copilot or Claude",
  ollama: "Ollama",
  models: "Models on this computer",
  database: "A database",
  about: "About you",
  addons: "Add-ons",
};

const checkOf = (o: SetupOverview, id: string) => o.checks.find((c) => c.id === id);

/** The six steps in the design's order, each worked out from the current state alone (so a re-run never redoes one). */
export function setupSteps(o: SetupOverview): SetupStepView[] {
  const skipped = new Set(o.state.skipped);
  const completed = new Set(o.state.completed);
  const p = o.providers;
  const providerDone = (p.copilot.found && p.copilot.listed) || (p.claude.found && p.claude.on);
  const providerSummary = p.claude.found && p.claude.on
    ? `Claude · ${signedInWords({ found: true, account: p.claude.account }, { detail: false })}`
    : p.copilot.found && p.copilot.listed
      ? `GitHub Copilot · ${signedInWords({ found: true, account: p.copilot.account }, { detail: false })}`
      : p.copilot.found || p.claude.found
        ? "A sign-in was found on this computer"
        : "Not signed in";

  const ollamaVersion = checkOf(o, "ollama.version");
  const ollamaDone = o.ollama.reachable && ollamaVersion?.status !== "fail";
  const ollamaSummary = o.ollama.reachable
    ? `${o.ollama.version ? `${o.ollama.version} ` : ""}is running${o.ollama.local ? " on this computer" : ` at ${o.ollama.url}`}`
    : o.ollama.installed
      ? "Installed, but not running"
      : o.ollama.local
        ? "Not installed"
        : `Not answering at ${o.ollama.url}`;

  const m = o.models;
  // With a hosted provider the chat model is optional; without one it is what answers.
  const needChat = !providerDone;
  const chatReady = m.chat.configuredInstalled || m.chat.options.some((x) => x.installed);
  const modelsDone = m.embedding.installed && m.decision.installed && (!needChat || chatReady);
  const missing = [m.embedding, m.decision, ...(needChat && !chatReady && m.chat.options[0] ? [m.chat.options[0]] : [])].filter((x) => !x.installed).length;
  const modelsSummary = modelsDone ? "Search by meaning and fast routing are ready" : `${missing} to download`;

  const dbs = o.databases;
  const dbSummary = dbs.length === 0 ? "None yet" : dbs.map((d) => `${d.name}${d.ok ? "" : " (not answering)"}`).join(", ");

  const state = (id: SetupStepId, done: boolean, optional: boolean): SetupStepState =>
    done ? "done" : skipped.has(id) ? "skipped" : optional ? "optional" : "open";

  return [
    { id: "provider", title: STEP_TITLES.provider, state: state("provider", providerDone, false), summary: providerSummary, optional: true },
    { id: "ollama", title: STEP_TITLES.ollama, state: state("ollama", ollamaDone, false), summary: ollamaSummary, optional: true },
    { id: "models", title: STEP_TITLES.models, state: state("models", modelsDone || (skipped.has("ollama") && !needChat), false), summary: skipped.has("ollama") ? "Skipped with Ollama" : modelsSummary, optional: true },
    { id: "database", title: STEP_TITLES.database, state: state("database", dbs.some((d) => d.ok) || completed.has("database"), true), summary: dbSummary, optional: true },
    { id: "about", title: STEP_TITLES.about, state: state("about", completed.has("about"), true), summary: completed.has("about") ? "Saved" : "Optional", optional: true },
    { id: "addons", title: STEP_TITLES.addons, state: state("addons", completed.has("addons"), true), summary: completed.has("addons") ? "Looked at" : "Optional", optional: true },
  ];
}

/** The step that opens by itself: the first one not done and not skipped, required ones before optional ones. */
export function firstOpenStep(steps: SetupStepView[]): SetupStepId | null {
  return steps.find((s) => s.state === "open")?.id ?? steps.find((s) => s.state === "optional")?.id ?? null;
}

/** The foot's reason, when Finish setup is disabled; null when it is enabled. */
export function finishBlockedReason(o: SetupOverview): string | null {
  if (o.can_chat) return null;
  if (o.models.chat.tooSmall && !o.providers.copilot.found && !o.providers.claude.found) {
    return "Sign in to Copilot or Claude to chat on this computer.";
  }
  return "Ready to chat once you're signed in, or once a chat model is on this computer.";
}

/** "One of six done", for the checklist's head. */
export function stepsDoneLine(steps: SetupStepView[]): string {
  const words = ["None", "One", "Two", "Three", "Four", "Five", "Six"];
  const done = steps.filter((s) => s.state === "done").length;
  return `${words[done] ?? done} of ${words[steps.length]?.toLowerCase() ?? steps.length} done`;
}

/** The first message "Start chatting" sends for the user (§5.9). */
export const FIRST_MESSAGE = "Hi Rye! What can you help me with?";

/** About you: roles offered as chips (anything else can be typed, ≤ 40 characters). */
export const SETUP_ROLES = ["Data analyst", "Engineer", "Support", "Product", "Operations"] as const;
export const BACKGROUNDS = ["code", "sql", "none"] as const;
export type Background = (typeof BACKGROUNDS)[number];
export const BACKGROUND_LABELS: Record<Background, string> = { code: "I write code", sql: "I know some SQL", none: "Not technical" };
export const ROLE_MAX = 40;

/** "a data analyst", "an engineer", "in support": a role as it reads after "The user is". */
function roleWords(role: string): string {
  const lower = role.charAt(0).toLowerCase() + role.slice(1);
  if (/^(support|operations|product|sales|marketing|finance|legal|research)$/i.test(role)) return `in ${lower}`;
  return /^[aeiou]/i.test(role) ? `an ${lower}` : `a ${lower}`;
}

/**
 * The one sentence about who the user is (onboarding.md §5.13), in the system prompt with their name and shown to
 * them under About you: "The user is a data analyst who knows some SQL.", "The user works as a data analyst.", or ""
 * when neither is set.
 */
export function backgroundLine(profile: { role?: string; background?: string }): string {
  const role = (profile.role ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, ROLE_MAX);
  const bg = profile.background ?? "";
  const plain = "use plain words, explain any term, and show SQL or code only when asked.";
  if (!role) {
    if (bg === "code") return "The user writes code.";
    if (bg === "sql") return "The user knows some SQL.";
    if (bg === "none") return `The user isn't technical: ${plain}`;
    return "";
  }
  const who = roleWords(role);
  if (bg === "code") return `The user is ${who} and writes code.`;
  if (bg === "sql") return `The user is ${who} who knows some SQL.`;
  if (bg === "none") return `The user is ${who} and isn't technical: ${plain}`;
  return who.startsWith("in ") ? `The user works ${who}.` : `The user works as ${who}.`;
}
