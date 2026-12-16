import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Archive, ArchiveRestore, ArrowUpRight, Plus, ShieldCheck, ShieldOff, Trash2 } from "lucide-react";
import type { CodeActivity, CodeEnginesResponse, CodePolicyResponse, CodePolicyRule, CodeRepoLegacyKey, CodeRepoSummary, CodeReposResponse, CodeSessionSummary, CodeSettingsSummary } from "@rye/shared";
import { codeApi, refreshCodeSessions, useCodeEngines } from "../../utils/codeApi";
import { useSyncRefresh } from "../../utils/sync";
import ListPageHeader, { type ListView } from "../shared/ListPageHeader";
import Modal, { ModalCancelButton } from "../shared/Modal";
import RowMenu, { type RowMenuItem } from "../shared/RowMenu";
import NewCodeSessionDialog from "./NewCodeSessionDialog";
import { openChatById } from "./CodeSessionCard";
import { loadPolicy } from "./BranchChip";
import { ADD_REPO_SNIPPET, ALLOW_SESSIONS_SNIPPET, ConfigSnippetDialog, RepoUses, tomlString } from "./CodeSetup";
import { ACTIVITY_LABEL, ago, formatBytes, formatCost } from "./codeFormat";

/** The rule's verdict in plain words. */
const VERDICT_LABEL = { allow: "Allowed", ask: "Asks you", deny: "Blocked" } as const;
const SOURCE_LABEL = { builtin: "Built in", config: "config.toml", repo: "The repo's", session: "This session" } as const;
const EDITOR_LABEL: Record<CodeSettingsSummary["editor"], string> = { vscode: "VS Code", cursor: "Cursor", zed: "Zed", none: "None" };
/** A session's state as the sidebar's dots colour it (settings-mcp-dot). */
const ACTIVITY_DOT: Record<CodeActivity, "ok" | "warn" | "error" | "off"> = { idle: "off", running: "ok", needs_approval: "warn", ready: "ok", error: "error" };

type SessionFilter = "active" | "archived" | "all";
type Snippet = { title: string; description?: string; lead?: React.ReactNode; snippet: string };

const tomlList = (xs: string[]) => `[${xs.map(tomlString).join(", ")}]`;

/** The repos as they are configured now, in the `[[repos]]` form (Settings → Code's note about the older keys). */
function newFormSnippet(repos: CodeReposResponse): string {
  const entries = [
    ...repos.repos.map((r) => [
      "[[repos]]",
      `name = ${tomlString(r.name)}`,
      `path = ${tomlString(r.path)}`,
      ...(r.search === false ? ["search = false"] : []),
      "sessions = true",
      ...(r.configuredBase ? [`base = ${tomlString(r.configuredBase)}`] : []),
      ...(r.isolation !== "clone" ? [`isolation = ${tomlString(r.isolation)}`] : []),
      ...(r.setup.length ? [`setup = ${tomlList(r.setup)}`] : []),
      ...(r.checks.length ? [`checks = ${tomlList(r.checks)}`] : []),
    ].join("\n")),
    ...repos.candidates.filter((c) => c.from !== "repos_root").map((c) => ["[[repos]]", `name = ${tomlString(c.name)}`, `path = ${tomlString(c.path)}`].join("\n")),
  ];
  return [
    "# In place of code_search.repos and [[code.repos]].",
    "# Keep a repo's policy and allow_write lines.",
    "",
    entries.join("\n\n"),
  ].join("\n");
}

const LEGACY_KEY_LABEL: Record<CodeRepoLegacyKey, string> = { "code_search.repos": "code_search.repos", "code.repos": "[[code.repos]]" };

/** "3 repos · 2 searched · 1 for sessions, ready." */
function reposDesc(r: CodeReposResponse, ready: number): string {
  const total = r.repos.length + r.candidates.length;
  const searched = r.candidates.length + r.repos.filter((x) => x.search).length;
  const sessions = r.repos.length === 0 ? "none for sessions" : `${r.repos.length} for sessions${ready === r.repos.length ? "" : ` (${ready} ready)`}`;
  return `${total} ${total === 1 ? "repo" : "repos"} · ${searched} searched · ${sessions}. Sessions work in a copy; your checkout is never changed.`;
}

