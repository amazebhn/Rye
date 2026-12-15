import React, { useEffect, useRef, useState } from "react";
import { BarChart3, Blocks, Bot, Cpu, ListChecks, Plug, Plus, RotateCcw, ScanSearch, ScanText, Settings2, ShieldCheck, SlidersHorizontal, SquareCode, UserRound, Wrench, Zap, type LucideIcon } from "lucide-react";
import CodeSettingsSection from "../code/CodeSettingsSection";
import { CodeSetupSection } from "../code/CodeSetup";
import { useCodeAvailable, useCodeSetup } from "../../utils/codeApi";
import { useSetup } from "../../utils/setupApi";
import RetrievalSection from "./RetrievalSection";
import ProviderLogo from "../shared/ProviderLogo";
import { signedInWords, type SignedIn } from "@rye/shared";
import SelectMenu, { type SelectOption } from "../shared/SelectMenu";
import { formatModelName, groupModelsByProvider } from "../../utils/modelNames";
import type { ChatFolder, ChatRecord } from "../../utils/types";
import { folderApi, readSuggestFolders, writeSuggestFolders, type CategorizeResponse } from "../shell/useChatFolders";
import { useAgents, type AgentChattiness } from "../../contexts/AgentContext";
import { JournalStatus } from "../agents/JournalStatus";
import SkillPanel from "../skills/SkillPanel";
import McpServersSection from "./McpServersSection";
import ListPageHeader, { type ListView } from "../shared/ListPageHeader";
import ThemeSetting from "./ThemeSetting";
import TableSetting from "./TableSetting";
import NotificationsSetting from "./NotificationsSetting";
import VoiceSetting from "./VoiceSetting";
import DictationSetting from "./DictationSetting";
import ShortcutsSetting from "./ShortcutsSetting";
import ProfileSettings from "./ProfileSettings";
import PrivacySection from "./PrivacySection";
import BitesSection from "./BitesSection";
import CompanionSetting from "./CompanionSetting";
import SeasonalSetting from "./SeasonalSetting";
import RunSetupAgainSetting from "./RunSetupAgainSetting";
import SidebarSetting from "./SidebarSetting";
import SearchSetting from "./SearchSetting";
import type { SettingsPageKey } from "../../utils/routes";
import ToolsSection, { type ToolFocus } from "./ToolsSection";
import SidebarButton from "../shell/SidebarButton";
import { SuggestionRow, shortModelName, type ModelSuggestions } from "./ModelSuggestion";

// Lazy so recharts only loads when the Usage page is opened.
const UsageSection = React.lazy(() => import("./UsageSection"));
// Setup's checks (components/setup/), with their own stylesheet, loaded when the page is opened.
const SetupSection = React.lazy(() => import("../setup/SetupSection"));

type Tier = "low" | "medium" | "high";
type Task = "chat" | "subagent" | "compaction" | "extraction" | "doc_review" | "labels";
type Source = "settings" | "config" | "auto" | "default";
type DecisionProvider = "off" | "ollama" | "clef" | "chat";

interface TierInfo {
  /** The model chosen for the tier, "" when it is on Auto. */
  configured: string;
  /** The model the tier runs on now. */
  effective: string;
  /** What Auto resolves to with the providers set up now (absent from an older server). */
  auto?: string;
  source: Source;
}

interface DecisionInfo {
  provider: DecisionProvider;
  model: string;
  effective_model: string;
  source: { provider: Source; model: Source };
  clef_models: string[];
  ollama_models: string[];
  clef_configured: boolean;
  clef_target: "self-hosted" | "cloudflare" | null;
}

/** Ollama helper models' keep-alive and memory pressure (the server's ollama/residency.ts). */
interface OllamaMemoryInfo {
  /** "3 min" */
  helper_keep_alive: string;
  /** "30 min": how long the decision model stays loaded; null (or missing, an older server) when it isn't Ollama's. */
  decision_keep_alive?: string | null;
  manage_memory: boolean;
  /** Whether the server process manages it (false: nothing was read). */
  active: boolean;
  pressure: "normal" | "tight" | "critical" | "unknown";
  warm_waiting: boolean;
  last_unload: { model: string; bytes: number; reason: string; at: number } | null;
  /** Ollama serves a chat model, the decision model or the reranker. */
  in_use: boolean;
}

interface ModelSettings {
  provider: string;
  harness?: string;
  providers?: string[];
  /** Whose sign-in each hosted provider uses (absent from an older server). */
  accounts?: { claude: SignedIn; copilot: SignedIn };
  available: string[];
  tiers: Record<Tier, TierInfo>;
  tasks: Record<Task, Tier>;
  decision: DecisionInfo;
  /** Absent from an older server. */
  ollama_memory?: OllamaMemoryInfo;
  /** Installed Ollama models that fit what isn't set up yet (absent from an older server). */
  suggestions?: ModelSuggestions;
  settings_file: string;
  config_file: string;
}

const TIERS: { key: Tier; name: string; tagline: string }[] = [
  { key: "low", name: "Low", tagline: "Fast and inexpensive. Best for short, structured work." },
  { key: "medium", name: "Medium", tagline: "Balanced quality and cost. The everyday default." },
  { key: "high", name: "High", tagline: "Most capable. Slower and more expensive." },
];

const TASKS: { key: Task; name: string; description: string }[] = [
  { key: "chat", name: "Chat", description: "Conversations, investigations and reports." },
  { key: "subagent", name: "Subagents", description: "Parallel research agents spawned during an investigation." },
  { key: "compaction", name: "Context compaction", description: "Summarizes long conversations to stay within the context window." },
  { key: "extraction", name: "SOP & Skill capture", description: "Turns a conversation into a saved SOP or Skill, and runs the AI create and edit chats for SOPs, Skills and Agents." },
  { key: "doc_review", name: "Document review", description: "Inline suggested edits while you write a document." },
  { key: "labels", name: "Titles & step labels", description: "Chat titles and one-line summaries of each step." },
];

