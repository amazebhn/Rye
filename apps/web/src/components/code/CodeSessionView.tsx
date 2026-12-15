import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, SquareCode, Square } from "lucide-react";
import type { CodeReposResponse } from "@rye/shared";
import type { ChatRecord, ToolCall } from "../../utils/types";
import { readyRefs, type ContextRef, type PendingAttachment, type QuoteContextRef } from "../../utils/attachments";
import { addContextToChat } from "../../utils/contextRefs";
import type { ToolPhase } from "../../utils/toolLabel";
import { useIsMobile } from "../../utils/viewport";
import SidebarButton from "../shell/SidebarButton";
import Modal, { ModalCancelButton } from "../shared/Modal";
import MessageList from "../chat/MessageList";
import MessageInput from "../chat/MessageInput";
import { StepContext, type CodeStepContext } from "../chat/stepContext";
import { codeApi, useCodeEngines } from "../../utils/codeApi";
import { useCodeSession } from "./useCodeSession";
import { useTurnChanges, type TurnChange } from "./useTurnChanges";
import { turnNumbers } from "./codeEvents";
import BranchChip from "./BranchChip";
import BranchActions from "./BranchActions";
import ChangesView, { type ChangesScope } from "./ChangesView";
import ChangesSummaryCard from "./ChangesSummaryCard";
import { codeStepDetails } from "./CodeStepDetails";
import PlanPill from "./PlanPill";
import { ChecksPanel, CommandLog, useCommandLog } from "./RunLog";
import { ACTIVITY_LABEL, engineTitle } from "./codeFormat";

/** The composer's draft, owned by App.tsx (per chat, like any chat's). */
export interface ComposerBinding {
  input: string;
  onInput: (text: string) => void;
  attachments: PendingAttachment[];
  onAddFiles: (files: File[]) => void;
  onRemoveAttachment: (key: string) => void;
  /** Empties the picked files once they are sent. */
  clearAttachments: () => void;
  /** The chat's draft references (`refDrafts`): quotes of the diff or of replies, shown as chips. */
  references?: ContextRef[];
  onRemoveReference?: (key: string) => void;
  /** Empties the draft references once they are sent. */
  clearReferences?: () => void;
}

export interface CodeSessionViewProps {
  chat: ChatRecord;
  composer: ComposerBinding;
  onNewChat: (opts: { display: string; context: string }) => void;
}

type CodeTab = "chat" | "changes" | "checks";
/** Below this width the view's tabs leave the header for a row of their own. */
const NARROW_VIEW = 720;
const TABS: readonly CodeTab[] = ["chat", "changes", "checks"];
const tabKey = (chatId: string) => `rye.code-tab.${chatId}`;
/** A finished reply keeps its steps open when there are at most this many (more would bury the reply). */
const STEPS_KEPT_OPEN = 8;

/** The tab a chat was left on in this browser tab (sessionStorage); Chat by default (also for the old Log tab). */
function readTab(chatId: string): CodeTab {
  try {
    const v = window.sessionStorage.getItem(tabKey(chatId));
    return TABS.includes(v as CodeTab) ? (v as CodeTab) : "chat";
  } catch {
    return "chat";
  }
}
function writeTab(chatId: string, tab: CodeTab) {
  try {
    window.sessionStorage.setItem(tabKey(chatId), tab);
  } catch {
    // Remembered for this page only.
  }
}

let reposCache: Promise<CodeReposResponse> | null = null;
/** Whether the repo has checks configured (`checks` in its `[[repos]]` entry); read once per page. */
function useRepoHasChecks(repo: string | undefined): boolean {
  const [has, setHas] = useState(false);
  useEffect(() => {
    if (!repo) return;
    let live = true;
    if (!reposCache) {
      reposCache = codeApi.repos();
      reposCache.catch(() => { reposCache = null; });
    }
    reposCache.then((r) => { if (live) setHas((r.repos.find((x) => x.name === repo)?.checks.length ?? 0) > 0); }, () => {});
    return () => { live = false; };
  }, [repo]);
  return has;
}

