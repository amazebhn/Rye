import React from "react";
import { Square, ArrowUp, AudioLines, LoaderCircle, Mic } from "lucide-react";
import { useDictation } from "../../utils/useDictation";
import { voiceModeSupported } from "../../voice/prefs";
import DictationWave from "./DictationWave";
import ModelSelect from "../shared/ModelSelect";
import MentionComposer from "./MentionComposer";
import QueuedTray, { type QueuedPreview } from "./QueuedTray";
import type { AgentRecord } from "../../utils/types";
import { ATTACHMENT_ACCEPT, type ContextRef, type PendingAttachment } from "../../utils/attachments";
import { slashCommandsFor, type SlashAction } from "../../utils/slashCommands";
import { useLinkTargets } from "../../utils/contextLinks";
import { useAgents } from "../../contexts/AgentContext";
import AttachMenu from "./AttachMenu";
import AttachmentChips from "./AttachmentChips";
import { IS_MAC } from "../../utils/shortcuts";
import type { VoiceComposerState } from "../../voice/types";

/** ⌘ on a Mac, Ctrl elsewhere: held, the mic button starts voice mode instead of dictation. */
const VOICE_KEY = IS_MAC ? "Meta" : "Control";
const VOICE_KEY_LABEL = IS_MAC ? "⌘" : "Ctrl";
/** How long a touch on the mic is held to start voice mode (a tap is dictation). */
const LONG_PRESS_MS = 500;

/** Whether the voice-mode modifier is held right now; never sticks (reset on blur and when the tab hides). */
function useVoiceModifier(enabled: boolean): boolean {
  const [held, setHeld] = React.useState(false);
  React.useEffect(() => {
    if (!enabled) return;
    const down = (e: KeyboardEvent) => {
      if (e.key === VOICE_KEY) setHeld(true);
      // Any other key with it is a shortcut being typed, not a click about to happen.
      else if (!(IS_MAC ? e.metaKey : e.ctrlKey)) setHeld(false);
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === VOICE_KEY) setHeld(false);
    };
    const reset = () => setHeld(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", reset);
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", reset);
      document.removeEventListener("visibilitychange", reset);
      setHeld(false);
    };
  }, [enabled]);
  return enabled && held;
}

interface Props {
  /** "hero" renders the larger, centered composer used on an empty chat; "compact" fits a small card (the quick chat). */
  variant?: "dock" | "hero" | "compact";
  input: string;
  loading: boolean;
  isViewingInflight: boolean;
  /** Messages waiting for the current reply to finish, in the order they will be sent (QueuedTray). */
  queued?: QueuedPreview[];
  onEditQueued?: (index: number) => void;
  onRemoveQueued?: (index: number) => void;
  onStop: () => void;
  currentModel?: string;
  /** Needed for the model/agent picker; left out (or with `hideModelPicker`) there is none. */
  onModelChange?: (model: string) => void;
  /** No model/agent picker: the chat's model is fixed (the quick chat runs on the low tier). */
  hideModelPicker?: boolean;
  activeAgentId?: string;
  onSelectAgent?: (agent: AgentRecord | null) => void;
  onInput: (value: string) => void;
  onSend: () => void;
  // "question": sending answers the agent's question; "approval": sending declines the tool call.
  promptPending?: "question" | "approval";
  /** Files picked for this message (uploading or ready). */
  attachments?: PendingAttachment[];
  onAddFiles?: (files: File[]) => void;
  onRemoveAttachment?: (key: string) => void;
  /** SOPs and tools picked for this message. */
  references?: ContextRef[];
  onAddReference?: (ref: ContextRef) => void;
  onRemoveReference?: (key: string) => void;
  /** Shown in place of the model picker (a code chat shows its engine and model, which it can't change). */
  modelSlot?: React.ReactNode;
  /** Replaces the default placeholder. */
  placeholder?: string;
  /** Status shown in the toolbar after the model picker and + (the chat's /goal, GoalPill). */
  toolbarStatus?: React.ReactNode;
  /** Opens voice mode (the main chat only); without it, or without a microphone API, there is no voice mode button. */
  onVoiceMode?: () => void;
  /**
   * Voice mode is on in this chat. It has no bar of its own: this box shows it as dictation does, with the wave
   * beside the mic, the status or the user's words as the placeholder, and the mic button ending it. Typing, files
   * and Send keep working. `state` is null while voice mode's code loads.
   */
  voice?: { state: VoiceComposerState | null; onEnd: () => void };
  /**
   * The "/" menu (Rye's own chats; not a code session). It offers what this composer can do: /goal when `goal`,
   * SOPs, tools, tasks, chats and notes (when there are notes) where references can be added, agents when there are
   * any, files, voice mode, and the app actions given here.
   */
  slash?: { goal?: boolean; newChat?: () => void; quickChat?: () => void };
  /** Escape in the field (when no menu takes it): an edit of a sent message is left unchanged (`MessageEditor`). */
  onCancel?: () => void;
  /** The chat this composer writes into, left out of "/chat" and "[[" (pointing a chat at itself adds nothing). */
  chatId?: string | null;
  /**
   * Why sending isn't possible yet (a chat whose messages are still loading): typing, files and the menus work and the
   * draft is kept, but Send is disabled with this as its tooltip and Enter does nothing.
   */
  sendBlocked?: string;
}

