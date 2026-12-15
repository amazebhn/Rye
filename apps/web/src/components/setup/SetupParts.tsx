import React, { useState } from "react";
import { AlertTriangle, Check, ChevronRight, Copy, Cpu, Download, ExternalLink, Loader2, Minus, Play, X } from "lucide-react";
import { formatBytes, isPullActive, pullLine, pullPercent, type PullJob, type RecommendedModel, type SetupCheck, type SetupFix, type SetupStatus } from "@rye/shared";
import { cancelPull, chooseDownloadedModel, runSetupAction, startPull, useCopied } from "../../utils/setupApi";
import { openAppPath } from "../../utils/routes";

// The pieces setup's checklist (first run) and Settings → Setup share: a check's row with its fix, a command to
// copy, a model's download row, and Ollama's row with Start Ollama (docs/design/onboarding.md §5.6).

const STATUS_WORD: Record<SetupStatus, string> = { ok: "Works", warn: "Needs attention", fail: "Not working", off: "Not set up" };

/** A small mark for a check or a step: a tick, a warning, a cross, or a dash. */
export function StatusMark({ status, size = 14 }: { status: SetupStatus | "busy"; size?: number }) {
  if (status === "busy") return <Loader2 size={size} className="setup-mark setup-mark--busy" aria-label="Checking" />;
  const Icon = status === "ok" ? Check : status === "warn" ? AlertTriangle : status === "fail" ? X : Minus;
  return (
    <span className={`setup-mark setup-mark--${status}`} role="img" aria-label={STATUS_WORD[status]}>
      <Icon size={size - 2} strokeWidth={2.5} aria-hidden="true" />
    </span>
  );
}

/** A command to copy: the code and a copy button that turns into a tick. */
export function CommandCopy({ command, label }: { command: string; label?: string }) {
  const [copied, copy] = useCopied();
  return (
    <span className="setup-command">
      {label && <span className="setup-command-label">{label}</span>}
      <span className="setup-command-line">
        <code>{command}</code>
        <button type="button" className="setup-icon-btn" onClick={() => copy(command)} aria-label={copied ? "Copied" : `Copy ${command}`} title={copied ? "Copied" : "Copy"}>
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        </button>
      </span>
    </span>
  );
}

/** A link that opens a Rye page in place, or another site in a new tab. */
function FixLink({ fix }: { fix: Extract<SetupFix, { kind: "link" }> }) {
  if (fix.external) {
    return (
      <a className="btn btn--ghost btn--sm setup-fix-btn" href={fix.href} target="_blank" rel="noreferrer">
        {fix.label}
        <ExternalLink size={12} aria-hidden="true" />
      </a>
    );
  }
  return (
    <a
      className="btn btn--ghost btn--sm setup-fix-btn"
      href={fix.href}
      onClick={(e) => {
        e.preventDefault();
        openAppPath(fix.href);
      }}
    >
      {fix.label}
    </a>
  );
}

/** The button for an action fix (Use it, Start Ollama): keeps its width while it works. */
function ActionButton({ fix, onError }: { fix: Extract<SetupFix, { kind: "action" }>; onError?: (error: string, details?: string) => void }) {
  const [busy, setBusy] = useState(false);
  const start = fix.action === "start-ollama";
  return (
    <button
      type="button"
      className={`btn btn--ghost btn--sm setup-fix-btn${start ? " setup-fix-btn--strong" : ""}`}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        const res = await runSetupAction(fix.action);
        setBusy(false);
        if (res.error) onError?.(res.error, res.details);
      }}
    >
      {busy ? <Loader2 size={12} className="setup-spin" aria-hidden="true" /> : start ? <Play size={12} aria-hidden="true" /> : null}
      <span>{busy ? (start ? "Starting…" : "Working…") : fix.label}</span>
    </button>
  );
}