const POLICY_SNIPPET = `[code.policy]
# Hosts reachable without asking:
allowed_domains = []
# Commands that run without asking:
allow = ["bun test *"]
# Commands that always ask, or are always blocked:
ask = []
deny = []`;

function limitsSnippet(s: CodeSettingsSummary): string {
  return `[code]
max_sessions = ${s.maxSessions}
archive_after_days = ${s.archiveAfterDays}
max_turns = ${s.maxTurns}
max_cost_usd = ${s.maxCostUsd}
approval_timeout_minutes = ${s.approvalTimeoutMinutes}
# vscode | cursor | zed | none
editor = "${s.editor}"
# Where workspaces go; blank: code/ in Rye's data folder
worktree_root = "${s.worktreeRootDefault ? "" : s.worktreeRoot}"`;
}

function engineSnippet(engines: CodeEnginesResponse, model: string): string {
  return `[code]
# ${engines.engines.map((e) => `"${e.id}"`).join(" or ")}
engine = "${engines.defaultEngine}"
# Blank: the engine's own default
model = "${model}"`;
}

/** "/x/missing does not exist." on the row for /x/missing reads "This folder doesn't exist." */
function repoProblem(r: CodeRepoSummary): string {
  const reason = r.reason ?? "Not available.";
  if (!reason.startsWith(r.path)) return reason;
  return `This folder${reason.slice(r.path.length).replace("does not exist", "doesn’t exist").replace("is not a", "isn’t a")}`;
}

function matches(needle: string, ...fields: Array<string | undefined>): boolean {
  return !needle || fields.join(" ").toLowerCase().includes(needle);
}

