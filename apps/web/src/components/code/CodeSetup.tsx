import React, { useEffect, useState } from "react";
import { Check, Minus, RefreshCw } from "lucide-react";
import { probeCodeSessions, useCodeSetup } from "../../utils/codeApi";
import { settingsPath } from "../../utils/routes";
import CodeBlock from "../chat/CodeBlock";
import Modal, { ModalCancelButton } from "../shared/Modal";
import ListPageHeader from "../shared/ListPageHeader";

/**
 * Code sessions are known to the server but not set up (`useCodeSetup() === "setup"`): how to turn them
 * on. Shown by + ▸ Create ▸ Code session… (`CodeSetupDialog`, the code kind's `SetupDialog`) and by
 * Settings → Code (`CodeSetupSection`). Both switch to the real thing once a re-probe finds them.
 *
 * Also the pieces Settings → Code uses for everything that lives only in config.toml (a repo, the limits,
 * the rules): `ConfigSnippet` (the lines to add and where the file is) and `ConfigSnippetDialog`.
 */

/** A TOML basic string: quotes and backslashes escaped. */
export const tomlString = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** One `[[repos]]` entry: code search reads it (search is on by default); `sessions` lets code sessions work in a copy. */
export const ADD_REPO_SNIPPET = (name = "my-service", path = "~/Code/my-service") => `[[repos]]
name = ${tomlString(name)}
path = ${tomlString(path)}
# Code search reads it (search = true by default).
# Let code sessions work in a copy of it:
sessions = true
base = "main"
# Run once in each new session's copy:
# setup = ["bun install"]
# Shown under Checks in the session:
# checks = ["bun test"]`;

/** A repo code search already reads, with sessions turned on. */
export const ALLOW_SESSIONS_SNIPPET = (name: string, path: string) => `[[repos]]
name = ${tomlString(name)}
path = ${tomlString(path)}
sessions = true`;

/** The smallest config that turns code sessions on; the same lines as in config.example.toml. */
const setupSnippet = (repo?: { name: string; path: string }) => `[code]
enabled = true

[[repos]]
name = ${tomlString(repo?.name ?? "my-service")}
path = ${tomlString(repo?.path ?? "~/Code/my-service")}
sessions = true${repo ? "" : `\nbase = "main"`}`;

/**
 * Two quiet marks on a repo's row: what reads it. "Search": code search, read_code and the git tools; "Sessions": code
 * sessions may work in a copy. `search` undefined (an older server) shows only Sessions.
 */
export function RepoUses({ search, sessions }: { search?: boolean; sessions: boolean }) {
  const mark = (on: boolean, label: string, hint: string) => (
    <span className={`code-repo-use${on ? " is-on" : ""}`} title={hint}>
      {on ? <Check size={12} aria-hidden="true" /> : <Minus size={12} aria-hidden="true" />}
      {label}
      <span className="settings-sr-only">{on ? " on" : " off"}</span>
    </span>
  );
  return (
    <span className="code-repo-uses">
      {search !== undefined && mark(search, "Search", search ? "Code search, read_code and the git tools read it" : "Code search doesn’t read it (search = false)")}
      {mark(sessions, "Sessions", sessions ? "Code sessions may work in a copy of it" : "Code sessions can’t work in it (sessions = true allows them)")}
    </span>
  );
}

/**
 * The repos code search reads, for Settings → Code before sessions are set up (`/code/repos` answers 404 then): the
 * code search group's rows on `GET /chat/tools?env=default` (tools/availability.ts), each a name and its folder.
 */
function useSearchRepos(): Array<{ name: string; path: string }> | null {
  const [repos, setRepos] = useState<Array<{ name: string; path: string }> | null>(null);
  useEffect(() => {
    let live = true;
    fetch("/chat/tools?env=default", { headers: { Accept: "application/json" } })
      .then((res) => (res.ok ? (res.json() as Promise<{ groups?: Array<{ id: string; availability?: { items?: Array<{ name: string; detail: string }> } }> }>) : null))
      .then((data) => {
        if (!live) return;
        const items = data?.groups?.find((g) => g.id === "code_search")?.availability?.items ?? [];
        setRepos(items.map((i) => ({ name: i.name, path: i.detail })));
      })
      .catch(() => { if (live) setRepos([]); });
    return () => { live = false; };
  }, []);
  return repos;
}

const DEFAULT_CONFIG_FILE = "~/.config/rye/config.toml";

let configFile: Promise<string> | null = null;

