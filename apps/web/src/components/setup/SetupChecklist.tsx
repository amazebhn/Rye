import React, { useEffect, useId, useMemo, useState } from "react";
import { Check, ChevronDown, Copy } from "lucide-react";
import {
  BACKGROUND_LABELS,
  BACKGROUNDS,
  ROLE_MAX,
  backgroundLine,
  SETUP_ROLES,
  formatBytes,
  isPullActive,
  setupSteps,
  type Background,
  type SetupStepId,
  type SetupStepView,
} from "@rye/shared";
import { applyKits, refreshSetup, setSetupState, startPull, useCopied, useKitOffers, usePulls, type SetupPayload } from "../../utils/setupApi";

/** A ticked kit, kept across a change of role: the example tasks are one choice whichever role's they are. */
const tickKey = (id: string) => (id.startsWith("tasks:") ? "tasks" : id);
import { saveProfile, useUserProfile } from "../../utils/profile";
import { openAppPath, settingsPath } from "../../utils/routes";
import { CheckRow, ModelPullRow, OllamaStatusRow, StatusMark } from "./SetupParts";

// The six steps (docs/design/onboarding.md §5.4), in the design's order, shared by the first run and Settings → Setup.
// One step open at a time; done steps fold to their one line. Each step is worked out from the current state, so
// running setup again never redoes one (§5.12).

const STEP_MARK = { done: "ok", open: "warn", skipped: "off", optional: "off" } as const;

export function SetupChecklist({
  overview,
  open,
  onOpen,
}: {
  overview: SetupPayload;
  open: SetupStepId | null;
  onOpen: (step: SetupStepId | null) => void;
}) {
  const steps = useMemo(() => setupSteps(overview), [overview]);
  return (
    <div className="settings-task-list setup-steps">
      {steps.map((step, i) => (
        <SetupStep key={step.id} n={i + 1} step={step} overview={overview} open={open === step.id} onToggle={() => onOpen(open === step.id ? null : step.id)} />
      ))}
    </div>
  );
}

function SetupStep({ n, step, overview, open, onToggle }: { n: number; step: SetupStepView; overview: SetupPayload; open: boolean; onToggle: () => void }) {
  const bodyId = useId();
  const tag =
    step.state === "skipped" ? "Skipped" : step.state === "optional" ? "Optional" : step.id === "provider" && step.state !== "done" ? "Recommended" : null;
  return (
    <div className={`setup-step is-${step.state}${open ? " is-open" : ""}`} data-step={step.id}>
      <button type="button" className="setup-step-head" aria-expanded={open} aria-controls={bodyId} onClick={onToggle}>
        <span className="setup-step-n" aria-hidden="true">
          {step.state === "done" ? <StatusMark status="ok" /> : n}
        </span>
        <span className="setup-step-title">{step.title}</span>
        {tag && <span className="skill-badge skill-badge--muted setup-step-tag">{tag}</span>}
        <span className={`setup-step-summary is-${STEP_MARK[step.state]}`}>{step.summary}</span>
        <ChevronDown size={14} className="setup-step-chevron" aria-hidden="true" />
      </button>
      {open && (
        <div className="setup-step-body" id={bodyId}>
          {step.id === "provider" && <ProviderStep overview={overview} />}
          {step.id === "ollama" && <OllamaStep overview={overview} />}
          {step.id === "models" && <ModelsStep overview={overview} />}
          {step.id === "database" && <DatabaseStep overview={overview} />}
          {step.id === "about" && <AboutYouStep overview={overview} />}
          {step.id === "addons" && <AddOnsStep />}
        </div>
      )}
    </div>
  );
}

function StepFoot({ children }: { children: React.ReactNode }) {
  return <div className="setup-step-foot">{children}</div>;
}

function SkipButton({ step, label = "Skip" }: { step: SetupStepId | SetupStepId[]; label?: string }) {
  return (
    <button
      type="button"
      className="setup-text-btn"
      onClick={async () => {
        for (const s of Array.isArray(step) ? step : [step]) await setSetupState("skip", { step: s });
        void refreshSetup();
      }}
    >
      {label}
    </button>
  );
}

function CheckAgain() {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="setup-text-btn"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await refreshSetup();
        setBusy(false);
      }}
    >
      {busy ? "Checking…" : "Check again"}
    </button>
  );
}

const check = (o: SetupPayload, id: string) => o.checks.find((c) => c.id === id);