/** A part of the page: a heading with one line under it, and what it does on the right. */
function Group({ id, title, desc, aside, children }: { id: string; title: string; desc?: React.ReactNode; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="code-settings-group" aria-labelledby={id}>
      <div className="code-settings-group-head">
        <div className="code-settings-group-text">
          <h4 className="code-settings-heading" id={id}>{title}</h4>
          {desc && <p className="code-settings-group-desc">{desc}</p>}
        </div>
        {aside && <div className="code-settings-group-aside">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

/**
 * Settings → Code: what a user comes here for, most used first. Sessions (open, archive, restore, delete, and
 * how much disk each takes), then the repos sessions may work in, the engines and whether each works here,
 * the limits, and the sandbox with its command rules. Everything set in config.toml is shown as it applies
 * now, with the exact lines to change it (`ConfigSnippetDialog`); there is no editing route for `[code]`.
 * Calm by default: a problem that stops sessions from starting gets one line at the top, nothing otherwise.
 */
export default function CodeSettingsSection() {
  const engines = useCodeEngines();
  const [repos, setRepos] = useState<CodeReposResponse | null>(null);
  const [policy, setPolicy] = useState<CodePolicyResponse | null>(null);
  const [sessions, setSessions] = useState<CodeSessionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<ListView>("list");
  const [filter, setFilter] = useState<SessionFilter | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [creating, setCreating] = useState<{ repo?: string } | null>(null);
  const [deleting, setDeleting] = useState<CodeSessionSummary | null>(null);
  const [snippet, setSnippet] = useState<Snippet | null>(null);
  const [showBuiltin, setShowBuiltin] = useState(false);

  const load = useCallback(async () => {
    try {
      const [r, p, s] = await Promise.all([codeApi.repos(), loadPolicy(true), codeApi.sessions({ status: "all", disk: true })]);
      setRepos(r);
      setPolicy(p);
      setSessions(s.sessions);
      setError(null);
    } catch (e) {
      // What is on screen stays; the next focus tries again.
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // There is no reload button: sessions and repos change outside this page (runs finish, config.toml is
  // edited), so it reads them again when the window is focused or shown again, or another tab changes one.
  useSyncRefresh("code", () => void load());

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
      await load();
      void refreshCodeSessions();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const needle = query.trim().toLowerCase();
  const active = (sessions ?? []).filter((s) => s.state === "active");
  const archived = (sessions ?? []).filter((s) => s.state === "archived");
  // Until the reader picks, the active ones, or every session when none is active.
  const shownFilter: SessionFilter = filter ?? (sessions && active.length === 0 && archived.length > 0 ? "all" : "active");
  const shownSessions = useMemo(
    () => (sessions ?? []).filter((s) => (shownFilter === "all" || s.state === shownFilter) && matches(needle, s.title, s.repo, s.branch, s.engine)),
    [sessions, shownFilter, needle],
  );
  const shownRepos = (repos?.repos ?? []).filter((r) => matches(needle, r.name, r.path));
  const shownCandidates = (repos?.candidates ?? []).filter((c) => matches(needle, c.name, c.path));
  const measured = (sessions ?? []).filter((s) => s.diskBytes !== undefined);
  const disk = measured.reduce((sum, s) => sum + (s.diskBytes ?? 0), 0);
  const settings = policy?.settings;
  const readyRepos = repos?.repos.filter((r) => r.available).length ?? 0;
  const readyEngines = engines?.engines.filter((e) => e.availability.available).length ?? 0;

  // One line when something stops every session from starting; nothing when all is well.
  const blocker = !policy || !engines || !repos
    ? null
    : !policy.sandbox.available
      ? `Code sessions can’t start: there is no OS sandbox here (${policy.sandbox.reason ?? "unavailable on this machine"}).`
      : readyEngines === 0
        ? "Code sessions can’t start: no coding agent is ready on this computer. Engines, below, says why."
        : readyRepos === 0
          ? "Code sessions can’t start: none of the allowed repos can be found. Repos, below, says why."
          : null;

  const sessionsDesc = !sessions
    ? "Loading…"
    : sessions.length === 0
      ? "Each session works in its own copy of a repo, on a branch of its own."
      : [`${active.length} active`, archived.length ? `${archived.length} archived` : null, measured.length ? `${formatBytes(disk)} on disk` : null].filter(Boolean).join(" · ");

  return (
    <section className="settings-section code-settings" aria-labelledby="settings-code-title">
      <ListPageHeader
        id="settings-code-title"
        title="Code"
        description="Coding agents that work on a branch of their own, in a sandboxed copy of a repo."
        query={query}
        onQueryChange={setQuery}
        searchPlaceholder="Search sessions and repos…"
        searchLabel="Search code sessions and repos"
        view={view}
        onViewChange={setView}
        primary={{ label: "New session", icon: Plus, onClick: () => setCreating({}), disabled: readyRepos === 0, title: readyRepos === 0 ? "No allowed repo can be found" : undefined }}
        onRefresh={load}
      />

      {error && <div className="settings-error" role="alert">{error}</div>}
      {blocker && <p className="code-settings-blocker" role="status"><span className="settings-mcp-dot is-error" aria-hidden="true" />{blocker}</p>}

      <Group
        id="code-settings-sessions"
        title="Sessions"
        desc={sessionsDesc}
        aside={
          sessions && archived.length > 0 ? (
            <div className="sop-diff-tabs" role="radiogroup" aria-label="Show sessions">
              {(["active", "archived", "all"] as const).map((key) => (
                <button key={key} type="button" role="radio" aria-checked={shownFilter === key} className={`sop-diff-tab${shownFilter === key ? " active" : ""}`} onClick={() => setFilter(key)}>
                  {key === "active" ? "Active" : key === "archived" ? "Archived" : "All"}
                </button>
              ))}
            </div>
          ) : undefined
        }
      >
        {!sessions ? (
          <p className="settings-placeholder">Loading sessions…</p>
        ) : sessions.length === 0 ? (
          <p className="settings-placeholder">No code sessions yet. Start one with New session, or ask Rye for one in any chat.</p>
        ) : shownSessions.length === 0 ? (
          <p className="settings-placeholder">{needle ? `No session matches “${query.trim()}”.` : shownFilter === "active" ? "No active sessions. Archived ones can be restored." : "None."}</p>
        ) : (
          <ul className={view === "card" ? "sop-card-grid code-settings-cards" : "settings-task-list"} aria-label="Code sessions">
            {shownSessions.map((s) => {
              const isArchived = s.state === "archived";
              const running = s.activity === "running";
              const items: RowMenuItem[] = running ? [] : [
                isArchived
                  ? { label: "Restore", icon: <ArchiveRestore size={14} aria-hidden="true" />, onSelect: () => void act(s.id, () => codeApi.restore(s.id)) }
                  : { label: "Archive", icon: <Archive size={14} aria-hidden="true" />, onSelect: () => void act(s.id, () => codeApi.archive(s.id)) },
                { label: "Delete…", icon: <Trash2 size={14} aria-hidden="true" />, onSelect: () => setDeleting(s), danger: true },
              ];
              const state = isArchived
                ? <span className="code-settings-state"><span className="settings-mcp-dot is-off" aria-hidden="true" />Archived {ago(s.archivedAt ?? s.updatedAt)}</span>
                : <span className={`code-settings-state is-${s.activity}`}><span className={`settings-mcp-dot is-${ACTIVITY_DOT[s.activity]}`} aria-hidden="true" />{busy === s.id ? "Working…" : ACTIVITY_LABEL[s.activity]}</span>;
              const meta = [s.repo, s.branch.replace(/^rye\//, ""), s.diskBytes !== undefined ? formatBytes(s.diskBytes) : null, s.costUsd ? formatCost(s.costUsd) : null, isArchived ? null : `updated ${ago(s.updatedAt)}`].filter(Boolean).join(" · ");
              const actions = (
                <span className="code-settings-actions">
                  <button type="button" className="settings-reset code-settings-open" onClick={() => openChatById(s.chatId)} title="Open its chat">
                    Open <ArrowUpRight size={13} aria-hidden="true" />
                  </button>
                  {items.length > 0 ? <RowMenu label={`Options for ${s.title}`} items={items} /> : <span className="code-settings-menu-gap" title="Stop the run to archive or delete it" />}
                </span>
              );
              return view === "card" ? (
                <li key={s.id} className={`sop-card code-settings-card${isArchived ? " is-off" : ""}`}>
                  <div className="sop-card-header"><span className="sop-card-title">{s.title}</span></div>
                  <p className="sop-card-preview">{meta}</p>
                  <div className="sop-card-footer">{state}{actions}</div>
                </li>
              ) : (
                <li key={s.id} className={`settings-task code-settings-row${isArchived ? " is-off" : ""}`}>
                  <span className="settings-task-text">
                    <span className="settings-task-name">{s.title}</span>
                    <span className="settings-task-desc code-settings-meta">{state}<span className="code-settings-meta-rest" title={s.branch}>{meta}</span></span>
                  </span>
                  {actions}
                </li>
              );
            })}
          </ul>
        )}
        <p className="settings-list-foot">
          {settings ? <>Workspaces are in <code>{settings.worktreeRoot}</code>. Idle sessions are archived after {settings.archiveAfterDays} days. </> : null}
          Archiving frees the workspace and keeps its snapshots, so it can be restored; deleting also drops the snapshots, never a branch you created.
        </p>
      </Group>

      <Group
        id="code-settings-repos"
        title="Repos"
        desc={repos ? reposDesc(repos, readyRepos) : "Loading…"}
        aside={
          <button type="button" className="settings-reset" onClick={() => setSnippet({ title: "Add a repo", description: "Every repo is one [[repos]] entry: code search reads it, and sessions = true lets code sessions work in a copy.", lead: <>Add this to <code>config.toml</code>, with <code>path</code> set to a git repo of yours:</>, snippet: ADD_REPO_SNIPPET() })}>
            <Plus size={13} aria-hidden="true" /> Add a repo
          </button>
        }
      >
        {repos?.legacyKeys && repos.legacyKeys.length > 0 && (
          <p className="code-settings-legacy" role="note">
            <span>
              Your config uses the older {repos.legacyKeys.map((k, i) => <React.Fragment key={k}>{i ? " and " : ""}<code>{LEGACY_KEY_LABEL[k]}</code></React.Fragment>)} {repos.legacyKeys.length > 1 ? "keys" : "key"}; they still work. New form: one <code>[[repos]]</code> list.
            </span>
            <button type="button" className="settings-reset" onClick={() => setSnippet({ title: "Your repos in the new form", description: "The same repos, as one [[repos]] list. Nothing changes until you edit config.toml; both forms keep working.", lead: <>Replace the older entries in <code>config.toml</code> with:</>, snippet: newFormSnippet(repos) })}>
              Show
            </button>
          </p>
        )}
        {!repos ? (
          <p className="settings-placeholder">Loading repos…</p>
        ) : repos.repos.length === 0 && repos.candidates.length === 0 ? (
          <p className="settings-placeholder">No repos yet.</p>
        ) : shownRepos.length === 0 && shownCandidates.length === 0 ? (
          <p className="settings-placeholder">No repo matches “{query.trim()}”.</p>
        ) : (
          <ul className="settings-task-list" aria-label="Your repos">
            {shownRepos.map((r) => (
              <li key={`session-${r.path}-${r.name}`} className="settings-task code-settings-row">
                <span className="settings-task-text">
                  <span className="settings-task-name code-settings-name">
                    <span className={`settings-mcp-dot is-${r.available ? "ok" : "error"}`} aria-hidden="true" />
                    {r.name}
                    <RepoUses search={r.search} sessions />
                    {r.available && <span className="settings-source">from {r.base}</span>}
                    {r.isolation === "worktree" && <span className="settings-source">worktree</span>}
                  </span>
                  <span className="settings-task-desc code-mono" title={r.path}>{r.path}</span>
                  {!r.available ? (
                    <span className="settings-task-desc code-settings-problem">{repoProblem(r)} Fix <code>path</code> in config.toml, or remove the repo.</span>
                  ) : r.unborn ? (
                    <span className="settings-task-desc">No commits yet: a session starts from an empty project.</span>
                  ) : (
                    <span className="settings-task-desc">
                      {r.setup.length || r.checks.length
                        ? [r.setup.length ? <span key="s">Setup <code>{r.setup.join(" && ")}</code></span> : null, r.checks.length ? <span key="c">Checks <code>{r.checks.join(" && ")}</code></span> : null].filter(Boolean).reduce<React.ReactNode[]>((acc, el, i) => (i ? [...acc, " · ", el] : [el]), [])
                        : "No setup or checks"}
                    </span>
                  )}
                </span>
                <span className="code-settings-actions">
                  <button type="button" className="settings-reset code-settings-fixed-btn code-settings-repo-btn" disabled={!r.available} onClick={() => setCreating({ repo: r.name })}>
                    New session
                  </button>
                </span>
              </li>
            ))}
            {shownCandidates.map((c) => (
              <li key={`search-${c.path}-${c.name}`} className="settings-task code-settings-row">
                <span className="settings-task-text">
                  <span className="settings-task-name code-settings-name">
                    <span className="settings-mcp-dot is-off" aria-hidden="true" />
                    {c.name}
                    <RepoUses search sessions={false} />
                    {c.from === "repos_root" && <span className="settings-source" title="Found under code_search.repos_root">found in repos_root</span>}
                  </span>
                  <span className="settings-task-desc code-mono" title={c.path}>{c.path}</span>
                  <span className="settings-task-desc">Code search, read_code and the git tools read it. Code sessions can’t work in it.</span>
                </span>
                <span className="code-settings-actions">
                  <button
                    type="button"
                    className="settings-reset code-settings-fixed-btn code-settings-repo-btn"
                    onClick={() =>
                      setSnippet({
                        title: `Allow sessions in ${c.name}`,
                        description: "Code sessions work in a sandboxed copy; your checkout is never changed.",
                        lead: c.from === "repos_root"
                          ? <>Add this to <code>config.toml</code>:</>
                          : <>In <code>config.toml</code>, add <code>sessions = true</code> to its <code>[[repos]]</code> entry, or put this in place of its older <code>code_search.repos</code> line:</>,
                        snippet: ALLOW_SESSIONS_SNIPPET(c.name, c.path),
                      })
                    }
                  >
                    Allow sessions…
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Group>

      <Group
        id="code-settings-engines"
        title="Engines"
        desc={engines ? `The coding agent a session runs. ${readyEngines} of ${engines.engines.length} ready on this computer.` : "Loading…"}
        aside={
          engines ? (
            <button type="button" className="settings-reset" onClick={() => setSnippet({ title: "Default engine and model", description: "New sessions start on these; the New session dialog can pick another.", lead: <>Set them under <code>[code]</code> in <code>config.toml</code>:</>, snippet: engineSnippet(engines, settings?.model ?? "") })}>
              Change default
            </button>
          ) : undefined
        }
      >
        {!engines ? (
          <p className="settings-placeholder">Loading engines…</p>
        ) : (
          <ul className="settings-task-list" aria-label="Code engines">
            {engines.engines.map((e) => (
              <li key={e.id} className="settings-task code-settings-row">
                <span className="settings-task-text">
                  <span className="settings-task-name code-settings-name">
                    <span className={`settings-mcp-dot is-${e.availability.available ? "ok" : "error"}`} aria-hidden="true" />
                    {e.title}
                    {e.id === engines.defaultEngine && <span className="settings-source settings-source--settings">Default</span>}
                  </span>
                  <span className={`settings-task-desc${e.availability.available ? "" : " code-settings-problem"}`}>
                    {e.availability.available
                      ? [e.availability.account ? `Signed in: ${e.availability.account}` : "Ready", e.defaultModel ? `model ${e.defaultModel}` : null].filter(Boolean).join(" · ")
                      : e.availability.reason ?? "Not available on this computer."}
                  </span>
                  <span className="settings-task-desc">
                    {[e.capabilities.liveApprovals ? "Asks you before risky commands" : "Can’t stop to ask you", e.capabilities.ownSandbox ? "its commands run in the OS sandbox" : "runs wholly inside Rye’s sandbox"].join("; ")}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Group>

      <Group
        id="code-settings-limits"
        title="Limits"
        desc="Set in config.toml; shown as they apply now."
        aside={
          settings ? (
            <button type="button" className="settings-reset" onClick={() => setSnippet({ title: "Change limits", lead: <>Change any of these under <code>[code]</code> in <code>config.toml</code> (the values shown are the ones in use):</>, snippet: limitsSnippet(settings) })}>
              Change in config.toml
            </button>
          ) : undefined
        }
      >
        {!policy ? (
          <p className="settings-placeholder">Loading limits…</p>
        ) : !settings ? (
          <p className="settings-placeholder">This server doesn’t report its limits. They are under <code>[code]</code> in <code>config.toml</code>.</p>
        ) : (
          <dl className="settings-task-list code-settings-limits">
            <LimitRow name="Active sessions at once" desc="Archive one to start another." value={`${settings.maxSessions}`} keyName="max_sessions" />
            <LimitRow name="Archive idle sessions after" desc="Never deleted; restore one from Sessions." value={`${settings.archiveAfterDays} days`} keyName="archive_after_days" />
            <LimitRow name="Ask to continue a run after" desc="Whichever comes first." value={`${settings.maxTurns} turns or ${formatCost(settings.maxCostUsd)}`} keyName="max_turns, max_cost_usd" />
            <LimitRow name="Deny an unanswered approval after" desc="The run carries on without that step." value={`${settings.approvalTimeoutMinutes} min`} keyName="approval_timeout_minutes" />
            <LimitRow name="Open in editor" desc="What a session’s Open in editor uses." value={EDITOR_LABEL[settings.editor] ?? settings.editor} keyName="editor" />
          </dl>
        )}
      </Group>

      <Group
        id="code-settings-rules"
        title="Sandbox and command rules"
        desc="What the agent may run without asking you."
        aside={
          <button type="button" className="settings-reset" onClick={() => setSnippet({ title: "Your own rules", description: "Added to the built-in rules. A built-in block can’t be removed.", lead: <>Add rules under <code>[code.policy]</code> in <code>config.toml</code>; a pattern matches the whole command, <code>*</code> any text:</>, snippet: POLICY_SNIPPET })}>
            <Plus size={13} aria-hidden="true" /> Add a rule
          </button>
        }
      >
        {!policy ? (
          <p className="settings-placeholder">Loading rules…</p>
        ) : (
          <RulesList policy={policy} showBuiltin={showBuiltin} onToggleBuiltin={() => setShowBuiltin((v) => !v)} />
        )}
      </Group>

      {creating && (
        <NewCodeSessionDialog
          initialRepo={creating.repo}
          onClose={() => setCreating(null)}
          onCreated={(chatId) => {
            setCreating(null);
            openChatById(chatId);
          }}
        />
      )}
      {snippet && <ConfigSnippetDialog {...snippet} onClose={() => setSnippet(null)} />}
      {deleting && (
        <Modal
          title={`Delete “${deleting.title}”?`}
          description="Its workspace and snapshots are removed for good. Branches you created from it stay in your repo; its chat stays too."
          className="modal--compact"
          onClose={() => setDeleting(null)}
          footer={
            <>
              <ModalCancelButton autoFocus />
              <button
                type="button"
                className="btn btn--danger btn--sm"
                onClick={() => {
                  const s = deleting;
                  setDeleting(null);
                  void act(s.id, () => codeApi.remove(s.id));
                }}
              >
                Delete session
              </button>
            </>
          }
        >
          {null}
        </Modal>
      )}
    </section>
  );
}

/** A read-only setting: what it is, its config key, and its value on the right. */
function LimitRow({ name, desc, value, keyName }: { name: string; desc: string; value: string; keyName: string }) {
  return (
    <div className="settings-task code-settings-row">
      <dt className="settings-task-text">
        <span className="settings-task-name">{name}</span>
        <span className="settings-task-desc">{desc} <code className="code-settings-key">{keyName}</code></span>
      </dt>
      <dd className="code-settings-value">{value}</dd>
    </div>
  );
}

function RuleRow({ rule }: { rule: CodePolicyRule }) {
  return (
    <li className="settings-task code-settings-row code-settings-rule">
      <span className="settings-task-text">
        <code className="code-settings-pattern">{rule.pattern}</code>
        {rule.reason && <span className="settings-task-desc">{rule.reason}</span>}
      </span>
      <span className="code-settings-rule-meta">
        <span className={`code-verdict code-verdict--${rule.verdict}`}>{VERDICT_LABEL[rule.verdict]}</span>
        <span className="code-settings-from">{SOURCE_LABEL[rule.source]}</span>
      </span>
    </li>
  );
}

/**
 * The sandbox, the hosts allowed, the user's own rules, then the built-in ones folded under one row
 * ("20 blocked, 5 ask you, 1 allowed") that opens them in place: the page scrolls, nothing inside it does.
 */
function RulesList({ policy, showBuiltin, onToggleBuiltin }: { policy: CodePolicyResponse; showBuiltin: boolean; onToggleBuiltin: () => void }) {
  const own = policy.rules.filter((r) => r.source !== "builtin");
  const builtin = policy.rules.filter((r) => r.source === "builtin");
  const count = (v: CodePolicyRule["verdict"]) => builtin.filter((r) => r.verdict === v).length;
  const counts = [`${count("deny")} blocked`, `${count("ask")} ask you`, `${count("allow")} allowed`].join(", ");
  const sandbox = policy.sandbox;
  return (
    <ul className="settings-task-list" aria-label="Sandbox and command rules">
      <li className="settings-task code-settings-row">
        <span className="settings-task-text">
          <span className="settings-task-name code-settings-name">
            {sandbox.available ? <ShieldCheck size={15} className="code-settings-shield" aria-hidden="true" /> : <ShieldOff size={15} className="code-settings-shield is-off" aria-hidden="true" />}
            OS sandbox
          </span>
          <span className={`settings-task-desc${sandbox.available ? "" : " code-settings-problem"}`}>
            {sandbox.available
              ? "Every command runs confined to the session’s copy of the repo, with no network unless a host is allowed."
              : `Not available, so sessions can’t run: ${sandbox.reason ?? "unavailable on this machine"}.`}
          </span>
        </span>
        <span className="code-settings-value">{sandbox.available ? (sandbox.mechanism === "seatbelt" ? "Seatbelt" : "bubblewrap") : "Off"}</span>
      </li>
      <li className="settings-task code-settings-row">
        <span className="settings-task-text">
          <span className="settings-task-name">Hosts reachable without asking</span>
          <span className="settings-task-desc">{policy.allowedDomains.length ? policy.allowedDomains.join(", ") : "None: any other network use asks you first."}</span>
        </span>
      </li>
      {own.map((rule, i) => <RuleRow key={`own-${i}`} rule={rule} />)}
      <li className="settings-task code-settings-row">
        <span className="settings-task-text">
          <span className="settings-task-name">{own.length ? "Built-in rules" : `Built-in rules · no rules of your own yet`}</span>
          <span className="settings-task-desc">{counts}. They can’t be removed.</span>
        </span>
        <button type="button" className="settings-reset code-settings-fixed-btn" aria-expanded={showBuiltin} onClick={onToggleBuiltin}>
          {showBuiltin ? "Hide" : `Show ${builtin.length}`}
        </button>
      </li>
      {showBuiltin && builtin.map((rule, i) => <RuleRow key={`builtin-${i}`} rule={rule} />)}
    </ul>
  );
}