/** Where config.toml is: `/health` names it (it follows RYE_CONFIG_DIR); the default otherwise. */
function loadConfigFile(): Promise<string> {
  configFile ??= fetch("/health", { headers: { Accept: "application/json" } })
    .then((res) => (res.ok ? (res.json() as Promise<{ config_file?: unknown }>) : null))
    .then((data) => (typeof data?.config_file === "string" && data.config_file ? data.config_file : DEFAULT_CONFIG_FILE))
    .catch(() => {
      configFile = null;
      return DEFAULT_CONFIG_FILE;
    });
  return configFile;
}

export function useConfigFile(): string {
  const [file, setFile] = useState(DEFAULT_CONFIG_FILE);
  useEffect(() => {
    let live = true;
    void loadConfigFile().then((f) => { if (live) setFile(f); });
    return () => { live = false; };
  }, []);
  return file;
}

/** "Check again": asks the server once more; `stillOff` once an answer came back still not set up. */
function useCheckAgain() {
  const setup = useCodeSetup();
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);
  const check = async () => {
    setChecking(true);
    await probeCodeSessions(true);
    setChecking(false);
    setChecked(true);
  };
  return { check, checking, stillOff: checked && !checking && setup !== "available" };
}

/** TOML lines to add, with a copy button (CodeBlock's), then where the file is. */
export function ConfigSnippet({ snippet, lead }: { snippet: string; lead?: React.ReactNode }) {
  const file = useConfigFile();
  return (
    <div className="code-setup">
      {lead && <p className="code-dialog-text">{lead}</p>}
      <div className="md-body code-setup-snippet">
        <CodeBlock>
          <code className="language-toml">{snippet}</code>
        </CodeBlock>
      </div>
      <p className="code-form-hint">
        In <code className="code-setup-path">{file}</code>. Rye reads it when it changes, so there’s nothing to restart.
      </p>
    </div>
  );
}

/** A setting that lives only in config.toml: what to add, in a dialog (Settings → Code's "Add a repo", "Change in config.toml"…). */
export function ConfigSnippetDialog({ title, description, lead, snippet, onClose }: {
  title: string;
  description?: string;
  lead?: React.ReactNode;
  snippet: string;
  onClose: () => void;
}) {
  return (
    <Modal
      title={title}
      description={description}
      className="modal--compact code-dialog code-setup-dialog"
      onClose={onClose}
      footer={<ModalCancelButton label="Done" autoFocus />}
    >
      <ConfigSnippet snippet={snippet} lead={lead} />
    </Modal>
  );
}

/** The snippet to add and where the file is. */
function CodeSetupGuide({ stillOff }: { stillOff: boolean }) {
  return (
    <>
      <ConfigSnippet snippet={setupSnippet()} lead={<>Add this to <code>config.toml</code>, with <code>path</code> set to a git repo of yours (a repo already under <code>[[repos]]</code> just needs <code>sessions = true</code>):</>} />
      {stillOff && <StillOff />}
    </>
  );
}

function StillOff() {
  return (
    <p className="code-form-hint code-setup-still" role="status">
      Still not set up. Code sessions turn on once a <code>[[repos]]</code> entry has <code>sessions = true</code> (or <code>[[code.repos]]</code> lists one).
    </p>
  );
}

/** + ▸ Create ▸ Code session… while code sessions aren't set up. */
export default function CodeSetupDialog({ onClose, onOpenPage }: { onClose: () => void; onOpenPage: (path: string) => void }) {
  const { check, checking, stillOff } = useCheckAgain();
  return (
    <Modal
      title="Set up code sessions"
      description="A code session is a coding agent working on a branch of its own, in a sandboxed copy of a repo. It never touches your checkout."
      className="modal--compact code-dialog code-setup-dialog"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn--ghost btn--sm code-setup-settings" onClick={() => onOpenPage(settingsPath("code"))}>
            Settings → Code
          </button>
          <ModalCancelButton label="Close" />
          <button type="button" className="btn btn--primary btn--sm" onClick={() => void check()} disabled={checking}>
            {checking ? "Checking…" : "Check again"}
          </button>
        </>
      }
    >
      <CodeSetupGuide stillOff={stillOff} />
    </Modal>
  );
}

/**
 * Settings → Code while code sessions aren't set up: the page's heading (the list page's, switched off, so
 * nothing moves once sessions are set up; its primary button is Check again), then two steps on one ruled
 * list: allow a repo (the snippet, and where the file is), have an engine ready.
 */