export default function MessageInput({
  variant = "dock",
  input,
  loading,
  isViewingInflight,
  queued = [],
  onEditQueued,
  onRemoveQueued,
  onStop,
  currentModel,
  onModelChange,
  hideModelPicker = false,
  activeAgentId,
  onSelectAgent,
  onInput,
  onSend,
  promptPending,
  attachments = [],
  onAddFiles,
  onRemoveAttachment,
  references = [],
  onAddReference,
  onRemoveReference,
  modelSlot,
  placeholder: placeholderOverride,
  onVoiceMode,
  voice,
  toolbarStatus,
  slash,
  onCancel,
  chatId,
  sendBlocked,
}: Props) {
  const [canVoice] = React.useState(voiceModeSupported);
  const { agents } = useAgents();
  const fileInput = React.useRef<HTMLInputElement>(null);
  const uploading = attachments.some((a) => a.status === "uploading");
  const ready = attachments.some((a) => a.status === "ready") || references.length > 0;
  // A message may be only files, but not while any of them is still uploading.
  const canSend = (input.trim().length > 0 || ready) && !uploading && !sendBlocked;
  const sendDisabled = !canSend;
  const [dragging, setDragging] = React.useState(false);
  const dropFiles = (e: React.DragEvent) => {
    if (!onAddFiles || !Array.from(e.dataTransfer.types).includes("Files")) return;
    e.preventDefault();
    setDragging(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0) onAddFiles(files);
  };
  const dictation = useDictation();
  // Every change to the field, so an edit to words being dictated keeps them as the user left them (useDictation).
  const syncDictation = dictation.sync;
  React.useEffect(() => syncDictation(input), [input, syncDictation]);
  // One mic button for both: a click dictates; ⌘-click (Ctrl-click) or a long press starts voice mode, where offered.
  const voiceAvailable = Boolean(onVoiceMode) && canVoice;
  const modifierHeld = useVoiceModifier(voiceAvailable);
  const micIdle = !dictation.listening && !dictation.transcribing;
  const voiceArmed = voiceAvailable && micIdle && modifierHeld;
  const longPress = React.useRef<{ timer: number; fired: boolean } | null>(null);
  const startVoice = () => {
    dictation.stop(true);
    onVoiceMode?.();
  };
  const cancelLongPress = () => {
    if (longPress.current && !longPress.current.fired) window.clearTimeout(longPress.current.timer);
  };
  const micClick = (e: React.MouseEvent) => {
    if (longPress.current?.fired) {
      longPress.current = null;
      return;
    }
    longPress.current = null;
    // In voice mode the mic button ends it.
    if (voice) return voice.onEnd();
    if (voiceAvailable && micIdle && (modifierHeld || (IS_MAC ? e.metaKey : e.ctrlKey))) return startVoice();
    if (dictation.listening) dictation.stop();
    else dictation.start(input, onInput);
  };
  const micPointerDown = (e: React.PointerEvent) => {
    if (voice || !voiceAvailable || !micIdle || e.pointerType !== "touch") return;
    const press = {
      fired: false,
      timer: window.setTimeout(() => {
        press.fired = true;
        try {
          navigator.vibrate?.(12);
        } catch {
          // No haptics here.
        }
        startVoice();
      }, LONG_PRESS_MS),
    };
    longPress.current = press;
  };
  const micLabel = voice ? "End voice mode" : dictation.transcribing ? "Transcribing" : dictation.listening ? "Stop dictation" : voiceArmed ? "Voice mode" : "Dictate";
  const micTitle = voice
    ? "End voice mode (Esc)"
    : dictation.transcribing
    ? "Transcribing…"
    : dictation.listening
      ? "Stop and transcribe"
      : voiceArmed
        ? "Voice mode"
        : voiceAvailable
          ? `Dictate · ${VOICE_KEY_LABEL}-click for voice mode`
          : "Dictate";
  const send = () => {
    // Stop listening first (dropping an unfinished recording) so late words don't land in the emptied box.
    dictation.stop(true);
    onSend();
  };

  // The "/" menu: only what this composer can do right now.
  const hasAgents = Boolean(agents && agents.length > 0);
  // "/note" only when there are notes: the notes and chats are asked for once a "/" starts the message (never before),
  // and until they arrive the last answer this browser had stands (`Targets.vault`).
  const hasNotes = useLinkTargets(Boolean(slash && onAddReference) && input.startsWith("/")).vault;
  const slashCommands = React.useMemo(
    () =>
      slash
        ? slashCommandsFor({
            goal: slash.goal,
            references: Boolean(onAddReference),
            notes: hasNotes,
            agents: hasAgents,
            actions: {
              file: Boolean(onAddFiles),
              voice: voiceAvailable && !voice,
              new: Boolean(slash.newChat),
              quick: Boolean(slash.quickChat),
            },
          })
        : null,
    [slash, onAddReference, hasNotes, hasAgents, onAddFiles, voiceAvailable, voice],
  );
  // The action handler reads the latest props through a ref, so the menu's setup stays the same object while typing.
  const slashActRef = React.useRef<(action: SlashAction) => void>(() => {});
  slashActRef.current = (action) => {
    if (action === "file") fileInput.current?.click();
    else if (action === "voice") startVoice();
    else if (action === "new") slash?.newChat?.();
    else if (action === "quick") slash?.quickChat?.();
  };
  const slashSetup = React.useMemo(
    () =>
      slashCommands
        ? { commands: slashCommands, onRef: (ref: ContextRef) => onAddReference?.(ref), onAction: (action: SlashAction) => slashActRef.current(action) }
        : undefined,
    [slashCommands, onAddReference],
  );

  // Voice mode: the status, or the user's words as they speak, is the empty box's one line.
  const voicePlaceholder = voice ? (voice.state?.caption ?? "Starting the microphone…") : undefined;
  const placeholder = voicePlaceholder ?? placeholderOverride ??
    (loading && isViewingInflight
      ? "Type to queue a message…"
      : promptPending === "question"
        ? "Type your answer to Rye's question…"
        : promptPending === "approval"
          ? "Reply to decline and tell Rye what to do instead…"
          : variant === "hero"
            ? "Describe the incident, paste an error, or ask a question…"
            : "Describe the incident or ask a question...");

  return (
    <div className={`input-bar-wrap${variant === "dock" ? "" : ` input-bar-wrap--${variant}`}`}>
      <div className="input-bar">
        {queued.length > 0 && (
          // A strip tucked against the box's top edge: it takes room from the conversation above, never moves the box.
          <QueuedTray
            items={queued}
            waitingFor={!loading && promptPending ? "answer" : "reply"}
            onEdit={onEditQueued}
            onRemove={onRemoveQueued}
          />
        )}
        <div
          className={`input-box${dragging ? " is-dropping" : ""}${voice ? ` is-voice${voice.state?.words ? " is-voice-words" : ""}${voice.state?.phase === "error" ? " is-voice-error" : ""}` : ""}`}
          style={{ position: "relative" }}
          onDragOver={(e) => {
            if (!onAddFiles || !Array.from(e.dataTransfer.types).includes("Files")) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
          }}
          onDrop={dropFiles}
        >
          {(attachments.length > 0 || references.length > 0) && (
            <AttachmentChips
              pending={attachments}
              onRemove={onRemoveAttachment}
              refs={references}
              onRemoveRef={onRemoveReference}
              className="attachment-chips--composer"
            />
          )}
          <MentionComposer
            value={input}
            onChange={onInput}
            onSend={() => { if (canSend) send(); }}
            placeholder={placeholder}
            ariaLabel={promptPending === "question" ? "Answer Rye's question" : "Chat message"}
            autoFocusTrigger={!loading && !promptPending}
            onPasteFiles={onAddFiles}
            // Where a message can carry references (not a code session's composer), "#" and "T-" suggest tasks.
            onTaskRef={onAddReference}
            currentChatId={chatId}
            slash={slashSetup}
            onCancel={onCancel}
          />
          {slashSetup && onAddFiles && (
            // "/file": the same file picker as the + menu's Upload files.
            <input
              ref={fileInput}
              type="file"
              multiple
              accept={ATTACHMENT_ACCEPT}
              hidden
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = "";
                if (files.length > 0) onAddFiles(files);
              }}
            />
          )}
          <div className="input-box-actions">
            <div className="input-box-actions-left">
              {modelSlot ?? (!hideModelPicker && onModelChange && (
                <ModelSelect
                  value={currentModel}
                  onChange={onModelChange}
                  activeAgentId={activeAgentId}
                  onSelectAgent={onSelectAgent}
                />
              ))}
              {onAddFiles && <AttachMenu onFiles={onAddFiles} onRef={onAddReference} picked={references} />}
              {toolbarStatus}
            </div>
            <div className="input-box-actions-right">
              {dictation.error && <span className="dictation-error" role="status">{dictation.error}</span>}
              {voice && (
                // Voice mode keeps a Stop slot at the left of the wave, always there (hidden when there's nothing to
                // stop), so the wave, the mic and Send never shift as turns change hands. While Rye talks it silences
                // the speech (and the rest of that reply); otherwise it stops the run.
                <button
                  className="stop-btn"
                  onClick={voice.state?.speaking ? voice.state.stopSpeaking : onStop}
                  disabled={!voice.state?.speaking && !(isViewingInflight && loading)}
                  style={{ visibility: voice.state?.speaking || (isViewingInflight && loading) ? "visible" : "hidden" }}
                  title={voice.state?.speaking ? "Stop speaking" : "Stop current response"}
                  aria-label={voice.state?.speaking ? "Stop speaking" : "Stop current response"}
                >
                  <Square size={10} fill="currentColor" strokeWidth={0} />
                </button>
              )}
              {dictation.listening && !voice && <DictationWave levels={dictation.levels} />}
              {/* Voice mode: the same wave, in its usual place, for whoever is talking. */}
              {voice?.state && <DictationWave levels={voice.state.levels} tone={voice.state.tone} className={`is-${voice.state.tone}`} />}
              {(dictation.supported || voice) && (
                // Dictation, and voice mode on ⌘-click / Ctrl-click or a long press (where voice mode is offered).
                // Its icon swaps in place while the modifier is held; the button's size never changes.
                <button
                  type="button"
                  className={`mic-btn${dictation.listening && !voice ? " mic-btn--on" : ""}${dictation.transcribing && !voice ? " mic-btn--busy" : ""}${voiceArmed || voice ? " mic-btn--voice" : ""}${voice ? " mic-btn--voice-on" : ""}${voiceAvailable ? " mic-btn--holdable" : ""}`}
                  onClick={micClick}
                  onPointerDown={micPointerDown}
                  onPointerUp={cancelLongPress}
                  onPointerLeave={cancelLongPress}
                  onPointerCancel={cancelLongPress}
                  onContextMenu={(e) => {
                    if (voiceAvailable) e.preventDefault();
                  }}
                  disabled={dictation.transcribing && !voice}
                  aria-pressed={voice ? true : dictation.listening}
                  aria-label={micLabel}
                  aria-description={!voice && voiceAvailable && micIdle && !voiceArmed ? `${VOICE_KEY_LABEL}-click or long-press for voice mode` : undefined}
                  title={micTitle}
                >
                  {dictation.transcribing && !voice ? (
                    <LoaderCircle size={15} className="mic-btn-spinner" />
                  ) : voiceArmed || voice ? (
                    <AudioLines size={16} />
                  ) : (
                    <Mic size={15} />
                  )}
                </button>
              )}
              {!voice && isViewingInflight && loading && (
                <button className="stop-btn" onClick={onStop} title="Stop current response" aria-label="Stop current response">
                  <Square size={10} fill="currentColor" strokeWidth={0} />
                </button>
              )}
              <button
                className="send-btn"
                onClick={send}
                disabled={sendDisabled}
                title={sendBlocked}
                aria-label={sendBlocked ? `Send (${sendBlocked})` : promptPending === "question" ? "Send answer" : "Send"}
              >
                <ArrowUp size={16} strokeWidth={2.25} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