const MODEL_TIERS_DESC =
  "Choose the model behind each cost tier. Leave a tier on Auto to use the best available model of that class.";

const SOURCE_LABEL: Record<Source, string> = {
  settings: "Set here",
  config: "config.toml",
  auto: "Auto",
  default: "Default",
};

const DECISION_PROVIDERS: { key: DecisionProvider; name: string }[] = [
  { key: "off", name: "Off" },
  { key: "ollama", name: "Ollama decision model (e.g. Clef)" },
  { key: "clef", name: "Clef API (Cloudflare or self-hosted)" },
  { key: "chat", name: "Chat model" },
];

/** A model list's rows: under each provider's heading, the model's name, found by its id too. */
function modelOptions(models: string[]): SelectOption[] {
  return groupModelsByProvider(models).flatMap((group) =>
    group.models.map((m) => ({ value: m, label: formatModelName(m), group: group.provider.name, keywords: m })),
  );
}

/** The "Auto" (or "Low tier") row: what it resolves to now as its detail, and on the trigger as "Auto · <model>". */
function autoOption(label: string, resolved: string | null): SelectOption {
  return resolved ? { value: "", label, detail: resolved, triggerLabel: `${label} · ${resolved}` } : { value: "", label };
}

const CLEF_TARGET_LABEL = { cloudflare: "Cloudflare Workers AI", "self-hosted": "self-hosted server" } as const;

