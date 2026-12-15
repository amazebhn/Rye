import React, { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { Cpu, KeyRound, Plus } from "lucide-react";
import { FIRST_MESSAGE, finishBlockedReason, firstOpenStep, isPullActive, setupSteps, signedInWords, stepsDoneLine, type SetupStepId } from "@rye/shared";
import HeroMark from "../chat/HeroMark";
import Modal from "../shared/Modal";
import { FIRST_MESSAGE_KEY, refreshSetup, setSetupState, usePulls, useSetup, type SetupPayload } from "../../utils/setupApi";
import { firstName, useUserProfile } from "../../utils/profile";
import { openAppPath, settingsPath } from "../../utils/routes";
import { SetupChecklist } from "./SetupChecklist";
import { PullProgress, StatusMark } from "./SetupParts";
import "../../styles/setup.css";

// The painted field behind the welcome and ready screens, in a chunk of its own so nothing else pays for it.
const RyeField = lazy(() => import("./RyeField"));

// The first run (docs/design/onboarding.md §5): welcome → checklist → ready, a page of its own at /welcome with no
// sidebar. "Run setup again" (Settings → Advanced) opens it as /welcome?again=1: the same checklist, worked out from
// what is set up now, which never changes what is already there (§5.12).

type Screen = "welcome" | "checklist" | "ready";

/** Leaves setup for an address of the app (main.tsx shows the app again on the popstate). */
function leaveTo(path: string) {
  openAppPath(path);
}

/** Whether the address asks for "again" mode. */
const againMode = () => new URLSearchParams(window.location.search).has("again");

export default function FirstRun() {
  const { overview, error } = useSetup();
  const again = useMemo(againMode, []);
  const [screen, setScreen] = useState<Screen | null>(null);
  const [restoreOpen, setRestoreOpen] = useState(false);

  // The first screen once the state is known: a reload in the middle of setup carries on with the checklist.
  useEffect(() => {
    if (screen || !overview) return;
    setScreen(!again && overview.state.startedAt && !overview.state.finishedAt ? "checklist" : "welcome");
  }, [overview, screen, again]);

  useEffect(() => {
    document.title = "Set up Rye";
  }, []);

  const begin = async () => {
    // Remembered on the server only on a real first run; "again" mode changes nothing by being opened.
    if (!again && overview?.first_run) await setSetupState("start", { as: overview.first_run === "restored" ? "restored" : "new" }).catch(() => {});
    setScreen("checklist");
  };

  const putOff = async () => {
    if (again) return leaveTo(settingsPath("advanced"));
    await setSetupState("dismiss").catch(() => {});
    leaveTo("/");
  };

  return (
    <div className="setup-page">
      <Suspense fallback={null}>
        <RyeField active={screen !== "checklist"} />
      </Suspense>
      <header className="setup-bar">
        <span className="sidebar-wordmark setup-wordmark">
          <img src="/rye.svg" alt="" className="sidebar-logo" width={20} height={20} />
          Rye
        </span>
        {screen === "welcome" && !again && (
          <button type="button" className="setup-text-btn" onClick={() => setRestoreOpen(true)}>
            I've used Rye before
          </button>
        )}
        {screen === "checklist" && (
          <button type="button" className="setup-text-btn" onClick={() => void putOff()}>
            {again ? "Close" : "Finish later"}
          </button>
        )}
        {screen === "welcome" && again && (
          <button type="button" className="setup-text-btn" onClick={() => leaveTo(settingsPath("advanced"))}>
            Close
          </button>
        )}
      </header>
      <main className="setup-main">
        {!overview || !screen ? (
          <div className="setup-column setup-column--narrow" aria-busy="true">
            <Hero title={again ? "Set up Rye again" : "Welcome to Rye"} />
            {error && <p className="setup-lede">Rye's server isn't answering ({error}). Start it, then reload.</p>}
          </div>
        ) : screen === "welcome" ? (
          <Welcome overview={overview} again={again} onBegin={() => void begin()} onSkip={() => void putOff()} />
        ) : screen === "checklist" ? (
          <Checklist overview={overview} onFinish={() => setScreen("ready")} />
        ) : (
          <Ready overview={overview} again={again} />
        )}
      </main>
      {restoreOpen && <RestoreDialog onClose={() => setRestoreOpen(false)} onSkip={() => void putOff()} />}
    </div>
  );
}

function Hero({ title }: { title: string }) {
  return (
    <div className="chat-hero setup-hero">
      <HeroMark className="ai-empty-icon chat-hero-mark" iconSize={24} />
      <h1 className="chat-hero-title">{title}</h1>
    </div>
  );
}

function Welcome({ overview, again, onBegin, onSkip }: { overview: SetupPayload; again: boolean; onBegin: () => void; onSkip: () => void }) {
  const steps = setupSteps(overview);
  const allRequired = overview.can_chat && steps.filter((s) => s.id !== "about" && s.id !== "addons" && s.id !== "database").every((s) => s.state === "done");
  const restored = overview.first_run === "restored";
  return (
    <div className="setup-column setup-column--narrow">
      <Hero title={again ? "Set up Rye again" : restored ? "Welcome back" : "Welcome to Rye"} />
      <p className="setup-lede">
        {again
          ? "Rye checks what's already set up and only offers what's missing or new."
          : restored
            ? "Your settings came with you. Rye checks what this computer still needs."
            : "Rye looks into things for you: it queries your databases, reads code and logs, and writes up what it found. Setup takes a few minutes."}
      </p>
      <ul className="setup-cards" aria-label="What setup does">
        <li className="setup-card">
          <KeyRound size={16} aria-hidden="true" />
          <span className="setup-card-title">Connects a model</span>
          <span className="setup-card-text">Sign in to Copilot or Claude, or run models on this computer.</span>
        </li>
        <li className="setup-card">
          <Cpu size={16} aria-hidden="true" />
          <span className="setup-card-title">Gets this computer ready</span>
          <span className="setup-card-text">Checks Ollama and downloads what's missing, size shown first.</span>
        </li>
        <li className="setup-card">
          <Plus size={16} aria-hidden="true" />
          <span className="setup-card-title">Adds what you pick</span>
          <span className="setup-card-text">A database, a few starters, tools. Every one is optional.</span>
        </li>
      </ul>
      <div className="setup-cta">
        <button type="button" className="btn btn--primary setup-main-btn" onClick={onBegin} autoFocus>
          {again || allRequired ? "Continue" : "Set up Rye"}
        </button>
        {!again && (
          <p className="setup-cta-note">
            Or{" "}
            <button type="button" className="setup-text-btn setup-text-btn--inline" onClick={onSkip}>
              skip for now
            </button>
            . Setup stays in Settings → Setup.
          </p>
        )}
      </div>
    </div>
  );
}

function Checklist({ overview, onFinish }: { overview: SetupPayload; onFinish: () => void }) {
  const steps = useMemo(() => setupSteps(overview), [overview]);
  const [open, setOpen] = useState<SetupStepId | null>(() => firstOpenStep(steps));
  const [announce, setAnnounce] = useState("");
  const blocked = finishBlockedReason(overview);
  // When the open step turns done, the next one not done opens by itself (once per step).
  const doneBefore = useRef(new Set(steps.filter((s) => s.state === "done").map((s) => s.id)));
  useEffect(() => {
    const newlyDone = steps.filter((s) => s.state === "done" && !doneBefore.current.has(s.id));
    for (const s of newlyDone) doneBefore.current.add(s.id);
    if (newlyDone.length) {
      setAnnounce(`${newlyDone.map((s) => s.title).join(", ")} ${newlyDone.length > 1 ? "are" : "is"} ready.`);
      if (open && newlyDone.some((s) => s.id === open)) setOpen(firstOpenStep(steps));
    }
  }, [steps, open]);
  return (
    <div className="setup-column">
      <div className="setup-head">
        <h1 className="setup-title">Setting up Rye</h1>
        <p className="setup-head-line">
          {stepsDoneLine(steps)}. Downloads keep going if you leave this page.
        </p>
        <div className="setup-segments" aria-hidden="true">
          {steps.map((s) => (
            <span key={s.id} className={`setup-segment is-${s.state}${open === s.id ? " is-current" : ""}`} />
          ))}
        </div>
      </div>
      <SetupChecklist overview={overview} open={open} onOpen={setOpen} />
      <p className="setup-live" aria-live="polite">
        {announce}
      </p>
      <div className="setup-foot">
        <span className="setup-foot-reason">{blocked ?? ""}</span>
        <button type="button" className="btn btn--primary setup-main-btn" disabled={!!blocked} onClick={onFinish}>
          Finish setup
        </button>
      </div>
    </div>
  );
}

function Ready({ overview, again }: { overview: SetupPayload; again: boolean }) {
  const { name } = useUserProfile();
  const pulls = usePulls();
  const first = firstName(name);
  const steps = setupSteps(overview);
  // Reaching this page is finishing setup (never in "again" mode, which leaves the first-run state as it is).
  useEffect(() => {
    if (!again && !overview.state.finishedAt) void setSetupState("finish").catch(() => {});
  }, [again, overview.state.finishedAt]);
  const p = overview.providers;
  const answerer =
    p.claude.found && p.claude.on
      ? `Claude, ${signedInWords({ found: true, account: p.claude.account }, { detail: false })}`
      : p.copilot.found && p.copilot.listed
        ? `GitHub Copilot, ${signedInWords({ found: true, account: p.copilot.account }, { detail: false })}`
        : `${overview.models.chat.configured}, on this computer`;
  const dbs = overview.databases.filter((d) => d.ok).map((d) => d.name);
  const running = [...pulls.values()].filter((j) => isPullActive(j));
  const start = (message: string | null) => {
    try {
      if (message) window.sessionStorage.setItem(FIRST_MESSAGE_KEY, message);
      else window.sessionStorage.removeItem(FIRST_MESSAGE_KEY);
    } catch {
      // Without storage the chat just opens empty.
    }
    void refreshSetup();
    leaveTo("/new");
  };
  return (
    <div className="setup-column setup-column--narrow">
      <Hero title={first ? `Rye is ready, ${first}` : "Rye is ready"} />
      <p className="setup-lede">
        {dbs.length ? `It can already query ${dbs.join(", ")}.` : "Ask it anything; connect a database any time in Settings → Setup."}
      </p>
      <div className="settings-task-list setup-summary">
        <div className="settings-task">
          <StatusMark status="ok" />
          <span className="settings-task-text">
            <span className="settings-task-name">Answering</span>
            <span className="settings-task-desc">{answerer}</span>
          </span>
        </div>
        {steps
          .filter((s) => s.id !== "provider")
          .map((s) => (
            <div key={s.id} className="settings-task">
              <StatusMark status={s.state === "done" ? "ok" : "off"} />
              <span className="settings-task-text">
                <span className="settings-task-name">{s.title}</span>
                <span className="settings-task-desc">
                  {s.state === "skipped" ? "Skipped. Add it any time in Settings → Setup." : s.state === "done" ? s.summary : "Later, in Settings → Setup."}
                </span>
              </span>
            </div>
          ))}
        {running.map((job) => (
          <div key={job.model} className="settings-task">
            <StatusMark status="busy" />
            <span className="settings-task-text">
              <span className="settings-task-name">
                <code>{job.model}</code>
              </span>
              <PullProgress job={job} />
            </span>
          </div>
        ))}
      </div>
      <div className="setup-cta">
        <button type="button" className="btn btn--primary setup-main-btn" onClick={() => start(FIRST_MESSAGE)} autoFocus>
          Start chatting
        </button>
        <p className="setup-cta-note">
          Rye opens a chat and asks “{FIRST_MESSAGE}” for you ·{" "}
          <button type="button" className="setup-text-btn setup-text-btn--inline" onClick={() => start(null)}>
            Write your own instead
          </button>
        </p>
      </div>
    </div>
  );
}

function RestoreDialog({ onClose, onSkip }: { onClose: () => void; onSkip: () => void }) {
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  return (
    <Modal
      title="Used Rye before?"
      description="Rye's settings live in ~/.config/rye. Restore that folder (from a backup or your dotfiles) and Rye picks them up."
      className="modal--compact"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn--ghost btn--sm" onClick={onSkip}>
            Skip setup
          </button>
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={checking}
            onClick={async () => {
              setChecking(true);
              await refreshSetup();
              setChecking(false);
              setNote("Checked. Setup now offers only what this computer still needs.");
            }}
          >
            {checking ? "Checking…" : "I've restored it, check again"}
          </button>
        </>
      }
    >
      <p className="setup-step-note">Chats, memory and notes live in ~/.local/share/rye; copy that folder too to bring them.</p>
      {note && <p className="setup-step-note">{note}</p>}
    </Modal>
  );
}