export function FixButton({ fix, onError }: { fix: SetupFix; onError?: (error: string, details?: string) => void }) {
  if (fix.kind === "action") return <ActionButton fix={fix} onError={onError} />;
  if (fix.kind === "link") return <FixLink fix={fix} />;
  if (fix.kind === "pull") return <PullButton model={fix.model} size={fix.size} />;
  return null;
}

function PullButton({ model, size }: { model: string; size: number | null }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        className="btn btn--ghost btn--sm setup-fix-btn"
        onClick={() => startPull(model).catch((err) => setError(err instanceof Error ? err.message : String(err)))}
      >
        <Download size={12} aria-hidden="true" />
        {size ? `Download · ${formatBytes(size)}` : "Download"}
      </button>
      {error && <span className="setup-row-error">{error}</span>}
    </>
  );
}

/** One check: its mark, title, sentence, what it means, the fix, and the raw text folded. */
export function CheckRow({ check, pull }: { check: SetupCheck; pull?: PullJob }) {
  const [error, setError] = useState<{ error: string; details?: string } | null>(null);
  const downloading = pull && isPullActive(pull);
  const commandFix = check.fix?.kind === "command" ? check.fix : null;
  const alsoCommand = check.also?.kind === "command" ? check.also : null;
  return (
    <div className="settings-task setup-check" data-check={check.id}>
      <StatusMark status={check.status} />
      <div className="settings-task-text">
        <span className="settings-task-name">{check.title}</span>
        <span className="settings-task-desc">{error?.error ?? check.reason}</span>
        {check.impact && check.status !== "ok" && <span className="settings-task-desc setup-impact">{check.impact}</span>}
        {commandFix && <CommandCopy command={commandFix.command} label={commandFix.label} />}
        {alsoCommand && <CommandCopy command={alsoCommand.command} label={alsoCommand.label} />}
        {downloading && <PullProgress job={pull} />}
        {(error?.details ?? check.details) && <Details text={(error?.details ?? check.details)!} />}
      </div>
      {check.fix && check.fix.kind !== "command" && !downloading && (
        <div className="setup-check-fix">
          <FixButton fix={check.fix} onError={(e, d) => setError({ error: e, details: d })} />
        </div>
      )}
    </div>
  );
}

/** Raw text, folded ("Details"). */
export function Details({ text }: { text: string }) {
  return (
    <details className="setup-details">
      <summary>
        <ChevronRight size={12} aria-hidden="true" />
        Details
      </summary>
      <pre>{text}</pre>
    </details>
  );
}

/** A download's bar and its line ("2.7 GB of 6.6 GB · 41%"). Its height is fixed, so nothing moves as it fills. */
export function PullProgress({ job }: { job: PullJob }) {
  const percent = pullPercent(job);
  return (
    <span className="setup-progress" aria-live="polite">
      <span
        className={`setup-progress-bar${percent === null && isPullActive(job) ? " is-waiting" : ""}`}
        role="progressbar"
        aria-label={`Downloading ${job.model}`}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent !== null ? { "aria-valuenow": percent } : {})}
      >
        <span style={{ width: `${percent ?? 0}%` }} />
      </span>
      <span className="setup-progress-line">{pullLine(job)}</span>
    </span>
  );
}

/**
 * A recommended model: its role, name and size, then installed, downloading (bar and Cancel), failed (the reason
 * and Retry), or Download. `use` offers "Use it" once it is on this computer and not in use yet.
 */