function ProviderStep({ overview }: { overview: SetupPayload }) {
  const copilot = check(overview, "copilot.signed-in");
  const claude = check(overview, "claude.signed-in");
  return (
    <>
      <p className="setup-step-lead">The quickest way to a strong model. Signing in to one is enough.</p>
      <div className="setup-inner-list">
        {copilot && <CheckRow check={copilot} />}
        {claude && <CheckRow check={claude} />}
      </div>
      <p className="setup-step-note">
        Rye uses the models you sign in to for every task, Claude first when you have both, unless you pick one yourself in Settings → Models. Signing
        in from inside Rye comes next; for now Rye uses the sign-ins already on this computer.
      </p>
      <StepFoot>
        <CheckAgain />
        <SkipButton step="provider" label="Skip: I'll run models on this computer" />
      </StepFoot>
    </>
  );
}

function OllamaStep({ overview }: { overview: SetupPayload }) {
  const reachable = overview.ollama.reachable;
  // While the step is open and Ollama doesn't answer, look again every 3 s, so it turns green by itself.
  useEffect(() => {
    if (reachable) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshSetup();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [reachable]);
  return (
    <>
      <div className="setup-inner-list">
        <OllamaStatusRow checks={overview.checks} />
      </div>
      <StepFoot>
        <CheckAgain />
        {!reachable && <SkipButton step={["ollama", "models"]} label="Skip: I'll only use Copilot or Claude" />}
      </StepFoot>
    </>
  );
}

function ModelsStep({ overview }: { overview: SetupPayload }) {
  const pulls = usePulls();
  const m = overview.models;
  const p = overview.providers;
  const hosted = (p.copilot.found && p.copilot.listed) || (p.claude.found && p.claude.on);
  const reachable = overview.ollama.reachable;
  const decisionOn = !m.decision.note; // the note is only there while routing is off
  const chatInUse = (model: string) => m.chat.configuredInstalled && sameModel(m.chat.configured, model);
  // What "Download" fetches: the small ones always, the preselected chat model only when nothing answers yet (no
  // hosted provider, and the chat model already chosen isn't downloaded).
  const needChat = !hosted && !m.chat.configuredInstalled;
  const wanted = [m.embedding, m.decision, ...(needChat ? m.chat.options.filter((o) => o.preselected) : [])].filter(
    (x) => !x.installed && !isPullActive(pulls.get(x.model)) && pulls.get(x.model)?.phase !== "done",
  );
  const total = wanted.reduce((sum, x) => sum + (x.size ?? 0), 0);
  const unknown = wanted.some((x) => !x.size);
  return (
    <>
      {!reachable && <p className="setup-step-lead">Start Ollama first: the models download into it.</p>}
      <div className="setup-inner-list">
        <ModelPullRow model={m.embedding} job={pulls.get(m.embedding.model)} disabled={!reachable} />
        <ModelPullRow model={m.decision} job={pulls.get(m.decision.model)} disabled={!reachable} use="decision" inUse={decisionOn} />
      </div>
      <p className="setup-step-note">
        {hosted
          ? `${p.claude.on && p.claude.found ? "Claude" : "Copilot"} answers your questions. A model on this computer is optional: it works offline and keeps chats on this computer.`
          : m.chat.configuredInstalled
            ? `${m.chat.configured} answers your questions and is already downloaded.${m.chat.options.length ? " These are optional, picked for this computer's memory." : ""}`
            : m.chat.note}
      </p>
      {m.chat.options.length > 0 && (
        <div className="setup-inner-list">
          {m.chat.options.map((o) => (
            <ModelPullRow key={o.model} model={o} job={pulls.get(o.model)} disabled={!reachable} use="chat" inUse={chatInUse(o.model)} />
          ))}
        </div>
      )}
      {m.chat.tooSmall && m.chat.anyway && <TooSmallAnyway overview={overview} />}
      <StepFoot>
        {wanted.length > 0 && (
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={!reachable}
            onClick={async () => {
              // Smallest first, so search by meaning works within seconds.
              for (const x of [...wanted].sort((a, b) => (a.size ?? 1e12) - (b.size ?? 1e12))) await startPull(x.model).catch(() => {});
            }}
          >
            Download {wanted.length === 1 ? "1 model" : `${wanted.length} models`}
            {total ? ` · ${unknown ? "over " : ""}${formatBytes(total)}` : ""}
          </button>
        )}
        <CheckAgain />
      </StepFoot>
    </>
  );
}

function TooSmallAnyway({ overview }: { overview: SetupPayload }) {
  const pulls = usePulls();
  const [shown, setShown] = useState(false);
  const anyway = overview.models.chat.anyway!;
  if (!shown && !anyway.installed && !pulls.get(anyway.model)) {
    return (
      <button type="button" className="setup-text-btn setup-anyway" onClick={() => setShown(true)}>
        Download {anyway.model} anyway
      </button>
    );
  }
  return (
    <div className="setup-inner-list">
      <ModelPullRow model={anyway} job={pulls.get(anyway.model)} disabled={!overview.ollama.reachable} use="chat" />
    </div>
  );
}

const sameModel = (a: string, b: string) => a.replace(/:latest$/, "") === b.replace(/:latest$/, "");

function DatabaseStep({ overview }: { overview: SetupPayload }) {
  const dbs = overview.checks.filter((c) => c.group === "connections");
  const example = `[databases.shop]\ntype = "postgres"\nurl = "postgres://readonly@db.internal:5432/shop"\npassword_env = "SHOP_DB_PASSWORD"\ndescription = "Orders, customers and products"`;
  return (
    <>
      <p className="setup-step-lead">Rye only reads: every query runs read-only.</p>
      {dbs.length > 0 && (
        <div className="setup-inner-list">
          {dbs.map((c) => (
            <CheckRow key={c.id} check={c} />
          ))}
        </div>
      )}
      <p className="setup-step-note">
        {dbs.length > 0 ? "Add another" : "Add one"} in <code>{overview.config_file}</code>, then Check again. Adding databases from this page comes in a later
        release.
      </p>
      <div className="setup-snippet">
        <pre>{example}</pre>
        <SnippetCopy text={example} />
      </div>
      <StepFoot>
        <span className="setup-foot-gap" />
        <a
          className="setup-text-btn"
          href={settingsPath("tools")}
          onClick={(e) => {
            e.preventDefault();
            openAppPath(settingsPath("tools"));
          }}
        >
          Tools and connections
        </a>
        <CheckAgain />
        {dbs.length === 0 && <SkipButton step="database" />}
      </StepFoot>
    </>
  );
}

function SnippetCopy({ text }: { text: string }) {
  const [copied, copy] = useCopied();
  return (
    <button type="button" className="setup-icon-btn setup-snippet-copy" onClick={() => copy(text)} aria-label={copied ? "Copied" : "Copy the example"} title={copied ? "Copied" : "Copy"}>
      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
    </button>
  );
}

function AboutYouStep({ overview }: { overview: SetupPayload }) {
  const profile = useUserProfile();
  const [name, setName] = useState<string | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [other, setOther] = useState(false);
  const [bg, setBg] = useState<Background | "" | null>(null);
  const [kits, setKits] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const roleNow = role ?? profile.role;
  const bgNow = bg ?? profile.background;
  // The kits follow the role picked here, before it is saved (an analyst gets the analyst's example tasks).
  const offers = useKitOffers(roleNow, overview.kits);
  const chosen = offers.filter((k) => kits.has(tickKey(k.id)) && !k.applied);
  // The exact sentence the server adds to the prompt (shared with profile/store.ts).
  const line = backgroundLine({ role: roleNow, background: bgNow });
  const zone = profile.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const isPreset = (SETUP_ROLES as readonly string[]).includes(roleNow);
  return (
    <>
      <div className="setup-inner-list">
        <div className="settings-task">
          <label className="settings-task-text" htmlFor="setup-name">
            <span className="settings-task-name">What should Rye call you?</span>
            <span className="settings-task-desc">Times are in {zone.replace(/_/g, " ")}; change them in Settings → Profile.</span>
          </label>
          <input
            id="setup-name"
            className="form-input setup-field"
            value={name ?? profile.name}
            maxLength={60}
            placeholder="Your name"
            autoComplete="name"
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="settings-task settings-task--stacked">
          <span className="settings-task-text">
            <span className="settings-task-name" id="setup-role-label">What do you do?</span>
          </span>
          <div className="setup-chips" role="group" aria-labelledby="setup-role-label">
            {SETUP_ROLES.map((r) => (
              <button
                key={r}
                type="button"
                className={`setup-chip${roleNow === r && !other ? " is-on" : ""}`}
                aria-pressed={roleNow === r && !other}
                onClick={() => {
                  setOther(false);
                  setRole(roleNow === r ? "" : r);
                }}
              >
                {r}
              </button>
            ))}
            <button type="button" className={`setup-chip${other || (roleNow && !isPreset) ? " is-on" : ""}`} aria-pressed={other || (!!roleNow && !isPreset)} onClick={() => setOther(true)}>
              Something else…
            </button>
            {(other || (roleNow && !isPreset)) && (
              <input
                className="form-input setup-field setup-role-other"
                aria-label="What you do"
                value={isPreset ? "" : roleNow}
                maxLength={ROLE_MAX}
                autoFocus={other}
                placeholder="Your role"
                onChange={(e) => setRole(e.target.value)}
              />
            )}
          </div>
        </div>
        <div className="settings-task">
          <span className="settings-task-text">
            <span className="settings-task-name" id="setup-bg-label">How technical are you?</span>
          </span>
          <div className="sop-diff-tabs" role="radiogroup" aria-labelledby="setup-bg-label">
            {BACKGROUNDS.map((b) => (
              <button key={b} type="button" role="radio" aria-checked={bgNow === b} className={`sop-diff-tab${bgNow === b ? " active" : ""}`} onClick={() => setBg(bgNow === b ? "" : b)}>
                {BACKGROUND_LABELS[b]}
              </button>
            ))}
          </div>
        </div>
      </div>
      <p className="setup-step-note setup-line-preview">{line ? <>Rye will keep one line about you: “{line}”</> : "Rye keeps nothing about you until you fill these in."}</p>
      {offers.length > 0 && (
        <>
          <p className="setup-step-lead">Starters, if you'd like a few to try. Nothing is added unless you tick it.</p>
          <div className="setup-inner-list">
            {offers.map((k) => (
              <label key={k.id} className={`settings-task setup-kit${k.applied ? " is-applied" : ""}`}>
                <input type="checkbox" checked={k.applied || kits.has(tickKey(k.id))} disabled={k.applied} onChange={(e) => setKits((s) => {
                  const next = new Set(s);
                  if (e.target.checked) next.add(tickKey(k.id));
                  else next.delete(tickKey(k.id));
                  return next;
                })} />
                <span className="settings-task-text">
                  <span className="settings-task-name">{k.title}</span>
                  <span className="settings-task-desc">{k.applied ? "Added" : k.adds}</span>
                </span>
              </label>
            ))}
          </div>
        </>
      )}
      {error && <p className="setup-row-error">{error}</p>}
      <StepFoot>
        <span className="setup-foot-reason">{chosen.length ? `Adds ${chosen.map((k) => k.title.toLowerCase()).join(", ")} when you save.` : ""}</span>
        <SkipButton step="about" />
        <button
          type="button"
          className="btn btn--primary btn--sm"
          disabled={saving}
          onClick={async () => {
            setSaving(true);
            setError(null);
            try {
              const patch: Record<string, string> = {};
              if (name !== null && name.trim() !== profile.name) patch.name = name;
              if (role !== null && role.trim() !== profile.role) patch.role = role;
              if (bg !== null && bg !== profile.background) patch.background = bg;
              if (Object.keys(patch).length) await saveProfile(patch);
              if (chosen.length) await applyKits(chosen.map((k) => k.id));
              await setSetupState("complete", { step: "about" });
              await refreshSetup();
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err));
            } finally {
              setSaving(false);
            }
          }}
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </StepFoot>
    </>
  );
}