/**
 * A chat of kind `code`. One header row (code icon, title, status pill, the Chat · Changes tabs, then
 * the branch chip, Stop and Create branch ▾) over the chosen tab, full width:
 * - **Chat**: the conversation (the same MessageList and composer as any chat, fed from the session's
 *   event log). Replies are signed with the engine's name; their steps read as what the engine did
 *   (`StepContext`); live approvals sit in it; under each turn that changed files is its summary card
 *   (Review, and Undo turn on the latest); the engine's plan has a fixed row above the composer.
 * - **Changes**: the changed files beside the chosen file's diff (ChangesView), with the chat's own
 *   draft docked under the diff as a note composer, so quotes are collected and sent without leaving.
 * - **Checks**: only when the repo has checks or a result exists.
 *
 * The commands the agent ran are a list opened from the branch chip's menu (Commands N).
 *
 * The tab is remembered per chat for this browser tab and never switches by itself: an approval waiting
 * while another tab is shown puts a banner under the header and a dot on Chat. On a phone the same tabs
 * sit in a row of their own, review and notes only (no merge, discard or undo).
 */
export default function CodeSessionView({ chat, composer, onNewChat }: CodeSessionViewProps) {
  const session = useCodeSession(chat);
  const { detail, status, messages, prompt, running, version, plan } = session;
  const isMobile = useIsMobile();
  const engines = useCodeEngines();
  const [tab, setTabState] = useState<CodeTab>(() => readTab(chat.id));
  const [file, setFile] = useState<string | null>(null);
  // What Changes compares; null until picked (This turn when it changed something, else All).
  const [scope, setScope] = useState<ChangesScope | null>(null);
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [confirmUndo, setConfirmUndo] = useState<TurnChange | null>(null);
  const [undoing, setUndoing] = useState(false);
  const tabsRef = useRef<HTMLDivElement>(null);
  // The view's own width (the sidebar may take part of the window): too narrow for one header row, the
  // tabs get a row of their own under it, as on a phone.
  const [narrow, setNarrow] = useState(false);
  const observer = useRef<ResizeObserver | null>(null);
  const viewRef = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    setNarrow(el.getBoundingClientRect().width < NARROW_VIEW);
    const ro = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < NARROW_VIEW));
    ro.observe(el);
    observer.current = ro;
  }, []);
  useEffect(() => () => observer.current?.disconnect(), []);
  const tabsBelow = isMobile || narrow;

  // Another code chat: its own remembered tab, its own file.
  const shownChat = useRef(chat.id);
  useEffect(() => {
    if (shownChat.current === chat.id) return;
    shownChat.current = chat.id;
    setTabState(readTab(chat.id));
    setFile(null);
    setScope(null);
    setCommandsOpen(false);
    setConfirmUndo(null);
  }, [chat.id]);

  const setTab = (next: CodeTab) => {
    setTabState(next);
    writeTab(chat.id, next);
  };

  const archived = detail?.state === "archived";
  const titles = new Map((engines?.engines ?? []).map((e) => [e.id, e.title]));
  const engineName = detail ? engineTitle(detail.engine, titles) : "";
  // Who signs the replies: the engine, short enough to hang in the margin ("GitHub Copilot" → "Copilot").
  const signature = engineName.replace(/^GitHub\s+/, "") || undefined;
  const stat = status?.branch?.stat ?? detail?.stat;
  const repoChecks = useRepoHasChecks(detail?.repo);
  const showChecks = repoChecks || (status?.checks?.results.length ?? 0) > 0;
  const shownTab: CodeTab = tab === "checks" && !showChecks ? "chat" : tab;
  const log = useCommandLog(detail?.id, session.commandsVersion, running, commandsOpen);
  const turnChanges = useTurnChanges(detail?.id, version, archived);
  // The agent waits on a live approval, answered in the conversation.
  const waiting = !!prompt;

  const send = () => {
    const text = composer.input.trim();
    const files = composer.attachments;
    if (files.some((a) => a.status === "uploading")) return;
    const refs = readyRefs(files);
    // A code session takes quotes only (no SOPs or tool groups); the composer offers nothing else.
    const quotes = (composer.references ?? []).filter((r) => r.type === "quote");
    if (!text && refs.length === 0 && quotes.length === 0) return;
    composer.onInput("");
    composer.clearAttachments();
    composer.clearReferences?.();
    // Sent from Changes while it shows "this turn": the message starts a new turn, which has changed
    // nothing yet. The reader keeps the files they were looking at (the comparison is held where it was).
    if (shownTab === "changes" && (scope === null || scope.kind === "turn") && turnChanges.loaded) {
      setScope(turnChanges.current === "base" ? { kind: "all" } : { kind: "since", since: turnChanges.current });
    }
    void session.send(text, refs, quotes).catch(() => {
      // Put the text back so nothing typed is lost; the error shows above the composer.
      composer.onInput(text);
    });
  };

  // A quote picked in the diff (a selection, or a line's "+") goes in this chat's draft, which the note
  // composer under the diff shows; the view stays on Changes, and App focuses that composer.
  const addQuote = useCallback((ref: QuoteContextRef) => addContextToChat(ref, { chatId: chat.id }), [chat.id]);
  const draftQuotes = useMemo(() => (composer.references ?? []).filter((r): r is QuoteContextRef => r.type === "quote"), [composer.references]);

  const answer = (value: string) => {
    setAnswerError(null);
    void session.answer(value).catch((e: unknown) => {
      setAnswerError(e instanceof Error ? e.message : String(e));
      // A fresh widget, so the choice can be made again.
      setAttempt((n) => n + 1);
    });
  };
  const shownPrompt = prompt ? { ...prompt, id: attempt ? `${prompt.id}#${attempt}` : prompt.id } : undefined;
  const streaming = running && !prompt && status?.activity !== "needs_approval";

  // How the timeline shows the engine's steps: paths relative to the workspace, readable bodies.
  const workspacePath = detail?.workspacePath;
  const steps = useMemo<CodeStepContext>(() => {
    const tools = { root: workspacePath };
    return { tools, renderDetails: (tc: ToolCall, phase: ToolPhase) => codeStepDetails(tc, phase, tools), keepOpenUpTo: STEPS_KEPT_OPEN };
  }, [workspacePath]);

  const openChanges = (next: ChangesScope, path?: string) => {
    setScope(next);
    if (path) setFile(path);
    setTab("changes");
  };

  const undo = (change: TurnChange) => {
    if (!detail) return;
    setUndoing(true);
    setAnswerError(null);
    codeApi.undoTurn(detail.id, change.turn).then(
      () => {
        turnChanges.reload();
        session.refresh();
      },
      (e: unknown) => setAnswerError(e instanceof Error ? e.message : String(e)),
    ).finally(() => setUndoing(false));
  };

  // Under each reply: a note when the next message cut it short, and what its turn changed.
  const turnAt = useMemo(() => turnNumbers(messages), [messages]);
  const afterReply = (index: number) => {
    const turn = turnAt.get(index);
    if (!turn || !detail) return null;
    const change = turnChanges.turns.get(turn);
    const latest = turn === turnChanges.latestTurn;
    const hasCard = !archived && !!change && change.files.length > 0;
    const interrupted = messages[index]?.interrupted === true;
    if (!hasCard && !interrupted) return null;
    // The latest turn's own changes are the workspace's "this turn"; an earlier (or undone) turn's are read up to its snapshot.
    const turnScope: ChangesScope | null = change ? (latest && !change.undone ? { kind: "turn" } : { kind: "only", turn, since: change.since }) : null;
    return (
      <>
        {interrupted && <p className="code-turn-note">Interrupted by your message</p>}
        {hasCard && change && turnScope && (
          <ChangesSummaryCard
            change={change}
            latest={latest}
            onReview={() => openChanges(turnScope)}
            onOpenFile={(path) => openChanges(turnScope, path)}
            onUndo={latest && !running && !isMobile && !undoing ? () => setConfirmUndo(change) : undefined}
          />
        )}
      </>
    );
  };

  const ready = session.load.state === "ready" && !!detail;
  const tabList: Array<[CodeTab, string, number | undefined]> = [
    ["chat", "Chat", undefined],
    ["changes", "Changes", stat && stat.files > 0 ? stat.files : undefined],
    ...(showChecks ? [["checks", "Checks", undefined] as [CodeTab, string, undefined]] : []),
  ];
  // Arrow keys move between the tabs (and choose), as a tab list does.
  const onTabsKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const keys = tabList.map(([k]) => k);
    const at = keys.indexOf(shownTab);
    const next = e.key === "Home" ? 0 : e.key === "End" ? keys.length - 1 : (at + (e.key === "ArrowRight" ? 1 : keys.length - 1)) % keys.length;
    setTab(keys[next]);
    tabsRef.current?.querySelector<HTMLButtonElement>(`#code-tab-${keys[next]}`)?.focus();
  };
  const tabs = ready ? (
    <div ref={tabsRef} className={`sop-diff-tabs code-tabs${tabsBelow ? " code-tabs--phone" : ""}`} role="tablist" aria-label="Code session" onKeyDown={onTabsKey}>
      {tabList.map(([key, label, count]) => (
        <button
          key={key}
          type="button"
          role="tab"
          id={`code-tab-${key}`}
          aria-selected={shownTab === key}
          aria-controls="code-tabpanel"
          tabIndex={shownTab === key ? 0 : -1}
          className={`sop-diff-tab${shownTab === key ? " active" : ""}`}
          onClick={() => setTab(key)}
        >
          {label}
          {key === "chat" && waiting && (
            <span className="code-tab-dot" title="Waiting for your approval">
              <span className="diff-sr">, waiting for your approval</span>
            </span>
          )}
          {count !== undefined && <span className="code-tab-count">{count}</span>}
        </button>
      ))}
    </div>
  ) : null;

  const activity = status && status.activity !== "idle" ? status.activity : null;
  const header = (
    <header className="chat-header code-head">
      <SidebarButton />
      <span className="code-head-icon" aria-hidden="true"><SquareCode size={16} /></span>
      <span className="chat-header-title code-head-title">
        <span className="code-head-name" title={chat.title}>{chat.title}</span>
        {activity && (
          <span className={`code-activity code-activity--${activity}`} title={ACTIVITY_LABEL[activity]}>
            <span className="code-activity-dot" aria-hidden="true" />
            <span className="code-activity-label">{ACTIVITY_LABEL[activity]}</span>
          </span>
        )}
      </span>
      {!tabsBelow && tabs}
      <span className="code-head-spacer" />
      {detail && <BranchChip detail={detail} status={status} phone={isMobile} commands={{ count: log.commands?.length, onOpen: () => setCommandsOpen(true) }} />}
      {running && detail && !archived && (
        <button type="button" className="code-btn" onClick={() => void session.stop()} title="Stop the run">
          <Square size={9} fill="currentColor" strokeWidth={0} aria-hidden="true" />
          Stop
        </button>
      )}
      {detail && !isMobile && <BranchActions detail={detail} status={status} running={running} onChanged={session.refresh} />}
    </header>
  );

  if (!ready) {
    return (
      <div className="code-view" ref={viewRef}>
        {header}
        <div className="chat-loading" role="status">
          {session.load.state === "missing" ? (
            <span>This code session can’t be found. It may have been deleted from Settings → Code.</span>
          ) : session.load.state === "error" ? (
            <>
              <span>Couldn’t load this code session.</span>
              <button type="button" className="btn btn--sm btn--ghost" onClick={session.refresh}>Try again</button>
            </>
          ) : (
            <span>Loading code session…</span>
          )}
        </div>
      </div>
    );
  }

  const note = (session.sendError || answerError || session.reconnecting) && (
    <div className="code-convo-note" role={session.reconnecting ? "status" : "alert"}>
      {session.reconnecting ? "Reconnecting to the session…" : session.sendError ?? answerError}
    </div>
  );

  const conversation = (
    <div className={`code-convo${plan ? " has-plan" : ""}`}>
      <div className="chat-stage">
        <StepContext.Provider value={steps}>
          <MessageList
            messages={messages}
            chatId={chat.id}
            enableQuoteActions={!archived}
            quoteLabel={signature ? `${signature}'s reply` : "Agent's reply"}
            assistantName={signature}
            sessionId={chat.sessionId}
            // While a live prompt waits, the reply isn't streaming: no cursor, no typing dots.
            loading={streaming}
            isViewingInflight={streaming}
            onNewChat={onNewChat}
            onOpenArtifact={() => {}}
            onContinue={() => {}}
            canResubmit={false}
            onResubmit={() => {}}
            pendingPrompt={shownPrompt}
            onPromptAnswer={answer}
            afterReply={afterReply}
          />
        </StepContext.Provider>
      </div>
      {note}
      {/* The plan's row is there from the session's first plan on, so the composer never moves for it. */}
      {plan && !archived && <PlanPill plan={plan} />}
      {archived ? (
        <p className="code-archived-note">This session is archived. Restore it from Settings → Code to keep working on it.</p>
      ) : (
        <MessageInput
          input={composer.input}
          // Sending while a run goes steers it, so the composer never queues; Stop is in the header.
          loading={false}
          isViewingInflight={false}
          onStop={() => void session.stop()}
          onModelChange={() => {}}
          modelSlot={
            <span className="code-engine-chip" title="The coding engine and model this session runs on">
              <SquareCode size={13} aria-hidden="true" />
              {engineName}
              {detail.model && <span className="code-engine-model">{detail.model}</span>}
            </span>
          }
          placeholder={running ? "Steer the agent while it works…" : "Message the agent…"}
          onInput={composer.onInput}
          onSend={send}
          attachments={composer.attachments}
          onAddFiles={composer.onAddFiles}
          onRemoveAttachment={composer.onRemoveAttachment}
          // Chips for the quotes added from the diff or a reply; no + ▸ SOP / tool pickers here.
          references={composer.references}
          onRemoveReference={composer.onRemoveReference}
        />
      )}
    </div>
  );

  // The chat's own draft, docked under the diff: the same text, files and quotes as the Chat tab's
  // composer (one draft per chat), sent the same way. No model picker and no + menu.
  const noteComposer = (
    <>
      {note}
      <MessageInput
        variant="compact"
        hideModelPicker
        input={composer.input}
        loading={false}
        isViewingInflight={false}
        onStop={() => void session.stop()}
        placeholder={running ? "Add a note to steer the agent…" : "Add a message for the agent…"}
        onInput={composer.onInput}
        onSend={send}
        attachments={composer.attachments}
        onRemoveAttachment={composer.onRemoveAttachment}
        references={composer.references}
        onRemoveReference={composer.onRemoveReference}
      />
    </>
  );

  const before = confirmUndo ? (confirmUndo.since === "base" ? `the session’s starting point (${detail.base})` : `the end of turn ${confirmUndo.since.slice(5)}`) : "";

  return (
    <div className={`code-view${isMobile ? " code-view--phone" : ""}`} ref={viewRef}>
      {header}
      {tabsBelow && tabs}
      {waiting && shownTab !== "chat" && (
        <div className="code-approval-banner" role="status">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>The agent is waiting for your approval.</span>
          <button type="button" className="code-btn" onClick={() => setTab("chat")}>Go to chat</button>
        </div>
      )}
      <div className="code-body">
        <div className="code-tabpanel" id="code-tabpanel" role="tabpanel" aria-labelledby={`code-tab-${shownTab}`}>
          {shownTab === "chat" ? (
            conversation
          ) : shownTab === "changes" ? (
            <ChangesView
              sessionId={detail.id}
              version={version}
              base={detail.base}
              editorUrl={archived || isMobile ? undefined : detail.workspacePath ? detail.editorUrl : undefined}
              phone={isMobile}
              archived={archived}
              scope={scope}
              onScope={setScope}
              current={turnChanges.current}
              currentKnown={turnChanges.loaded}
              snapshots={turnChanges.snapshots}
              totalFiles={stat?.files ?? 0}
              selected={file}
              onSelect={setFile}
              onQuote={addQuote}
              quotes={draftQuotes}
              composer={noteComposer}
              draftChips={(composer.references?.length ?? 0) + composer.attachments.length}
            />
          ) : (
            <ChecksPanel checks={status?.checks} />
          )}
        </div>
      </div>
      {commandsOpen && (
        <Modal title="Commands" description="What the agent ran in its sandbox, oldest first." className="modal--wide code-commands-dialog" onClose={() => setCommandsOpen(false)}>
          <CommandLog commands={log.commands} error={log.error} archived={archived} />
        </Modal>
      )}
      {confirmUndo && (
        <Modal
          title={`Undo turn ${confirmUndo.turn}?`}
          description={`The files in the session’s workspace go back to how they were at ${before}. Rye takes a snapshot first and keeps this turn’s own, so nothing is lost; commits the agent made stay in the branch’s history. ${signature ?? "The agent"} is told on its next turn.`}
          className="modal--compact"
          onClose={() => setConfirmUndo(null)}
          footer={
            <>
              <ModalCancelButton autoFocus />
              <button
                type="button"
                className="btn btn--danger btn--sm"
                onClick={() => {
                  const change = confirmUndo;
                  setConfirmUndo(null);
                  undo(change);
                }}
              >
                Undo turn
              </button>
            </>
          }
        >
          {null}
        </Modal>
      )}
    </div>
  );
}