export function ModelPullRow({
  model,
  job,
  use,
  inUse,
  disabled,
}: {
  model: RecommendedModel;
  job?: PullJob;
  use?: "chat" | "decision";
  inUse?: boolean;
  /** Ollama isn't answering. */
  disabled?: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const active = isPullActive(job);
  const failed = job?.phase === "failed";
  const installed = model.installed || job?.phase === "done";
  const size = job?.total ?? model.size;
  return (
    <div className="settings-task setup-model" data-model={model.model}>
      <StatusMark status={installed ? "ok" : active ? "busy" : failed ? "warn" : "off"} />
      <div className="settings-task-text">
        <span className="settings-task-name">{model.role}</span>
        <span className="settings-task-desc">
          <code>{model.model}</code>
          {size ? ` · ${formatBytes(size)}` : ""}
          {model.note ? ` · ${model.note}` : ""}
        </span>
        {/* The line under it is always there (empty when there's nothing to say), so a download starting moves nothing. */}
        <span className="setup-model-line">
          {active || job?.phase === "cancelled" ? (
            <PullProgress job={job!} />
          ) : failed ? (
            <span className="setup-row-error">{job!.error}</span>
          ) : error ? (
            <span className="setup-row-error">{error}</span>
          ) : installed ? (
            <span className="setup-model-ok">{inUse || !use ? "On this computer" : "Downloaded, not in use yet"}</span>
          ) : null}
        </span>
      </div>
      <div className="setup-check-fix">
        {active ? (
          <button type="button" className="btn btn--ghost btn--sm setup-fix-btn" onClick={() => void cancelPull(model.model)}>
            Cancel
          </button>
        ) : installed ? (
          use && !inUse ? (
            <button
              type="button"
              className="btn btn--ghost btn--sm setup-fix-btn"
              onClick={() => chooseDownloadedModel(model.model, use).catch((err) => setError(err instanceof Error ? err.message : String(err)))}
            >
              Use it
            </button>
          ) : null
        ) : (
          <button
            type="button"
            className="btn btn--ghost btn--sm setup-fix-btn"
            disabled={disabled}
            title={disabled ? "Start Ollama first" : undefined}
            onClick={() => startPull(model.model).catch((err) => setError(err instanceof Error ? err.message : String(err)))}
          >
            <Download size={12} aria-hidden="true" />
            {failed || job?.phase === "cancelled" ? "Retry" : "Download"}
          </button>
        )}
      </div>
    </div>
  );
}

/** Ollama's state in one row: running (its version), or not, with the fix in the row (§5.6). */
export function OllamaStatusRow({ checks }: { checks: SetupCheck[] }) {
  const [error, setError] = useState<{ error: string; details?: string } | null>(null);
  const installed = checks.find((c) => c.id === "ollama.installed");
  const running = checks.find((c) => c.id === "ollama.running");
  const version = checks.find((c) => c.id === "ollama.version");
  const problem = [installed, running, version].find((c) => c && c.status !== "ok" && c.status !== "off");
  if (!problem) {
    return (
      <div className="settings-task setup-check">
        <StatusMark status="ok" />
        <div className="settings-task-text">
          <span className="settings-task-name">Ollama is running</span>
          <span className="settings-task-desc">{version?.reason ?? running?.reason}</span>
        </div>
      </div>
    );
  }
  const fix = problem.fix;
  const also = problem.also?.kind === "command" ? problem.also : null;
  return (
    <div className="settings-task setup-check setup-ollama-row" data-check={problem.id}>
      <Cpu size={16} className="setup-row-icon" aria-hidden="true" />
      <div className="settings-task-text">
        <span className="settings-task-name">
          {problem.id === "ollama.installed" ? "Ollama isn't installed" : problem.id === "ollama.running" ? "Ollama isn't running" : "Ollama needs an update"}
        </span>
        <span className="settings-task-desc">{error?.error ?? problem.reason}</span>
        {fix?.kind === "command" && <CommandCopy command={fix.command} label={fix.label} />}
        {also && <CommandCopy command={also.command} label={also.label} />}
        {(error?.details ?? problem.details) && <Details text={(error?.details ?? problem.details)!} />}
      </div>
      {fix && fix.kind !== "command" && (
        <div className="setup-check-fix">
          <FixButton fix={fix} onError={(e, d) => setError({ error: e, details: d })} />
        </div>
      )}
    </div>
  );
}