function AddOnsStep() {
  const go = (path: string) => (e: React.MouseEvent) => {
    e.preventDefault();
    openAppPath(path);
  };
  return (
    <>
      <p className="setup-step-lead">Skills, projects and tool servers. Picking them here comes in a later release; for now each has its page in Settings.</p>
      <div className="setup-inner-list">
        {[
          { name: "Skills", desc: "Instructions and scripts the agent loads when a request needs them (your Claude Code skills, document tools).", path: settingsPath("skills") },
          { name: "Projects", desc: "Code folders Rye can search and read, read-only.", path: settingsPath("tools") },
          { name: "Tool servers", desc: "MCP servers: GitHub, files, web pages and more.", path: settingsPath("mcp") },
        ].map((a) => (
          <div key={a.name} className="settings-task">
            <span className="settings-task-text">
              <span className="settings-task-name">{a.name}</span>
              <span className="settings-task-desc">{a.desc}</span>
            </span>
            <a className="btn btn--ghost btn--sm setup-fix-btn" href={a.path} onClick={go(a.path)}>
              Open
            </a>
          </div>
        ))}
      </div>
      <StepFoot>
        <span className="setup-foot-gap" />
        <SkipButton step="addons" />
        <button
          type="button"
          className="btn btn--primary btn--sm"
          onClick={async () => {
            await setSetupState("complete", { step: "addons" });
            void refreshSetup();
          }}
        >
          Done
        </button>
      </StepFoot>
    </>
  );
}