export function CodeSetupSection() {
  const { check, checking, stillOff } = useCheckAgain();
  const searchRepos = useSearchRepos();
  const [allowing, setAllowing] = useState<{ name: string; path: string } | null>(null);
  // Step 1 names the first repo code search already reads, so the lines are ready to paste.
  const first = searchRepos?.[0];
  return (
    <section className="settings-section code-settings" aria-labelledby="settings-code-title">
      <ListPageHeader
        id="settings-code-title"
        title="Code"
        description="Coding agents that work on a branch of their own, in a sandboxed copy of a repo."
        query=""
        onQueryChange={() => {}}
        searchPlaceholder="Search sessions and repos…"
        searchLabel="Search code sessions and repos"
        view="list"
        onViewChange={() => {}}
        disabled
        primary={{ label: checking ? "Checking…" : "Check again", icon: RefreshCw, onClick: () => void check(), disabled: checking, title: "Save config.toml, then check again" }}
      />
      <div className="code-settings-group">
        <div className="code-settings-group-head">
          <div className="code-settings-group-text">
            <h4 className="code-settings-heading">Set up code sessions</h4>
            <p className="code-settings-group-desc">
              A coding agent on a branch of its own, in a copy of your repo. Your checkout is never touched; you choose what to keep.
            </p>
          </div>
        </div>
        <ol className="settings-task-list code-setup-steps">
          <li className="settings-task settings-task--stacked">
            <span className="settings-task-text">
              <span className="settings-task-name"><span className="code-setup-step" aria-hidden="true">1</span>Allow a repo</span>
              <span className="settings-task-desc">
                {first
                  ? <>Code search already reads {searchRepos!.length === 1 ? "one repo" : `${searchRepos!.length} repos`} (below). Give one <code>sessions = true</code> in <code>config.toml</code>, for example:</>
                  : <>Any git repo on this computer. Add it to <code>config.toml</code>, with <code>path</code> set to the repo:</>}
              </span>
            </span>
            <ConfigSnippet snippet={setupSnippet(first)} />
          </li>
          <li className="settings-task">
            <span className="settings-task-text">
              <span className="settings-task-name"><span className="code-setup-step" aria-hidden="true">2</span>Have a coding agent ready</span>
              <span className="settings-task-desc">
                Claude Code signed in on this computer (run <code>claude</code> once), or the GitHub Copilot CLI with{" "}
                <code>engine = "acp:copilot"</code>. This page lists which one works once sessions are on.
              </span>
            </span>
          </li>
        </ol>
        {stillOff ? <StillOff /> : <p className="settings-list-foot">Then press Check again. Nothing needs restarting.</p>}
      </div>
      {searchRepos && searchRepos.length > 0 && (
        <div className="code-settings-group">
          <div className="code-settings-group-head">
            <div className="code-settings-group-text">
              <h4 className="code-settings-heading" id="code-setup-repos">Repos</h4>
              <p className="code-settings-group-desc">
                {searchRepos.length === 1 ? "1 repo" : `${searchRepos.length} repos`} · {searchRepos.length} searched · none for sessions yet.
              </p>
            </div>
          </div>
          <ul className="settings-task-list" aria-labelledby="code-setup-repos">
            {searchRepos.map((r) => (
              <li key={`${r.path}-${r.name}`} className="settings-task code-settings-row">
                <span className="settings-task-text">
                  <span className="settings-task-name code-settings-name">
                    <span className="settings-mcp-dot is-off" aria-hidden="true" />
                    {r.name}
                    <RepoUses search sessions={false} />
                  </span>
                  <span className="settings-task-desc code-mono" title={r.path}>{r.path}</span>
                </span>
                <span className="code-settings-actions">
                  <button type="button" className="settings-reset code-settings-fixed-btn code-settings-repo-btn" onClick={() => setAllowing(r)}>
                    Allow sessions…
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {allowing && (
        <ConfigSnippetDialog
          title={`Allow sessions in ${allowing.name}`}
          description="Code sessions work in a sandboxed copy; your checkout is never changed."
          lead={<>In <code>config.toml</code>, add <code>sessions = true</code> to its <code>[[repos]]</code> entry, or add this (in place of an older <code>code_search.repos</code> line for it):</>}
          snippet={`[code]\nenabled = true\n\n${ALLOW_SESSIONS_SNIPPET(allowing.name, allowing.path)}`}
          onClose={() => setAllowing(null)}
        />
      )}
    </section>
  );
}