async function request(method: "GET" | "PUT" | "DELETE", body?: unknown): Promise<ModelSettings> {
  const res = await fetch("/models/settings", {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as ModelSettings & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

/** A Settings page; each has its own address (`settingsPath` in utils/routes.ts). */
export type SettingsTab = SettingsPageKey;
type SaveStatus = "idle" | "saving" | "saved";

/**
 * The pages of Settings, in the order listed in its side navigation. Each is a page of its own
 * because several of them (skills, MCP servers) grow long. To add one: an entry here and a branch
 * in `SettingsPage` below (a list or table page wraps itself in `settings-body settings-body--wide`).
 *
 * Related pages sit together: the models and what they search with; agents and the skills they load;
 * every tool (Tools), then where extra tools come from (MCP servers) and what tools are given in PII
 * mode (Privacy); then code sessions, what it all costs, and the placeholder.
 */
const ALL_PAGES: { key: SettingsTab; name: string; icon: LucideIcon; soon?: boolean; bottom?: boolean; hidden?: boolean }[] = [
  { key: "general", name: "General", icon: SlidersHorizontal },
  { key: "models", name: "Models", icon: Cpu },
  { key: "search", name: "Search", icon: ScanSearch },
  { key: "agents", name: "Agents", icon: Bot },
  { key: "skills", name: "Skills", icon: Zap },
  { key: "tools", name: "Tools", icon: Wrench },
  { key: "mcp", name: "MCP servers", icon: Plug },
  { key: "privacy", name: "Privacy", icon: ShieldCheck },
  { key: "bites", name: "Bites", icon: ScanText },
  { key: "code", name: "Code", icon: SquareCode },
  { key: "usage", name: "Usage", icon: BarChart3 },
  { key: "integrations", name: "Integrations", icon: Blocks, soon: true },
  // Pinned to the bottom of the list, apart from the rest (the user's call): you, and things set once or never.
  { key: "profile", name: "Profile", icon: UserRound, bottom: true },
  { key: "advanced", name: "Advanced", icon: Settings2, bottom: true },
  // What Rye needs and whether it works (docs/design/onboarding.md §4.4): a status check, not a kind of setting, so
  // it isn't in the list (the user didn't want it first, then suggested the header): `SetupButton` in the top bar.
  { key: "setup", name: "Setup", icon: ListChecks, hidden: true },
];

/** The pages on show: Code only while the server has code sessions, or has them but not set up. */
function usePages() {
  const code = useCodeSetup() !== "unsupported";
  return code ? ALL_PAGES : ALL_PAGES.filter((p) => p.key !== "code");
}

/**
 * Settings → Setup from the top bar: "Setup", with a dot in the failing colour while a check fails (its count in
 * the name and tooltip). The checks are read once per tab (`useSetup`, shared with the page), after the button is
 * on screen, so it never waits on them.
 */
function SetupButton({ active, onOpen }: { active: boolean; onOpen: () => void }) {
  const { overview } = useSetup();
  const failing = overview?.checks.filter((c) => c.status === "fail").length ?? 0;
  const label = failing ? `Setup, ${failing} ${failing === 1 ? "thing" : "things"} to fix` : "Setup";
  return (
    <button
      type="button"
      className={`settings-setup-btn${active ? " is-active" : ""}`}
      onClick={onOpen}
      aria-current={active ? "page" : undefined}
      aria-label={label}
      title={failing ? label : "What Rye needs and whether it works"}
    >
      <ListChecks size={15} aria-hidden="true" />
      <span>Setup</span>
      {failing > 0 && <span className="settings-setup-dot" aria-hidden="true" />}
    </button>
  );
}

/** Settings → Code: the real page once code sessions are available, how to set them up before. */
function CodePage() {
  return useCodeAvailable() ? <CodeSettingsSection /> : <CodeSetupSection />;
}

interface Props extends FolderProps {
  /** The page on show. The owner holds it so links from elsewhere can land on a page; left out, the panel keeps its own. */
  tab?: SettingsTab;
  onTabChange?: (tab: SettingsTab) => void;
  /** Changes when settings were saved somewhere else (another browser tab): Models reloads, other pages keep their state. */
  reloadKey?: number;
  /** On the Tools page, the tool to scroll to and highlight (/settings/tools/<name>). */
  focusTool?: ToolFocus | null;
}

export default function SettingsPanel({ tab: tabProp, onTabChange, reloadKey = 0, focusTool = null, ...folderProps }: Props) {
  const [ownTab, setOwnTab] = useState<SettingsTab>("general");
  const [status, setStatus] = useState<SaveStatus>("idle");
  const PAGES = usePages();
  const requested = tabProp ?? ownTab;
  // A page name remembered from an older build may no longer exist.
  const tab = PAGES.some((p) => p.key === requested) ? requested : "general";
  const navRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({});
  // In the pill row (under 1024px) the page you are on may be off to the side, with nothing saying the row
  // scrolls: bring its pill into view, scrolling only the row itself (never the page).
  useEffect(() => {
    const item = navRefs.current[tab];
    const nav = item?.parentElement;
    if (!item || !nav || nav.scrollWidth <= nav.clientWidth) return;
    const left = item.getBoundingClientRect().left - nav.getBoundingClientRect().left + nav.scrollLeft;
    if (left < nav.scrollLeft || left + item.offsetWidth > nav.scrollLeft + nav.clientWidth) {
      nav.scrollLeft = Math.max(0, left - (nav.clientWidth - item.offsetWidth) / 2);
    }
  }, [tab]);

  function selectTab(next: SettingsTab) {
    setOwnTab(next);
    onTabChange?.(next);
  }

  const listed = PAGES.filter((p) => !p.hidden);

  // Up/down moves through the pages, as in any vertical list.
  function onNavKeyDown(event: React.KeyboardEvent) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const index = listed.findIndex((p) => p.key === tab);
    const from = index < 0 ? (event.key === "ArrowDown" ? -1 : 0) : index;
    const next = listed[(from + (event.key === "ArrowDown" ? 1 : -1) + listed.length) % listed.length].key;
    selectTab(next);
    navRefs.current[next]?.focus();
  }

  return (
    <div className="sop-panel settings-panel">
      <div className="sop-panel-header">
        <SidebarButton />
        <h2 className="sop-panel-title">Settings</h2>
        <div className="sop-panel-toolbar settings-toolbar">
          {status !== "idle" && (
            <span className="settings-status" role="status">{status === "saving" ? "Saving…" : "Saved"}</span>
          )}
          <SetupButton active={tab === "setup"} onOpen={() => selectTab("setup")} />
        </div>
      </div>

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections" onKeyDown={onNavKeyDown}>
          {listed.map((page, i) => (
            <button
              key={page.key}
              ref={(el) => { navRefs.current[page.key] = el; }}
              type="button"
              className={`settings-nav-item${tab === page.key ? " active" : ""}${page.bottom && !listed[i - 1]?.bottom ? " settings-nav-item--bottom" : ""}`}
              aria-current={tab === page.key ? "page" : undefined}
              onClick={() => selectTab(page.key)}
            >
              <page.icon size={15} aria-hidden="true" />
              <span className="settings-nav-name">{page.name}</span>
              {page.soon && <span className="settings-nav-soon">Soon</span>}
            </button>
          ))}
        </nav>

        <div className="sop-panel-body settings-page" key={tab}>
          <SettingsPage tab={tab} reloadKey={reloadKey} onStatus={setStatus} folderProps={folderProps} focusTool={focusTool} />
        </div>
      </div>
    </div>
  );
}

function SettingsPage({
  tab,
  reloadKey,
  onStatus,
  folderProps,
  focusTool,
}: {
  tab: SettingsTab;
  reloadKey: number;
  onStatus: (status: SaveStatus) => void;
  folderProps: FolderProps;
  focusTool: ToolFocus | null;
}) {
  switch (tab) {
    case "setup":
      return (
        <React.Suspense
          fallback={
            <div className="settings-body">
              <section className="settings-section">
                <div className="settings-section-head">
                  <h3 className="settings-section-title">Setup</h3>
                </div>
              </section>
            </div>
          }
        >
          <SetupSection />
        </React.Suspense>
      );
    case "tools":
      return <div className="settings-body settings-body--wide"><ToolsSection focus={focusTool} /></div>;
    case "models":
      return <ModelsPage key={reloadKey} onStatus={onStatus} />;
    case "agents":
      return <div className="settings-body"><AgentsSections /></div>;
    case "skills":
      return <div className="settings-body settings-body--wide"><SkillPanel embedded /></div>;
    case "mcp":
      return <div className="settings-body settings-body--wide"><McpServersSection /></div>;
    case "code":
      return <div className="settings-body settings-body--wide"><CodePage /></div>;
    case "search":
      return <div className="settings-body"><RetrievalSection /></div>;
    case "usage":
      return (
        <div className="settings-body settings-body--wide">
          <React.Suspense
            fallback={
              <section className="settings-section" aria-labelledby="settings-usage-title">
                <div className="settings-section-head">
                  <h3 className="settings-section-title" id="settings-usage-title">Usage</h3>
                </div>
                <p className="settings-placeholder">Loading usage…</p>
              </section>
            }
          >
            <UsageSection onStatus={onStatus} />
          </React.Suspense>
        </div>
      );
    case "integrations":
      return (
        <div className="settings-body settings-body--wide"><IntegrationsSection /></div>
      );
    case "privacy":
      return (
        <div className="settings-body"><PrivacySection onStatus={onStatus} /></div>
      );
    case "bites":
      return (
        <div className="settings-body settings-body--wide"><BitesSection /></div>
      );
    case "profile":
      return (
        <div className="settings-body"><ProfileSettings onStatus={onStatus} /></div>
      );
    case "advanced":
      // What you hear and speak first (dictation is the input for both the mic and voice mode), the companion and seasonal decorations last.
      return (
        <div className="settings-body">
          <DictationSetting />
          <VoiceSetting />
          <CompanionSetting />
          <SeasonalSetting />
          <RunSetupAgainSetting />
        </div>
      );
    default:
      // How it looks, then the sidebar and the folders that sort its chats, what ⌘K looks through, then what reaches
      // you and the keys.
      return (
        <div className="settings-body">
          <section className="settings-section" aria-labelledby="settings-appearance-title">
            <div className="settings-section-head">
              <h3 className="settings-section-title" id="settings-appearance-title">Appearance</h3>
            </div>
            <ThemeSetting>
              <TableSetting />
            </ThemeSetting>
          </section>
          <SidebarSetting />
          <FoldersSection {...folderProps} />
          <SearchSetting />
          <NotificationsSetting />
          <ShortcutsSetting />
        </div>
      );
  }
}

/**
 * Nothing to manage yet: the same header and toolbar as Skills and MCP servers, switched off, so the
 * three pages read as one family and the controls don't move when switching between them.
 */
function IntegrationsSection() {
  const [view, setView] = useState<ListView>("list");
  return (
    <section className="settings-section" aria-labelledby="settings-integrations-title">
      <ListPageHeader
        id="settings-integrations-title"
        title="Integrations"
        description="Connections to the apps and services you use, managed in one place."
        query=""
        onQueryChange={() => {}}
        searchPlaceholder="Search integrations…"
        searchLabel="Search integrations"
        view={view}
        onViewChange={setView}
        disabled
        primary={{ label: "Coming soon", icon: Plus, disabled: true, title: "Integrations aren't available yet" }}
      />
      <div className="sop-panel-zero settings-list-zero">
        <Blocks size={32} className="sop-panel-zero-icon" aria-hidden="true" />
        <p>Integrations are on the way.</p>
        <p className="sop-panel-zero-sub">
          You'll connect the apps and services you use here. There's nothing to set up yet; until then, MCP servers
          are the way to give Rye new tools.
        </p>
      </div>
    </section>
  );
}

/**
 * Which account each hosted provider in use is signed in as ("GitHub Copilot · signed in as @octocat"), one quiet
 * line each under the tiers' description, so a wrong account is noticed. Drawn with the rest of the page's data, so
 * it never appears late; nothing for a Rye on Ollama alone.
 */
function ProviderAccounts({ data }: { data: ModelSettings }) {
  const accounts = data.accounts;
  if (!accounts) return null;
  const rows: { name: string; signIn: SignedIn }[] = [];
  if (data.harness === "claude") rows.push({ name: "Claude", signIn: accounts.claude });
  if (data.providers?.includes("copilot")) rows.push({ name: "GitHub Copilot", signIn: accounts.copilot });
  if (rows.length === 0) return null;
  return (
    <ul className="settings-accounts" aria-label="Signed-in accounts">
      {rows.map(({ name, signIn }) => {
        const words = signedInWords(signIn);
        return (
          <li key={name} title={signIn.account ? `${name} · ${words} · from ${signIn.account.source}` : `${name} · ${words}`}>
            <span className="settings-accounts-name">{name}</span> · {words}
          </li>
        );
      })}
    </ul>
  );
}

function ModelsPage({ onStatus }: { onStatus: (status: SaveStatus) => void }) {
  const [data, setData] = useState<ModelSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<SaveStatus>("idle");

  useEffect(() => {
    request("GET").then(setData).catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  useEffect(() => {
    if (status !== "saved") return;
    const timer = window.setTimeout(() => setStatus("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [status]);

  // The panel header shows the save status; clear it when this tab goes away.
  useEffect(() => { onStatus(status); }, [status, onStatus]);
  useEffect(() => () => onStatus("idle"), [onStatus]);

  async function save(method: "PUT" | "DELETE", body?: unknown) {
    setStatus("saving");
    setError(null);
    try {
      setData(await request(method, body));
      setStatus("saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus("idle");
    }
  }

  return (
      <>
        {error && <div className="settings-error" role="alert">{error}</div>}

          <div className="settings-body">
            {/* While loading, the first heading is already in its place so the page doesn't jump when the data lands. */}
            {!data && !error && (
              <section className="settings-section" aria-busy="true">
                <div className="settings-section-head">
                  <h3 className="settings-section-title">Model tiers</h3>
                  <p className="settings-section-desc">{MODEL_TIERS_DESC}</p>
                </div>
                <p className="settings-placeholder settings-loading">Loading settings…</p>
              </section>
            )}

            {data && (
            <>
            <section className="settings-section" aria-labelledby="settings-models-title">
              <div className="settings-section-head">
                <h3 className="settings-section-title" id="settings-models-title">Model tiers</h3>
                <p className="settings-section-desc">{MODEL_TIERS_DESC}</p>
                <ProviderAccounts data={data} />
              </div>
              <div className="settings-tiers">
                {TIERS.map((tier, index) => {
                  const info = data.tiers[tier.key];
                  const options = info.configured && !data.available.includes(info.configured)
                    ? [info.configured, ...data.available]
                    : data.available;
                  return (
                    <div className="settings-tier" key={tier.key}>
                      <div className="settings-tier-head">
                        <span className="settings-tier-level" aria-hidden="true">
                          {[0, 1, 2].map((i) => <i key={i} className={i <= index ? "is-on" : ""} />)}
                        </span>
                        <span className="settings-tier-name">{tier.name}</span>
                        <span className={`settings-source settings-source--${info.source}`}>{SOURCE_LABEL[info.source]}</span>
                      </div>
                      <p className="settings-tier-tagline">{tier.tagline}</p>
                      {/* Auto names the model it resolves to now; a chosen tier shows its own model's name. */}
                      <SelectMenu
                        value={info.configured}
                        onChange={(v) => void save("PUT", { [tier.key]: v })}
                        label={`${tier.name} tier model`}
                        findPlaceholder="Find a model"
                        options={[
                          autoOption("Auto", info.auto || !info.configured ? formatModelName(info.auto ?? info.effective) : null),
                          ...modelOptions(options),
                        ]}
                      />
                    </div>
                  );
                })}
              </div>
            </section>

            <section className="settings-section" aria-labelledby="settings-tasks-title">
              <div className="settings-section-head">
                <h3 className="settings-section-title" id="settings-tasks-title">Task routing</h3>
                <p className="settings-section-desc">Pick which tier each kind of work uses.</p>
              </div>
              <div className="settings-task-list">
                {TASKS.map((task) => {
                  const tier = data.tasks[task.key];
                  return (
                    <div className="settings-task" key={task.key}>
                      <div className="settings-task-text">
                        <span className="settings-task-name">{task.name}</span>
                        <span className="settings-task-desc">{task.description}</span>
                      </div>
                      <div className="settings-task-control">
                        <div className="sop-diff-tabs" role="radiogroup" aria-label={`${task.name} tier`}>
                          {TIERS.map((t) => (
                            <button
                              key={t.key}
                              type="button"
                              role="radio"
                              aria-checked={tier === t.key}
                              className={`sop-diff-tab${tier === t.key ? " active" : ""}`}
                              onClick={() => tier !== t.key && void save("PUT", { tasks: { [task.key]: t.key } })}
                            >
                              {t.name}
                            </button>
                          ))}
                        </div>
                        <span className="settings-task-model" title={data.tiers[tier].effective}>
                          <ProviderLogo model={data.tiers[tier].effective} size={12} />
                          {`${data.tiers[tier].configured ? "" : "Auto · "}${formatModelName(data.tiers[tier].effective)}`}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            <DecisionSection
              decision={data.decision}
              available={data.available}
              suggestion={data.suggestions?.decision}
              memory={data.ollama_memory?.in_use ? data.ollama_memory : undefined}
              onChange={(patch) => void save("PUT", { decision: patch })}
            />

            <footer className="settings-foot">
              <p>
                Changes save automatically to <code>{data.settings_file}</code> and take precedence over{" "}
                <code>{data.config_file}</code>.
              </p>
              <button type="button" className="settings-reset" onClick={() => void save("DELETE")}>
                <RotateCcw size={13} /> Reset to config.toml
              </button>
            </footer>
            </>
            )}
          </div>
      </>
  );
}

const PRESSURE_LABEL = { normal: "normal", tight: "tight", critical: "critical" } as const;

/** "1.2 GB" */
const gigabytes = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);

/** "2 min ago" */
function minutesAgo(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return "just now";
  return minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

/**
 * One line under the decision model: how long Ollama keeps the decision model and the other helper models, and how
 * tight memory is ("Decision model stays loaded 30 min, other helpers unload after 3 min idle · Memory pressure: normal").
 */
function OllamaMemoryLine({ memory }: { memory: OllamaMemoryInfo }) {
  const parts = [
    memory.decision_keep_alive
      ? `Decision model stays loaded ${memory.decision_keep_alive}, other helpers unload after ${memory.helper_keep_alive} idle`
      : `Ollama helper models (reranker, embeddings, vision, titles) unload after ${memory.helper_keep_alive} idle`,
  ];
  if (!memory.manage_memory) parts.push("Memory management off");
  else if (memory.active && memory.pressure !== "unknown") parts.push(`Memory pressure: ${PRESSURE_LABEL[memory.pressure]}`);
  if (memory.warm_waiting) parts.push("The decision model loads again when memory eases");
  if (memory.last_unload) {
    const { model, bytes, reason, at } = memory.last_unload;
    parts.push(`Unloaded ${shortModelName(model)} (${gigabytes(bytes)}) ${reason}, ${minutesAgo(at)}`);
  }
  return <p className="settings-list-foot">{parts.join(" · ")}</p>;
}

function DecisionSection({
  decision,
  available,
  suggestion,
  memory,
  onChange,
}: {
  decision: DecisionInfo;
  available: string[];
  /** A decision model installed in Ollama, offered while the decision model is off. */
  suggestion?: ModelSuggestions["decision"];
  /** Ollama helper models' keep-alive and memory pressure, when Ollama is in use. */
  memory?: OllamaMemoryInfo;
  onChange: (patch: { provider?: DecisionProvider; model?: string | null }) => void;
}) {
  const chatModel = decision.clef_models.includes(decision.model) || decision.ollama_models.includes(decision.model) ? "" : decision.model;
  const chatOptions = chatModel && !available.includes(chatModel) ? [chatModel, ...available] : available;

  return (
    <section className="settings-section" aria-labelledby="settings-decision-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-decision-title">Decision model</h3>
        <p className="settings-section-desc">
          Picks which tool groups each message needs, so fewer tool definitions are sent. Keyword matching always
          applies too, and is used on its own if the decision model fails or is slow.
        </p>
      </div>
      <div className="settings-task-list">
        <div className="settings-task">
          <div className="settings-task-text">
            <span className="settings-task-name" id="settings-decision-provider">Provider</span>
          </div>
          <div className="settings-decision-control">
            <span className={`settings-source settings-source--${decision.source.provider}`}>
              {SOURCE_LABEL[decision.source.provider]}
            </span>
            <SelectMenu
              value={decision.provider}
              onChange={(v) => onChange({ provider: v, model: null })}
              label="Decision model provider"
              labelledBy="settings-decision-provider"
              options={DECISION_PROVIDERS.map((p) => ({ value: p.key, label: p.name }))}
            />
          </div>
        </div>

        {decision.provider === "off" && suggestion && (
          <SuggestionRow
            title={`Suggested: ${shortModelName(suggestion.model)}`}
            why={suggestion.why}
            action={`Use ${shortModelName(suggestion.model)}`}
            onUse={() => onChange({ provider: "ollama", model: suggestion.model })}
          />
        )}

        {decision.provider === "ollama" && (
          <div className="settings-task">
            <div className="settings-task-text">
              <span className="settings-task-name">Model</span>
              {decision.ollama_models.length > 0 ? (
                <span className="settings-task-desc">Decision models installed in Ollama. Not loaded while memory is tight; keywords stand in.</span>
              ) : (
                <span className="settings-decision-status is-missing" role="status">
                  No decision models found in Ollama. Install one with <code>ollama pull clef-flash</code>.
                </span>
              )}
            </div>
            <div className="settings-decision-control">
              <SelectMenu
                value={decision.ollama_models.includes(decision.model) ? decision.model : ""}
                onChange={(v) => onChange({ model: v || null })}
                label="Ollama decision model"
                disabled={decision.ollama_models.length === 0}
                findPlaceholder="Find a model"
                options={[
                  autoOption("Auto", decision.effective_model || null),
                  ...decision.ollama_models.map((m) => ({ value: m, label: m })),
                ]}
              />
            </div>
          </div>
        )}

        {decision.provider === "chat" && (
          <div className="settings-task">
            <div className="settings-task-text">
              <span className="settings-task-name">Model</span>
              <span className="settings-task-desc">Any Copilot or Ollama model. A small, fast one works best.</span>
            </div>
            <div className="settings-decision-control">
              <SelectMenu
                value={chatModel}
                onChange={(v) => onChange({ model: v })}
                label="Decision chat model"
                findPlaceholder="Find a model"
                options={[
                  autoOption("Low tier", chatModel ? null : formatModelName(decision.effective_model)),
                  ...modelOptions(chatOptions),
                ]}
              />
            </div>
          </div>
        )}

        {decision.provider === "clef" && (
          <div className="settings-task">
            <div className="settings-task-text">
              <span className="settings-task-name">Model</span>
              <span
                className={`settings-decision-status${decision.clef_configured ? " is-ok" : " is-missing"}`}
                role="status"
              >
                {decision.clef_target ? (
                  <>Credentials configured ({CLEF_TARGET_LABEL[decision.clef_target]}).</>
                ) : (
                  <>
                    Not configured. In config.toml set <code>[decision.clef]</code> <code>account_id</code> and{" "}
                    <code>api_token</code> for Cloudflare, or <code>base_url</code> for a self-hosted server.
                  </>
                )}
              </span>
            </div>
            <div className="settings-decision-control">
              <SelectMenu
                value={decision.effective_model}
                onChange={(v) => onChange({ model: v })}
                label="Clef model"
                options={decision.clef_models.map((m) => ({ value: m, label: m }))}
              />
            </div>
          </div>
        )}
      </div>
      {memory && <OllamaMemoryLine memory={memory} />}
    </section>
  );
}

const AGENT_CHATTINESS_OPTIONS: { key: AgentChattiness; label: string; hint: string }[] = [
  { key: "low", label: "Low", hint: "Up to 1 follow-up reply, high relevance bar." },
  { key: "medium", label: "Medium", hint: "Up to 2 follow-up replies when complementary expertise helps." },
  { key: "high", label: "High", hint: "Up to 4 collaborative back-and-forth replies." },
];

/** Settings → Agents: routing between custom agents, then Rye's own subagents (two sections). */
function AgentsSections() {
  const { settings, updateSettings } = useAgents();
  const activeHint =
    AGENT_CHATTINESS_OPTIONS.find((o) => o.key === settings.chattiness)?.hint ??
    "Controls how eagerly and how many times agents can reply to each other.";

  return (
    <>
    <section className="settings-section" aria-labelledby="settings-agents-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-agents-title">Routing between agents</h3>
        <p className="settings-section-desc">
          Control how custom agents take part in generic chats. Explicit <code>@handle</code> mentions always work.
          Automatic routing and agent-to-agent replies need a decision model, set under Models → Decision model.
        </p>
      </div>
      <div className="settings-task-list">
        <div className="settings-task">
          <label className="settings-task-text" htmlFor="settings-agent-autoroute">
            <span className="settings-task-name">Auto-route generic chats</span>
            <span className="settings-task-desc">
              Use the decision model to check the latest messages and hand off untagged turns to a matching specialist agent.
            </span>
          </label>
          <input
            id="settings-agent-autoroute"
            type="checkbox"
            role="switch"
            className="settings-switch"
            checked={settings.autoRoute}
            onChange={(e) => void updateSettings({ autoRoute: e.target.checked })}
          />
        </div>

        <div className="settings-task">
          <label className="settings-task-text" htmlFor="settings-agent-replies">
            <span className="settings-task-name">Allow agents to reply to each other</span>
            <span className="settings-task-desc">
              After an agent finishes a turn in a generic chat, let other relevant agents chime in with corrections or follow-ups.
            </span>
          </label>
          <input
            id="settings-agent-replies"
            type="checkbox"
            role="switch"
            className="settings-switch"
            checked={settings.allowAgentReplies}
            onChange={(e) => void updateSettings({ allowAgentReplies: e.target.checked })}
          />
        </div>

        {settings.allowAgentReplies && (
          <div className="settings-task">
            <div className="settings-task-text">
              <span className="settings-task-name">Agent chattiness</span>
              <span className="settings-task-desc">{activeHint}</span>
            </div>
            <div className="settings-task-control">
              <div className="sop-diff-tabs" role="radiogroup" aria-label="Agent chattiness">
                {AGENT_CHATTINESS_OPTIONS.map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    role="radio"
                    aria-checked={settings.chattiness === opt.key}
                    className={`sop-diff-tab${settings.chattiness === opt.key ? " active" : ""}`}
                    onClick={() => settings.chattiness !== opt.key && void updateSettings({ chattiness: opt.key })}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </section>

    {/* Subagents are Rye's own, not custom agents: separate model calls the agent in a chat can hand a job to. */}
    <section className="settings-section" aria-labelledby="settings-subagents-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-subagents-title">Subagents</h3>
        <p className="settings-section-desc">
          Separate model calls the agent can hand a job to, such as checking logs, a service and the database at once.
          They return only what they found, so their raw output stays out of the chat's context. Which model they use is
          under Models → Task routing.
        </p>
      </div>
      <div className="settings-task-list" role="group" aria-labelledby="settings-subagents-title">
        <div className="settings-task">
          <label className="settings-task-text" htmlFor="settings-subagents-on">
            <span className="settings-task-name">Let the agent use subagents</span>
            <span className="settings-task-desc">Off, the agent does everything in the one conversation.</span>
          </label>
          <input
            id="settings-subagents-on"
            type="checkbox"
            role="switch"
            className="settings-switch"
            checked={settings.subagents}
            onChange={(e) => void updateSettings({ subagents: e.target.checked })}
          />
        </div>

        <div className="settings-task" aria-disabled={!settings.subagents}>
          <label className="settings-task-text" htmlFor="settings-subagents-prefer">
            <span className="settings-task-name">Prefer subagents</span>
            <span className="settings-task-desc">
              Adds one line to the agent's instructions telling it to prefer subagents for work with independent parts.
              Off, they are still offered, without the nudge.
            </span>
          </label>
          <input
            id="settings-subagents-prefer"
            type="checkbox"
            role="switch"
            className="settings-switch"
            checked={settings.subagents && settings.preferSubagents}
            disabled={!settings.subagents}
            onChange={(e) => void updateSettings({ preferSubagents: e.target.checked })}
          />
        </div>
      </div>
    </section>

    {/* The journal (docs/design/journal.md): Rye's own switch; each agent has one in its editor. */}
    <section className="settings-section" aria-labelledby="settings-journal-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-journal-title">Earlier chats</h3>
        <p className="settings-section-desc">
          Rye can always search earlier chats when you mention one. With this on, it also keeps a one-line note about
          each chat and sees the recent ones when a new chat starts. Each agent has its own switch in its editor.
        </p>
      </div>
      <div className="settings-task-list" role="group" aria-labelledby="settings-journal-title">
        <div className="settings-task">
          <label className="settings-task-text" htmlFor="settings-journal-on">
            <span className="settings-task-name">Remember recent chats</span>
            <span className="settings-task-desc">
              About 500 tokens on a chat's first message. Notes are written in the background by the titles model,
              one small call per chat.
            </span>
          </label>
          <input
            id="settings-journal-on"
            type="checkbox"
            role="switch"
            className="settings-switch"
            checked={settings.journal}
            onChange={(e) => void updateSettings({ journal: e.target.checked })}
          />
        </div>
        <JournalStatus owner="rye" on={settings.journal} />
      </div>
    </section>
    </>
  );
}

interface FolderProps {
  folders: ChatFolder[];
  chats: ChatRecord[];
  onCreateFolder: (name: string) => Promise<ChatFolder>;
  onMoveChats: (ids: string[], folderId: string | null) => Promise<void>;
}

interface ReviewRow {
  chatId: string;
  title: string;
  folderName: string;
  // Unset for a proposed folder that is created on apply.
  folderId?: string;
  selected: boolean;
}

// Matches the server's per-request cap.
const CATEGORIZE_BATCH = 25;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function FoldersSection({ folders, chats, onCreateFolder, onMoveChats }: FolderProps) {
  const [suggest, setSuggest] = useState(readSuggestFolders);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [review, setReview] = useState<ReviewRow[] | null>(null);
  const [applying, setApplying] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);

  // Chats the user unfiled by hand or dismissed a suggestion for are left alone.
  const unfiled = chats.filter((c) => !c.folderId && !c.folderSuggestionDismissed);

  async function categorize() {
    const controller = new AbortController();
    abortRef.current = controller;
    const ids = unfiled.map((c) => c.id);
    const titles = new Map(unfiled.map((c) => [c.id, c.title]));
    const propose = folders.length === 0;
    const rows: ReviewRow[] = [];
    let proposed: string[] = [];
    let failed = 0;
    let stopped: string | null = null;
    setNote(null);
    setReview(null);
    setProgress({ done: 0, total: ids.length });
    try {
      for (let i = 0; i < ids.length; i += CATEGORIZE_BATCH) {
        const batch = ids.slice(i, i + CATEGORIZE_BATCH);
        const res = await folderApi<CategorizeResponse>(
          "/chat/categorize",
          "POST",
          propose ? { chat_ids: batch, propose, proposed } : { chat_ids: batch },
          controller.signal,
        );
        if (res.failed) failed += 1;
        if (propose && Array.isArray(res.new_folders)) proposed = res.new_folders;
        for (const s of res.suggestions ?? []) {
          const folder = s.folder_id ? folders.find((f) => f.id === s.folder_id) : undefined;
          const name = folder?.name ?? (s.folder_name && proposed.includes(s.folder_name) ? s.folder_name : undefined);
          const title = titles.get(s.chat_id);
          if (name && title !== undefined) rows.push({ chatId: s.chat_id, title, folderName: name, folderId: folder?.id, selected: true });
        }
        setProgress({ done: Math.min(i + CATEGORIZE_BATCH, ids.length), total: ids.length });
      }
    } catch (err) {
      if (controller.signal.aborted) return setProgress(null);
      stopped = `Categorizing stopped: ${errorText(err)}`;
    }
    setProgress(null);
    const notes: string[] = [];
    if (stopped) notes.push(stopped);
    else if (failed) notes.push(`The model didn't answer for ${failed} of ${Math.ceil(ids.length / CATEGORIZE_BATCH)} batches.`);
    const left = ids.length - rows.length;
    if (rows.length && left && !stopped) notes.push(`${left} ${left === 1 ? "chat doesn't" : "chats don't"} fit a folder and will stay unfiled.`);
    if (rows.length) setReview(rows);
    else if (!failed && !stopped) notes.push("No chats clearly fit a folder. They stay unfiled.");
    setNote(notes.join(" ") || null);
  }

  async function apply() {
    if (!review) return;
    const chosen = review.filter((r) => r.selected);
    setApplying(true);
    setNote(null);
    try {
      const idByName = new Map(folders.map((f) => [f.name.toLocaleLowerCase(), f.id]));
      const groups = new Map<string, string[]>();
      for (const row of chosen) {
        const key = row.folderName.toLocaleLowerCase();
        let id = row.folderId ?? idByName.get(key);
        if (!id) {
          id = (await onCreateFolder(row.folderName)).id;
          idByName.set(key, id);
        }
        groups.set(id, [...(groups.get(id) ?? []), row.chatId]);
      }
      for (const [id, ids] of groups) await onMoveChats(ids, id);
      setReview(null);
      setNote(`Moved ${chosen.length} ${chosen.length === 1 ? "chat" : "chats"}.`);
    } catch (err) {
      setNote(`Couldn't apply: ${errorText(err)}`);
    } finally {
      setApplying(false);
    }
  }

  const selectedCount = review?.filter((r) => r.selected).length ?? 0;
  const existingNames = new Set(folders.map((f) => f.name.toLocaleLowerCase()));

  return (
    <section className="settings-section" aria-labelledby="settings-folders-title">
      <div className="settings-section-head">
        <h3 className="settings-section-title" id="settings-folders-title">Chat folders</h3>
        <p className="settings-section-desc">
          Uses the titles model to sort chats into your folders. Only chat titles and the first messages are sent.
        </p>
      </div>
      <div className="settings-task-list">
        <div className="settings-task">
          <label className="settings-task-text" htmlFor="settings-suggest-folders">
            <span className="settings-task-name">Suggest folders for new chats</span>
            <span className="settings-task-desc">
              After a new chat's first reply, offer to move it into a matching folder. It moves unless you dismiss it.
            </span>
          </label>
          <input
            id="settings-suggest-folders"
            type="checkbox"
            role="switch"
            className="settings-switch"
            checked={suggest}
            onChange={(e) => {
              setSuggest(e.target.checked);
              writeSuggestFolders(e.target.checked);
            }}
          />
        </div>
        <div className="settings-task">
          <div className="settings-task-text">
            <span className="settings-task-name">Categorize unfiled chats</span>
            <span className="settings-task-desc">
              {folders.length
                ? `Suggests folders for ${unfiled.length} unfiled ${unfiled.length === 1 ? "chat" : "chats"}. Chats that don't clearly fit stay unfiled. You review before anything moves.`
                : `No folders yet, so up to 8 new folders are proposed for ${unfiled.length} unfiled ${unfiled.length === 1 ? "chat" : "chats"}. One-off chats stay unfiled. Nothing is created until you apply.`}
            </span>
          </div>
          {progress ? (
            <button type="button" className="settings-reset" onClick={() => abortRef.current?.abort()}>Cancel</button>
          ) : (
            <button
              type="button"
              className="settings-reset"
              disabled={unfiled.length === 0 || applying || review !== null}
              onClick={() => void categorize()}
            >
              Categorize
            </button>
          )}
        </div>
      </div>

      <div className="settings-folders-live" role="status" aria-live="polite">
        {progress && (
          <div className="settings-folders-progress">
            <progress value={progress.done} max={progress.total} aria-label="Categorizing chats" />
            <span>Categorizing {progress.done} of {progress.total}…</span>
          </div>
        )}
        {note && <p className="settings-folders-note">{note}</p>}
      </div>

      {review && (
        <div className="settings-folders-review">
          <ul className="settings-task-list settings-folders-list" aria-label="Suggested moves">
            {review.map((row, i) => (
              <li className="settings-task" key={row.chatId}>
                <label className="settings-folders-row">
                  <input
                    type="checkbox"
                    checked={row.selected}
                    onChange={(e) => setReview((prev) => prev && prev.map((r, j) => (j === i ? { ...r, selected: e.target.checked } : r)))}
                  />
                  <span className="settings-folders-chat">{row.title}</span>
                  <span className="settings-folders-arrow" aria-hidden="true">→</span>
                  <span className="settings-sr-only">to</span>
                  <span className="settings-folders-target">
                    {row.folderName}
                    {!row.folderId && !existingNames.has(row.folderName.toLocaleLowerCase()) && (
                      <span className="settings-source">New</span>
                    )}
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <div className="settings-folders-actions">
            <button type="button" className="btn btn--ghost btn--sm" disabled={applying} onClick={() => setReview(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={applying || selectedCount === 0}
              onClick={() => void apply()}
            >
              {applying ? "Applying…" : `Apply selected (${selectedCount})`}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
